// Lifecycle test of the REAL BotService logic (import, install gate, start/stop/restart/delete, recovery, concurrency) for
// Node.js and Python bots at the same time. MOCKED: the database (in-memory stub of exactly the SQL BotService issues)
// and Docker (FakeRuntime). REAL: filesystem, ZIP extraction, project analysis, version selection, install/verify gate, locking.
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it } from 'vitest';
import { BotService } from '../src/botService';
import { loadConfig } from '../src/config';
import { encryptSecret } from '../src/crypto';
import { extractZip } from '../src/fsafe';
import { FakeRuntime } from './helpers/fakeRuntime';
import { makeZip } from './helpers/zip';

const MASTER = 'a'.repeat(64); const OWNER = 'owner-1';
const N = 'aaaaaaaa-0000-0000-0000-000000000001'; const P = 'bbbbbbbb-0000-0000-0000-000000000002'; // BotService requires UUID ids
const TOKEN = ['MTIzNDU2Nzg5MDEyMzQ1Njc4', 'GabcDe', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('.');
let dir: string; let rt: LifeRuntime; let svc: BotService; let rows: Record<string, any>; let logs: { id: string; stream: string; line: string }[]; let history: any[];

/** Docker stand-in whose install() is slow (to expose races) and writes realistic artefacts. */
class LifeRuntime extends FakeRuntime {
  active = 0; maxActive = 0; failFor = new Set<string>();
  async install(s: any, on: (l: string) => void) {
    this.active++; this.maxActive = Math.max(this.maxActive, this.active); this.installs.push(s.botId); this.installSpecs.push(s);
    try {
      await new Promise((r) => setTimeout(r, 25));
      if (this.failFor.has(s.botId)) throw new Error('simulated install failure');
      const proj = path.join(dir, 'bots', s.botId, 'src', s.projectDir ?? '');
      if (s.runtime === 'python') { await fs.mkdir(path.join(proj, '.venv/lib/python3.12/site-packages/discord_py-2.4.0.dist-info'), { recursive: true }); await fs.mkdir(path.join(proj, '.venv/bin'), { recursive: true }); await fs.symlink('/usr/local/bin/python', path.join(proj, '.venv/bin/python')); }
      else for (const d of ['discord.js', 'dotenv']) { await fs.mkdir(path.join(proj, 'node_modules', d), { recursive: true }); await fs.writeFile(path.join(proj, 'node_modules', d, 'package.json'), '{}'); }
      on('installed');
    } finally { this.active--; }
  }
}

/** In-memory implementation of the statements BotService executes. */
function fakeDb() {
  return {
    async query(sql: string, p: any[] = []) {
      const R = (rs: any[]) => ({ rows: rs });
      if (sql.includes('JOIN bot_configs')) {
        if (sql.includes("desired_state = 'running'")) return R(Object.values(rows).filter((r) => r.desired_state === 'running'));
        if (sql.includes('b.id = $1')) return R(Object.values(rows).filter((r) => r.id === p[0] && (p[1] === undefined || r.owner_id === p[1])));
        return R(Object.values(rows).filter((r) => r.owner_id === p[0]));
      }
      if (sql.includes('UPDATE bot_processes')) { const r = rows[p[0]]; if (!r) return R([]); if (p[1]) r.desired_state = p[1]; if (p[2]) r.proc_status = p[2]; if (p[3]) r.last_error = p[4]; if (p[8]) r.last_exit_code = p[9]; if (p[10] != null) r.restart_count = p[10]; return R([]); }
      if (sql.includes('detected_version=NULL')) { rows[p[0]].runtime = p[1]; rows[p[0]].detected_version = null; return R([]); }
      if (sql.includes('SET detected_version')) { rows[p[0]].detected_version = p[1]; return R([]); }
      if (sql.includes('SET runtime=$2, detected_version=$3')) { rows[p[0]].runtime = p[1]; rows[p[0]].detected_version = p[2]; return R([]); }
      if (sql.includes('SET project_dir')) { rows[p[0]].project_dir = p[1]; return R([]); }
      if (sql.includes('SET entry_file=$2, start_command=COALESCE')) { rows[p[0]].entry_file = p[1]; if (p[2]) rows[p[0]].start_command = p[2]; return R([]); }
      if (sql.includes('UPDATE bots SET source_type')) { rows[p[0]].source_type = p[1]; rows[p[0]].source_url = p[2]; return R([]); }
      if (sql.includes('INSERT INTO import_history')) { history.push({ method: p[2], status: p[4], error: p[6] }); return R([]); }
      if (sql.includes('SELECT token_enc')) return R([{ token_enc: rows[p[0]].token_enc }]);
      if (sql.includes('FROM settings')) return R([]);
      if (sql.includes('max(ts)')) return R([{ ts: null }]);
      if (sql.includes('DELETE FROM bots')) { delete rows[p[0]]; return R([]); }
      throw new Error('unexpected SQL in test stub: ' + sql.slice(0, 80));
    },
  } as any;
}

const addBot = async (id: string) => {
  rows[id] = { id, owner_id: OWNER, name: id, application_id: '123456789012345678', source_type: null, source_url: null, created_at: new Date().toISOString(), start_command: 'npm start', entry_file: null, env_enc: null,
    allow_install_scripts: false, memory_mb: null, cpus: null, node_version: null, project_dir: '', runtime: 'node', python_version: null, detected_version: null,
    desired_state: 'stopped', proc_status: 'offline', last_error: null, last_exit_code: null, restart_count: 0, token_enc: encryptSecret(TOKEN, MASTER) };
  await fs.mkdir(path.join(dir, 'bots', id, 'data'), { recursive: true });
};
const importZip = (id: string, files: Parameters<typeof makeZip>[0]) => svc.installSource(OWNER, id, 'zip', 'test.zip', async (staging) => { const z = path.join(dir, `${id}.zip`); await fs.writeFile(z, makeZip(files)); await extractZip(z, staging); });
const NODE_ZIP = [{ name: 'README.md', data: 'x' }, { name: 'lcb/package.json', data: JSON.stringify({ main: 'index.js', scripts: { start: 'node index.js' }, engines: { node: '>=22.9.0' }, dependencies: { 'discord.js': '^14.0.0', dotenv: '^16' } }) }, { name: 'lcb/index.js', data: '1' }];
const PY_ZIP = [{ name: 'pybot/requirements.txt', data: 'discord.py>=2.3\n' }, { name: 'pybot/bot.py', data: 'print(1)' }, { name: 'pybot/.env', data: 'TOKEN=x\n' }];
const exists = (p: string) => fs.stat(p).then(() => true, () => false);

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'itz-life-')); rt = new LifeRuntime(); rows = {}; logs = []; history = [];
  const hub: any = Object.assign(new EventEmitter(), { publish: (id: string, stream: string, line: string) => { logs.push({ id, stream, line }); hub.emit('log', { botId: id, stream, line }); }, setRedactor() {}, forget() {} });
  svc = new BotService({ db: fakeDb(), runtime: rt, hub, cfg: loadConfig({ NODE_ENV: 'test', DATABASE_URL: 'x', JWT_SECRET: 'x'.repeat(40), MASTER_KEY: MASTER, DATA_DIR: dir, START_PROBE_MS: '50' } as any) });
  await addBot(N); await addBot(P);
});

describe('import (real ZIP extraction + analysis, mocked DB)', () => {
  it('imports a Python ZIP: runtime, start command, version stored; .env removed; Node bot untouched', async () => {
    const r = await importZip(P, PY_ZIP);
    expect(r.analysis).toMatchObject({ runtime: 'python', suggestedStartCommand: 'python bot.py', projectDir: '', runtimeVersion: '3.12', depsFile: 'requirements.txt' });
    expect(rows[P]).toMatchObject({ runtime: 'python', start_command: 'python bot.py', entry_file: 'bot.py', project_dir: '', detected_version: '3.12', source_type: 'zip' });
    expect(await exists(path.join(dir, `bots/${P}/src/.env`))).toBe(false); expect(r.analysis.envKeysFound).toEqual(['TOKEN']);
    expect(rows[N].runtime).toBe('node'); expect(rows[N].start_command).toBe('npm start');
  });
  it('imports a Node ZIP as before (engines >=22.9 → Node 22, npm start)', async () => {
    const r = await importZip(N, NODE_ZIP);
    expect(r.analysis).toMatchObject({ runtime: 'node', suggestedStartCommand: 'npm start', runtimeVersion: '22', nodeMajor: 22, projectDir: 'lcb' });
    expect(rows[N]).toMatchObject({ runtime: 'node', start_command: 'npm start', project_dir: 'lcb', detected_version: '22' });
  });
  it('a corrupt or hostile ZIP is rejected, recorded, and leaves existing source intact', async () => {
    await importZip(P, PY_ZIP);
    await expect(svc.installSource(OWNER, P, 'zip', 'bad.zip', async (st) => { const z = path.join(dir, 'bad.zip'); await fs.writeFile(z, 'not a zip'); await extractZip(z, st); })).rejects.toMatchObject({ code: 'ZIP_INVALID' });
    await expect(importZip(P, [{ name: '../../evil.py', data: 'x' }])).rejects.toMatchObject({ code: 'ZIP_PATH_TRAVERSAL' });
    expect(history.filter((h) => h.status === 'failed').length).toBe(2); expect(await exists(path.join(dir, `bots/${P}/src/bot.py`))).toBe(true); expect(await exists(path.join(dir, 'evil.py'))).toBe(false);
  });
  it('re-importing a different language resets the start command; same language keeps a custom one', async () => {
    await importZip(N, NODE_ZIP); rows[N].start_command = 'node custom.js'; await importZip(N, NODE_ZIP); expect(rows[N].start_command).toBe('node custom.js');
    await importZip(N, PY_ZIP); expect(rows[N]).toMatchObject({ runtime: 'python', start_command: 'python bot.py' });
  });
});

describe('project sub-folders', () => {
  it('a Python project inside a sub-folder (next to other files) is detected, installed and started from there', async () => {
    const r = await importZip(P, [{ name: 'README.md', data: 'x' }, { name: 'app/requirements.txt', data: 'discord.py\n' }, { name: 'app/main.py', data: 'x' }]);
    expect(r.analysis).toMatchObject({ runtime: 'python', projectDir: 'app', suggestedStartCommand: 'python main.py' });
    await svc.start(OWNER, P);
    expect(rt.containers.get(P)!.spec).toMatchObject({ projectDir: 'app', runtime: 'python' });
    expect(await exists(path.join(dir, `bots/${P}/src/app/.venv`))).toBe(true); expect(await exists(path.join(dir, `bots/${P}/src/.venv`))).toBe(false);
  });
});

describe('start / stop / restart', () => {
  it('Python bot: start → online on the python image → stop → restart → duplicate start rejected', async () => {
    await importZip(P, PY_ZIP);
    const b = await svc.start(OWNER, P);
    expect(b.status).toBe('online'); expect(b.depsInstalled).toBe(true); expect(b.config).toMatchObject({ runtime: 'python', detectedVersion: '3.12' });
    expect(rt.containers.get(P)!.spec).toMatchObject({ runtime: 'python', image: 'python:3.12-slim', startCommand: 'python bot.py', projectDir: '' });
    expect(rt.containers.get(P)!.spec.env.DISCORD_TOKEN).toBe(TOKEN);
    await expect(svc.start(OWNER, P)).rejects.toMatchObject({ code: 'ALREADY_RUNNING' });
    expect((await svc.stop(OWNER, P)).status).toBe('offline'); expect(rt.containers.get(P)!.running).toBe(false);
    const again = await svc.restart(OWNER, P); expect(again.status).toBe('online'); expect(rt.containers.get(P)!.running).toBe(true);
    expect(rt.installs.length).toBe(1); // dependencies were not reinstalled
    expect(logs.filter((l) => l.id === P).map((l) => l.line).join('\n')).toMatch(/Runtime: Python 3\.12[\s\S]*Dependencies installed and verified[\s\S]*Stopping bot[\s\S]*Restart requested/);
  });
  it('Node bot (LCB-style): Node 22 image, project sub-folder, start, restart, stop', async () => {
    await importZip(N, NODE_ZIP);
    const b = await svc.start(OWNER, N); expect(b.status).toBe('online');
    expect(rt.containers.get(N)!.spec).toMatchObject({ runtime: 'node', image: 'node:22-alpine', startCommand: 'npm start', projectDir: 'lcb' });
    expect((await svc.restart(OWNER, N)).status).toBe('online'); expect((await svc.stop(OWNER, N)).status).toBe('offline');
  });
  it('failed Python install aborts the start: status error, no container, clear message', async () => {
    await importZip(P, PY_ZIP); rt.failFor.add(P);
    await expect(svc.start(OWNER, P)).rejects.toMatchObject({ code: 'INSTALL_FAILED' });
    expect(rt.containers.has(P)).toBe(false); expect(rows[P]).toMatchObject({ proc_status: 'error', desired_state: 'stopped' }); expect(rows[P].last_error).toMatch(/NOT started/);
  });
  it('a missing Python dependency reported by the verifier prevents the start', async () => {
    await importZip(P, PY_ZIP); rt.verifyResult = { ok: false, problems: ['discord.py: not installed'], lines: ['PROBLEM discord.py: not installed'] };
    await expect(svc.start(OWNER, P)).rejects.toMatchObject({ code: 'INSTALL_FAILED' }); expect(rt.containers.has(P)).toBe(false);
  });
  it('a bot that exits right after start is reported as failed (Python traceback diagnosis)', async () => {
    await importZip(P, PY_ZIP);
    const orig = rt.start.bind(rt); rt.start = async (spec: any) => { const id = await orig(spec); queueMicrotask(() => { (svc as any).d.hub.emit('log', { botId: P, stream: 'stderr', line: "ModuleNotFoundError: No module named 'requests'" }); rt.containers.get(P)!.running = false; }); return id; };
    await expect(svc.start(OWNER, P)).rejects.toMatchObject({ code: 'BOT_EXITED_EARLY' });
    expect(rows[P].last_error).toMatch(/Missing Python package "requests"/); expect(rt.containers.has(P)).toBe(false);
  });
});

describe('Node.js and Python at the same time', () => {
  it('start both concurrently: separate images/dirs, installs serialized, no cross-contamination', async () => {
    await importZip(N, NODE_ZIP); await importZip(P, PY_ZIP);
    const [n, p] = await Promise.all([svc.start(OWNER, N), svc.start(OWNER, P)]);
    expect(n.status).toBe('online'); expect(p.status).toBe('online');
    expect(rt.maxActive).toBe(1); // installs never overlap (protects small servers)
    expect(rt.containers.get(N)!.spec.image).toBe('node:22-alpine'); expect(rt.containers.get(P)!.spec.image).toBe('python:3.12-slim');
    expect(await exists(path.join(dir, `bots/${P}/src/.venv`))).toBe(true); expect(await exists(path.join(dir, `bots/${P}/src/node_modules`))).toBe(false);
    expect(await exists(path.join(dir, `bots/${N}/src/lcb/node_modules`))).toBe(true); expect(await exists(path.join(dir, `bots/${N}/src/lcb/.venv`))).toBe(false);
    expect(rt.containers.get(P)!.spec.env.TOKEN).toBe(TOKEN);
  });
  it('stopping, restarting or failing one bot does not affect the other', async () => {
    await importZip(N, NODE_ZIP); await importZip(P, PY_ZIP); await Promise.all([svc.start(OWNER, N), svc.start(OWNER, P)]);
    await svc.stop(OWNER, P); expect(rt.containers.get(N)!.running).toBe(true);
    await svc.restart(OWNER, N); expect(rt.containers.get(P)!.running).toBe(false);
    rt.failFor.add(P); await fs.rm(path.join(dir, `bots/${P}/src/.venv`), { recursive: true }); await expect(svc.start(OWNER, P)).rejects.toMatchObject({ code: 'INSTALL_FAILED' });
    expect((await svc.get(OWNER, N)).status).toBe('online');
  });
  it('concurrent start requests for the same bot create exactly one container', async () => {
    await importZip(P, PY_ZIP);
    const res = await Promise.allSettled([svc.start(OWNER, P), svc.start(OWNER, P), svc.start(OWNER, P)]);
    expect(res.filter((r) => r.status === 'fulfilled').length).toBe(1); expect(rt.installs.filter((i) => i === P).length).toBe(1);
  });
  it('monitor recovers missing containers of both runtimes after a server restart', async () => {
    await importZip(N, NODE_ZIP); await importZip(P, PY_ZIP); await Promise.all([svc.start(OWNER, N), svc.start(OWNER, P)]);
    rt.containers.clear(); await svc.tick();
    expect(rt.containers.get(N)?.running).toBe(true); expect(rt.containers.get(P)?.running).toBe(true);
    expect(rt.containers.get(P)!.spec.runtime).toBe('python');
  });
  it('deleting a Python bot removes its container and files but not the Node bot', async () => {
    await importZip(N, NODE_ZIP); await importZip(P, PY_ZIP); await Promise.all([svc.start(OWNER, N), svc.start(OWNER, P)]);
    await svc.delete(OWNER, P); expect(rt.containers.has(P)).toBe(false); expect(await exists(path.join(dir, `bots/${P}`))).toBe(false);
    expect(rt.containers.get(N)!.running).toBe(true); expect(await exists(path.join(dir, `bots/${N}/src/lcb/index.js`))).toBe(true);
  });
});

describe('runtime configuration', () => {
  it('changing the language requires a matching start command and validates it per runtime', async () => {
    await expect(svc.updateConfig(OWNER, N, { runtime: 'python' })).rejects.toMatchObject({ code: 'START_COMMAND_REQUIRED' });
    await expect(svc.updateConfig(OWNER, N, { runtime: 'python', startCommand: 'npm start' })).rejects.toMatchObject({ code: 'INVALID_START_COMMAND' });
  });
  it('python version override is validated against the server list', async () => {
    await expect(svc.updateConfig(OWNER, P, { pythonVersion: '2.7' })).rejects.toMatchObject({ code: 'PYTHON_VERSION_UNSUPPORTED' });
  });
});
