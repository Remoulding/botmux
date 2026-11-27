#!/usr/bin/env bun
/** Development lane. Only a synthetic API-only Bot can run through this tool. */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { withFileLock } from '../src/utils/file-lock.js';

const exec = promisify(execFile);
const repo = dirname(dirname(fileURLToPath(import.meta.url)));
const LANE = /^[a-z][a-z0-9-]{0,19}$/;
const LOCAL = '127.0.0.1';
const VERSION = 1;
const MAX_DASHBOARD_PROBE = 20;
const MAX_TERMINAL_PROXY_PROBE = 20;
const BLOCKED_PILOT_BIN = ['botmux', 'tmux', 'hc', 'herdr-core'] as const;
const BLOCKED_PILOT_SCRIPT = '#!/bin/sh\nexit 125\n';

interface LaneIdentity { version: number; checkout: string; lane: string; basePort: number }

export function pilotPorts(basePort: number) {
  if (!Number.isSafeInteger(basePort) || basePort < 20000 || basePort > 60000) {
    throw new Error('--base-port must be an integer from 20000 to 60000');
  }
  return { dashboard: basePort, ipc: basePort + 32, web: basePort + 64 };
}

export function pilotEnvironment(root: string, runtime: string, basePort: number): NodeJS.ProcessEnv {
  const home = join(root, 'home');
  const config = join(home, '.botmux');
  const ports = pilotPorts(basePort);
  // Strict allowlist: don't spread process.env. Avoid host app/agent auth,
  // proxy, DBus/systemd, PATH, PM2, remote routes, or inherited session identity.
  return {
    HOME: home, USERPROFILE: home,
    XDG_CONFIG_HOME: join(root, 'xdg-config'), XDG_DATA_HOME: join(root, 'xdg-data'),
    XDG_CACHE_HOME: join(root, 'xdg-cache'), XDG_STATE_HOME: join(root, 'xdg-state'),
    XDG_RUNTIME_DIR: join(root, 'xdg-runtime'),
    TMPDIR: join(root, 'tmp'), TMP: join(root, 'tmp'), TEMP: join(root, 'tmp'),
    TMUX_TMPDIR: join(root, 'tmux'),
    PATH: [join(root, 'bin'), dirname(runtime), '/usr/bin', '/bin'].join(delimiter),
    SHELL: '/bin/sh', TERM: 'xterm-256color', LANG: 'C.UTF-8',
    BOTS_CONFIG: join(config, 'bots.json'),
    SESSION_DATA_DIR: join(config, 'data'),
    PM2_HOME: join(config, 'pm2'), PLUGIN_PM2_HOME: join(config, 'plugin-pm2'),
    WORKING_DIR: join(root, 'work'),
    BACKEND_TYPE: 'pty',
    BOTMUX_FENCED_RUN: '1',
    BOTMUX_DISABLE_ORPHAN_TMUX_REAP: '1',
    BOTMUX_TOPIC_SEARCH: '0',
    BOTMUX_DASHBOARD_HOST: LOCAL, BOTMUX_DASHBOARD_EXTERNAL_HOST: LOCAL,
    BOTMUX_DASHBOARD_PORT: String(ports.dashboard),
    BOTMUX_DASHBOARD_PUBLIC_READONLY: 'false',
    BOTMUX_DAEMON_IPC_BASE_PORT: String(ports.ipc),
    BOTMUX_WEB_PROXY_BASE_PORT: String(ports.web),
    WEB_HOST: LOCAL, WEB_EXTERNAL_HOST: LOCAL, BOTMUX_WORKER_HTTP_HOST: LOCAL,
  };
}

async function getLayout(lane: string) {
  if (process.platform !== 'linux' && process.platform !== 'darwin') {
    throw new Error('this local launcher supports Linux and macOS only');
  }
  if (!LANE.test(lane)) throw new Error('lane must be 1–20 lowercase letters, digits or hyphens, starting with a letter');
  const checkout = await realpath(repo);
  const hash = createHash('sha256').update(checkout).digest('hex').slice(0, 12);
  // Never honor the caller's TMPDIR, including a path inside a live instance.
  const root = join(await realpath('/tmp'), `bmx-dev-${process.getuid!()}-${hash}-${lane}`);
  const config = join(root, 'home', '.botmux');
  return {
    root, config, marker: join(root, 'isolation.json'), checkout, lane,
    botId: 'local_pilot_' + createHash('sha256').update(root).digest('hex').slice(0, 16),
    paths: [
      'home', 'home/.botmux', 'home/.botmux/data', 'home/.botmux/logs',
      'home/.botmux/pm2', 'home/.botmux/plugin-pm2', 'bin', 'tmux', 'tmp',
      'xdg-config', 'xdg-data', 'xdg-cache', 'xdg-state', 'xdg-runtime', 'work',
    ],
  };
}

type Layout = Awaited<ReturnType<typeof getLayout>>;

async function safePath(path: string, directory: boolean) {
  const stat = await lstat(path);
  if ((directory ? !stat.isDirectory() : !stat.isFile()) || stat.isSymbolicLink()
      || stat.uid !== process.getuid!() || (stat.mode & 0o022) !== 0
      || (await realpath(path)) !== path) {
    throw new Error(`unsafe pilot path: ${path}`);
  }
}

function expectedBots(layout: Layout) {
  return JSON.stringify([{
    larkAppId: layout.botId, name: '隔离试验 Bot', cliId: 'codex',
    apiOnly: true, localIdentity: true, backendType: 'pty', workingDir: join(layout.root, 'work'),
  }], null, 2) + '\n';
}

async function existing(layout: Layout, requiresSealedConfig = true): Promise<LaneIdentity> {
  await safePath(layout.root, true);
  if (((await lstat(layout.root)).mode & 0o077) !== 0) throw new Error('pilot root must be private (0700)');
  await safePath(layout.marker, false);
  const identity = JSON.parse(await readFile(layout.marker, 'utf8')) as LaneIdentity;
  if (!identity || identity.version !== VERSION || identity.lane !== layout.lane
      || identity.checkout !== layout.checkout) throw new Error('pilot marker does not match this checkout and lane');
  pilotPorts(identity.basePort);
  for (const path of layout.paths) await safePath(join(layout.root, path), true);
  if (requiresSealedConfig) {
    for (const path of ['bots.json', '.env']) await safePath(join(layout.config, path), false);
    // Do not allow a sandbox preview launcher to silently turn into a live bot.
    if (await readFile(join(layout.config, 'bots.json'), 'utf8') !== expectedBots(layout)
        || (await readFile(join(layout.config, '.env'), 'utf8')).trim() !== '') {
      throw new Error('the pilot registry or .env was changed; restore it rather than starting a real Bot here');
    }
    for (const name of BLOCKED_PILOT_BIN) {
      const shim = join(layout.root, 'bin', name);
      await safePath(shim, false);
      if (await readFile(shim, 'utf8') !== BLOCKED_PILOT_SCRIPT) throw new Error('the pilot command fence was changed');
    }
  }
  for (const path of ['fleet-state.json', '.dashboard-port', '.data-dir']) {
    try { await safePath(join(layout.config, path), false); } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }
  return identity;
}

async function initialize(layout: Layout, basePort: number) {
  pilotPorts(basePort);
  // Atomic mkdir is the ownership boundary. Never adopt an unmarked directory.
  try { await mkdir(layout.root, { mode: 0o700 }); } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    const identity = await existing(layout);
    if (identity.basePort !== basePort) throw new Error('lane already uses another port block');
    return identity;
  }
  for (const path of layout.paths) await mkdir(join(layout.root, path), { mode: 0o700 });
  await writeFile(join(layout.config, 'bots.json'), expectedBots(layout), { mode: 0o600, flag: 'wx' });
  await writeFile(join(layout.config, '.env'), '', { mode: 0o600, flag: 'wx' });
  // Bypass system PATH wrappers in this synthetic PTY lane, including a
  // bare botmux that might otherwise resolve to the machine's installation.
  for (const bin of BLOCKED_PILOT_BIN) {
    await writeFile(join(layout.root, 'bin', bin), BLOCKED_PILOT_SCRIPT, { mode: 0o700, flag: 'wx' });
  }
  const marker: LaneIdentity = { version: VERSION, checkout: layout.checkout, lane: layout.lane, basePort };
  await writeFile(layout.marker, JSON.stringify(marker) + '\n', { mode: 0o600, flag: 'wx' });
  return marker;
}

type Status = { supervisorAlive: boolean; rows: Array<{ appId: string; name: string; pid: number; status: string; alive: boolean }> };

async function fleet<T>(layout: Layout, identity: LaneIdentity, command: 'status' | 'start' | 'stop'): Promise<T> {
  const runtime = process.execPath;
  const dist = join(layout.checkout, 'dist');
  const entry = join(dist, 'index-supervisor.js');
  const core = join(dist, 'core', 'fleet-runtime.js');
  try {
    await safePath(dist, true);
    await safePath(entry, false);
    await safePath(core, false);
  } catch { throw new Error('build this checkout with bun run build before running the isolated fleet'); }
  const laneArg = '--botmux-dev-lane=' + createHash('sha256').update(layout.root).digest('hex');
  const { stdout } = await exec(runtime, ['--no-env-file', '-e', `
    import { spawn } from 'node:child_process';
    import { closeSync, openSync } from 'node:fs';
    import { once } from 'node:events';
    const f = await import(${JSON.stringify(pathToFileURL(core).href)});
    const lane = ${JSON.stringify(laneArg)};
    const action = ${JSON.stringify(command)};
    const current = f.liveSupervisorTarget();
    if (current && !current.commandLine?.endsWith(' ' + lane)) throw new Error('supervisor belongs to another lane');
    if (action === 'start' && !current) {
      const { O_WRONLY, O_CREAT, O_APPEND, O_NOFOLLOW } = (await import('node:fs')).constants;
      const logFlags = O_WRONLY | O_CREAT | O_APPEND | O_NOFOLLOW;
      const out = openSync('logs/supervisor-out.log', logFlags, 0o600);
      let err;
      try {
        err = openSync('logs/supervisor-err.log', logFlags, 0o600);
        const child = spawn(process.execPath, ['--no-env-file', '--enable-source-maps', ${JSON.stringify(entry)}, lane],
          { cwd: process.cwd(), detached: true, stdio: ['ignore', out, err], env: f.resolveFleetDaemonEnv() });
        await once(child, 'spawn');
        child.unref();
        console.log(JSON.stringify({ action: 'started', supervisorPid: child.pid }));
      } finally {
        closeSync(out);
        if (err !== undefined) closeSync(err);
      }
    } else if (action === 'start') console.log(JSON.stringify({ action: 'already-running' }));
    else console.log(JSON.stringify(action === 'status' ? f.readFleetStatus() : f.stopFleet(30_000)));
  `], { cwd: layout.config, env: pilotEnvironment(layout.root, runtime, identity.basePort), timeout: 38_000 });
  // A unique lane token ties the kernel-attested command line to this checkout
  // and private root before the ordinary fleet layer sends any signal.
  return JSON.parse(stdout.trim().split('\n').at(-1)!);
}

async function requirePortsFree(basePort: number) {
  const { dashboard, ipc, web } = pilotPorts(basePort);
  const claimed: ReturnType<typeof createServer>[] = [];
  try {
    for (const port of [
      ...Array.from({ length: MAX_DASHBOARD_PROBE + 1 }, (_, i) => dashboard + i),
      ipc,
      ...Array.from({ length: MAX_TERMINAL_PROXY_PROBE + 1 }, (_, i) => web + i),
    ]) {
      const server = createServer();
      await new Promise<void>((resolve, reject) => {
        server.once('error', () => reject(new Error(`pilot port ${port} is occupied; choose a different port block when initializing a new lane`)));
        server.listen({ host: LOCAL, port, exclusive: true }, resolve);
      });
      claimed.push(server);
    }
  } finally {
    await Promise.all(claimed.map(server => new Promise<void>(resolve => server.close(() => resolve()))));
  }
}

async function dashboardUrl(layout: Layout, identity: LaneIdentity) {
  const marker = join(layout.config, '.dashboard-port');
  await safePath(marker, false);
  if ((await readFile(marker, 'utf8')).trim() !== String(identity.basePort)) {
    throw new Error('dashboard did not bind the requested loopback port');
  }
  return `http://${LOCAL}:${identity.basePort}`;
}

async function waitReady(layout: Layout, identity: LaneIdentity) {
  const deadline = Date.now() + 12_000;
  while (Date.now() < deadline) {
    const status = await fleet<Status>(layout, identity, 'status');
    const bot = status.rows.find(row => row.appId === layout.botId && row.alive && row.status === 'online');
    const dashboard = status.rows.find(row => row.name === 'botmux-dashboard' && row.alive && row.status === 'online');
    if (status.supervisorAlive && bot && dashboard) {
      try {
        const url = await dashboardUrl(layout, identity);
        const descriptor = join(layout.config, 'data', 'dashboard-daemons', layout.botId + '.json');
        await safePath(descriptor, false);
        const actual = JSON.parse(await readFile(descriptor, 'utf8'));
        if (actual.larkAppId === layout.botId && actual.pid === bot.pid
          && actual.ipcPort === pilotPorts(identity.basePort).ipc) return url;
      } catch { /* not ready yet */ }
    }
    await new Promise(resolve => setTimeout(resolve, 150));
  }
  throw new Error('isolated fleet did not become ready; see its private logs');
}

function parse(args: string[]) {
  const [command, laneFlag, lane, baseFlag, base] = args;
  if (!['init', 'start', 'status', 'stop', 'url'].includes(command) || laneFlag !== '--lane'
      || !lane || args.length > 5 || (args.length !== 3 && (command !== 'init' || args.length !== 5 || baseFlag !== '--base-port'))) {
    throw new Error('usage: bun --no-env-file scripts/dev-isolated.ts <init|start|status|stop|url> --lane <name> [--base-port <port> on init]');
  }
  return { command, lane, basePort: base === undefined ? 42300 : /^[0-9]+$/.test(base) ? Number(base) : NaN };
}

async function main(argv: string[]) {
  const { command, lane, basePort } = parse(argv);
  const layout = await getLayout(lane);
  if (command === 'init') {
    const identity = await initialize(layout, basePort);
    console.log(JSON.stringify({ lane, root: layout.root, ports: pilotPorts(identity.basePort), botId: layout.botId }));
    return;
  }
  // Status/stop use the attested process-only path even if someone edited
  // the synthetic registry while the fleet was up. Starting or resolving an
  // authenticated dashboard link must still use the sealed configuration.
  const sealed = command === 'start' || command === 'url';
  await existing(layout, sealed);
  await withFileLock(join(layout.root, 'launcher'), async () => {
    const identity = await existing(layout, sealed);
    if (command === 'status') {
      console.log(JSON.stringify({ root: layout.root, ports: pilotPorts(identity.basePort),
        ...(await fleet<Status>(layout, identity, 'status')) }));
    } else if (command === 'start') {
      if (!(await fleet<Status>(layout, identity, 'status')).supervisorAlive) {
        await requirePortsFree(identity.basePort);
        await rm(join(layout.config, '.dashboard-port'), { force: true });
        await rm(join(layout.config, 'data', 'dashboard-daemons', layout.botId + '.json'), { force: true });
        await fleet(layout, identity, 'start');
      }
      try { console.log(await waitReady(layout, identity)); } catch (error) {
        await fleet(layout, identity, 'stop').catch(() => {});
        throw error;
      }
    } else if (command === 'stop') {
      const result = await fleet<{ action: string }>(layout, identity, 'stop');
      if (result.action === 'timeout') throw new Error('cannot confirm isolated supervisor stopped; inspect status and logs');
      console.log(JSON.stringify(result));
    } else {
      if (!(await fleet<Status>(layout, identity, 'status')).supervisorAlive) throw new Error('isolated supervisor is not running');
      const url = await dashboardUrl(layout, identity);
      // Only the verified private port can be read by the current-link CLI.
      const { stdout } = await exec(process.execPath, ['--no-env-file', join(layout.checkout, 'dist/cli.js'), 'dashboard', 'current'],
        { cwd: layout.config, env: pilotEnvironment(layout.root, process.execPath, identity.basePort), timeout: 10_000 });
      const link = stdout.match(/http:\/\/127\.0\.0\.1:[0-9]+\/\?t=[^\s]+/)?.[0];
      if (!link || !link.startsWith(url + '/?t=')) throw new Error('no authenticated link for the private dashboard port');
      console.log(link);
    }
  }, { maxWaitMs: 50_000 });
}

if (import.meta.main) main(process.argv.slice(2)).catch(error => {
  console.error(`dev-isolated: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
