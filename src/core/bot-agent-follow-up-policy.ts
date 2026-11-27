import { defaultAgentProfilesPath, readAgentProfiles } from '../dashboard/agent-profiles-store.js';
import type { AgentProfilesDoc, BotAgentFollowUpMode } from '../dashboard/agent-profiles-model.js';
import { logger } from '../utils/logger.js';
import { supportsAntigravityStatusline } from '../adapters/cli/antigravity.js';
import { compareTraexVersions, parseTraexVersion, TRAEX_PROGRAM_STATUS_MIN_VERSION } from '../adapters/cli/traex-version.js';
import { isCodexAppCliId } from '../adapters/cli/types.js';

export async function readBotAgentFollowUpMode(
  appId: string,
  read: () => Promise<AgentProfilesDoc> = () => readAgentProfiles(defaultAgentProfilesPath()),
): Promise<BotAgentFollowUpMode | undefined> {
  try {
    const doc = await read();
    if (!Object.hasOwn(doc.links, appId) || !doc.botTeams || !Object.hasOwn(doc.botTeams, appId)) return undefined;
    return doc.botTeams[appId]?.followUpMode;
  } catch {
    // When we cannot read a previously configured queue policy, do not inject.
    logger.warn('[agent-follow-up] Cannot read agent profiles; falling back to serial delivery');
    return 'queue';
  }
}

type FollowUpRuntime = {
  cliId: string;
  cliVersion?: string;
  backendType?: string;
  rpcInput?: boolean;
  agyTransport?: string;
  disableCliBypass?: boolean;
};

/**
 * Which runtimes may use their existing in-flight input transport? App Server
 * has a canonical turn acknowledgement; terminal adapters only have native
 * type-ahead and may themselves defer until a step/turn boundary. No adapter
 * is forced to write into a blocked pane and no permission is changed.
 */
export function followUpTransport(runtime: FollowUpRuntime): 'app' | 'terminal' | undefined {
  if (isCodexAppCliId(runtime.cliId)) return 'app';
  if (!runtime.backendType || !['pty', 'tmux', 'herdr', 'zellij', 'zmx', 'hc'].includes(runtime.backendType)) return undefined;
  if (runtime.rpcInput && (runtime.cliId === 'codex' || runtime.cliId === 'traex')) return undefined;
  const version = parseTraexVersion(runtime.cliVersion ?? '');
  switch (runtime.cliId) {
    case 'codex':
      return version && compareTraexVersions(version, '0.134.0') >= 0 ? 'terminal' : undefined;
    case 'antigravity':
      return runtime.agyTransport !== 'acp' && runtime.disableCliBypass === false
        && supportsAntigravityStatusline(runtime.cliVersion) ? 'terminal' : undefined;
    case 'traex':
      // TraeX's viewport and program-status fences remain authoritative. A
      // queued native input is not a same-canonical-turn ACK.
      return version && compareTraexVersions(version, TRAEX_PROGRAM_STATUS_MIN_VERSION) >= 0 ? 'terminal' : undefined;
    case 'pi':
      return version && compareTraexVersions(version, '0.80.6') >= 0 ? 'terminal' : undefined;
    default:
      return undefined;
  }
}

/** For managed Feishu input only; never widens the existing Codex App gate. */
export function decideBotAgentFollowUp(input: {
  mode: BotAgentFollowUpMode | undefined;
  inboundSteerable: boolean;
  sameHumanPrincipal: boolean;
  forceSerial?: boolean;
  runtime: FollowUpRuntime;
}): { codexAppSteerable: boolean; queueAfterActiveTurn?: true } {
  const { mode, inboundSteerable } = input;
  if (mode === undefined) return { codexAppSteerable: inboundSteerable };
  const transport = followUpTransport(input.runtime);
  if (mode === 'queue' || input.forceSerial || !inboundSteerable
      || !transport || (transport === 'terminal' && !input.sameHumanPrincipal)) {
    return { codexAppSteerable: false, queueAfterActiveTurn: true };
  }
  return { codexAppSteerable: transport === 'app' };
}
