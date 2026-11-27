import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicWriteFile } from '../utils/atomic-write.js';
import { withFileLock } from '../utils/file-lock.js';

export interface BotAgentTaskParent {
  botAppId: string;
  sessionId: string;
  turnId: string;
}

export interface BotAgentTaskRequest {
  parent: BotAgentTaskParent;
  requestId: string;
  profileId: string;
  task: string;
}

export type BotAgentTaskState = 'pending' | 'starting' | 'running' | 'unknown'
  | 'cancel_requested' | 'completed' | 'failed' | 'cancelled';

export interface BotAgentTaskChild {
  sessionId: string;
  triggerId: string;
}

export type BotAgentTaskObservation = (
  | { state: 'running' | 'unknown' | 'cancel_requested' | 'cancelled' }
  | { state: 'completed'; output: string }
  | { state: 'failed'; error?: string }
) & { child?: BotAgentTaskChild };

export interface BotAgentTaskRecord extends Omit<BotAgentTaskRequest, 'task'> {
  taskHash: string;
  schemaVersion: 1;
  id: string;
  state: BotAgentTaskState;
  createdAt: number;
  updatedAt: number;
  child?: BotAgentTaskChild;
  output?: string;
  error?: string;
}

const TASK_ID_RE = /^bat_[a-f0-9]{64}$/;
const HASH_RE = /^[a-f0-9]{64}$/;
const MAX_ACTIVE_DEFAULT = 2;
const MAX_TASK_CHARS = 12_000;
const MAX_OUTPUT_CHARS = 24_000;
const MAX_ERROR_CHARS = 1024;
const MAX_FILE_BYTES = 512 * 1024;
const MAX_RECORDS_PER_BOT = 512;
const MAX_RECORDS_PER_TURN = 16;
const STATES = new Set<BotAgentTaskState>([
  'pending', 'starting', 'running', 'unknown', 'cancel_requested', 'completed', 'failed', 'cancelled',
]);

export class BotAgentTaskJournalError extends Error {
  constructor(readonly code: 'invalid_request' | 'request_conflict' | 'invalid_observation' | 'journal_corrupt' | 'capacity_reached' | 'journal_capacity_reached') {
    super(code);
    this.name = 'BotAgentTaskJournalError';
  }
}

function validPart(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(value);
}

function validParent(parent: BotAgentTaskParent): boolean {
  return !!parent && [parent.botAppId, parent.sessionId, parent.turnId].every(validPart);
}

function validChild(child: BotAgentTaskChild): boolean {
  return !!child && validPart(child.sessionId) && validPart(child.triggerId);
}

function validIdentity(input: Omit<BotAgentTaskRequest, 'task'>): boolean {
  return !!input && validParent(input.parent) && validPart(input.requestId) && validPart(input.profileId);
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function sameParent(a: BotAgentTaskParent, b: BotAgentTaskParent): boolean {
  return a.botAppId === b.botAppId && a.sessionId === b.sessionId && a.turnId === b.turnId;
}

function taskId({ parent, requestId }: Pick<BotAgentTaskRequest, 'parent' | 'requestId'>): string {
  return 'bat_' + digest(JSON.stringify([parent.botAppId, parent.sessionId, parent.turnId, requestId]));
}

function terminal(state: BotAgentTaskState): boolean {
  return state === 'completed' || state === 'failed' || state === 'cancelled';
}

/**
 * Durable, single-host journal for authorized Bot Agent dispatch. It never
 * executes work: the host must authorize the parent and bind child receipts
 * before calling it. A restart may reconcile starting/unknown records by ID
 * but must not re-claim them; an uncertain launch can have side effects.
 */
export function createBotAgentTaskJournal(dataDir: string, options: { maxActivePerBot?: number } = {}) {
  const maxActive = options.maxActivePerBot ?? MAX_ACTIVE_DEFAULT;
  if (!Number.isSafeInteger(maxActive) || maxActive < 1) throw new BotAgentTaskJournalError('invalid_request');
  const dir = join(dataDir, 'bot-agent-tasks');

  function botLock(botAppId: string) { return join(dir, 'claims-' + digest(botAppId)); }

  function pathFor(id: string): string {
    if (!TASK_ID_RE.test(id)) throw new BotAgentTaskJournalError('invalid_request');
    return join(dir, id + '.json');
  }

  async function get(id: string): Promise<BotAgentTaskRecord | null> {
    const path = pathFor(id);
    try {
      const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size > MAX_FILE_BYTES) throw new BotAgentTaskJournalError('journal_corrupt');
        const record = JSON.parse(await handle.readFile('utf8')) as BotAgentTaskRecord;
        if (!validIdentity(record) || typeof record.taskHash !== 'string' || !HASH_RE.test(record.taskHash)
          || Object.hasOwn(record, 'task') || record.schemaVersion !== 1 || record.id !== id || taskId(record) !== id
          || !STATES.has(record.state)
          || !Number.isSafeInteger(record.createdAt) || !Number.isSafeInteger(record.updatedAt)
          || (record.child !== undefined && (record.state === 'pending' || !validChild(record.child)))
          || (record.state === 'completed' && (typeof record.output !== 'string' || record.output.length > MAX_OUTPUT_CHARS))
          || (record.state !== 'completed' && record.output !== undefined)
          || (record.error !== undefined && (record.state !== 'failed'
            || typeof record.error !== 'string' || record.error.length > MAX_ERROR_CHARS))) {
          throw new BotAgentTaskJournalError('journal_corrupt');
        }
        return record;
      } finally {
        await handle.close();
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === 'ELOOP') {
        throw new BotAgentTaskJournalError('journal_corrupt');
      }
      throw error;
    }
  }

  async function put(record: BotAgentTaskRecord) {
    await atomicWriteFile(pathFor(record.id), JSON.stringify(record) + '\n', {
      mode: 0o600, durable: true, followTargetSymlink: false,
    });
    return record;
  }

  async function admit(input: BotAgentTaskRequest): Promise<{ record: BotAgentTaskRecord; reused: boolean }> {
    if (!validIdentity(input) || typeof input.task !== 'string' || !input.task.trim()
      || input.task.length > MAX_TASK_CHARS) throw new BotAgentTaskJournalError('invalid_request');
    const request = {
      parent: { botAppId: input.parent.botAppId, sessionId: input.parent.sessionId, turnId: input.parent.turnId },
      requestId: input.requestId,
      profileId: input.profileId,
      taskHash: digest(input.task),
    };
    const id = taskId(request);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    return withFileLock(botLock(request.parent.botAppId), () => withFileLock(pathFor(id), async () => {
      const previous = await get(id);
      if (previous) {
        if (previous.profileId !== request.profileId || previous.taskHash !== request.taskHash) {
          throw new BotAgentTaskJournalError('request_conflict');
        }
        return { record: previous, reused: true };
      }
      const existing = await scan(record => record.parent.botAppId === request.parent.botAppId);
      if (existing.length >= MAX_RECORDS_PER_BOT
          || existing.filter(record => sameParent(record.parent, request.parent)).length >= MAX_RECORDS_PER_TURN) {
        throw new BotAgentTaskJournalError('journal_capacity_reached');
      }
      const now = Date.now();
      return { record: await put({ ...request, id, schemaVersion: 1, state: 'pending', createdAt: now, updatedAt: now }), reused: false };
    }));
  }

  async function change(
    id: string,
    update: (record: BotAgentTaskRecord) => BotAgentTaskRecord | null,
  ): Promise<BotAgentTaskRecord | null> {
    const path = pathFor(id);
    try {
      return await withFileLock(path, async () => {
        const current = await get(id);
        if (!current) return null;
        const next = update(current);
        if (!next || next === current) return next;
        return put({ ...next, updatedAt: Math.max(Date.now(), current.updatedAt) });
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  async function claim(id: string) {
    const found = await get(id);
    if (!found || found.state !== 'pending') return null;
    // Serialize starts across all topics and service processes for this Bot.
    // Mutations that only settle or cancel take the record lock, never this
    // Bot lock, so the lock order cannot cycle.
    return withFileLock(botLock(found.parent.botAppId), async () => {
      const current = await get(id);
      if (!current || current.state !== 'pending') return null;
      const active = (await scan(record => record.parent.botAppId === current.parent.botAppId))
        .filter(record => record.state !== 'pending' && !terminal(record.state)).length;
      if (active >= maxActive) {
        // A cancellation concurrent with the count takes precedence.
        if ((await get(id))?.state !== 'pending') return null;
        throw new BotAgentTaskJournalError('capacity_reached');
      }
      return change(id, record => record.state === 'pending' ? { ...record, state: 'starting' } : null);
    });
  }

  function requestCancel(id: string) {
    return change(id, record => {
      if (terminal(record.state) || record.state === 'cancel_requested') return record;
      return { ...record, state: record.state === 'pending' ? 'cancelled' : 'cancel_requested' };
    });
  }

  function observe(id: string, observation: BotAgentTaskObservation) {
    if (!observation || !STATES.has(observation.state)
      || !['running', 'unknown', 'cancel_requested', 'completed', 'failed', 'cancelled'].includes(observation.state)
      || (observation.child !== undefined && !validChild(observation.child))
      || (observation.state === 'completed' && typeof observation.output !== 'string')
      || (observation.state === 'failed' && observation.error !== undefined && typeof observation.error !== 'string')) {
      throw new BotAgentTaskJournalError('invalid_observation');
    }
    const child = observation.child && { sessionId: observation.child.sessionId, triggerId: observation.child.triggerId };
    const state = observation.state;
    const output = state === 'completed' && observation.state === 'completed'
      ? observation.output.slice(0, MAX_OUTPUT_CHARS) : undefined;
    const error = state === 'failed' && observation.state === 'failed'
      ? observation.error?.slice(0, MAX_ERROR_CHARS) : undefined;
    return change(id, record => {
      if (record.child && child && (record.child.sessionId !== child.sessionId || record.child.triggerId !== child.triggerId)) {
        throw new BotAgentTaskJournalError('invalid_observation');
      }
      if (terminal(record.state) || record.state === 'pending') return record;
      const bindChild = !record.child && !!child;
      // Nonterminal responses may arrive after cancellation or after a newer
      // start acknowledgement. Preserve the stronger evidence in either case.
      const nextState = (record.state === 'cancel_requested' && !terminal(state))
        || (record.state === 'running' && state === 'unknown')
        ? record.state : state;
      if (!bindChild && nextState === record.state) return record;
      return {
        ...record,
        ...(bindChild && { child }),
        state: nextState,
        ...(output !== undefined && { output }),
        ...(error !== undefined && { error }),
      };
    });
  }

  async function scan(predicate: (record: BotAgentTaskRecord) => boolean): Promise<BotAgentTaskRecord[]> {
    let files: string[];
    try { files = await readdir(dir); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    const records: BotAgentTaskRecord[] = [];
    for (const name of files) {
      if (!name.endsWith('.json')) continue;
      const id = name.slice(0, -5);
      if (!TASK_ID_RE.test(id)) continue;
      const record = await get(id);
      if (record && predicate(record)) records.push(record);
    }
    return records;
  }

  async function list(parent?: BotAgentTaskParent): Promise<BotAgentTaskRecord[]> {
    if (parent && !validParent(parent)) throw new BotAgentTaskJournalError('invalid_request');
    return (await scan(record => !parent || sameParent(parent, record.parent)))
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  }

  return { admit, claim, get, list, observe, requestCancel };
}
