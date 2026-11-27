import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { connect, createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { pilotEnvironment, pilotPorts } from '../scripts/dev-isolated.js';

const exec = promisify(execFile);

function portListening(port: number): Promise<boolean> {
  return new Promise(resolvePromise => {
    const socket = connect({ port, host: '127.0.0.1' });
    const finish = (result: boolean) => { socket.destroy(); resolvePromise(result); };
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
    socket.setTimeout(1_000, () => finish(false));
  });
}

describe('isolated developer lane', () => {
  it('builds a whitelist of dedicated paths, loopback addresses and non-overlapping ports', () => {
    const env = pilotEnvironment('/tmp/pilot', '/runtime/bun', 42300);
    expect(env).toMatchObject({
      HOME: '/tmp/pilot/home', BOTS_CONFIG: '/tmp/pilot/home/.botmux/bots.json',
      SESSION_DATA_DIR: '/tmp/pilot/home/.botmux/data', TMUX_TMPDIR: '/tmp/pilot/tmux',
      XDG_RUNTIME_DIR: '/tmp/pilot/xdg-runtime', BOTMUX_FENCED_RUN: '1',
      WEB_HOST: '127.0.0.1', BOTMUX_DASHBOARD_HOST: '127.0.0.1', BOTMUX_WORKER_HTTP_HOST: '127.0.0.1',
      BOTMUX_DASHBOARD_PORT: '42300', BOTMUX_DAEMON_IPC_BASE_PORT: '42332', BOTMUX_WEB_PROXY_BASE_PORT: '42364',
      BOTMUX_DASHBOARD_PUBLIC_READONLY: 'false',
    });
    expect(env.PATH?.split(':')).toEqual(['/tmp/pilot/bin', '/runtime', '/usr/bin', '/bin']);
    for (const key of ['AUTH_TOKEN', 'CODEX_HOME', 'LARK_APP_ID', 'NODE_OPTIONS', 'DBUS_SESSION_BUS_ADDRESS',
      'BOTMUX_DAEMON_IPC_PORT', 'BOTMUX_SESSION_ID', 'HTTPS_PROXY', 'TMUX']) expect(env[key]).toBeUndefined();
    expect(pilotPorts(60000)).toEqual({ dashboard: 60000, ipc: 60032, web: 60064 });
    for (const port of [7891, -1, Infinity, 1.2, 65000]) expect(() => pilotPorts(port)).toThrow();
  });

  const bun = process.env.BOTMUX_TEST_ISOLATED_BUN;
  it.skipIf(!bun)('runs real supervisor and Dashboard without modifying an ambient master sentinel', async () => {
    const sentinel = await mkdtemp(join(tmpdir(), 'botmux-master-sentinel-'));
    const masterConfig = join(sentinel, '.botmux');
    await mkdir(masterConfig);
    const masterBots = join(masterConfig, 'bots.json');
    const masterAgents = join(masterConfig, 'agents.json');
    const originalBots = '[{"larkAppId":"cli_fake_master","larkAppSecret":"do-not-use"}]';
    const originalAgents = '{"version":1,"agents":[],"links":{}}';
    await writeFile(masterBots, originalBots);
    await writeFile(masterAgents, originalAgents);
    const lane = 'test-' + randomBytes(4).toString('hex');
    const blocker = createServer(socket => socket.destroy());
    await new Promise<void>(done => blocker.listen(0, '127.0.0.1', done));
    const masterPort = (blocker.address() as AddressInfo).port;
    const base = 26000 + randomBytes(2).readUInt16BE() % 30000;
    const request = async (command: string, extra: string[] = []) => exec(bun!, [
      '--no-env-file', resolve('scripts/dev-isolated.ts'), command, '--lane', lane, ...extra,
    ], {
      timeout: 45_000,
      env: { ...process.env, HOME: sentinel, BOTS_CONFIG: masterBots, SESSION_DATA_DIR: masterConfig,
        BOTMUX_DASHBOARD_PORT: String(masterPort), BOTMUX_DAEMON_IPC_PORT: String(masterPort),
        BOTMUX_SESSION_ID: 'unrelated-master-session', BOTMUX_LARK_APP_ID: 'cli_fake_master' },
    });
    let root: string | undefined;
    try {
      const initialized = JSON.parse((await request('init', ['--base-port', String(base)])).stdout);
      root = initialized.root;
      expect(root).not.toContain(sentinel);
      expect(initialized.ports.dashboard).toBe(base);
      const simulatedCollision = createServer();
      await new Promise<void>(done => simulatedCollision.listen(base + 1, '127.0.0.1', done));
      try {
        await expect(request('start')).rejects.toMatchObject({ stderr: expect.stringContaining('pilot port ' + (base + 1) + ' is occupied') });
      } finally {
        await new Promise<void>(done => simulatedCollision.close(() => done()));
      }
      await request('start');
      const status = JSON.parse((await request('status')).stdout);
      expect(status.supervisorAlive).toBe(true);
      expect(status.rows.map((row: any) => row.appId)).toContain(initialized.botId);
      expect(status.rows.map((row: any) => row.appId)).not.toContain('cli_fake_master');
      const { dashboard, ipc, web } = initialized.ports;
      await expect.poll(() => Promise.all([dashboard, ipc, web].map(portListening))).toEqual([true, true, true]);
      const privateDashboardLink = (await request('url')).stdout.trim();
      const origin = new URL(privateDashboardLink).origin;
      expect(origin).toBe('http://127.0.0.1:' + base);
      const auth = await fetch(privateDashboardLink, { redirect: 'manual' });
      expect(auth.status).toBe(302);
      const cookie = auth.headers.get('set-cookie')!.split(';')[0];
      const putJson = async (method: string, path: string, body: unknown) => {
        const response = await fetch(origin + path, { method, body: JSON.stringify(body), headers: {
          'content-type': 'application/json', origin, cookie,
        } });
        const result = await response.json();
        expect(response.status, JSON.stringify(result)).toBe(200);
        return result as any;
      };
      const primary = (await putJson('POST', '/api/agents', {
        agent: { name: 'Synthetic primary', exec: { cliId: 'codex' } },
        linkBots: [initialized.botId],
      })).agent.id;
      const reviewer = (await putJson('POST', '/api/agents', {
        agent: { name: 'Synthetic reviewer', exec: { cliId: 'dsh' } },
      })).agent.id;
      await putJson('PUT', '/api/agents/bot-teams/' + initialized.botId, {
        primaryAgentId: primary, revision: 0, primaryRole: 'implementation', followUpMode: 'steer',
        collaborators: [{ agentId: reviewer, role: 'independent review' }],
      });
      const persisted = JSON.parse(await readFile(join(root!, 'home/.botmux/agents.json'), 'utf8'));
      expect(persisted.botTeams[initialized.botId]).toMatchObject({
        revision: 1, followUpMode: 'steer', collaborators: [{ agentId: reviewer, role: 'independent review' }],
      });
      expect(await readFile(masterAgents, 'utf8')).toBe(originalAgents);
      expect(await readFile(masterBots, 'utf8')).toBe(originalBots);
      await writeFile(join(root!, 'home/.botmux/.env'), 'TEST_MUTATION=blocked\n');
      await expect(request('start')).rejects.toMatchObject({ stderr: expect.stringContaining('registry or .env was changed') });
      await request('stop');
      const stopped = JSON.parse((await request('status')).stdout);
      expect(stopped.supervisorAlive).toBe(false);
      expect(stopped.rows.every((row: any) => row.alive === false)).toBe(true);
      await expect.poll(() => Promise.all([dashboard, ipc, web].map(portListening))).toEqual([false, false, false]);
      expect(await portListening(masterPort)).toBe(true);
    } finally {
      if (root) {
        await request('stop').catch(() => {});
        await rm(root, { recursive: true, force: true });
      }
      await new Promise<void>(done => blocker.close(() => done()));
      await rm(sentinel, { recursive: true, force: true });
    }
  }, 60_000);
});
