import * as path from 'node:path';
import type Docker from 'dockerode';
import type { BotRunSpec, InstallSpec, VerifySpec } from './types';

export const PYTHON_PATH = '/app/.venv/bin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';

export const containerName = (botId: string) => `itzbot-${botId}`;
export const installerName = (botId: string) => `itzbot-${botId}-install`;
export const verifierName = (botId: string) => `itzbot-${botId}-verify`;

export interface SpecOptions { image: string; hostDataDir: string; network: string; pids: number; installMemoryMb?: number }

const mb = (n: number) => Math.round(n * 1024 * 1024);

/** Host path of the directory that becomes /app. `projectDir` is the (validated, relative) folder containing package.json. */
function hostPaths(o: SpecOptions, botId: string, projectDir = '') {
  const norm = projectDir.replace(/\\/g, '/').split('/').filter((p) => p && p !== '.');
  if (norm.includes('..') || projectDir.startsWith('/')) throw new Error('Invalid project directory');
  const base = path.posix.join(o.hostDataDir, 'bots', botId);
  return { src: path.posix.join(base, 'src', ...norm), data: `${base}/data` };
}

/** `a && b` → `a && exec b`: the final command becomes the container's main process and receives SIGTERM directly (graceful stop). */
export function withExec(cmd: string): string {
  const segs = cmd.split('&&').map((x) => x.trim());
  segs[segs.length - 1] = `exec ${segs[segs.length - 1]}`;
  return segs.join(' && ');
}

/** Hardened container definition for an (untrusted) bot. Pure function so it can be unit-tested. */
export function buildBotContainerOptions(o: SpecOptions, s: BotRunSpec): Docker.ContainerCreateOptions {
  const p = hostPaths(o, s.botId, s.projectDir);
  const py = s.runtime === 'python';
  return {
    name: containerName(s.botId),
    Image: s.image ?? o.image,
    Cmd: ['sh', '-c', withExec(s.startCommand)],
    WorkingDir: '/app',
    User: '1000:1000',
    Env: [
      ...Object.entries(s.env).map(([k, v]) => `${k}=${v}`),
      ...(py
        ? ['PYTHONUNBUFFERED=1', 'PYTHONDONTWRITEBYTECODE=1', 'PYTHONUTF8=1', 'VIRTUAL_ENV=/app/.venv', `PATH=${PYTHON_PATH}`, 'HOME=/tmp', 'DATA_DIR=/data']
        : ['NODE_ENV=production', 'HOME=/tmp', 'DATA_DIR=/data']),
    ],
    Labels: { 'itzbot.managed': 'true', 'itzbot.role': 'bot', 'itzbot.bot-id': s.botId },
    StopTimeout: 20,
    Healthcheck: {
      Test: ['CMD-SHELL', py ? "grep -qsx 'python[0-9.]*' /proc/[0-9]*/comm || exit 1" : 'pgrep -x node >/dev/null || exit 1'],
      Interval: 15e9, Timeout: 5e9, Retries: 3, StartPeriod: 20e9,
    },
    HostConfig: {
      Binds: [`${p.src}:/app:ro`, `${p.data}:/data:rw`],
      Privileged: false,
      Init: true, // tini: forwards signals and reaps child processes so a stop ends every process of the bot
      ReadonlyRootfs: true,
      Tmpfs: { '/tmp': 'rw,nosuid,size=64m' },
      Memory: mb(s.memoryMb),
      MemorySwap: mb(s.memoryMb), // equal to Memory => no swap
      NanoCpus: Math.round(s.cpus * 1e9),
      PidsLimit: o.pids,
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges:true'],
      NetworkMode: o.network,
      RestartPolicy: { Name: 'unless-stopped', MaximumRetryCount: 0 },
      LogConfig: { Type: 'json-file', Config: { 'max-size': '10m', 'max-file': '3' } },
      Ulimits: [{ Name: 'nofile', Soft: 4096, Hard: 4096 }],
    },
  } as Docker.ContainerCreateOptions;
}

export const PYPROJECT_SCRIPT = `import sys, os
try:
    import tomllib
except ModuleNotFoundError:
    import subprocess
    subprocess.check_call([sys.executable, "-m", "pip", "install", "-q", "--no-input", "tomli"])
    import tomli as tomllib
with open("pyproject.toml", "rb") as f:
    d = tomllib.load(f)
deps = d.get("project", {}).get("dependencies")
if deps is None:
    sys.exit(3)
with open(os.environ["ITZ_REQ_OUT"], "w") as o:
    o.write("\\n".join(deps) + "\\n")
`;

/** Creates a private virtualenv in the project folder and installs requirements.txt (or PEP 621 pyproject dependencies) into it. */
export function pythonInstallCommand(s: InstallSpec): string {
  const base = 'pip install --no-input --disable-pip-version-check';
  const wheels = s.allowScripts ? '' : ' --only-binary=:all:';
  return [
    'set -e', 'python -m venv .venv', '. .venv/bin/activate',
    `if [ -f requirements.txt ]; then ${base}${wheels} -r requirements.txt;`,
    `elif [ -f pyproject.toml ]; then if python -c "$ITZ_PYPROJECT_SCRIPT"; then ${base}${wheels} -r "$ITZ_REQ_OUT"; else ${base} .; fi;`,
    'else echo "No requirements.txt or pyproject.toml found: nothing to install."; fi',
  ].join('\n');
}

export function installCommand(s: InstallSpec): string {
  if (s.runtime === 'python') return pythonInstallCommand(s);
  const flags = ['--no-audit', '--no-fund', '--loglevel=warn', '--no-update-notifier'];
  if (!s.includeDev) flags.push('--omit=dev');
  if (!s.allowScripts) flags.push('--ignore-scripts');
  return `${s.useCi ? 'npm ci' : 'npm install'} ${flags.join(' ')}`;
}

/** One-off container that runs the package install in the bot's project directory, with the SAME Node image the bot will use. */
export function buildInstallContainerOptions(o: SpecOptions, s: InstallSpec): Docker.ContainerCreateOptions {
  const p = hostPaths(o, s.botId, s.projectDir);
  const memoryMb = o.installMemoryMb ?? 768;
  return {
    name: installerName(s.botId),
    Image: s.image ?? o.image,
    Cmd: ['sh', '-c', installCommand(s)],
    WorkingDir: '/app',
    User: '1000:1000',
    Env: s.runtime === 'python'
      ? ['HOME=/tmp', 'TMPDIR=/tmp', 'PIP_CACHE_DIR=/tmp/.pip', 'PYTHONDONTWRITEBYTECODE=1', `ITZ_PYPROJECT_SCRIPT=${PYPROJECT_SCRIPT}`, 'ITZ_REQ_OUT=/tmp/pyproject-requirements.txt']
      : ['HOME=/tmp', 'npm_config_cache=/tmp/.npm', 'CI=true', `NODE_OPTIONS=--max-old-space-size=${Math.floor(memoryMb * 0.7)}`],
    Labels: { 'itzbot.managed': 'true', 'itzbot.role': 'installer', 'itzbot.bot-id': s.botId },
    HostConfig: {
      Binds: [`${p.src}:/app:rw`],
      Privileged: false,
      ReadonlyRootfs: true,
      Tmpfs: { '/tmp': 'rw,nosuid,size=512m' },
      Memory: mb(memoryMb), MemorySwap: mb(memoryMb), NanoCpus: 1e9, PidsLimit: o.pids,
      CapDrop: ['ALL'], SecurityOpt: ['no-new-privileges:true'], NetworkMode: o.network,
    },
  } as Docker.ContainerCreateOptions;
}

export const VERIFY_SCRIPT = `
import fs from 'node:fs'; import path from 'node:path'; import { fileURLToPath } from 'node:url';
const deps = JSON.parse(process.env.ITZ_DEPS || '[]'); const crit = new Set(JSON.parse(process.env.ITZ_CRITICAL || '[]'));
let bad = 0;
for (const d of deps) {
  if (!fs.existsSync(path.join('/app/node_modules', d, 'package.json'))) { console.log('PROBLEM ' + d + ': not installed'); bad++; continue; }
  if (!crit.has(d)) continue;
  try {
    const f = fileURLToPath(import.meta.resolve(d));
    if (!fs.existsSync(f)) throw new Error('entry file missing: ' + path.relative('/app', f));
    await import(d);
    console.log('OK ' + d + ' loads on Node ' + process.versions.node);
  } catch (e) { console.log('PROBLEM ' + d + ': ' + String((e && e.message) || e).split('\\n')[0]); bad++; }
}
process.exit(bad ? 1 : 0);
`;

export const PY_VERIFY_SCRIPT = `import importlib, importlib.metadata as md, json, os, sys
deps = json.loads(os.environ.get("ITZ_DEPS", "[]"))
mods = json.loads(os.environ.get("ITZ_CRITICAL", "[]"))
bad = 0
for d in deps:
    try:
        md.version(d)
    except md.PackageNotFoundError:
        print("PROBLEM %s: not installed" % d); bad += 1
for m in mods:
    try:
        importlib.import_module(m)
        print("OK %s imports on Python %s" % (m, sys.version.split()[0]))
    except BaseException as e:
        t = str(e).splitlines()
        print("PROBLEM %s: %s" % (m, t[0] if t else type(e).__name__)); bad += 1
sys.exit(1 if bad else 0)
`;

/** Network-less, read-only container that proves the installed dependencies are complete and loadable on the bot's Node version. */
export function buildVerifyContainerOptions(o: SpecOptions, s: VerifySpec): Docker.ContainerCreateOptions {
  const p = hostPaths(o, s.botId, s.projectDir);
  return {
    name: verifierName(s.botId),
    Image: s.image ?? o.image,
    Cmd: s.runtime === 'python' ? ['/app/.venv/bin/python', '-c', PY_VERIFY_SCRIPT] : ['node', '--input-type=module', '-e', VERIFY_SCRIPT],
    WorkingDir: '/app',
    User: '1000:1000',
    Env: ['HOME=/tmp', 'PYTHONDONTWRITEBYTECODE=1', `ITZ_DEPS=${JSON.stringify(s.deps)}`, `ITZ_CRITICAL=${JSON.stringify(s.critical)}`],
    Labels: { 'itzbot.managed': 'true', 'itzbot.role': 'verifier', 'itzbot.bot-id': s.botId },
    HostConfig: {
      Binds: [`${p.src}:/app:ro`],
      Privileged: false, ReadonlyRootfs: true, Tmpfs: { '/tmp': 'rw,nosuid,size=16m' },
      Memory: mb(384), MemorySwap: mb(384), NanoCpus: 1e9, PidsLimit: 64,
      CapDrop: ['ALL'], SecurityOpt: ['no-new-privileges:true'], NetworkMode: 'none',
    },
  } as Docker.ContainerCreateOptions;
}
