import { defaultAgentProfilesPath, readAgentProfiles } from '../dashboard/agent-profiles-store.js';
import { lookupCliSelection } from '../setup/cli-selection.js';
import { createBotAgentTaskJournal, type BotAgentTaskParent, type BotAgentTaskRecord } from './bot-agent-task-journal.js';
import {
  BOT_AGENT_REVIEW_DEADLINE_MS, BOT_AGENT_REVIEW_TASK_LIMIT, BotAgentReviewError,
  resolveBotAgentReviewPlan, runBotAgentReview, type BotAgentReviewPlan,
} from './bot-agent-review-runtime.js';

type Dependencies = {
  dataDir: string;
  profilesPath?: () => string;
  authRoot: () => string | undefined;
  dshLocal?: () => { modulesDir: string; upstreamBaseUrl: string } | undefined;
  resolvePlan?: typeof resolveBotAgentReviewPlan;
  run?: typeof runBotAgentReview;
};
type Caller = BotAgentTaskParent & { effectiveCliId: string };
type Request = Record<string, unknown>;
type ActiveJob = { abort: AbortController; done: Promise<void> };

function sameParent(record: BotAgentTaskRecord, caller: Caller): boolean {
  return record.parent.botAppId === caller.botAppId
    && record.parent.sessionId === caller.sessionId && record.parent.turnId === caller.turnId;
}
function publicRecord(record: BotAgentTaskRecord) {
  return {
    id: record.id, profileId: record.profileId, state: record.state,
    ...(record.output === undefined ? {} : { output: record.output }),
    ...(record.error === undefined ? {} : { error: record.error }),
  };
}

/** Trust boundary: callers have already proved a live, managed owner turn
 * against the daemon. None of the parent identity fields come from tool JSON.
 */
export function createBotAgentTeamCoordinator(deps: Dependencies) {
  const journal = createBotAgentTaskJournal(deps.dataDir);
  const jobs = new Map<string, ActiveJob>();

  function launch(id: string, task: string, plan: BotAgentReviewPlan, stillCurrent: () => boolean) {
    const abort = new AbortController();
    const timeout = AbortSignal.timeout(BOT_AGENT_REVIEW_DEADLINE_MS);
    const signal = AbortSignal.any([abort.signal, timeout]);
    const done = Promise.resolve().then(async () => {
      try {
        const observed = await journal.get(id);
        if (!observed) return;
        if (observed.state === 'cancel_requested' || abort.signal.aborted) {
          await journal.observe(id, { state: 'cancelled' });
          return;
        }
        if (!stillCurrent()) {
          await journal.observe(id, { state: 'failed', error: 'review_turn_changed' });
          return;
        }
        // Starting is not provider acceptance. The model-only protocol has a
        // bounded lifetime; completion is authoritative only when it exits.
        const output = await (deps.run ?? runBotAgentReview)(plan, { id, task }, signal);
        await journal.observe(id, { state: 'completed', output });
      } catch (error) {
        if (error instanceof BotAgentReviewError && error.code === 'dsh_stop_unconfirmed') {
          await journal.observe(id, { state: 'unknown' });
          return;
        }
        const nativeReason = error instanceof Error && ['native_auth_missing', 'native_model_not_found',
          'managed_requirements_unsupported', 'native_tool_isolation_unproven',
          'dsh_local_protocol_failed', 'dsh_local_launch_failed'].includes(error.message)
          ? error.message : 'native_review_failed';
        await journal.observe(id, abort.signal.aborted
          ? { state: 'cancelled' }
          : { state: 'failed', error: timeout.aborted ? 'review_deadline' : nativeReason });
      }
    }).catch(() => {
      // Storage failure leaves a recoverable unknown record, not a duplicate.
    }).finally(() => jobs.delete(id));
    jobs.set(id, { abort, done });
  }

  async function handle(caller: Caller, body: Request, stillCurrent: () => boolean = () => true) {
    if (!stillCurrent()) throw new BotAgentReviewError('review_turn_changed');
    const action = body.action;
    const parent: BotAgentTaskParent = { botAppId: caller.botAppId, sessionId: caller.sessionId, turnId: caller.turnId };
    if (action === 'status' || action === 'cancel') {
      if (typeof body.id !== 'string') throw new BotAgentReviewError('invalid_review_request');
      const record = await journal.get(body.id);
      if (!stillCurrent()) throw new BotAgentReviewError('review_turn_changed');
      if (!record || !sameParent(record, caller)) throw new BotAgentReviewError('review_not_found');
      if (action === 'status') {
        const current = publicRecord(record);
        // A daemon replacement cannot prove whether an earlier worker reached
        // the provider. Never re-run a claimed task automatically.
        return { task: !jobs.has(record.id) && ['starting', 'running'].includes(current.state)
          ? { ...current, state: 'unknown' as const } : current };
      }
      const updated = await journal.requestCancel(record.id);
      if (updated?.state === 'cancel_requested') jobs.get(record.id)?.abort.abort();
      return { task: updated ? publicRecord(updated) : publicRecord(record) };
    }
    if (action !== 'list' && action !== 'start') throw new BotAgentReviewError('invalid_review_request');
    const authRoot = deps.authRoot();
    const dshLocal = deps.dshLocal?.();
    if (!authRoot && !dshLocal) throw new BotAgentReviewError('review_feature_disabled');
    const config = await readAgentProfiles((deps.profilesPath ?? defaultAgentProfilesPath)());
    if (!stillCurrent()) throw new BotAgentReviewError('review_turn_changed');
    const primaryId = Object.hasOwn(config.links, caller.botAppId) ? config.links[caller.botAppId] : undefined;
    const roster = config.botTeams && Object.hasOwn(config.botTeams, caller.botAppId)
      ? config.botTeams[caller.botAppId] : undefined;
    const primary = config.agents.find(profile => profile.id === primaryId);
    if (!primary || !roster) throw new BotAgentReviewError('review_team_unconfigured');
    if (primary.exec && lookupCliSelection(primary.exec.cliId)?.cliId !== caller.effectiveCliId) {
      throw new BotAgentReviewError('review_primary_not_active');
    }
    function resolveMember(id: string) {
      const member = roster!.collaborators.find(entry => entry.agentId === id);
      const profile = member && config.agents.find(entry => entry.id === id);
      if (!member || !profile || id === primaryId) throw new BotAgentReviewError('review_not_found');
      return { profile, role: member.role };
    }
    if (action === 'list') {
      return { collaborators: roster.collaborators.map(member => {
        const { profile, role } = resolveMember(member.agentId);
        try {
          (deps.resolvePlan ?? resolveBotAgentReviewPlan)({ botAppId: caller.botAppId, profile, role, authRoot: authRoot ?? '', dshLocal });
          return { id: profile.id, name: profile.name, role, available: true };
        } catch (error) {
          return { id: profile.id, name: profile.name, role, available: false,
            reason: error instanceof BotAgentReviewError ? error.code : 'review_preflight_failed' };
        }
      }) };
    }
    if (typeof body.profileId !== 'string' || typeof body.requestId !== 'string'
        || typeof body.task !== 'string' || !body.task.trim() || body.task.length > BOT_AGENT_REVIEW_TASK_LIMIT) {
      throw new BotAgentReviewError('invalid_review_request');
    }
    const { profile, role } = resolveMember(body.profileId);
    const plan = (deps.resolvePlan ?? resolveBotAgentReviewPlan)({ botAppId: caller.botAppId, profile, role, authRoot: authRoot ?? '', dshLocal });
    const { record } = await journal.admit({ parent, requestId: body.requestId, profileId: profile.id, task: body.task });
    const claimed = await journal.claim(record.id);
    if (claimed) {
      if (!stillCurrent()) {
        await journal.observe(record.id, { state: 'failed', error: 'review_turn_changed' });
        throw new BotAgentReviewError('review_turn_changed');
      }
      launch(record.id, body.task, plan, stillCurrent);
    }
    const current = claimed ?? await journal.get(record.id) ?? record;
    return { task: publicRecord(current) };
  }

  return { handle, close: async () => {
    for (const job of jobs.values()) job.abort.abort();
    await Promise.allSettled([...jobs.values()].map(job => job.done));
  } };
}
