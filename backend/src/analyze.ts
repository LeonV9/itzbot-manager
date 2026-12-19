import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { Analysis } from '@itzbot/shared';
import { AppError } from './errors';
import { findProjectRoot, locateProject, readProject } from './deps';
import { detectPythonEntry, readPythonProject } from './pyDeps';

const ENTRY_CANDIDATES = ['index.js', 'bot.js', 'main.js', 'app.js', 'src/index.js', 'src/bot.js', 'src/main.js', 'index.mjs', 'dist/index.js'];
const DISCORD_LIBS = ['discord.js', 'eris', 'oceanic.js', '@discordjs/voice', 'discordx', 'detritus-client', 'seyfert'];
const exists = (p: string) => fs.stat(p).then(() => true, () => false);

async function countFiles(dir: string): Promise<number> {
  let n = 0;
  for (const e of await fs.readdir(dir, { withFileTypes: true })) n += e.isDirectory() ? await countFiles(path.join(dir, e.name)) : 1;
  return n;
}

/** Removes .env files (secrets must live in the encrypted store), returning the variable NAMES found. */
export async function stripDotEnv(dir: string): Promise<string[]> {
  const keys = new Set<string>();
  for (const e of await fs.readdir(dir)) {
    if (/^\.env(\..+)?$/.test(e) && !/example|sample|template/i.test(e)) {
      const txt = await fs.readFile(path.join(dir, e), 'utf8').catch(() => '');
      for (const m of txt.matchAll(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/gm)) keys.add(m[1]);
      await fs.rm(path.join(dir, e), { force: true });
    }
  }
  return [...keys];
}

async function analyzeNode(root: string, envKeysFound: string[], projectDir: string): Promise<Analysis> {
  const warnings: string[] = [];
  const dir = path.join(root, projectDir);
  if (projectDir) warnings.push(`package.json was found in the sub-folder "${projectDir}". Dependencies are installed and the bot is started from there.`);
  const a: Analysis = {
    projectDir, runtime: 'node', language: 'Node.js', depsFile: null,
    hasPackageJson: false, scripts: {}, dependencies: {}, entryCandidates: [], suggestedEntry: null,
    suggestedStartCommand: null, warnings, fileCount: await countFiles(root), envKeysFound,
  };
  if (envKeysFound.length) warnings.push(`A .env file was found and removed for security. Re-enter these variables in the bot's environment settings: ${envKeysFound.join(', ')}.`);

  const pkgPath = path.join(dir, 'package.json');
  let pkg: any = null;
  if (await exists(pkgPath)) {
    try { pkg = JSON.parse(await fs.readFile(pkgPath, 'utf8')); a.hasPackageJson = true; }
    catch { throw new AppError(400, 'INVALID_PACKAGE_JSON', 'package.json exists but is not valid JSON.'); }
  }
  for (const c of ENTRY_CANDIDATES) if (await exists(path.join(dir, c))) a.entryCandidates.push(c);

  if (!pkg) {
    if (!a.entryCandidates.length) throw new AppError(400, 'MISSING_PACKAGE_JSON', 'No package.json (Node.js) and no requirements.txt, pyproject.toml or .py start file (Python) were found, and no recognisable entry file such as index.js. Make sure the ZIP/repository root contains your bot.');
    warnings.push('No package.json found: dependencies cannot be installed automatically. Add one that lists discord.js.');
  } else {
    a.depsFile = 'package.json'; a.name = pkg.name; a.main = pkg.main; a.scripts = pkg.scripts ?? {};
    a.dependencies = { ...(pkg.dependencies ?? {}) };
    for (const l of DISCORD_LIBS) if (a.dependencies[l] || pkg.devDependencies?.[l]) { a.discordLib = { name: l, version: a.dependencies[l] ?? pkg.devDependencies[l] }; break; }
    if (!a.discordLib) warnings.push('No Discord library (discord.js, eris, …) is listed in dependencies. Is this the right project?');
    if (!Object.keys(a.dependencies).length) warnings.push('package.json lists no dependencies.');
  }

  if (a.main && (await exists(path.join(dir, a.main)))) a.suggestedEntry = a.main;
  else {
    const m = /node\s+(?:--[\w-]+\s+)*([\w./-]+\.(?:c|m)?js)/.exec(a.scripts.start ?? '');
    if (m && (await exists(path.join(dir, m[1])))) a.suggestedEntry = m[1];
    else a.suggestedEntry = a.entryCandidates[0] ?? null;
  }
  a.suggestedStartCommand = a.scripts.start ? 'npm start' : a.suggestedEntry ? `node ${a.suggestedEntry}` : null;
  if (!a.suggestedStartCommand) warnings.push('Could not detect an entry file or start script. Set the start command manually.');
  if ((await exists(path.join(dir, 'tsconfig.json'))) && !(await exists(path.join(dir, 'dist')))) {
    warnings.push('This is a TypeScript project without a compiled "dist" folder. The bot filesystem is read-only, so build locally and import the compiled output, or set a start command that runs prebuilt JavaScript.');
  }
  const info = await readProject(dir);
  if (info) { a.nodeRange = info.nodeRange; a.versionRange = info.nodeRange; warnings.push(...info.notes); }
  if (/python3?\s/.test(a.scripts.start ?? '')) warnings.push('The npm start script runs Python. If this is a Python bot, import it with a requirements.txt so it is detected as Python.');
  return a;
}

async function analyzePython(root: string, envKeysFound: string[], projectDir: string): Promise<Analysis> {
  const dir = path.join(root, projectDir); const warnings: string[] = [];
  if (projectDir) warnings.push(`The Python project was found in the sub-folder "${projectDir}". Dependencies are installed and the bot is started from there.`);
  if (envKeysFound.length) warnings.push(`A .env file was found and removed for security. Re-enter these variables in the bot's environment settings: ${envKeysFound.join(', ')}.`);
  const info = await readPythonProject(dir);
  const ent = await detectPythonEntry(dir);
  const a: Analysis = {
    projectDir, runtime: 'python', language: 'Python', depsFile: info?.depsFile ?? null, hasPackageJson: false, scripts: {},
    dependencies: Object.fromEntries((info?.reqs ?? []).map((r) => [r.name, r.spec || '*'])), discordLib: info?.discordLib,
    entryCandidates: ent.candidates, suggestedEntry: ent.entry, suggestedStartCommand: ent.command, warnings,
    fileCount: await countFiles(root), envKeysFound, versionRange: info?.versionSpec, versionSource: info?.versionSource,
  };
  if (info) warnings.push(...info.notes);
  if (ent.from) warnings.push(`Start command taken from ${ent.from}.`);
  if (!ent.command) warnings.push('Could not detect a Python start file (main.py, bot.py, app.py, …). Set the start command manually, e.g. "python mybot.py".');
  if (await exists(path.join(dir, 'package.json'))) warnings.push('A package.json also exists, but this project is run as Python. Node.js dependencies are not installed for it.');
  return a;
}

/** Detects whether the project is Node.js or Python and analyses it accordingly. Node.js behaviour is unchanged. */
export async function analyzeProject(root: string, envKeysFound: string[] = []): Promise<Analysis> {
  const nodeDir = await locateProject(root, ['package.json']);
  const pyDir = await locateProject(root, ['requirements.txt', 'pyproject.toml']);
  if (nodeDir !== null && pyDir === null) return analyzeNode(root, envKeysFound, nodeDir);
  if (pyDir !== null && nodeDir === null) return analyzePython(root, envKeysFound, pyDir);
  if (nodeDir !== null && pyDir !== null) {
    // Both ecosystems present: the one that declares a Discord library wins; on a tie Node.js is kept (previous behaviour).
    const n = await analyzeNode(root, envKeysFound, nodeDir);
    const py = await readPythonProject(path.join(root, pyDir));
    if (!n.discordLib && py?.discordLib) { const a = await analyzePython(root, envKeysFound, pyDir); a.warnings.push('Both package.json and requirements.txt were found; Python was chosen because only it declares a Discord library.'); return a; }
    n.warnings.push('Both package.json and a Python requirements file were found; the project is run as Node.js.');
    return n;
  }
  // No dependency file at all: Python if there is a recognisable .py start file and no JavaScript entry.
  const jsEntry = (await Promise.all(ENTRY_CANDIDATES.map((c) => exists(path.join(root, c))))).some(Boolean);
  const py = await detectPythonEntry(root);
  if (!jsEntry && py.command) return analyzePython(root, envKeysFound, '');
  return analyzeNode(root, envKeysFound, '');
}
