/** First Bot-team driver: native, tool-free review over explicit text only.
 * Do not substitute a normal interactive CLI when this capability is absent.
 */
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { isAgentId, type AgentProfile } from '../dashboard/agent-profiles-model.js';
import { lookupCliSelection } from '../setup/cli-selection.js';
import { locateOnPath, rawCliExecutable } from '../adapters/cli/registry.js';
import { dshReviewCapability } from './bot-agent-dsh-review.js';
import { requireDshLocalBase, startBotAgentDshLocalGateway } from './bot-agent-dsh-local-gateway.js';
import { modelOnlyAdapter, type ModelOnlyAdapter } from './constrained-invocation/adapters.js';
import { isObject, type InvocationRequest } from './constrained-invocation/contract.js';

export const BOT_AGENT_REVIEW_DEADLINE_MS = 90_000;
export const BOT_AGENT_REVIEW_TASK_LIMIT = 12_000;
const MAX_RESULT_CHARS = 16_000;
const SAFE_EFFORTS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);

export class BotAgentReviewError extends Error {
  constructor(readonly code: string) { super(code); }
}

export type BotAgentReviewPlan = {
  botAppId: string;
  profileId: string;
  role: string;
  model: string;
  effort?: InvocationRequest['reasoningEffort'];
  adapter: ModelOnlyAdapter;
  executable: string;
  authHome: string;
  localDsh?: { modulesDir: string; upstreamBaseUrl: string; nodeExecutable: string };
};

function privateDir(path: string): boolean {
  try {
    const stat = lstatSync(path);
    return stat.isDirectory() && (stat.mode & 0o077) === 0 && stat.uid === process.getuid?.();
  } catch { return false; }
}

export function resolveBotAgentReviewPlan(input: {
  botAppId: string;
  profile: AgentProfile;
  role: string;
  authRoot: string;
  dshLocal?: { modulesDir: string; upstreamBaseUrl: string };
}): BotAgentReviewPlan {
  const { botAppId, profile, role } = input;
  if (!/^cli_[A-Za-z0-9_-]{1,120}$/.test(botAppId) || !isAgentId(profile.id)) {
    throw new BotAgentReviewError('invalid_review_identity');
  }
  const exec = profile.exec;
  const selection = exec && lookupCliSelection(exec.cliId);
  if (selection?.cliId === 'dsh') {
    if (!input.dshLocal) throw new BotAgentReviewError(dshReviewCapability().code);
    const { modulesDir, upstreamBaseUrl } = input.dshLocal;
    if (!exec?.model || exec.configDir || exec.reasoningEffort || (profile.startup?.commands.length ?? 0) > 0
        || !isAbsolute(modulesDir)
        || !existsSync(join(modulesDir, '@deepseek-ai', 'dsh-sdk-minimal', 'package.json'))) {
      throw new BotAgentReviewError('dsh_local_profile_unsupported');
    }
    try { requireDshLocalBase(upstreamBaseUrl); }
    catch { throw new BotAgentReviewError('dsh_local_endpoint_required'); }
    const nodeExecutable = locateOnPath('node');
    if (!nodeExecutable || !isAbsolute(nodeExecutable)) throw new BotAgentReviewError('profile_cli_unavailable');
    return {
      botAppId, profileId: profile.id, role, model: exec.model, localDsh: { ...input.dshLocal, nodeExecutable },
      executable: '', authHome: '',
      adapter: {
        cli: 'dsh', authSubdir: '', nativeProtocol: 'restricted-loopback', modelPolicy: 'host-selected-loopback',
        acceptsIdentity: () => false,
        run: async () => { throw new BotAgentReviewError('dsh_local_gateway_required'); },
      },
    };
  }
  // Deliberately exclude wrappers, gateway aliases, inherited auth, and roles
  // requiring their own launch tools. Only raw native capabilities proven by
  // the existing constrained-invocation adapters are eligible.
  const adapter = selection && selection.cliId === exec?.cliId ? modelOnlyAdapter(selection.cliId) : undefined;
  const requestedEffort = exec?.reasoningEffort;
  if (!adapter || !exec?.model || exec.configDir
      || (requestedEffort && !SAFE_EFFORTS.has(requestedEffort))
      || (profile.startup?.commands.length ?? 0) > 0) {
    throw new BotAgentReviewError('profile_review_unsupported');
  }
  const command = rawCliExecutable(adapter.cli);
  const executable = command ? locateOnPath(command) : null;
  if (!executable || !isAbsolute(executable)) throw new BotAgentReviewError('profile_cli_unavailable');
  const { authRoot } = input;
  if (!isAbsolute(authRoot) || !privateDir(authRoot)) throw new BotAgentReviewError('private_review_auth_required');
  const realRoot = realpathSync(authRoot);
  const botDir = join(realRoot, botAppId);
  const profileDir = join(botDir, profile.id);
  const authHome = join(profileDir, adapter.authSubdir);
  if (![botDir, profileDir, authHome].every(privateDir)
      || realpathSync(authHome) !== resolve(authHome)) {
    throw new BotAgentReviewError('private_review_auth_required');
  }
  const authPath = join(authHome, adapter.cli === 'claude-code' ? '.credentials.json' : 'auth.json');
  try {
    const auth = lstatSync(authPath);
    if (!auth.isFile() || (auth.mode & 0o077) !== 0 || auth.uid !== process.getuid?.()) {
      throw new Error('insecure auth');
    }
  } catch { throw new BotAgentReviewError('native_auth_missing'); }
  return { botAppId, profileId: profile.id, role, model: exec.model, adapter, executable, authHome,
    ...(requestedEffort ? { effort: requestedEffort as InvocationRequest['reasoningEffort'] } : {}) };
}

export async function runBotAgentReview(plan: BotAgentReviewPlan, input: {
  id: string;
  task: string;
}, signal: AbortSignal): Promise<string> {
  if (!input.task.trim() || input.task.length > BOT_AGENT_REVIEW_TASK_LIMIT) {
    throw new BotAgentReviewError('invalid_review_task');
  }
  if (plan.localDsh) {
    const { runBotAgentDshLocalReview, BotAgentDshLocalError } = await import('./bot-agent-dsh-local-runtime.js');
    const gateway = await startBotAgentDshLocalGateway({
      upstreamBaseUrl: plan.localDsh.upstreamBaseUrl, model: plan.model, signal,
    });
    try {
      return (await runBotAgentDshLocalReview({
        modulesDir: plan.localDsh.modulesDir, nodeExecutable: plan.localDsh.nodeExecutable,
        brokerUrl: gateway.baseUrl, brokerToken: gateway.token,
        model: plan.model, role: plan.role, task: input.task, signal,
      })).slice(0, MAX_RESULT_CHARS);
    } catch (error) {
      if (error instanceof BotAgentDshLocalError) throw new BotAgentReviewError(error.code);
      throw error;
    } finally { await gateway.close(); }
  }
  const result = await plan.adapter.run({
    requestId: input.id,
    prompt: JSON.stringify({
      purpose: 'Independent review of supplied material only; do not claim to inspect files or run commands.',
      role: plan.role,
      task: input.task,
    }),
    model: plan.model,
    deadlineMs: BOT_AGENT_REVIEW_DEADLINE_MS,
    outputSchema: { type: 'object', properties: { review: { type: 'string' } },
      required: ['review'], additionalProperties: false },
    ...(plan.effort ? { reasoningEffort: plan.effort } : {}),
  }, {
    executable: plan.executable,
    authHome: plan.authHome,
    // Existing model-only adapters build a clean environment that carries no
    // Bot tokens, user identity, workspace bindings or current-turn proofs.
    ownerOpenId: undefined,
  }, signal);
  if (!isObject(result.output) || typeof result.output.review !== 'string' || !result.output.review.trim()) {
    throw new BotAgentReviewError('invalid_review_result');
  }
  return result.output.review.slice(0, MAX_RESULT_CHARS);
}
