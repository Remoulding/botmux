import { existsSync, readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { BotAgentTeam } from '../src/dashboard/agent-profiles-model.js';

describe('Bot-level Agent team settings in Chromium', () => {
  let browser: Browser;
  let page: Page;
  let script: string;
  let writes: Array<Record<string, any>>;
  let primary: string | null;
  let team: BotAgentTeam;
  let conflict: boolean;

  beforeAll(async () => {
    const bundle = await build({
      stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
        import { createRoot } from 'react-dom/client';
        import { BotAgentTeam } from './src/dashboard/web/bot-agent-team.tsx';
        const bots = [{ appId: 'cli_one', name: '个人研发 Bot' }, { appId: 'cli_two', name: '测试 Bot' }];
        const profiles = [
          { id: 'codex', name: 'Codex · 实现' },
          { id: 'agy', name: 'Antigravity · 审查' },
          { id: 'traex', name: 'TraeX · 验证' },
        ];
        window.links = [];
        createRoot(document.getElementById('root')).render(
          <BotAgentTeam bots={bots} profiles={profiles} links={{}} canEdit
            onOpenLink={(...args) => window.links.push(args)} />
        );
      ` },
      bundle: true, jsx: 'automatic', write: false, format: 'iife', platform: 'browser',
      define: { 'process.env.NODE_ENV': '"production"' },
    });
    script = bundle.outputFiles[0].text;
    const executablePath = process.env.BOTMUX_TEST_BROWSER_EXECUTABLE
      || ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'].find(existsSync);
    browser = await chromium.launch({ executablePath, args: ['--no-sandbox'] });
  });

  beforeEach(async () => {
    writes = [];
    primary = 'codex';
    team = { revision: 0, primaryRole: '', collaborators: [] };
    conflict = false;
    page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await page.route('http://botmux.test/**', route => {
      if (route.request().resourceType() === 'document') {
        return route.fulfill({
          contentType: 'text/html',
          body: '<meta name="botmux-csrf" content="test-csrf"><div id="root"></div>',
        });
      }
      if (route.request().method() === 'PUT') {
        const submitted = route.request().postDataJSON();
        writes.push({ ...submitted, path: new URL(route.request().url()).pathname, csrf: route.request().headers()['x-botmux-csrf'] });
        if (conflict) return route.fulfill({ status: 409, json: { ok: false, error: 'bot_team_primary_changed' } });
        team = {
          primaryRole: submitted.primaryRole, collaborators: submitted.collaborators, revision: submitted.revision + 1,
          ...(submitted.followUpMode !== undefined && { followUpMode: submitted.followUpMode }),
        };
      }
      return route.fulfill({ json: { ok: true, team, primaryAgentId: primary } });
    });
  });

  afterEach(async () => { await page?.close(); });
  afterAll(async () => { await browser?.close(); });

  async function open() {
    await page.goto('http://botmux.test/agents');
    await page.addScriptTag({ content: script });
    await page.locator('form').waitFor();
  }
  const control = (name: string) => page.locator(`[name="${name}"]`);
  const button = (name: RegExp) => page.getByRole('button', { name });

  it('saves distinct profile members against the chosen Bot and existing primary binding', async () => {
    await open();
    await button(/更换主 Agent|Change primary/).click();
    expect(await page.evaluate(() => (window as any).links)).toEqual([['cli_one', 'codex', []]]);
    await button(/添加协作者|Add collaborator/).click();
    await button(/添加协作者|Add collaborator/).click();
    expect(await control('agentId-0').locator('option[value=codex]').count()).toBe(0);
    expect(await control('agentId-1').locator('option[value=agy]').isDisabled()).toBe(true);
    expect(await control('bot').isDisabled()).toBe(true);
    await control('role-0').fill('独立复核');
    await control('role-1').fill('检查测试');
    await button(/保存团队|Save team/).click();
    await expect.poll(() => page.getByRole('status').textContent()).toMatch(/已保存|Team saved/);
    expect(writes).toEqual([{
      path: '/api/agents/bot-teams/cli_one', csrf: 'test-csrf',
      revision: 0, primaryAgentId: 'codex', primaryRole: '',
      collaborators: [{ agentId: 'agy', role: '独立复核' }, { agentId: 'traex', role: '检查测试' }],
    }]);
    expect(await control('bot').isDisabled()).toBe(false);
  });

  it('saves and reloads explicit follow-up strategies, and omits the override when restored to default', async () => {
    await open();
    expect(await control('followUpMode').inputValue()).toBe('');
    expect(await control('followUpMode').getAttribute('aria-describedby')).toBeTruthy();
    for (const choice of ['queue', 'steer', ''] as const) {
      await control('followUpMode').selectOption(choice);
      await button(/保存团队|Save team/).click();
      await expect.poll(() => page.getByRole('status').textContent()).toMatch(/团队已保存|Team saved/);
      const lastSave = writes.at(-1);
      if (choice) expect(lastSave?.followUpMode).toBe(choice);
      else expect(lastSave).not.toHaveProperty('followUpMode');
      await open();
      expect(await control('followUpMode').inputValue()).toBe(choice);
    }
  });

  it('requests primary binding for an unlinked Bot instead of allowing collaborators', async () => {
    primary = null;
    await open();
    expect(await button(/添加协作者|Add collaborator/).count()).toBe(0);
    await button(/绑定主 Agent|Bind primary/).click();
    expect(await page.evaluate(() => (window as any).links)).toEqual([['cli_one', null, []]]);
    expect(writes).toHaveLength(0);
  });

  it('does not overwrite concurrent changes; reload explicitly discards the stale draft', async () => {
    conflict = true;
    await open();
    await control('primaryRole').fill('stale draft');
    await button(/保存团队|Save team/).click();
    await expect.poll(() => page.getByRole('alert').textContent()).toMatch(/已变更|Agent changed/);
    expect(await control('primaryRole').inputValue()).toBe('stale draft');
    expect(await button(/保存团队|Save team/).isDisabled()).toBe(true);
    primary = 'agy';
    team = { revision: 1, primaryRole: 'latest role', collaborators: [] };
    await button(/重新读取并丢弃修改|Reload and discard/).click();
    await expect.poll(() => control('primaryRole').inputValue()).toBe('latest role');
  });

  const screenshot = process.env.BOTMUX_BOT_TEAM_SCREENSHOT;
  it.skipIf(!screenshot)('captures the actual editor with mock profiles', async () => {
    team = {
      revision: 1, primaryRole: '拆分任务、综合证据并给出最终答复。',
      collaborators: [
        { agentId: 'agy', role: '独立找反例，指出方案假设和遗漏的边界条件。' },
        { agentId: 'traex', role: '核对最小复现，给出应补的测试和验证结果。' },
      ],
    };
    await page.setViewportSize({ width: 960, height: 1440 });
    await open();
    await page.addStyleTag({ content: readFileSync('src/dashboard/web/design-tokens.css', 'utf8') });
    await page.addStyleTag({ content: readFileSync('src/dashboard/web/style.css', 'utf8') });
    await page.addStyleTag({ content: 'html, body { height:auto; overflow:visible; } body { padding:32px; } #root { max-width:640px; margin:auto; }' });
    await page.locator('section').screenshot({ path: screenshot });
  });
});
