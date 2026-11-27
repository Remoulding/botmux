import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnTsScript } from './helpers/ts-runner.js';
import { RELAY_ORIGIN_CAPABILITY_BASENAME } from '../src/core/managed-origin-capability.js';
import { afterEach, expect, it, vi } from 'vitest';
import { __testOnly_resetBotRegistry, getBot, registerBot, type BotConfig } from '../src/bot-registry.js';
import { config } from '../src/config.js';
import {
  closeBotAgentTeamReviews, routeHasNarrowUntrustedAuth, setIpcAuthSecret,
  setLarkAppId, startIpcServer, type IpcServerHandle,
} from '../src/core/dashboard-ipc-server.js';
import * as workerPool from '../src/core/worker-pool.js';

let root: string | undefined;
let handle: IpcServerHandle | undefined;
afterEach(async () => {
  await closeBotAgentTeamReviews();
  await handle?.close();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  __testOnly_resetBotRegistry();
  if (root) rmSync(root, { recursive: true, force: true });
});

it('launches an isolated native subprocess from the proved owner round and returns only the exact result', async () => {
  root = mkdtempSync(join(tmpdir(), 'bot-agent-team-ipc-'));
  const authRoot = join(root, 'auth');
  const appId = 'cli_team_primary';
  const profilesPath = join(root, 'agents.json');
  const botsPath = join(root, 'bots.json');
  const profileId = 'ag_review';
  const authHome = join(authRoot, appId, profileId, 'claude');
  const bin = join(root, 'bin');
  for (const dir of [authRoot, join(authRoot, appId), join(authRoot, appId, profileId), authHome, bin]) {
    mkdirSync(dir, { mode: 0o700 });
  }
  writeFileSync(join(authHome, '.credentials.json'), '{"fixture":true}', { mode: 0o600 });
  // Real subprocess and native protocol, simulated answer/login. The fixture
  // never contacts a provider and cannot access workplace data.
  writeFileSync(join(bin, 'claude'), `#!${process.execPath}
const readline = require('node:readline');
if (process.env.BOTMUX_TEST_PARENT_SECRET || process.env.BOTMUX_LARK_APP_ID ||
    process.argv[process.argv.indexOf('--tools') + 1] !== '') process.exit(2);
const input = readline.createInterface({ input: process.stdin });
input.once('line', line => {
  const data = JSON.parse(JSON.parse(line).message.content);
  const send = event => console.log(JSON.stringify(event));
  send({type:'system',subtype:'init',tools:['StructuredOutput'],mcp_servers:[]});
  if (data.task === 'synthetic hold') return;
  send({type:'result',subtype:'success',structured_output:{review:data.role + ': ' + data.task}});
});
`, { mode: 0o700 });

  const bot = { larkAppId: appId, larkAppSecret: 'fake-only', cliId: 'codex', allowedUsers: ['ou_owner'] } as BotConfig;
  writeFileSync(botsPath, JSON.stringify([bot]));
  writeFileSync(profilesPath, JSON.stringify({
    version: 1,
    agents: [
      { id: 'ag_main', name: 'Main', exec: { cliId: 'codex' } },
      { id: profileId, name: 'Review', exec: { cliId: 'claude-code', model: 'fixture-claude' } },
      { id: 'ag_unavailable', name: 'Other', exec: { cliId: 'dsh', model: 'fixture-dsh' } },
    ],
    links: { [appId]: 'ag_main' },
    botTeams: { [appId]: { revision: 1, primaryRole: '', collaborators: [
      { agentId: profileId, role: 'Independent' }, { agentId: 'ag_unavailable', role: 'Other' },
    ] } },
  }));
  vi.stubEnv('PATH', `${bin}:${process.env.PATH ?? ''}`);
  vi.stubEnv('BOTS_CONFIG', botsPath);
  vi.stubEnv('SESSION_DATA_DIR', root);
  vi.stubEnv('BOTMUX_AGENT_TEAM_REVIEW_AUTH_DIR', undefined);
  vi.stubEnv('BOTMUX_TEST_PARENT_SECRET', 'should-not-be-in-child-env');
  expect(config.session.dataDir).toBe(root);
  __testOnly_resetBotRegistry();
  registerBot(bot);
  getBot(appId).resolvedAllowedUsers = ['ou_owner'];
  setLarkAppId(appId);
  setIpcAuthSecret('synthetic-owner-secret');

  const proof = { originCapability: 'aa11bb22'.repeat(8), originTurnId: 'om_turn_1', originDispatchAttempt: 1 };
  const ds = {
    session: { sessionId: 'sess_main', cliId: 'codex', status: 'active', scope: 'thread' },
    larkAppId: appId, chatId: 'oc_test', chatType: 'group', scope: 'thread',
    managedTurnOrigin: {
      capability: proof.originCapability, turnId: proof.originTurnId, dispatchAttempt: proof.originDispatchAttempt,
      trustedCaller: { senderType: 'user', requestLarkAppId: appId, requestUserOpenId: 'ou_owner' },
    },
  };
  vi.spyOn(workerPool, 'findActiveBySessionId').mockImplementation(id => id === 'sess_main' ? ds as never : undefined);
  handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
  const route = '/api/sessions/sess_main/agent-team-review';
  async function post(data: Record<string, unknown>) {
    const reply = await fetch(`http://127.0.0.1:${handle!.port}${route}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data),
    });
    return { status: reply.status, body: await reply.json() as { error?: string; task?: { id: string; state: string; output?: string } } };
  }
  expect(routeHasNarrowUntrustedAuth('GET', route)).toBe(false);
  expect((await post({ action: 'list' })).status).toBe(403);
  expect(await post({ action: 'list', ...proof })).toMatchObject({ status: 503, body: { error: 'review_feature_disabled' } });
  vi.stubEnv('BOTMUX_AGENT_TEAM_REVIEW_AUTH_DIR', authRoot);
  ds.managedTurnOrigin.trustedCaller.requestUserOpenId = 'ou_guest';
  expect(await post({ action: 'list', ...proof })).toMatchObject({ status: 403, body: { error: 'review_owner_turn_required' } });
  ds.managedTurnOrigin.trustedCaller.requestUserOpenId = 'ou_owner';
  expect(await post({ action: 'list', ...proof })).toMatchObject({ status: 200, body: { collaborators: [
    { id: profileId, available: true }, { id: 'ag_unavailable', available: false },
  ] } });
  const payload = { ...proof, action: 'start', profileId, requestId: 'ready-1', task: 'synthetic evidence' };
  expect(await post({ ...payload, profileId: 'ag_unavailable' })).toMatchObject({
    status: 400, body: { error: 'dsh_tool_free_review_unverified' },
  });
  const started = await post(payload);
  expect(started).toMatchObject({ status: 200, body: { task: { id: expect.stringMatching(/^bat_/), state: 'starting' } } });
  const id = started.body.task!.id;
  expect((await post(payload)).body.task?.id).toBe(id);
  await expect.poll(async () => (await post({ ...proof, action: 'status', id })).body.task).toMatchObject({
    id, state: 'completed', output: 'Independent: synthetic evidence',
  });
  expect((await post({ ...proof, action: 'status', id, originDispatchAttempt: 2 })).status).toBe(403);
  ds.managedTurnOrigin.turnId = 'om_later';
  expect((await post({ ...proof, action: 'status', id, originTurnId: 'om_later' })).status).toBe(404);
  ds.managedTurnOrigin.turnId = proof.originTurnId;

  // Repeat in a fresh round after changing the configured role. Invoke the
  // actual CLI a main Agent would call, with a temporary relay proof.
  const teamConfig = JSON.parse(readFileSync(profilesPath, 'utf8'));
  teamConfig.botTeams[appId].revision = 2;
  teamConfig.botTeams[appId].collaborators[0].role = 'Test coverage verifier';
  writeFileSync(profilesPath, JSON.stringify(teamConfig));
  const relayedTurn = 'om_turn_cli';
  const relay = join(root, 'relay');
  mkdirSync(relay, { mode: 0o700 });
  const relayedProof = { ...proof, originTurnId: relayedTurn };
  writeFileSync(join(relay, RELAY_ORIGIN_CAPABILITY_BASENAME), JSON.stringify({
    token: proof.originCapability, turnId: relayedTurn, dispatchAttempt: proof.originDispatchAttempt,
    larkAppId: appId, ipcPort: handle.port,
  }), { mode: 0o600 });
  ds.managedTurnOrigin.turnId = relayedTurn;
  const cli = spawnTsScript(resolve('src/cli.ts'), ['collaborate', 'start', profileId, 'cli-start-1'], {
    cwd: resolve('.'), stdio: 'pipe', env: {
      ...process.env, HOME: root, USERPROFILE: root, BOTMUX_SEND_RELAY: relay,
      BOTMUX_SESSION_ID: 'sess_main', BOTMUX_TURN_ID: relayedTurn,
      BOTMUX_LARK_APP_ID: appId, BOTMUX_DAEMON_IPC_PORT: String(handle.port),
    },
  });
  let cliStdout = '';
  let cliStderr = '';
  cli.stdout?.on('data', data => { cliStdout += String(data); });
  cli.stderr?.on('data', data => { cliStderr += String(data); });
  cli.stdin?.end('synthetic evidence');
  const cliExit = await new Promise<number | null>((resolveExit, reject) => {
    const timer = setTimeout(() => { cli.kill('SIGKILL'); reject(new Error('collaborate CLI timeout')); }, 15_000);
    cli.once('close', code => { clearTimeout(timer); resolveExit(code); });
    cli.once('error', error => { clearTimeout(timer); reject(error); });
  });
  expect(cliExit, cliStderr).toBe(0);
  const cliId = JSON.parse(cliStdout).task.id;
  await expect.poll(async () => (await post({ ...relayedProof, action: 'status', id: cliId })).body.task).toMatchObject({
    state: 'completed', output: 'Test coverage verifier: synthetic evidence',
  });
  ds.managedTurnOrigin.turnId = proof.originTurnId;

  const hold = await post({ ...payload, requestId: 'hold-1', task: 'synthetic hold' });
  const holdId = hold.body.task!.id;
  expect((await post({ ...proof, action: 'cancel', id: holdId })).body.task?.state).toMatch(/cancel_requested|cancelled/);
  await expect.poll(async () => (await post({ ...proof, action: 'status', id: holdId })).body.task?.state).toBe('cancelled');
  const files = readdirSync(join(root, 'bot-agent-tasks')).filter(file => file.endsWith('.json'));
  for (const file of files) expect(JSON.parse(readFileSync(join(root, 'bot-agent-tasks', file), 'utf8'))).not.toHaveProperty('task');
}, 40_000);
