/** Opt-in real model, local literal loopback only, no keys or Feishu. */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createBotAgentTeamCoordinator } from '../src/services/bot-agent-team-coordinator.js';
import { requireDshLocalBase } from '../src/services/bot-agent-dsh-local-gateway.js';

const modulesDir = process.env.BOTMUX_TEST_DSH_NODE_MODULES;
const upstreamBaseUrl = process.env.BOTMUX_TEST_LOCAL_REVIEW_URL;
const model = process.env.BOTMUX_TEST_LOCAL_REVIEW_MODEL;

it.skipIf(!modulesDir || !upstreamBaseUrl || !model)('runs two distinct saved DSH roles on a real local model', async () => {
  requireDshLocalBase(upstreamBaseUrl!);
  const dir = mkdtempSync(join(tmpdir(), 'botmux-real-local-review-'));
  const profilesPath = join(dir, 'agents.json');
  const runner = createBotAgentTeamCoordinator({
    dataDir: dir, profilesPath: () => profilesPath, authRoot: () => undefined,
    dshLocal: () => ({ modulesDir: modulesDir!, upstreamBaseUrl: upstreamBaseUrl! }),
  });
  try {
    const cases = [
      { role: 'Independent reviewer', marker: 'REVIEW_LOCAL_OK' },
      { role: 'Test coverage verifier', marker: 'TEST_LOCAL_OK' },
    ];
    for (const [index, { role, marker }] of cases.entries()) {
      writeFileSync(profilesPath, JSON.stringify({
        version: 1,
        agents: [
          { id: 'ag_main', name: 'Pi', exec: { cliId: 'pi' } },
          { id: 'ag_child', name: 'DSH', exec: { cliId: 'dsh', model } },
        ],
        links: { cli_smoke: 'ag_main' },
        botTeams: { cli_smoke: { revision: index + 1, primaryRole: '', collaborators: [{ agentId: 'ag_child', role }] } },
      }), { mode: 0o600 });
      const parent = { botAppId: 'cli_smoke', sessionId: 's-local', turnId: 'turn-' + index, effectiveCliId: 'pi' };
      expect(await runner.handle(parent, { action: 'list' })).toMatchObject({
        collaborators: [{ id: 'ag_child', available: true, role }],
      });
      const res = await runner.handle(parent, {
        action: 'start', profileId: 'ag_child', requestId: 'same', task: `Reply with exactly ${marker}. No explanation.`,
      });
      const id = res.task!.id;
      await expect.poll(async () => (await runner.handle(parent, { action: 'status', id })).task,
        { timeout: 95_000 }).toMatchObject({ state: 'completed', output: expect.stringContaining(marker) });
    }
  } finally {
    await runner.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 210_000);
