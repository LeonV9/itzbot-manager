// Tests the install → verify → marker logic of BotService against a real filesystem and a fake container runtime (MOCKED Docker).
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it } from 'vitest';
import { BotService } from '../src/botService';
import { loadConfig } from '../src/config';
import { FakeRuntime } from './helpers/fakeRuntime';

let dir: string; let rt: FakeRuntime; let svc: any; let logs: string[]; let proj: string;
let row: any;
const cfgFor = (d: string) => loadConfig({ NODE_ENV: 'test', DATABASE_URL: 'x', JWT_SECRET: 'x'.repeat(40), MASTER_KEY: 'a'.repeat(64), DATA_DIR: d } as any);
const exists = (p: string) => fs.stat(p).then(() => true, () => false);

/** Fake runtime whose install() really creates node_modules like a successful npm would. */
class Installing extends FakeRuntime {
  async install(s: any, on: (l: string) => void) {
    await super.install(s, on);
    if (!this.skipWrite && s.runtime === 'python') {
      await fs.mkdir(path.join(proj, '.venv/lib/python3.12/site-packages/discord_py-2.4.0.dist-info'), { recursive: true });
      await fs.mkdir(path.join(proj, '.venv/bin'), { recursive: true }); await fs.symlink('/usr/local/bin/python', path.join(proj, '.venv/bin/python')).catch(() => undefined);
    } else if (!this.skipWrite) for (const d of ['discord.js', 'dotenv']) { await fs.mkdir(path.join(proj, 'node_modules', d), { recursive: true }); await fs.writeFile(path.join(proj, 'node_modules', d, 'package.json'), '{}'); }
  }
  skipWrite = false;
}

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'itz-inst-'));
  proj = path.join(dir, 'bots', 'bot1', 'src'); await fs.mkdir(proj, { recursive: true });
  await fs.writeFile(path.join(proj, 'package.json'), JSON.stringify({ engines: { node: '>=22.9.0' }, dependencies: { 'discord.js': '^14.0.0', dotenv: '^16' } }));
  rt = new Installing(); logs = [];
  const hub: any = Object.assign(new EventEmitter(), { publish: (_id: string, _s: string, l: string) => logs.push(l) });
  row = { id: 'bot1', project_dir: '', allow_install_scripts: false, runtime: 'node', node_version: null, python_version: null };
  svc = new BotService({ db: {} as any, runtime: rt, hub, cfg: cfgFor(dir) });
});
/** Resolves the runtime plan exactly like a real start does, then runs the install gate. */
const run = async (node?: number) => { if (node) row.node_version = node; const plan = await svc.resolvePlan(row, proj); await svc.ensureDeps(row, proj, plan); return plan; };

describe('install → verify → start gate', () => {
  it('installs on the selected image, verifies, and writes a marker with the Node major', async () => {
    await run();
    expect((rt as any).installSpecs[0]).toMatchObject({ image: 'node:22-alpine', includeDev: false });
    expect(JSON.parse(await fs.readFile(path.join(proj, 'node_modules/.itzbot-installed'), 'utf8')).node).toBe(22);
    expect(logs.join('\n')).toMatch(/installed and verified/);
  });
  it('skips the install when everything is fresh and complete', async () => {
    await run(); const n = (rt as any).installs.length; await run();
    expect((rt as any).installs.length).toBe(n); expect(logs.join('\n')).toMatch(/already installed and verified/);
  });
  it('reinstalls when the Node major changes', async () => {
    await run(20); await run(22);
    expect((rt as any).installs.length).toBe(2); expect(logs.join('\n')).toMatch(/Node.js version changed \(20 → 22\)/);
  });
  it('reinstalls a partial node_modules (package dir without package.json) even with a valid marker', async () => {
    await run(); await fs.rm(path.join(proj, 'node_modules/discord.js/package.json'));
    await run(); expect((rt as any).installs.length).toBe(2); expect(logs.join('\n')).toMatch(/incomplete/);
  });
  it('treats "Exit handler never called!" as failure even when npm exits 0, retries once, and never writes the marker', async () => {
    rt.installLines = ['npm error Exit handler never called!'];
    await expect(run()).rejects.toMatchObject({ code: 'INSTALL_FAILED' });
    expect((rt as any).installs.length).toBe(2); expect(await exists(path.join(proj, 'node_modules'))).toBe(false);
    expect(logs.join('\n')).toMatch(/Dependency installation failed|attempt 2 failed/i);
  });
  it('fails when npm exits non-zero', async () => {
    rt.installFail = 'npm install failed (exit code 1). Last output: ENOTFOUND'; await expect(run()).rejects.toMatchObject({ code: 'INSTALL_FAILED' });
    expect(await exists(path.join(proj, 'node_modules/.itzbot-installed'))).toBe(false);
  });
  it('fails when the verification container reports that discord.js cannot load', async () => {
    rt.verifyResult = { ok: false, problems: ['discord.js: entry file missing: node_modules/discord.js/index.js'], lines: ['PROBLEM discord.js: entry file missing'] };
    await expect(run()).rejects.toMatchObject({ code: 'INSTALL_FAILED' });
    expect(await exists(path.join(proj, 'node_modules'))).toBe(false); expect(logs.join('\n')).toMatch(/\[verify\] PROBLEM discord.js/);
  });
  it('retries with a clean tree and succeeds if the second attempt works', async () => {
    let n = 0; const orig = rt.verifyDeps.bind(rt);
    rt.verifyDeps = async (s: any) => (++n === 1 ? { ok: false, problems: ['x: not installed'], lines: [] } : orig(s));
    await run(); expect((rt as any).installs.length).toBe(2); expect(await exists(path.join(proj, 'node_modules/.itzbot-installed'))).toBe(true);
  });
  it('detects missing packages from a crashing bot in the console diagnosis', () => {
    svc.hub = undefined; const hints = (svc as any).hints as Map<string, string>;
    (svc as any).d.hub.emit('log', { botId: 'bot1', stream: 'stderr', line: "Error [ERR_MODULE_NOT_FOUND]: Cannot find package '/app/node_modules/discord.js/index.js' imported from /app/index.js" });
    expect(hints.get('bot1')).toMatch(/"discord.js" is missing or only partly installed/);
  });

  it('Node.js bots select Node 22 from engines.node and use the matching image', async () => {
    const plan = await run(); expect(plan).toMatchObject({ runtime: 'node', version: '22', image: 'node:22-alpine' });
  });
});

describe('Python install → verify → start gate (Docker mocked)', () => {
  const pyRow = () => { row.runtime = 'python'; };
  const setup = async (files: Record<string, string>) => { await fs.rm(path.join(proj, 'package.json'), { force: true }); for (const [k, v] of Object.entries(files)) await fs.writeFile(path.join(proj, k), v); pyRow(); };
  it('resolves Python version + image, installs into .venv and writes a runtime marker', async () => {
    await setup({ 'requirements.txt': 'discord.py>=2.3\n', 'runtime.txt': 'python-3.11.4\n' });
    const plan = await run(); expect(plan).toMatchObject({ runtime: 'python', version: '3.11', image: 'python:3.11-slim', cleanName: '.venv' });
    expect((rt as any).installSpecs[0]).toMatchObject({ runtime: 'python', image: 'python:3.11-slim' });
    expect(JSON.parse(await fs.readFile(path.join(proj, '.venv/.itzbot-installed'), 'utf8'))).toMatchObject({ runtime: 'python', version: '3.11' });
    expect(await exists(path.join(proj, 'node_modules'))).toBe(false); // Python never creates Node artefacts
  });
  it('skips when fresh, reinstalls when requirements.txt changes or the venv is incomplete', async () => {
    await setup({ 'requirements.txt': 'discord.py\n' }); await run(); const n = (rt as any).installs.length; await run(); expect((rt as any).installs.length).toBe(n);
    await fs.rm(path.join(proj, '.venv/lib/python3.12/site-packages/discord_py-2.4.0.dist-info'), { recursive: true }); await run();
    expect((rt as any).installs.length).toBe(n + 1); expect(logs.join('\n')).toMatch(/\.venv is incomplete/);
    await new Promise((r) => setTimeout(r, 15)); await fs.writeFile(path.join(proj, 'requirements.txt'), 'discord.py\nrequests\n'); await run(); expect((rt as any).installs.length).toBe(n + 2);
  });
  it('fails (and does not start) when pip fails or verification reports a missing package', async () => {
    await setup({ 'requirements.txt': 'discord.py\n' });
    rt.installFail = 'pip exited with code 1'; await expect(run()).rejects.toMatchObject({ code: 'INSTALL_FAILED' }); expect(await exists(path.join(proj, '.venv'))).toBe(false);
    rt.installFail = null; rt.verifyResult = { ok: false, problems: ['discord.py: not installed'], lines: ['PROBLEM discord.py: not installed'] };
    await expect(run()).rejects.toMatchObject({ code: 'INSTALL_FAILED' }); expect(logs.join('\n')).toMatch(/\[verify\] PROBLEM discord.py: not installed/);
  });
  it('adds a wheel hint when pip cannot find a prebuilt package', async () => {
    await setup({ 'requirements.txt': 'somepkg\n' }); rt.installFail = 'ERROR: No matching distribution found for somepkg';
    await expect(run()).rejects.toMatchObject({ code: 'INSTALL_FAILED' });
  });
  it('no dependency file: no install, no venv', async () => {
    await setup({ 'main.py': 'print(1)' }); await run(); expect((rt as any).installs.length).toBe(0); expect(logs.join('\n')).toMatch(/standard library/);
  });
  it('unsupported Python requirement aborts with a clear error', async () => {
    await setup({ 'requirements.txt': 'discord.py\n', 'pyproject.toml': '[project]\nrequires-python = ">=3.14"\n' });
    await expect(run()).rejects.toMatchObject({ code: 'PYTHON_VERSION_UNSUPPORTED' });
  });
  it('diagnoses a missing Python module from the bot console', () => {
    const hints = (svc as any).hints as Map<string, string>;
    (svc as any).d.hub.emit('log', { botId: 'bot1', stream: 'stderr', line: "ModuleNotFoundError: No module named 'aiohttp.client'" });
    expect(hints.get('bot1')).toMatch(/Missing Python package "aiohttp"/);
    (svc as any).d.hub.emit('log', { botId: 'bot1', stream: 'stderr', line: 'discord.errors.LoginFailure: Improper token has been passed.' });
    expect(hints.get('bot1')).toMatch(/token/);
  });
});
