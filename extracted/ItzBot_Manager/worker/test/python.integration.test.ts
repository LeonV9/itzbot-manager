// REAL execution of the Python install + verify scripts that run inside the bot containers, using the local python3
// (venv + pip, no network needed because the requirements are empty). Docker itself is NOT involved.
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { PY_VERIFY_SCRIPT, PYPROJECT_SCRIPT, pythonInstallCommand } from '../src/spec';

const hasPy = spawnSync('python3', ['-m', 'venv', '--help']).status === 0;
const shimBin = fs.mkdtempSync(path.join(os.tmpdir(), 'pybin-')); // image has `python`; some hosts only have `python3`
fs.symlinkSync(spawnSync('which', ['python3']).stdout.toString().trim() || '/usr/bin/python3', path.join(shimBin, 'python'));
const env = (extra: Record<string, string> = {}) => ({ ...process.env, PATH: `${shimBin}:${process.env.PATH}`, ITZ_PYPROJECT_SCRIPT: PYPROJECT_SCRIPT, ITZ_REQ_OUT: path.join(os.tmpdir(), `req-${process.pid}.txt`), PIP_DISABLE_PIP_VERSION_CHECK: '1', ...extra });
const proj = (files: Record<string, string>) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pyproj-')); for (const [k, v] of Object.entries(files)) fs.writeFileSync(path.join(d, k), v); return d; };
const sh = (cmd: string, cwd: string, e = env()) => spawnSync('sh', ['-c', cmd], { cwd, env: e, encoding: 'utf8' });

describe.skipIf(!hasPy)('Python install/verify scripts (real python3, real venv + pip)', () => {
  it('creates a private virtualenv from requirements.txt', () => {
    const d = proj({ 'requirements.txt': '# nothing to install\n' });
    const r = sh(pythonInstallCommand({ botId: 'x', allowScripts: false, runtime: 'python' }), d);
    expect(r.status).toBe(0);
    expect(fs.existsSync(path.join(d, '.venv/bin/python'))).toBe(true);
    expect(fs.existsSync(path.join(d, '.venv/pyvenv.cfg'))).toBe(true);
  });
  it('installs PEP 621 pyproject dependencies without building the project itself', () => {
    const d = proj({ 'pyproject.toml': '[project]\nname = "bot"\nversion = "0"\ndependencies = []\nrequires-python = ">=3.9"\n' });
    const r = sh(pythonInstallCommand({ botId: 'x', allowScripts: false, runtime: 'python' }), d);
    expect(r.status).toBe(0);
    expect(fs.existsSync(path.join(d, '.venv/bin/python'))).toBe(true);
  });
  it('the pyproject extractor writes the dependency list, and signals non-PEP-621 projects with exit 3', () => {
    const a = proj({ 'pyproject.toml': '[project]\nname = "b"\nversion = "0"\ndependencies = ["discord.py>=2.3", "aiohttp"]\n' });
    const out = path.join(a, 'out.txt');
    expect(spawnSync('python3', ['-c', PYPROJECT_SCRIPT], { cwd: a, env: env({ ITZ_REQ_OUT: out }) }).status).toBe(0);
    expect(fs.readFileSync(out, 'utf8').trim().split('\n')).toEqual(['discord.py>=2.3', 'aiohttp']);
    const b = proj({ 'pyproject.toml': '[tool.poetry]\nname = "b"\n' });
    expect(spawnSync('python3', ['-c', PYPROJECT_SCRIPT], { cwd: b, env: env({ ITZ_REQ_OUT: out }) }).status).toBe(3);
  });
  it('verification passes for installed packages that import', () => {
    const d = proj({ 'requirements.txt': '' }); sh(pythonInstallCommand({ botId: 'x', allowScripts: false, runtime: 'python' }), d);
    const r = spawnSync(path.join(d, '.venv/bin/python'), ['-c', PY_VERIFY_SCRIPT], { cwd: d, encoding: 'utf8', env: env({ ITZ_DEPS: '["pip"]', ITZ_CRITICAL: '["pip"]' }) });
    expect(r.status).toBe(0); expect(r.stdout).toMatch(/OK pip imports on Python/);
  });
  it('verification FAILS and names the problem for a missing distribution and an unimportable module', () => {
    const d = proj({ 'requirements.txt': '' }); sh(pythonInstallCommand({ botId: 'x', allowScripts: false, runtime: 'python' }), d);
    const r = spawnSync(path.join(d, '.venv/bin/python'), ['-c', PY_VERIFY_SCRIPT], { cwd: d, encoding: 'utf8', env: env({ ITZ_DEPS: '["pip","discord.py"]', ITZ_CRITICAL: '["discord"]' }) });
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/PROBLEM discord\.py: not installed/); expect(r.stdout).toMatch(/PROBLEM discord: No module named 'discord'/);
  });
  it('a failing pip install (unsatisfiable requirement) makes the whole install command fail (no silent success)', () => {
    const d = proj({ 'requirements.txt': 'definitely-not-a-real-package-xyz==9.9.9\n' });
    const r = sh(pythonInstallCommand({ botId: 'x', allowScripts: false, runtime: 'python' }), d, env({ PIP_RETRIES: '0', PIP_TIMEOUT: '2' }));
    expect(r.status === 0).toBe(false);
  });
});
