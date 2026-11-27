import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createBotAgentTeamCoordinator } from '../src/services/bot-agent-team-coordinator.js';
import { createBotAgentTaskJournal } from '../src/services/bot-agent-task-journal.js';
import type { BotAgentReviewPlan } from '../src/services/bot-agent-review-runtime.js';

const parent = { botAppId: 'cli_mock', sessionId: 's1', turnId: 'turn-1', effectiveCliId: 'codex' };
const profileId = 'ag_dsh_mock';
let dir: string;
let profiles: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bot-agent-coordinator-'));
  profiles = join(dir, 'agents.json');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
function config(role: string) {
  writeFileSync(profiles, JSON.stringify({
    version: 1,
    agents: [
      { id: 'ag_codex_main', name: 'Codex fixture', exec: { cliId: 'codex' } },
      { id: profileId, name: 'DSH fixture', exec: { cliId: 'dsh' } },
    ],
    links: { cli_mock: 'ag_codex_main' },
    botTeams: { cli_mock: { revision: 1, primaryRole: '', collaborators: [{ agentId: profileId, role }] } },
  }));
}
function setup() {
  // Only the execution adapter is simulated; production refuses unattested DSH.
  const run = vi.fn(async (plan: BotAgentReviewPlan) => 'DSH simulated: ' + plan.role);
  const core = createBotAgentTeamCoordinator({
    dataDir: dir,
    profilesPath: () => profiles,
    authRoot: () => '/fixture',
    resolvePlan: ({ role }) => ({ role }) as BotAgentReviewPlan,
    run,
  });
  return { core, run };
}

it('passes the currently saved DSH role to each independent task, and never moves old results into the new turn', async () => {
  const { core, run } = setup();
  config('独立审查员');
  const first = await core.handle(parent, { action: 'start', profileId, requestId: '1', task: '合成材料' });
  const firstId = first.task!.id;
  await expect.poll(async () => (await core.handle(parent, { action: 'status', id: firstId })).task?.output)
    .toBe('DSH simulated: 独立审查员');
  config('用例验证员');
  const next = { ...parent, turnId: 'turn-2' };
  const second = await core.handle(next, { action: 'start', profileId, requestId: '1', task: '合成材料' });
  const secondId = second.task!.id;
  await expect.poll(async () => (await core.handle(next, { action: 'status', id: secondId })).task?.output)
    .toBe('DSH simulated: 用例验证员');
  await expect(core.handle(next, { action: 'status', id: firstId })).rejects.toMatchObject({ code: 'review_not_found' });
  expect(run).toHaveBeenCalledTimes(2);
  await core.close();
});

it('does not launch if origin goes stale between claiming and executing the adapter', async () => {
  config('审查员');
  const { core, run } = setup();
  let checks = 0;
  const start = await core.handle(parent, { action: 'start', profileId, requestId: '1', task: '样例' }, () => ++checks <= 3);
  const id = start.task!.id;
  await expect.poll(async () => (await core.handle(parent, { action: 'status', id })).task).toMatchObject({
    state: 'failed', error: 'review_turn_changed',
  });
  expect(run).not.toHaveBeenCalled();
  await core.close();
});

it('leaves an already claimed record as unknown across coordinator replacement without respawning', async () => {
  config('审查员');
  const journal = createBotAgentTaskJournal(dir);
  const { record } = await journal.admit({ parent, profileId, requestId: 'old', task: '样例' });
  await journal.claim(record.id);
  const { core, run } = setup();
  expect(await core.handle(parent, { action: 'status', id: record.id })).toMatchObject({ task: { state: 'unknown' } });
  await core.handle(parent, { action: 'start', profileId, requestId: 'old', task: '样例' });
  expect(run).not.toHaveBeenCalled();
  await core.close();
});
