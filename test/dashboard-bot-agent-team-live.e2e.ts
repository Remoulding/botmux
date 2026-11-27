import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { expect, it, vi } from 'vitest';
import { readAgentProfiles } from '../src/dashboard/agent-profiles-store.js';
import { readBotAgentFollowUpMode } from '../src/core/bot-agent-follow-up-policy.js';
import { loadOrCreatePersistedToken } from '../src/dashboard/auth.js';
import { createBotAgentTeamCoordinator } from '../src/services/bot-agent-team-coordinator.js';
import type { BotAgentReviewPlan } from '../src/services/bot-agent-review-runtime.js';

async function stopChild(child: ChildProcess) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  const closed = once(child, 'close');
  child.kill('SIGTERM');
  const kill = setTimeout(() => child.kill('SIGKILL'), 2_000);
  try { await closed; } finally { clearTimeout(kill); }
}

async function awaitDashboard(portPath: string, child: ChildProcess, logs: () => string) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) break;
    try {
      const port = Number(readFileSync(portPath, 'utf8').trim());
      if (Number.isInteger(port) && port > 0 && port <= 65_535) {
        const origin = `http://127.0.0.1:${port}`;
        const health = await fetch(`${origin}/__health`, { signal: AbortSignal.timeout(1_000) });
        if (health.ok) return origin;
      }
    } catch { /* not listening yet */ }
    await new Promise(resolveSleep => setTimeout(resolveSleep, 100));
  }
  throw new Error(`Isolated Dashboard did not start:\n${logs()}`);
}

const MODEL = 'dashboard-dsh-fixture-model';
const TEST_DSH_MODULES = process.env.BOTMUX_TEST_DSH_NODE_MODULES;

async function startFixtureModel(originRoles: readonly string[]) {
  const calls: Array<{
    path: string | undefined;
    model: string;
    role: string | undefined;
    taskIncluded: boolean;
    hasToolField: boolean;
    authenticated: boolean;
  }> = [];
  const server = createServer(async (req, res) => {
    try {
      let json = '';
      for await (const chunk of req) json += chunk;
      const body = JSON.parse(json);
      const messages = JSON.stringify(body.messages ?? []);
      const role = originRoles.find(value => messages.includes(value));
      calls.push({
        path: req.url, model: body.model, role, taskIncluded: messages.includes('synthetic evidence'),
        hasToolField: Object.hasOwn(body, 'tools') || Object.hasOwn(body, 'functions'),
        authenticated: !!req.headers.authorization,
      });
      const content = role === originRoles[0] ? 'DSH_FIRST_ROLE' : role === originRoles[1] ? 'DSH_SECOND_ROLE' : 'DSH_UNKNOWN_ROLE';
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const chunk = (delta: unknown, finishReason: string | null) => ({
        id: 'chatcmpl-dashboard-dsh', object: 'chat.completion.chunk', created: 1, model: body.model,
        choices: [{ index: 0, delta, finish_reason: finishReason }],
      });
      res.write(`data: ${JSON.stringify(chunk({ role: 'assistant', content }, null))}\n\n`);
      res.write(`data: ${JSON.stringify(chunk({}, 'stop'))}\n\n`);
      res.end('data: [DONE]\n\n');
    } catch {
      res.writeHead(400);
      res.end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  return {
    calls, origin: `http://127.0.0.1:${port}/v1`,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>(done => server.close(() => done()));
    },
  };
}

async function assertDashboardRoleRoundtrip(dshModules?: string) {
  const distDir = resolve(process.env.BOTMUX_TEST_DASHBOARD_DIST_DIR ?? 'dist');
  const dashboardEntry = join(distDir, 'index-dashboard.js');
  if (!existsSync(dashboardEntry) || !existsSync(join(distDir, 'dashboard-web/index.html'))) {
    throw new Error('This browser test needs the compiled Dashboard; run bun run build first.');
  }
  const root = mkdtempSync(join(tmpdir(), 'bot-agent-team-dashboard-live-'));
  const home = join(root, 'home');
  const config = join(home, '.botmux');
  const dataDir = join(config, 'data');
  const botsPath = join(config, 'bots.json');
  const profilesPath = join(config, 'agents.json');
  const botAppId = 'cli_browser_team_fixture';
  const piId = 'ag_pi_fixture';
  const dshId = 'ag_dsh_fixture';
  const originRoles = ['独立复核员：回答时说明证据', '测试验证员：回答时列出测试'];
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(config, '.data-dir'), `${dataDir}\n`, { mode: 0o600 });
  writeFileSync(botsPath, JSON.stringify([{
    larkAppId: botAppId, larkAppSecret: 'synthetic-inert-fixture', botName: '个人研发 Bot', cliId: 'pi',
  }]), { mode: 0o600 });
  // Seed only the profiles. The existing Dashboard link flow binds the main
  // Profile to this offline fixture Bot. No live daemon sync is attempted.
  writeFileSync(profilesPath, JSON.stringify({
    version: 1,
    agents: [
      { id: piId, name: 'Pi 主 Agent', exec: { cliId: 'pi' } },
      { id: dshId, name: 'DSH 协作者', exec: { cliId: 'dsh', model: MODEL } },
    ],
    links: {},
  }), { mode: 0o600 });
  const token = loadOrCreatePersistedToken(join(config, '.dashboard-token'));
  const child = spawn('bun', [dashboardEntry], {
    cwd: root,
    env: {
      PATH: process.env.PATH, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, '.config'),
      BOTMUX_FENCED_RUN: '1', TMUX_TMPDIR: process.env.TMUX_TMPDIR,
      SESSION_DATA_DIR: dataDir, BOTS_CONFIG: botsPath,
      BOTMUX_DASHBOARD_HOST: '127.0.0.1', BOTMUX_DASHBOARD_PORT: '7891', BOTMUX_DASHBOARD_PUBLIC_READONLY: 'false',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout?.on('data', chunk => { logs += String(chunk); });
  child.stderr?.on('data', chunk => { logs += String(chunk); });
  child.on('error', error => { logs += String(error); });

  const run = vi.fn(async (plan: BotAgentReviewPlan, input: { task: string }) => `fixture: ${plan.role} :: ${input.task}`);
  const coordinator = createBotAgentTeamCoordinator({
    dataDir,
    profilesPath: () => profilesPath,
    authRoot: () => '/test-only-synthetic-auth',
    resolvePlan: ({ role }) => ({ role }) as BotAgentReviewPlan,
    run,
  });
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  let fixtureModel: Awaited<ReturnType<typeof startFixtureModel>> | undefined;
  const production = createBotAgentTeamCoordinator({
    dataDir, profilesPath: () => profilesPath, authRoot: () => dshModules ? undefined : root,
    dshLocal: () => dshModules && fixtureModel
      ? { modulesDir: resolve(dshModules), upstreamBaseUrl: fixtureModel.origin } : undefined,
  });
  try {
    if (dshModules) fixtureModel = await startFixtureModel(originRoles);
    const origin = await awaitDashboard(join(config, '.dashboard-port'), child, () => logs);
    const executablePath = process.env.BOTMUX_TEST_BROWSER_EXECUTABLE
      || ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'].find(existsSync);
    browser = await chromium.launch({ executablePath, args: ['--no-sandbox'] });
    const context = await browser.newContext({ viewport: { width: 1100, height: 900 }, locale: 'zh-CN' });
    await context.addCookies([{ name: 'botmux_dashboard_token', value: token, url: origin }]);
    // No API responses are intercepted or fabricated: Chromium exchanges
    // requests with the actual compiled Dashboard over loopback.
    const page = await context.newPage();
    await page.goto(`${origin}/#/agents`);
    const openTeam = () => page.getByRole('tab', { name: /Bot 团队|Bot team/i }).click();

    await openTeam();
    await page.getByRole('button', { name: /绑定主 Agent|Bind primary Agent/ }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('radio', { name: /Pi 主 Agent/ }).click();
    const link = page.waitForResponse(response =>
      response.request().method() === 'PUT'
        && new URL(response.url()).pathname === `/api/agents/${piId}/links/${botAppId}`
    );
    await dialog.getByRole('button', { name: /^(关联|Link)$/ }).click();
    const linkResponse = await link;
    expect(linkResponse.status(), await linkResponse.text()).toBe(200);
    await expect.poll(() => page.locator('.bot-agent-team-primary strong').textContent()).toBe('Pi 主 Agent');
    await page.getByRole('button', { name: /添加协作者|Add collaborator/ }).click();
    const member = page.locator('[name="agentId-0"]');
    await member.selectOption(dshId);

    for (const [index, role] of originRoles.entries()) {
      const followUpMode = index === 0 ? 'queue' : 'steer';
      await page.locator('[name="followUpMode"]').selectOption(followUpMode);
      await page.locator('[name="role-0"]').fill(role);
      const put = page.waitForResponse(response =>
        response.request().method() === 'PUT' && response.url() === `${origin}/api/agents/bot-teams/${botAppId}`
      );
      await page.getByRole('button', { name: /保存团队|Save team/ }).click();
      const response = await put;
      expect(response.status(), await response.text()).toBe(200);
      await expect.poll(() => page.locator('.bot-agent-team [role="status"]').textContent()).toMatch(/团队已保存|Team saved/);
      expect(JSON.parse(readFileSync(profilesPath, 'utf8'))).toMatchObject({
        links: { [botAppId]: piId },
        botTeams: { [botAppId]: { revision: index + 1, followUpMode, collaborators: [{ agentId: dshId, role }] } },
      });

      await page.reload();
      await openTeam();
      await expect.poll(() => page.locator('[name="role-0"]').inputValue()).toBe(role);
      expect(await page.locator('[name="followUpMode"]').inputValue()).toBe(followUpMode);
      await expect(readBotAgentFollowUpMode(botAppId, () => readAgentProfiles(profilesPath)))
        .resolves.toBe(followUpMode);
      const request = { action: 'start', profileId: dshId, requestId: 'role-save-probe', task: 'synthetic evidence' };
      const caller = { botAppId, sessionId: 'managed-pi-fixture', turnId: `turn-${index}`, effectiveCliId: 'pi' };
      if (fixtureModel) {
        await expect(production.handle(caller, { action: 'list' })).resolves.toMatchObject({
          collaborators: [{ id: dshId, role, available: true }],
        });
        const { task: started } = await production.handle(caller, request);
        await expect.poll(async () => (await production.handle(caller, { action: 'status', id: started!.id })).task?.state,
          { timeout: 30_000 }).toMatch(/^(completed|failed|unknown|cancelled)$/);
        expect((await production.handle(caller, { action: 'status', id: started!.id })).task,
          `loopback model requests: ${JSON.stringify(fixtureModel.calls)}`).toMatchObject({
          state: 'completed', output: index === 0 ? 'DSH_FIRST_ROLE' : 'DSH_SECOND_ROLE',
        });
      } else {
        await expect(production.handle(caller, { action: 'list' })).resolves.toMatchObject({
          collaborators: [{ id: dshId, role, available: false, reason: 'dsh_tool_free_review_unverified' }],
        });
        await expect(production.handle(caller, request)).rejects.toMatchObject({ code: 'dsh_tool_free_review_unverified' });
        const { task: started } = await coordinator.handle(caller, request);
        await expect.poll(async () => (await coordinator.handle(caller, { action: 'status', id: started!.id })).task).toMatchObject({
          state: 'completed', output: `fixture: ${role} :: synthetic evidence`,
        });
      }
    }
    if (fixtureModel) {
      expect(run).not.toHaveBeenCalled();
      expect(fixtureModel.calls).toEqual(originRoles.map(role => ({
        path: '/v1/chat/completions', model: MODEL, role, taskIncluded: true, hasToolField: false, authenticated: false,
      })));
    } else {
      expect(run.mock.calls.map(([plan]) => plan.role)).toEqual(originRoles);
    }
  } finally {
    await browser?.close();
    await coordinator.close();
    await production.close();
    await fixtureModel?.close();
    await stopChild(child);
    rmSync(root, { recursive: true, force: true });
  }
}

it('uses the roles saved through the real Dashboard and fails shut without a DSH endpoint',
  () => assertDashboardRoleRoundtrip(), 35_000);

it.skipIf(!TEST_DSH_MODULES)('uses the roles saved through the real Dashboard with production DSH and a loopback model',
  () => assertDashboardRoleRoundtrip(TEST_DSH_MODULES), 100_000);
