import { lstat, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createBotAgentTaskJournal } from '../src/services/bot-agent-task-journal.js';

const parent = { botAppId: 'cli_main', sessionId: 'root-session', turnId: 'om_123' };
const request = { parent, requestId: 'request-1', profileId: 'ag_reviewer', task: 'Review the synthetic diff' };
const child = { sessionId: 'child-session', triggerId: 'trg_1' };

let dataDir: string;
beforeEach(async () => { dataDir = await mkdtemp(join(tmpdir(), 'bot-agent-task-test-')); });
afterEach(async () => { if (dataDir) await rm(dataDir, { recursive: true, force: true }); });

describe('Bot Agent task journal', () => {
  it('admits one exact logical request atomically across instances and persists it before claim', async () => {
    const one = createBotAgentTaskJournal(dataDir);
    const two = createBotAgentTaskJournal(dataDir);
    const results = await Promise.all([one.admit(request), two.admit(request)]);
    expect(results.filter(item => !item.reused)).toHaveLength(1);
    const id = results[0].record.id;
    expect(results[1].record.id).toBe(id);
    expect(await two.get(id)).toMatchObject({ parent, requestId: request.requestId, profileId: request.profileId, state: 'pending' });
    const path = join(dataDir, 'bot-agent-tasks', id + '.json');
    expect((await lstat(path)).mode & 0o777).toBe(0o600);
    expect(await readFile(path, 'utf8')).not.toContain(request.task);
    await expect(two.admit({ ...request, profileId: 'ag_other' })).rejects.toMatchObject({ code: 'request_conflict' });
    await expect(two.admit({ ...request, task: 'Different brief' })).rejects.toMatchObject({ code: 'request_conflict' });
  });

  it('isolates identical request IDs across bot, session, and turn', async () => {
    const journal = createBotAgentTaskJournal(dataDir);
    const parents = [parent, { ...parent, botAppId: 'cli_other' }, { ...parent, sessionId: 'other' }, { ...parent, turnId: 'om_456' }];
    const ids = new Set();
    for (const selected of parents) {
      ids.add((await journal.admit({ ...request, parent: selected })).record.id);
    }
    expect(ids.size).toBe(4);
    expect(await journal.list(parent)).toEqual([expect.objectContaining({ parent })]);
    expect(await journal.list()).toHaveLength(4);
  });

  it('allows precisely one claim; a restarted process never re-claims an uncertain execution', async () => {
    const one = createBotAgentTaskJournal(dataDir);
    const two = createBotAgentTaskJournal(dataDir);
    const { record: { id } } = await one.admit(request);
    const claims = await Promise.all([one.claim(id), two.claim(id)]);
    expect(claims.filter(Boolean)).toEqual([expect.objectContaining({ id, state: 'starting' })]);
    expect(await two.observe(id, { state: 'unknown' })).toMatchObject({ state: 'unknown' });
    const restarted = createBotAgentTaskJournal(dataDir);
    expect(await restarted.claim(id)).toBeNull();
    expect(await restarted.list(parent)).toEqual([expect.objectContaining({ id, state: 'unknown' })]);
  });

  it('keeps confirmed running evidence, persists exact child identity, and ignores late duplicate results', async () => {
    const journal = createBotAgentTaskJournal(dataDir);
    const { record: { id } } = await journal.admit(request);
    expect(await journal.observe(id, { state: 'completed', output: 'unclaimed' })).toMatchObject({ state: 'pending' });
    await journal.claim(id);
    await journal.observe(id, { state: 'running', child });
    expect(await journal.observe(id, { state: 'unknown' })).toMatchObject({ state: 'running', child });
    await expect(journal.observe(id, { state: 'completed', child: { ...child, triggerId: 'different' }, output: 'bad' }))
      .rejects.toMatchObject({ code: 'invalid_observation' });
    await journal.observe(id, { state: 'completed', child, output: 'first result' });
    const restarted = createBotAgentTaskJournal(dataDir);
    expect(await restarted.observe(id, { state: 'completed', child, output: 'late result' }))
      .toMatchObject({ state: 'completed', output: 'first result', child });
    expect(await restarted.observe(id, { state: 'running', child })).toMatchObject({ state: 'completed' });
  });

  it('cancels unclaimed jobs immediately and does not misreport in-flight cancellation', async () => {
    const journal = createBotAgentTaskJournal(dataDir);
    const pending = (await journal.admit(request)).record.id;
    const active = (await journal.admit({ ...request, requestId: 'request-2' })).record.id;
    expect(await journal.requestCancel(pending)).toMatchObject({ state: 'cancelled' });
    expect(await journal.claim(pending)).toBeNull();
    await journal.claim(active);
    expect(await journal.requestCancel(active)).toMatchObject({ state: 'cancel_requested' });
    expect(await journal.observe(active, { state: 'running', child })).toMatchObject({ state: 'cancel_requested', child });
    expect(await journal.observe(active, { state: 'completed', output: 'finished first', child }))
      .toMatchObject({ state: 'completed', output: 'finished first' });
    expect(await journal.observe(active, { state: 'cancelled', child })).toMatchObject({ state: 'completed' });
  });

  it('bounds concurrent claims across topics of one Bot without charging other Bots', async () => {
    const first = createBotAgentTaskJournal(dataDir, { maxActivePerBot: 1 });
    const second = createBotAgentTaskJournal(dataDir, { maxActivePerBot: 1 });
    const a = (await first.admit(request)).record.id;
    const b = (await second.admit({ ...request, parent: { ...parent, sessionId: 'another' } })).record.id;
    const c = (await second.admit({ ...request, parent: { ...parent, botAppId: 'cli_another' } })).record.id;
    const claims = await Promise.allSettled([first.claim(a), second.claim(b)]);
    const winner = claims.findIndex(item => item.status === 'fulfilled');
    const loser = claims[1 - winner];
    expect(winner).not.toBe(-1);
    expect(loser).toMatchObject({ status: 'rejected', reason: { code: 'capacity_reached' } });
    expect(await second.claim(c)).toMatchObject({ state: 'starting' });
    const ids = [a, b];
    await first.requestCancel(ids[winner]);
    await expect(second.claim(ids[1 - winner])).rejects.toMatchObject({ code: 'capacity_reached' });
    await first.observe(ids[winner], { state: 'cancelled' });
    expect(await second.claim(ids[1 - winner])).toMatchObject({ state: 'starting' });
  });

  it('rejects traversal and corrupt journal records without overwriting the evidence', async () => {
    const journal = createBotAgentTaskJournal(dataDir);
    await expect(journal.get('../config')).rejects.toMatchObject({ code: 'invalid_request' });
    const { record: { id } } = await journal.admit(request);
    const path = join(dataDir, 'bot-agent-tasks', id + '.json');
    await writeFile(path, 'truncated');
    await expect(journal.admit(request)).rejects.toMatchObject({ code: 'journal_corrupt' });
    expect(await readFile(path, 'utf8')).toBe('truncated');
    if (process.platform !== 'win32') {
      await rm(path);
      const outside = join(dataDir, 'outside.json');
      await writeFile(outside, '{}');
      await symlink(outside, path);
      await expect(journal.admit(request)).rejects.toMatchObject({ code: 'journal_corrupt' });
      expect(await readFile(outside, 'utf8')).toBe('{}');
    }
  });
});
