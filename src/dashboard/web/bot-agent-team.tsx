import type React from 'react';
import { useEffect, useId, useRef, useState } from 'react';
import { BOT_TEAM_MAX_COLLABORATORS, BOT_TEAM_ROLE_MAX, type BotAgentTeam as Team } from '../agent-profiles-model.js';
import { controlCsrfHeaders } from './control-csrf.js';
import { DashboardRequestError, requestJson } from './dashboard-api.js';
import { useT } from './react-hooks.js';

type Profile = { id: string; name: string };
type Bot = { appId: string; name: string };
type TeamResponse = { ok: true; primaryAgentId: string | null; team: Team };
type Notice = 'loadFailed' | 'saveFailed' | 'conflict' | 'saved' | 'roles' | null;

function validateResponse(value: TeamResponse): TeamResponse {
  if (value?.ok !== true || !value.team || !Array.isArray(value.team.collaborators)
      || !Number.isSafeInteger(value.team.revision) || typeof value.team.primaryRole !== 'string'
      || (value.primaryAgentId !== null && typeof value.primaryAgentId !== 'string')) {
    throw new Error('invalid_bot_team_response');
  }
  return value;
}

function TeamEditor(props: {
  bot: Bot; profiles: readonly Profile[]; canEdit: boolean;
  onOpenLink(appId: string, agentId: string | null, collaboratorIds: readonly string[]): void;
  onDirty(dirty: boolean): void;
}): React.JSX.Element {
  const tr = useT();
  const baseId = useId();
  const [loaded, setLoaded] = useState<TeamResponse | null>(null);
  const [draft, setDraft] = useState<Team | null>(null);
  const [refreshCount, setRefreshCount] = useState(0);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);
  const saving = useRef(false);
  const url = `/api/agents/bot-teams/${encodeURIComponent(props.bot.appId)}`;
  const dirty = !!draft && !!loaded && JSON.stringify(draft) !== JSON.stringify(loaded.team);

  useEffect(() => { props.onDirty(dirty); }, [props.onDirty, dirty]);
  useEffect(() => {
    const controller = new AbortController();
    void requestJson<TeamResponse>(url, { signal: controller.signal }).then(validateResponse).then(data => {
      if (controller.signal.aborted) return;
      setLoaded(data);
      setDraft(data.team);
    }).catch(() => {
      if (!controller.signal.aborted) setNotice('loadFailed');
    });
    return () => controller.abort();
  }, [url, refreshCount]);

  const refresh = () => {
    setNotice(null);
    setLoaded(null);
    setDraft(null);
    setRefreshCount(count => count + 1);
  };
  const edit = (value: Team) => {
    if (notice !== 'conflict') setNotice(null);
    setDraft(value);
  };
  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!props.canEdit || !loaded?.primaryAgentId || !draft || !dirty || saving.current || notice === 'conflict') return;
    const submitted = {
      ...draft,
      primaryAgentId: loaded.primaryAgentId,
      primaryRole: draft.primaryRole.trim(),
      collaborators: draft.collaborators.map(member => ({ ...member, role: member.role.trim() })),
    };
    if (submitted.collaborators.some(member => !member.role)) {
      setNotice('roles');
      return;
    }
    saving.current = true;
    setBusy(true);
    setNotice(null);
    try {
      const data = validateResponse(await requestJson<TeamResponse>(url, {
        method: 'PUT',
        headers: controlCsrfHeaders(),
        body: JSON.stringify(submitted),
      }));
      setLoaded(data);
      setDraft(data.team);
      setNotice('saved');
    } catch (error) {
      setNotice(error instanceof DashboardRequestError && error.status === 409 ? 'conflict' : 'saveFailed');
    } finally {
      saving.current = false;
      setBusy(false);
    }
  };

  if (!loaded || !draft) return notice === 'loadFailed' ? (
    <><p role="alert">{tr('botAgentTeam.loadFailed')}</p><button type="button" onClick={refresh}>{tr('botAgentTeam.retry')}</button></>
  ) : <p role="status">{tr('botAgentTeam.loading')}</p>;

  const primary = props.profiles.find(profile => profile.id === loaded.primaryAgentId);
  const selected = new Set(draft.collaborators.map(member => member.agentId));
  const available = props.profiles.filter(profile => profile.id !== loaded.primaryAgentId);
  const next = available.find(profile => !selected.has(profile.id));

  return (
    <form aria-label={tr('botAgentTeam.title')} className="bot-agent-team-form" onSubmit={save}>
      <fieldset>
        <legend>{tr('botAgentTeam.primary')}</legend>
        <div className="bot-agent-team-primary">
          <strong>{primary?.name ?? loaded.primaryAgentId ?? tr('botAgentTeam.unbound')}</strong>
          {props.canEdit && (
            <button type="button" disabled={busy || dirty || props.profiles.length === 0}
              onClick={() => props.onOpenLink(props.bot.appId, loaded.primaryAgentId, [...selected])}>
              {tr(loaded.primaryAgentId ? 'botAgentTeam.changePrimary' : 'botAgentTeam.bindPrimary')}
            </button>
          )}
        </div>
        {loaded.primaryAgentId && (
          <>
            <label htmlFor={`${baseId}-primary-role`}>{tr('botAgentTeam.primaryRole')}</label>
            <textarea id={`${baseId}-primary-role`} name="primaryRole" rows={2} maxLength={BOT_TEAM_ROLE_MAX} disabled={busy || !props.canEdit}
              value={draft.primaryRole} onChange={event => edit({ ...draft, primaryRole: event.currentTarget.value })} />
            <label htmlFor={`${baseId}-follow-up`}>{tr('botAgentTeam.followUpMode')}</label>
            <select id={`${baseId}-follow-up`} name="followUpMode" disabled={busy || !props.canEdit}
              aria-describedby={`${baseId}-follow-up-help`} value={draft.followUpMode ?? ''}
              onChange={event => {
                const mode = event.currentTarget.value;
                edit({ ...draft, followUpMode: mode === 'queue' || mode === 'steer' ? mode : undefined });
              }}>
              <option value="">{tr('botAgentTeam.followUpDefault')}</option>
              <option value="queue">{tr('botAgentTeam.followUpQueue')}</option>
              <option value="steer">{tr('botAgentTeam.followUpSteer')}</option>
            </select>
            <p id={`${baseId}-follow-up-help`}>{tr('botAgentTeam.followUpHelp')}</p>
          </>
        )}
      </fieldset>

      <fieldset disabled={busy || !props.canEdit || !loaded.primaryAgentId}>
        <legend>{tr('botAgentTeam.collaborators')}</legend>
        {!loaded.primaryAgentId ? <p>{tr('botAgentTeam.bindFirst')}</p> : (
          <>
            {!draft.collaborators.length && <p>{tr('botAgentTeam.empty')}</p>}
            {draft.collaborators.map((member, index) => (
              <fieldset key={index}>
                <legend>{tr('botAgentTeam.member', { number: index + 1 })}</legend>
                <label htmlFor={`${baseId}-profile-${index}`}>{tr('botAgentTeam.profile')}</label>
                <select id={`${baseId}-profile-${index}`} name={`agentId-${index}`} value={member.agentId} required
                  onChange={event => {
                    const agentId = event.currentTarget.value;
                    edit({ ...draft, collaborators: draft.collaborators.map((item, i) => i === index ? { ...item, agentId } : item) });
                  }}>
                  {!available.some(profile => profile.id === member.agentId) && (
                    <option value={member.agentId}>{tr('botAgentTeam.unavailable', { id: member.agentId })}</option>
                  )}
                  {available.map(profile => (
                    <option key={profile.id} value={profile.id}
                      disabled={selected.has(profile.id) && profile.id !== member.agentId}>{profile.name}</option>
                  ))}
                </select>
                <label htmlFor={`${baseId}-role-${index}`}>{tr('botAgentTeam.role')}</label>
                <textarea id={`${baseId}-role-${index}`} name={`role-${index}`} rows={2} maxLength={BOT_TEAM_ROLE_MAX} value={member.role} required
                  aria-invalid={notice === 'roles' && !member.role.trim() ? true : undefined}
                  aria-describedby={notice === 'roles' && !member.role.trim() ? `${baseId}-errors` : undefined}
                  onChange={event => {
                    const role = event.currentTarget.value;
                    edit({ ...draft, collaborators: draft.collaborators.map((item, i) => i === index ? { ...item, role } : item) });
                  }} />
                {props.canEdit && (
                  <button type="button" aria-label={tr('botAgentTeam.removeMember', { number: index + 1 })}
                    onClick={() => edit({ ...draft, collaborators: draft.collaborators.filter((_, i) => i !== index) })}>
                    {tr('botAgentTeam.remove')}
                  </button>
                )}
              </fieldset>
            ))}
            {props.canEdit && <button type="button" disabled={!next || draft.collaborators.length >= BOT_TEAM_MAX_COLLABORATORS}
              onClick={() => next && edit({ ...draft, collaborators: [...draft.collaborators, { agentId: next.id, role: '' }] })}>
              {tr('botAgentTeam.add')}
            </button>}
          </>
        )}
      </fieldset>
      {props.canEdit && loaded.primaryAgentId && (
        <div className="bot-agent-team-primary">
          <button className="primary" type="submit" disabled={!dirty || busy || notice === 'conflict'}>
            {tr(busy ? 'botAgentTeam.saving' : 'botAgentTeam.save')}
          </button>
          {dirty && !busy && <button type="button" onClick={notice === 'conflict' ? refresh : () => edit(loaded.team)}>
            {tr(notice === 'conflict' ? 'botAgentTeam.reload' : 'botAgentTeam.discard')}
          </button>}
        </div>
      )}
      <div role="status">{notice === 'saved' ? tr('botAgentTeam.saved') : ''}</div>
      <div id={`${baseId}-errors`} role="alert">
        {notice === 'saveFailed' ? tr('botAgentTeam.saveFailed') : notice === 'conflict' ? tr('botAgentTeam.conflict') : notice === 'roles' ? tr('botAgentTeam.roles') : ''}
      </div>
    </form>
  );
}

export function BotAgentTeam(props: {
  bots: readonly Bot[]; profiles: readonly Profile[]; links: Record<string, string>; canEdit: boolean;
  onOpenLink(appId: string, agentId: string | null, collaboratorIds: readonly string[]): void;
}): React.JSX.Element {
  const tr = useT();
  const baseId = useId();
  const [appId, setAppId] = useState(props.bots[0]?.appId ?? '');
  const [dirty, setDirty] = useState(false);
  const chosen = props.bots.find(bot => bot.appId === appId) ?? props.bots[0];

  return (
    <section className="bot-agent-team" aria-labelledby={`${baseId}-heading`}>
      <h2 id={`${baseId}-heading`}>{tr('botAgentTeam.title')}</h2>
      <p>{tr('botAgentTeam.configOnly')}</p>
      {chosen ? (
        <>
          <label htmlFor={`${baseId}-bot`}>{tr('botAgentTeam.bot')}</label>
          <select id={`${baseId}-bot`} name="bot" value={chosen.appId} disabled={dirty}
            onChange={event => setAppId(event.currentTarget.value)}>
            {props.bots.map(bot => <option key={bot.appId} value={bot.appId}>{bot.name}</option>)}
          </select>
          {dirty && <p>{tr('botAgentTeam.finishEditing')}</p>}
          <TeamEditor key={`${chosen.appId}:${props.links[chosen.appId] ?? ''}`} bot={chosen} profiles={props.profiles}
            canEdit={props.canEdit} onOpenLink={props.onOpenLink} onDirty={setDirty} />
        </>
      ) : <p>{tr('botAgentTeam.noBots')}</p>}
    </section>
  );
}
