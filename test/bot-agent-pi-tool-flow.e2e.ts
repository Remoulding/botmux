/**
 * Opt-in CLI handoff: real Pi + loopback model -> one bash tool invocation ->
 * actual BotMux CLI / owner-turn IPC -> restricted real DSH -> result -> Pi.
 * The live Feishu turn is represented by a fixture session and rotating proof.
 * Both models are local deterministic fixtures; no account or usage charge.
 */
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it, vi } from 'vitest';
import { __testOnly_resetBotRegistry, getBot, registerBot, type BotConfig } from '../src/bot-registry.js';
import { config } from '../src/config.js';
import {
  closeBotAgentTeamReviews, setIpcAuthSecret, setLarkAppId, startIpcServer, type IpcServerHandle,
} from '../src/core/dashboard-ipc-server.js';
import { RELAY_ORIGIN_CAPABILITY_BASENAME } from '../src/core/managed-origin-capability.js';
import * as workerPool from '../src/core/worker-pool.js';
import { tsRunnerPrefix } from './helpers/ts-runner.js';

const piExecutable = process.env.BOTMUX_TEST_PI_BIN;
const dshModules = process.env.BOTMUX_TEST_DSH_NODE_MODULES;

it.skipIf(!piExecutable || !dshModules)('Pi executes one managed collaboration tool, then receives the restricted DSH result', async () => {
  const root = mkdtempSync(join(tmpdir(), 'botmux-pi-tool-flow-'));
  const piDir = join(root, 'pi');
  const relay = join(root, 'relay');
  for (const dir of [piDir, relay]) mkdirSync(dir, { mode: 0o700 });
  const botAppId = 'cli_pi_tool_fixture';
  const sessionId = 'sess_pi_tool_fixture';
  const proof = { originCapability: 'ca11ab1e'.repeat(8), originTurnId: 'om_pi_tool_turn', originDispatchAttempt: 1 };
  const profileId = 'ag_dsh_tool';
  const role = 'Independent test coverage reviewer';
  const task = 'Compare the provided synthetic test labels.';
  const reviewResult = 'DSH_FIXTURE_FOUND_ONE_GAP';
  const finalResult = 'PI_FIXTURE_SUMMARY: ' + reviewResult;
  const toolCommand = 'node ./delegate-fixture.cjs';
  const piRequests: Array<{ model: string; tools: string[]; prompt: string }> = [];
  const dshRequests: Array<{ model: string; tools: unknown[]; prompt: string; authorization?: string }> = [];
  let handle: IpcServerHandle | undefined;

  const server = createServer(async (req, res) => {
    try {
      const body = JSON.parse(await Array.fromAsync(req).then(chunks => Buffer.concat(chunks).toString()));
      const prompt = JSON.stringify(body.messages);
      const isPi = req.url === '/pi/v1/chat/completions';
      const isDsh = req.url === '/v1/chat/completions';
      if (!isPi && !isDsh) { res.writeHead(404).end(); return; }
      let chunks: Array<{ delta: unknown; finish: string | null }>;
      if (isDsh) {
        dshRequests.push({ model: body.model, tools: body.tools ?? [], prompt, authorization: req.headers.authorization });
        chunks = [{ delta: { role: 'assistant', content: reviewResult }, finish: null }, { delta: {}, finish: 'stop' }];
      } else {
        piRequests.push({ model: body.model, prompt, tools: (body.tools ?? []).map((tool: any) => tool.function.name) });
        if (piRequests.length === 1) {
          chunks = [{ delta: { role: 'assistant', tool_calls: [
            { index: 0, id: 'call_fixture_1', type: 'function', function: { name: 'bash', arguments: JSON.stringify({ command: toolCommand, timeout: 35 }) } },
          ] }, finish: null }, { delta: {}, finish: 'tool_calls' }];
        } else {
          if (piRequests.length !== 2 || !prompt.includes(reviewResult)) { res.writeHead(422).end(); return; }
          chunks = [{ delta: { role: 'assistant', content: finalResult }, finish: null }, { delta: {}, finish: 'stop' }];
        }
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const { delta, finish } of chunks) {
        res.write('data: ' + JSON.stringify({
          id: 'chatcmpl-fixture', object: 'chat.completion.chunk', created: 1, model: body.model,
          choices: [{ index: 0, delta, finish_reason: finish }],
          ...(finish ? { usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } } : {}),
        }) + '\n\n');
      }
      res.end('data: [DONE]\n\n');
    } catch { res.writeHead(400).end(); }
  });

  try {
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
    const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    const botsPath = join(root, 'bots.json');
    const bot = { larkAppId: botAppId, larkAppSecret: 'synthetic-only', cliId: 'pi', allowedUsers: ['ou_owner'] } as BotConfig;
    writeFileSync(botsPath, JSON.stringify([bot]));
    writeFileSync(join(root, 'agents.json'), JSON.stringify({
      version: 1,
      agents: [
        { id: 'ag_pi_main', name: 'Pi main', exec: { cliId: 'pi', model: 'fixture/free-fixture' } },
        { id: profileId, name: 'DSH reviewer', exec: { cliId: 'dsh', model: 'dsh-fixture-reviewer' } },
      ],
      links: { [botAppId]: 'ag_pi_main' },
      botTeams: { [botAppId]: { revision: 1, primaryRole: 'Coordinator', collaborators: [{ agentId: profileId, role }] } },
    }));
    vi.stubEnv('BOTS_CONFIG', botsPath);
    vi.stubEnv('SESSION_DATA_DIR', root);
    vi.stubEnv('BOTMUX_AGENT_TEAM_REVIEW_AUTH_DIR', undefined);
    vi.stubEnv('BOTMUX_AGENT_TEAM_DSH_MODULES_DIR', resolve(dshModules!));
    vi.stubEnv('BOTMUX_AGENT_TEAM_DSH_LOCAL_URL', base + '/v1');
    expect(config.session.dataDir).toBe(root);
    __testOnly_resetBotRegistry();
    registerBot(bot);
    getBot(botAppId).resolvedAllowedUsers = ['ou_owner'];
    setLarkAppId(botAppId);
    setIpcAuthSecret('fixture-ipc-secret');
    const ds = {
      session: { sessionId, cliId: 'pi', status: 'active', scope: 'thread' },
      larkAppId: botAppId, chatId: 'oc_fixture', chatType: 'group', scope: 'thread',
      managedTurnOrigin: {
        capability: proof.originCapability, turnId: proof.originTurnId, dispatchAttempt: proof.originDispatchAttempt,
        trustedCaller: { senderType: 'user', requestLarkAppId: botAppId, requestUserOpenId: 'ou_owner' },
      },
    };
    vi.spyOn(workerPool, 'findActiveBySessionId').mockImplementation(id => id === sessionId ? ds as never : undefined);
    handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
    writeFileSync(join(relay, RELAY_ORIGIN_CAPABILITY_BASENAME), JSON.stringify({
      token: proof.originCapability, turnId: proof.originTurnId, dispatchAttempt: proof.originDispatchAttempt,
      larkAppId: botAppId, ipcPort: handle.port,
    }), { mode: 0o600 });
    writeFileSync(join(piDir, 'models.json'), JSON.stringify({
      providers: { fixture: {
        baseUrl: base + '/pi/v1', api: 'openai-completions', apiKey: 'synthetic-fixture',
        models: [{ id: 'free-fixture', contextWindow: 64000, maxTokens: 4096, reasoning: false,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
      } },
    }), { mode: 0o600 });

    // The tool instruction can execute ONLY this checked local script in this
    // deterministic fixture. Model responses are constructed here, not supplied
    // by an external provider. Only the script calls the production CLI.
    const { command, prefixArgs } = tsRunnerPrefix();
    writeFileSync(join(root, 'delegate-fixture.cjs'), `
const { spawnSync } = require('node:child_process');
const call = (args, input) => {
  const result = spawnSync(${JSON.stringify(command)}, [${JSON.stringify([...prefixArgs, resolve('src/cli.ts'), 'collaborate']).slice(1, -1)}, ...args], {
    cwd: ${JSON.stringify(resolve('.'))}, env: process.env, encoding: 'utf8', input, timeout: 12000,
  });
  if (result.status !== 0) throw new Error(result.stderr || result.stdout || String(result.error));
  return JSON.parse(result.stdout);
};
(async () => {
  const signed = call(['start', ${JSON.stringify(profileId)}, 'pi-single-tool-1'], ${JSON.stringify(task)});
  const id = signed.task.id;
  for (let i = 0; i < 14; i++) {
    const result = call(['status', id]).task;
    if (result.state === 'completed') { console.log(result.output); return; }
    if (!['starting', 'running'].includes(result.state)) throw new Error(JSON.stringify(result));
    await new Promise(done => setTimeout(done, 200));
  }
  throw new Error('fixture result did not complete');
})().catch(error => { console.error(error); process.exitCode = 1; });
`, { mode: 0o600 });

    const child = spawn(resolve(piExecutable!), [
      '--print', '--mode', 'json', '--tools', 'bash', '--no-extensions', '--no-skills',
      '--no-prompt-templates', '--no-themes', '--no-context-files', '--no-session', '--offline',
      '--model', 'fixture/free-fixture', 'Start one synthetic collaborator review and summarize the result.',
    ], {
      cwd: root, stdio: ['ignore', 'pipe', 'pipe'], env: {
        PATH: process.env.PATH, HOME: root, USERPROFILE: root,
        PI_CODING_AGENT_DIR: piDir, PI_OFFLINE: '1', PI_TELEMETRY: '0',
        BOTS_CONFIG: botsPath, SESSION_DATA_DIR: root, BOTMUX_SEND_RELAY: relay,
        BOTMUX_SESSION_ID: sessionId, BOTMUX_TURN_ID: proof.originTurnId,
        BOTMUX_LARK_APP_ID: botAppId, BOTMUX_DAEMON_IPC_PORT: String(handle.port),
        BOTMUX_FENCED_RUN: process.env.BOTMUX_FENCED_RUN, TMUX_TMPDIR: process.env.TMUX_TMPDIR,
      },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += String(chunk); });
    child.stderr.on('data', chunk => { stderr += String(chunk); });
    const timer = setTimeout(() => child.kill('SIGKILL'), 45000);
    let code: number | null;
    try {
      code = await new Promise((done, reject) => {
        child.once('close', done);
        child.once('error', reject);
      });
    } finally { clearTimeout(timer); }
    expect(code, stderr + '\n' + stdout.slice(-5000)).toBe(0);
    const events = stdout.trim().split('\n').map(line => JSON.parse(line));
    const tools = events.filter(event => event.type === 'tool_execution_start');
    expect(tools).toHaveLength(1);
    expect(tools[0]).toMatchObject({ toolName: 'bash', args: { command: toolCommand } });
    expect(events.find(event => event.type === 'agent_end')?.messages.at(-1)?.content)
      .toContainEqual(expect.objectContaining({ type: 'text', text: finalResult }));
    expect(piRequests).toHaveLength(2);
    expect(piRequests.every(request => request.model === 'free-fixture'
      && request.tools.length === 1 && request.tools[0] === 'bash')).toBe(true);
    expect(piRequests[1].prompt).toContain(reviewResult);
    expect(dshRequests).toEqual([{
      model: 'dsh-fixture-reviewer', tools: [], prompt: expect.stringContaining(role), authorization: undefined,
    }]);
    expect(dshRequests[0].prompt).toContain(task);
  } finally {
    await closeBotAgentTeamReviews();
    await handle?.close();
    server.closeAllConnections();
    if (server.listening) await new Promise<void>(done => server.close(() => done()));
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    __testOnly_resetBotRegistry();
    rmSync(root, { recursive: true, force: true });
  }
}, 55_000);
