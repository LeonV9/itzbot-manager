import * as fs from 'node:fs/promises';
import * as path from 'node:path';

export const DISCORD_LIBS = ['discord.js', 'eris', 'oceanic.js', 'discordx', 'detritus-client', 'seyfert'];
const exists = (p: string) => fs.stat(p).then(() => true, () => false);

export interface ProjectInfo {
  pkg: any; deps: string[]; devDeps: string[]; critical: string[];
  includeDev: boolean; useCi: boolean; nodeRange?: string; notes: string[];
}

/** Locates the folder that really contains package.json (root, else shallowest sub-folder; prefers one that depends on a Discord library). */
export async function findProjectRoot(root: string): Promise<string> {
  if (await exists(path.join(root, 'package.json'))) return '';
  const found: { rel: string; depth: number; discord: boolean }[] = [];
  const walk = async (rel: string, depth: number) => {
    if (depth > 3) return;
    for (const e of await fs.readdir(path.join(root, rel), { withFileTypes: true })) {
      if (!e.isDirectory() || e.name === 'node_modules' || e.name.startsWith('.')) continue;
      const r = path.join(rel, e.name);
      const pj = path.join(root, r, 'package.json');
      if (await exists(pj)) {
        let discord = false;
        try { const j = JSON.parse(await fs.readFile(pj, 'utf8')); discord = DISCORD_LIBS.some((l) => j.dependencies?.[l] || j.devDependencies?.[l]); } catch { /* ignore */ }
        found.push({ rel: r, depth: depth + 1, discord });
      } else await walk(r, depth + 1);
    }
  };
  await walk('', 0);
  if (!found.length) return '';
  found.sort((a, b) => Number(b.discord) - Number(a.discord) || a.depth - b.depth || a.rel.localeCompare(b.rel));
  return found[0].rel.split(path.sep).join('/');
}

/** Reads package.json and package-lock.json and decides how dependencies must be installed. Returns null when there is no package.json. */
export async function readProject(dir: string): Promise<ProjectInfo | null> {
  let pkg: any;
  try { pkg = JSON.parse(await fs.readFile(path.join(dir, 'package.json'), 'utf8')); } catch { return null; }
  const deps = Object.keys(pkg.dependencies ?? {});
  const devDeps = Object.keys(pkg.devDependencies ?? {});
  const notes: string[] = [];
  const discordProd = DISCORD_LIBS.filter((l) => deps.includes(l));
  const discordDev = DISCORD_LIBS.filter((l) => !deps.includes(l) && devDeps.includes(l));
  // A Discord library that is only a devDependency would be skipped by --omit=dev, so the bot could never start.
  const includeDev = discordProd.length === 0 && discordDev.length > 0;
  if (includeDev) notes.push(`"${discordDev[0]}" is listed under devDependencies; installing dev dependencies too so the bot can start (move it to "dependencies" to avoid this).`);
  const critical = [...discordProd, ...(includeDev ? discordDev : [])];
  const need = includeDev ? [...deps, ...devDeps] : deps;

  let useCi = false;
  const lockPath = path.join(dir, 'package-lock.json');
  if (await exists(lockPath)) {
    try {
      const lock = JSON.parse(await fs.readFile(lockPath, 'utf8'));
      const pk = lock.packages as Record<string, any> | undefined;
      const have = (n: string) => (pk ? !!pk[`node_modules/${n}`] : !!lock.dependencies?.[n]);
      const missing = need.filter((n) => !have(n));
      if (missing.length) notes.push(`package-lock.json is out of sync with package.json (missing: ${missing.slice(0, 5).join(', ')}). Using "npm install", which will resolve and fix it.`);
      else if (!pk) notes.push('package-lock.json uses the old v1 format; using "npm install".');
      else useCi = true;
    } catch { notes.push('package-lock.json is not valid JSON; ignoring it and using "npm install".'); }
  } else if (need.length) notes.push('No package-lock.json: dependency versions are resolved fresh at install time.');
  if (!(await exists(lockPath)) && ((await exists(path.join(dir, 'yarn.lock'))) || (await exists(path.join(dir, 'pnpm-lock.yaml'))))) {
    notes.push('A yarn/pnpm lockfile was found but dependencies are installed with npm, which ignores it.');
  }
  return { pkg, deps: need, devDeps, critical, includeDev, useCi, nodeRange: pkg.engines?.node, notes };
}

/** Dependencies declared in package.json whose package.json is not present in node_modules (fast host-side check). */
export async function missingOnDisk(dir: string, deps: string[]): Promise<string[]> {
  const out: string[] = [];
  for (const d of deps) if (!(await exists(path.join(dir, 'node_modules', d, 'package.json')))) out.push(d);
  return out;
}

/** Like findProjectRoot but for any marker file(s): '' = project at root, null = none found within 3 levels. */
export async function locateProject(root: string, markers: string[]): Promise<string | null> {
  const has = async (rel: string) => { for (const m of markers) if (await exists(path.join(root, rel, m))) return true; return false; };
  if (await has('')) return '';
  let best: { rel: string; depth: number } | null = null;
  const walk = async (rel: string, depth: number) => {
    if (depth > 3) return;
    for (const e of (await fs.readdir(path.join(root, rel), { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!e.isDirectory() || ['node_modules', '.venv', 'venv', '__pycache__'].includes(e.name) || e.name.startsWith('.')) continue;
      const r = path.join(rel, e.name);
      if (await has(r)) { if (!best || depth + 1 < best.depth) best = { rel: r, depth: depth + 1 }; } else await walk(r, depth + 1);
    }
  };
  await walk('', 0);
  return best ? (best as { rel: string }).rel.split(path.sep).join('/') : null;
}
