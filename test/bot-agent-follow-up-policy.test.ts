import { describe, expect, it } from 'vitest';
import { decideBotAgentFollowUp, readBotAgentFollowUpMode } from '../src/core/bot-agent-follow-up-policy.js';
import { pendingInputAllowsTypeAhead, shouldStopPendingBatch } from '../src/utils/pending-input-queue.js';
import type { AgentProfilesDoc } from '../src/dashboard/agent-profiles-model.js';

const runtimes = [
  { cliId: 'codex-app' },
  { cliId: 'codex', cliVersion: '0.172.0', backendType: 'tmux' },
  { cliId: 'antigravity', cliVersion: '1.5.16', backendType: 'pty', disableCliBypass: false },
  { cliId: 'traex', cliVersion: '0.214.1', backendType: 'tmux' },
  { cliId: 'pi', cliVersion: '1.6.1', backendType: 'pty' },
] as const;
const allowed = { inboundSteerable: true, sameHumanPrincipal: true };

describe('configured main Agent follow-up', () => {
  it.each(runtimes)('queue keeps $cliId input out of busy and batched writes', runtime => {
    const policy = decideBotAgentFollowUp({ ...allowed, mode: 'queue', runtime });
    expect(policy).toEqual({ codexAppSteerable: false, queueAfterActiveTurn: true });
    const envelope = { content: 'follow up', ...(policy.queueAfterActiveTurn ? { queueAfterActiveTurn: true as const } : {}) };
    expect(pendingInputAllowsTypeAhead(true, false, envelope)).toBe(false);
    expect(shouldStopPendingBatch({ content: 'first' }, envelope, true)).toBe(true);
    expect(shouldStopPendingBatch(envelope, { content: 'later steer' }, true)).toBe(true);
  });

  it.each(runtimes)('steer picks the available $cliId transport without issuing another native turn', runtime => {
    const policy = decideBotAgentFollowUp({ ...allowed, mode: 'steer', runtime });
    expect(policy).toEqual({ codexAppSteerable: runtime.cliId === 'codex-app' });
  });

  it.each([
    { ...runtimes[1], rpcInput: true },
    { ...runtimes[1], cliVersion: 'unknown' },
    { ...runtimes[2], agyTransport: 'acp' },
    { ...runtimes[2], disableCliBypass: true },
    { ...runtimes[2], cliVersion: '1.5.7' },
    { ...runtimes[3], rpcInput: true },
    { ...runtimes[3], cliVersion: '0.213.1' },
    { ...runtimes[3], backendType: 'remote-runner' },
    { cliId: 'dsh', backendType: 'pty' },
  ])('queues unsupported or restricted runtime %#', runtime => {
    expect(decideBotAgentFollowUp({ ...allowed, mode: 'steer', runtime }))
      .toEqual({ codexAppSteerable: false, queueAfterActiveTurn: true });
  });

  it('does not grant a new permission, override forced serial, or mutate defaults', () => {
    for (const runtime of runtimes) {
      expect(decideBotAgentFollowUp({ ...allowed, mode: undefined, runtime })).toEqual({ codexAppSteerable: true });
      expect(decideBotAgentFollowUp({ ...allowed, mode: 'steer', inboundSteerable: false, runtime }).queueAfterActiveTurn).toBe(true);
      expect(decideBotAgentFollowUp({ ...allowed, mode: 'steer', forceSerial: true, runtime }).queueAfterActiveTurn).toBe(true);
      if (runtime.cliId !== 'codex-app') {
        expect(decideBotAgentFollowUp({ ...allowed, mode: 'steer', sameHumanPrincipal: false, runtime }).queueAfterActiveTurn).toBe(true);
      }
    }
  });

  it('scope is one linked Bot, and unreadable config does not start steering', async () => {
    const doc: AgentProfilesDoc = {
      version: 1, agents: [], links: { bot1: 'ag_main', bot2: 'ag_main' },
      botTeams: { bot1: { revision: 1, primaryRole: '', collaborators: [], followUpMode: 'steer' } },
    };
    await expect(readBotAgentFollowUpMode('bot1', async () => doc)).resolves.toBe('steer');
    await expect(readBotAgentFollowUpMode('bot2', async () => doc)).resolves.toBeUndefined();
    await expect(readBotAgentFollowUpMode('bot1', async () => { throw new Error('test read failed'); })).resolves.toBe('queue');
  });
});
