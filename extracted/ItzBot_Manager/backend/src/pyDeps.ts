import * as fs from 'node:fs/promises';
import * as path from 'node:path';

export const PY_DISCORD_LIBS: Record<string, string> = { 'discord.py': 'discord', 'py-cord': 'discord', nextcord: 'nextcord', disnake: 'disnake', hikari: 'hikari', 'interactions.py': 'interactions', 'discord-py-interactions': 'interactions' };
const exists = (p: string) => fs.stat(p).then(() => true, () => false);
export const normDist = (n: string) => n.toLowerCase().replace(/[-_.]+/g, '-');

export interface Req { name: string; spec: string }
/** Parses requirement lines (names + specifiers). Options (-r, --index-url), comments and blank lines are skipped. */
export function parseRequirements(text: string): { reqs: Req[]; notes: string[] } {
  const reqs: Req[] = []; const notes: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\s+#.*$/, '').trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('-r') || line.startsWith('--requirement')) { notes.push(`requirements.txt includes another file ("${line}"), which is not analysed here.`); continue; }
    if (line.startsWith('-')) continue;
    const egg = /#egg=([A-Za-z0-9._-]+)/.exec(line);
    const m = /^([A-Za-z0-9][A-Za-z0-9._-]*)\s*(\[[^\]]*\])?\s*([^;@]*)/.exec(line);
    const name = egg ? egg[1] : m && !/^(git\+|https?:|file:)/.test(line) ? m[1] : null;
    if (!name) { notes.push(`Could not determine the package name of requirement "${line.slice(0, 60)}".`); continue; }
    reqs.push({ name, spec: (m?.[3] ?? '').trim() });
  }
  return { reqs, notes };
}

/** Light-weight extraction of PEP 621 `dependencies = [...]` and `requires-python`, plus poetry dependency names. */
export function parsePyproject(text: string): { deps: string[]; requiresPython?: string; poetry: boolean; hasProjectTable: boolean } {
  const deps: string[] = [];
  const sec = (name: string) => { const m = new RegExp(`^\\[${name.replace(/\./g, '\\.')}\\]\\s*$([\\s\\S]*?)(?=^\\[|(?![\\s\\S]))`, 'm').exec(text); return m ? m[1] : null; };
  const project = sec('project');
  let requiresPython: string | undefined;
  if (project) {
    requiresPython = /^requires-python\s*=\s*["']([^"']+)["']/m.exec(project)?.[1];
    const d = /^dependencies\s*=\s*\[([\s\S]*?)\]/m.exec(project)?.[1];
    if (d) for (const q of d.matchAll(/["']([^"']+)["']/g)) deps.push(q[1]);
  }
  const poetrySec = sec('tool.poetry.dependencies');
  const poetryNames: string[] = [];
  if (poetrySec) for (const l of poetrySec.split('\n')) { const m = /^([A-Za-z0-9._-]+)\s*=/.exec(l.trim()); if (m && m[1].toLowerCase() !== 'python') poetryNames.push(m[1]); }
  const poetryPy = poetrySec ? /^python\s*=\s*["']([^"']+)["']/m.exec(poetrySec)?.[1] : undefined;
  return { deps: deps.length ? deps : poetryNames, requiresPython: requiresPython ?? poetryPy, poetry: !!poetrySec && !project, hasProjectTable: !!project };
}

export interface PyProjectInfo {
  runtime: 'python'; deps: string[]; critical: string[]; reqs: Req[]; depsFile: 'requirements.txt' | 'pyproject.toml' | null;
  versionSpec?: string; versionSource?: string; notes: string[]; discordLib?: { name: string; version: string };
}

/** Python version declared by the project: runtime.txt, .python-version, pyproject requires-python, Pipfile. */
async function declaredVersion(dir: string, pyprojectRange?: string): Promise<{ spec?: string; source?: string }> {
  const rt = await fs.readFile(path.join(dir, 'runtime.txt'), 'utf8').catch(() => '');
  const m = /python-(\d+\.\d+(?:\.\d+)?)/i.exec(rt); if (m) return { spec: m[1], source: 'runtime.txt' };
  const pv = (await fs.readFile(path.join(dir, '.python-version'), 'utf8').catch(() => '')).split(/\r?\n/)[0]?.trim();
  if (pv && /^\d+\.\d+/.test(pv)) return { spec: pv, source: '.python-version' };
  if (pyprojectRange) return { spec: pyprojectRange, source: 'pyproject.toml requires-python' };
  const pf = await fs.readFile(path.join(dir, 'Pipfile'), 'utf8').catch(() => '');
  const pm = /python_(?:full_)?version\s*=\s*["'](\d+\.\d+(?:\.\d+)?)["']/.exec(pf); if (pm) return { spec: pm[1], source: 'Pipfile' };
  return {};
}

export async function readPythonProject(dir: string): Promise<PyProjectInfo | null> {
  const notes: string[] = [];
  const reqText = await fs.readFile(path.join(dir, 'requirements.txt'), 'utf8').catch(() => null);
  const pyText = await fs.readFile(path.join(dir, 'pyproject.toml'), 'utf8').catch(() => null);
  let reqs: Req[] = []; let depsFile: PyProjectInfo['depsFile'] = null; let pyRange: string | undefined;
  if (reqText !== null) {
    const r = parseRequirements(reqText); reqs = r.reqs; notes.push(...r.notes); depsFile = 'requirements.txt';
    if (pyText !== null) notes.push('Both requirements.txt and pyproject.toml exist: requirements.txt is used for installation.');
  }
  if (pyText !== null) {
    const p = parsePyproject(pyText); pyRange = p.requiresPython;
    if (reqText === null) {
      depsFile = 'pyproject.toml';
      reqs = parseRequirements(p.deps.join('\n')).reqs;
      if (!p.hasProjectTable) notes.push(p.poetry ? 'Poetry project without a [project] table: the project itself is installed with "pip install ." (needs poetry-core build backend).' : 'pyproject.toml has no [project] dependencies.');
    }
  }
  if (depsFile === null && !(await hasPyFiles(dir))) return null;
  if (depsFile === null) notes.push('No requirements.txt or pyproject.toml: only the Python standard library is available. Add a requirements.txt listing discord.py (or your library).');
  const v = await declaredVersion(dir, pyRange);
  let discordLib: PyProjectInfo['discordLib']; const critical: string[] = [];
  for (const r of reqs) { const mod = PY_DISCORD_LIBS[normDist(r.name)] ?? PY_DISCORD_LIBS[r.name.toLowerCase()]; if (mod) { discordLib ??= { name: r.name, version: r.spec || '*' }; if (!critical.includes(mod)) critical.push(mod); } }
  if (depsFile && !discordLib) notes.push('No Python Discord library (discord.py, py-cord, nextcord, disnake, …) is listed in the requirements. Is this the right project?');
  return { runtime: 'python', deps: reqs.map((r) => r.name), critical, reqs, depsFile, versionSpec: v.spec, versionSource: v.source, notes, discordLib };
}

async function hasPyFiles(dir: string) { try { return (await fs.readdir(dir)).some((f) => f.endsWith('.py')); } catch { return false; } }

/** Distributions whose *.dist-info folder is absent from the project's virtualenv (fast host-side check, no Python needed). */
export async function missingPythonDists(dir: string, names: string[]): Promise<string[]> {
  const lib = path.join(dir, '.venv', 'lib');
  let have: string[] = [];
  try {
    for (const v of await fs.readdir(lib)) have.push(...(await fs.readdir(path.join(lib, v, 'site-packages')).catch(() => [])));
  } catch { return names; }
  have = have.filter((f) => f.endsWith('.dist-info')).map((f) => { const base = f.slice(0, -'.dist-info'.length); return base.slice(0, base.lastIndexOf('-')).toLowerCase().replace(/[-_.]+/g, '-'); });
  const set = new Set(have);
  return names.filter((n) => !set.has(normDist(n)));
}
export const venvPythonExists = (dir: string) => fs.lstat(path.join(dir, '.venv', 'bin', 'python')).then(() => true, () => false);

const PY_ENTRIES = ['main.py', 'bot.py', 'app.py', 'run.py', 'start.py', 'index.py', 'src/main.py', 'src/bot.py', 'src/app.py'];
/** Finds the start file: Procfile / .replit commands first, then well-known file names, then a package with __main__.py. */
export async function detectPythonEntry(dir: string): Promise<{ entry: string | null; command: string | null; candidates: string[]; from?: string }> {
  const candidates: string[] = [];
  for (const c of PY_ENTRIES) if (await exists(path.join(dir, c))) candidates.push(c);
  const modules: string[] = [];
  try { for (const e of await fs.readdir(dir, { withFileTypes: true })) if (e.isDirectory() && !e.name.startsWith('.') && e.name !== 'venv' && (await exists(path.join(dir, e.name, '__main__.py')))) modules.push(e.name); } catch { /* ignore */ }
  const grab = (txt: string) => /(?:^|[\s"'=:])python3?\s+(?:-u\s+)?((?:-m\s+)?[A-Za-z0-9_./-]+\.py|-m\s+[A-Za-z0-9_.]+)/.exec(txt);
  const proc = await fs.readFile(path.join(dir, 'Procfile'), 'utf8').catch(() => '');
  const repl = await fs.readFile(path.join(dir, '.replit'), 'utf8').catch(() => '');
  for (const [txt, from] of [[proc.split('\n').filter((l) => /^(worker|web|bot)\s*:/.test(l)).join('\n'), 'Procfile'], [repl.split('\n').filter((l) => /^\s*(run|entrypoint)\s*=/.test(l)).join('\n'), '.replit']] as const) {
    const m = grab(txt);
    if (m) { const arg = m[1]; if (arg.startsWith('-m')) return { entry: null, command: `python ${arg.replace(/\s+/g, ' ')}`, candidates, from }; if (await exists(path.join(dir, arg))) return { entry: arg, command: `python ${arg}`, candidates, from }; }
  }
  if (candidates.length) return { entry: candidates[0], command: `python ${candidates[0]}`, candidates };
  if (modules.length) return { entry: null, command: `python -m ${modules[0]}`, candidates, from: `package ${modules[0]}/__main__.py` };
  return { entry: null, command: null, candidates };
}
