import type { ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { spawnOwnedModelProcess } from './constrained-invocation/native-process.js';
import { JsonRpcStdioCore } from '../utils/jsonrpc-stdio.js';

const DSH_VERSION = '0.2.2-rc.5';
const SDK_MINIMAL_BUNDLE_HASH = 'e4d4af718a8876ab280df474b5902aaf2fb47a899301962a6ff919f7f2beabd5';
const PROFILE = 'sdk-minimal';
const PROVIDER = 'botmux-local-review';
const MAX_PROTOCOL_BYTES = 2 * 1024 * 1024;

export class BotAgentDshLocalError extends Error {
  constructor(readonly code: string) { super(code); this.name = 'BotAgentDshLocalError'; }
}

export interface BotAgentDshLocalInput {
  /** Host-owned directory of externally provisioned, pinned packages. */
  modulesDir: string;
  /** Host-selected Node executable; the tool call cannot set it. */
  nodeExecutable: string;
  /** Host-owned broker; must reject any tools and any redirects independently. */
  brokerUrl: string;
  brokerToken: string;
  model: string;
  role: string;
  task: string;
  signal: AbortSignal;
  deadlineMs?: number;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function validateBotAgentDshBrokerUrl(raw: string): string {
  if (!/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/v1$/.test(raw)) {
    throw new BotAgentDshLocalError('dsh_invalid_local_broker');
  }
  try { new URL(raw); } catch { throw new BotAgentDshLocalError('dsh_invalid_local_broker'); }
  return raw;
}

async function pinnedRuntime(modulesDir: string): Promise<string> {
  try {
    if (!isAbsolute(modulesDir)) throw new Error();
    const scope = join(await realpath(modulesDir), '@deepseek-ai');
    for (const pkg of ['dsh', 'dsh-sdk-minimal', 'dsh-sdk-jsonrpc-server', 'dsh-llm-pi-ai']) {
      const manifest = JSON.parse(await readFile(join(scope, pkg, 'package.json'), 'utf8')) as unknown;
      if (!record(manifest) || manifest.name !== '@deepseek-ai/' + pkg || manifest.version !== DSH_VERSION) throw new Error();
    }
    const bundle = await readFile(join(scope, 'dsh-sdk-minimal', 'cordis.patch.yml'));
    if (createHash('sha256').update(bundle).digest('hex') !== SDK_MINIMAL_BUNDLE_HASH) throw new Error();
    return await realpath(join(scope, 'dsh', 'lib', 'bin.js'));
  } catch {
    throw new BotAgentDshLocalError('dsh_pinned_runtime_unavailable');
  }
}

function signalProcess(child: ChildProcess, signal: 'SIGTERM' | 'SIGKILL'): void {
  try {
    if (!child.pid) return;
    if (process.platform === 'win32') child.kill(signal);
    else process.kill(-child.pid, signal);
  } catch { /* close is the acknowledgement, not a successful kill syscall */ }
}

function timeout(ms: number): { promise: Promise<void>; clear(): void } {
  let timer: NodeJS.Timeout | undefined;
  return {
    promise: new Promise<void>(resolve => { timer = setTimeout(resolve, ms); }),
    clear: () => { if (timer) clearTimeout(timer); },
  };
}

async function stopChild(child: ChildProcess, closed: Promise<void>) {
  // Only a closed stdio is an acknowledgement; an exited leader may have
  // left inherited handles open. Keep both waits bounded.
  if (child.exitCode == null && child.signalCode == null) signalProcess(child, 'SIGTERM');
  const grace = timeout(300);
  const graceful = await Promise.race([closed.then(() => true), grace.promise.then(() => false)]);
  grace.clear();
  if (graceful) return;
  signalProcess(child, 'SIGKILL');
  const hard = timeout(1500);
  const confirmed = await Promise.race([closed.then(() => true), hard.promise.then(() => false)]);
  hard.clear();
  if (!confirmed) throw new BotAgentDshLocalError('dsh_stop_unconfirmed');
}

async function runProtocol(input: BotAgentDshLocalInput, exe: string, home: string, patch: string): Promise<string> {
  input.signal.throwIfAborted();
  const sessionId = randomUUID();
  const child = spawnOwnedModelProcess(input.nodeExecutable, [exe, '--profile', PROFILE, '--patch', patch], {
    cwd: home,
    env: {
      HOME: home, USERPROFILE: home, DSH_HOME: join(home, 'dsh'), TMPDIR: home, TEMP: home, TMP: home,
      PATH: dirname(input.nodeExecutable) + ':/usr/bin:/bin',
      DSH_TELEMETRY_DISABLED: '1',
      BOTMUX_DSH_BROKER_TOKEN: input.brokerToken,
    },
  });
  const close = new Promise<void>(resolve => { child.once('close', () => resolve()); });
  const deadlineMs = input.deadlineMs ?? 90_000;
  let failure: BotAgentDshLocalError | undefined;
  let bytes = 0;
  const decoder = new StringDecoder('utf8');
  let messageId: string | undefined;
  let accepted = false;
  let complete = false;
  let output = '';
  let early: Record<string, unknown>[] = [];

  function fail(code: string) {
    if (failure) return;
    failure = new BotAgentDshLocalError(code);
    rpc.failAll(failure);
  }

  function event(value: Record<string, unknown>) {
    const { type, data } = value;
    if (type === 'tool/call' || type === 'tool/result') {
      fail('dsh_unexpected_tool_activity');
      return;
    }
    if (!messageId) { early.push(value); return; }
    if (!record(data)) return;
    if (type === 'agent/inbox/spliced') {
      if (Array.isArray(data.inserted) && data.inserted.some(item => record(item) && item.id === messageId)) {
        accepted = true;
      }
      return;
    }
    if (!accepted) return;
    if (type === 'turn/end') {
      if (record(data.reason) && data.reason.kind === 'completed') complete = true;
      else fail('dsh_review_turn_failed');
    } else if (type === 'assistant/message' && record(data.message) && Array.isArray(data.message.content)) {
      output = data.message.content
        .filter(item => record(item) && item.type === 'text' && typeof item.text === 'string')
        .map(item => String(item.text)).join('').slice(0, 16_000);
    }
  }

  const rpc = new JsonRpcStdioCore({
    mapRpcError: () => new BotAgentDshLocalError('dsh_sdk_request_failed'),
    onMessage(msg) {
      if (typeof msg.method === 'string' && (typeof msg.id === 'number' || typeof msg.id === 'string')) {
        fail('dsh_unexpected_sdk_request');
        return;
      }
      if (msg.method === 'session.event' && record(msg.params) && msg.params.sessionId === sessionId
        && record(msg.params.event)) event(msg.params.event);
      if (msg.method === 'subagent.started' || msg.method === 'subagent.finished') fail('dsh_unexpected_tool_activity');
    },
  });
  child.stdout.on('data', (chunk: Buffer) => {
    bytes += chunk.byteLength;
    if (bytes > MAX_PROTOCOL_BYTES) fail('dsh_protocol_output_limit');
    else if (!failure) rpc.push(decoder.write(chunk));
  });
  // Do not expose SDK stderr; it can include details of the submitted text.
  child.stderr.resume();
  child.stdin.on('error', () => fail('dsh_sdk_transport_failed'));
  child.on('error', () => fail('dsh_sdk_spawn_failed'));
  child.on('close', () => fail('dsh_sdk_exited'));
  const onAbort = () => fail('dsh_review_aborted');
  input.signal.addEventListener('abort', onAbort, { once: true });
  if (input.signal.aborted) onAbort();
  const timer = setTimeout(() => fail('dsh_review_deadline'), deadlineMs);

  function request(method: string, params: Record<string, unknown>) {
    if (failure) return Promise.reject(failure);
    const id = rpc.nextId();
    const pending = rpc.track<unknown>(id, method);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    return pending;
  }
  try {
    const initialized = await request('initialize', { cwd: home, provider: PROVIDER, model: input.model, maxTokens: 2048 });
    if (!record(initialized) || !record(initialized.serverInfo)
      || initialized.serverInfo.name !== 'deepseek-harness-sdk-runtime') throw new BotAgentDshLocalError('dsh_sdk_identity_mismatch');
    const ack = await request('session/prompt', {
      sessionId,
      contentBlocks: [{ type: 'text', text: JSON.stringify({ role: input.role, task: input.task }) }],
    });
    if (!record(ack) || typeof ack.messageId !== 'string' || !ack.messageId) {
      throw new BotAgentDshLocalError('dsh_sdk_prompt_ack_missing');
    }
    messageId = ack.messageId;
    for (const item of early) event(item);
    early = [];
    await request('session/wait', { sessionId });
    if (failure) throw failure;
    if (!accepted || !complete || !output.trim()) throw new BotAgentDshLocalError('dsh_review_result_unconfirmed');
    return output;
  } finally {
    clearTimeout(timer);
    input.signal.removeEventListener('abort', onAbort);
    await stopChild(child, close);
  }
}


export async function runBotAgentDshLocalReview(input: BotAgentDshLocalInput): Promise<string> {
  const broker = validateBotAgentDshBrokerUrl(input.brokerUrl);
  const deadline = input.deadlineMs ?? 90_000;
  if (!isAbsolute(input.nodeExecutable) || !/^[A-Za-z0-9._:/-]{1,128}$/.test(input.model)
    || !/^[A-Za-z0-9_-]{8,128}$/.test(input.brokerToken)
    || !input.task.trim() || input.task.length > 12_000 || input.role.length > 4000
    || !Number.isSafeInteger(deadline) || deadline < 100 || deadline > 90_000) {
    throw new BotAgentDshLocalError('dsh_invalid_local_review');
  }
  const exe = await pinnedRuntime(input.modulesDir);
  input.signal.throwIfAborted();
  const home = await mkdtemp(join(tmpdir(), 'botmux-dsh-review-'));
  try {
    await mkdir(join(home, 'dsh'), { mode: 0o700 });
    const patch = join(home, 'botmux-review.patch.json');
    const disabled = [
      'tool-fs', 'tool-working-directory', 'persistent-bash', 'persistent-pwsh', 'mcp-resources',
      'terminal-bash', 'terminal-pwsh', 'llm-deepseek', 'session-log-deepseek', 'plugin-package-inventory-deepseek',
    ];
    // JSON is a YAML subset. Trusted fixed composition only; no user paths,
    // cwd, profiles, plugins, or shell interpolation reach the launcher.
    await writeFile(patch, JSON.stringify([
      ...disabled.map(id => ({ id, disabled: true })),
      { id: 'system-prompt', config: { includeHarnessIdentity: false, includeRuntimeContext: false,
        personaPrefix: 'Return an independent plain-text review of the provided material. Do not use tools.' } },
      { insert: [{ id: 'botmux-loopback-model', name: '@deepseek-ai/dsh-llm-pi-ai', config: {
        providers: { [PROVIDER]: { apiKeyEnv: 'BOTMUX_DSH_BROKER_TOKEN', api: 'openai-completions', baseURL: broker,
          retryPolicy: { mode: 'normal', maxRetries: 0 }, models: [{ id: input.model, contextWindow: 32768, maxTokens: 2048 }] } },
      } }] },
    ]), { mode: 0o600 });
    return await runProtocol(input, exe, home, patch);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}
