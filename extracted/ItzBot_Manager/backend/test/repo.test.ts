// Static checks of the repository itself (Docker build inputs, migrations, CI, EAS config). Pure file checks: no Docker/Postgres needed.
// NOTE: these do NOT build the Docker image or the APK; they only catch missing files and inconsistent configuration.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { load } from 'js-yaml';
import { describe, expect, it } from 'vitest';

const root = path.resolve(__dirname, '../..');
const read = (p: string) => fs.readFileSync(path.join(root, p), 'utf8');
const exists = (p: string) => fs.existsSync(path.join(root, p));

describe('Docker build context', () => {
  const raw = read('docker/Dockerfile.backend'); const df = raw.replace(/\\\n/g, ' ');
  const ignore = read('.dockerignore').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  const copies = df.split('\n').map((l) => /^\s*COPY\s+(?!--from)(.*)$/.exec(l)?.[1]).filter(Boolean) as string[];
  const stages = [...df.matchAll(/^FROM\s+\S+\s+AS\s+(\w+)/gim)].map((m) => m[1]);
  it('has COPY instructions to check', () => expect(copies.length).toBeGreaterThan(8));
  it('every COPY source exists and is not excluded by .dockerignore', () => {
    for (const c of copies) {
      const toks = c.split(/\s+/); toks.pop();
      for (const s of toks) { expect(exists(s.replace(/\/$/, ''))).toBe(true); expect(ignore.some((p) => p.replace(/^\*\*\//, '').replace(/\/$/, '') === s.split('/')[0])).toBe(false); }
    }
  });
  it('uses NO wildcard COPY sources at all (no dependence on optional files such as package-lock.json*)', () => {
    for (const c of copies) { const toks = c.split(/\s+/); toks.pop(); for (const s of toks) expect(/[*?[]/.test(s)).toBe(false); }
    expect(df).not.toMatch(/package-lock\.json\*/);
  });
  it('the optional pinned-lockfile folder always exists (so its COPY cannot fail) and is the only lockfile input', () => {
    expect(exists('docker/lock/.gitkeep')).toBe(true); expect(df).toContain('COPY docker/lock/ ./.pinned-lock/');
    expect(copies.filter((c) => /lock/.test(c)).length).toBe(1);
  });
  it('build stage always ends with a package-lock.json (generated or pinned) and the runtime stage installs exactly that file', () => {
    expect(df).toMatch(/test -f package-lock\.json/); expect(df).toContain('COPY --from=build /app/package-lock.json ./');
    expect(df).toMatch(/RUN npm ci --omit=dev/);
    expect(df.indexOf('COPY --from=build /app/package-lock.json ./')).toBeLessThan(df.indexOf('RUN npm ci --omit=dev'));
  });
  it('falls back to a fresh resolve when the pinned lockfile is out of sync (warning, no failure)', () => { expect(df).toContain('npm ci || {'); expect(df).toMatch(/WARNING: docker\/lock\/package-lock\.json is out of sync/); });
  it('the runtime stage is the LAST stage (default build target); the lockfile export stage comes before it', () => {
    expect(stages).toEqual(['build', 'lockfile', 'runtime']); expect(raw.slice(raw.lastIndexOf('AS runtime'))).toContain('CMD ["node", "dist/server.js"]');
  });
  it('runs as a non-root user and ships migrations', () => { expect(df).toMatch(/^USER node$/m); expect(df).toContain('COPY backend/migrations backend/migrations'); });
  it('the workspace package.json files referenced by the Dockerfile are the root workspaces (both stages)', () => {
    const ws: string[] = JSON.parse(read('package.json')).workspaces; for (const w of ws) expect((df.match(new RegExp(`COPY ${w}/package\\.json`, 'g')) ?? []).length).toBe(2);
  });
});

describe('migrations', () => {
  const files = fs.readdirSync(path.join(root, 'backend/migrations')).filter((f) => f.endsWith('.sql')).sort();
  it('are numbered 001..N without gaps', () => files.forEach((f, i) => expect(f.startsWith(String(i + 1).padStart(3, '0') + '_')).toBe(true)));
  it('include the Node and Python columns used by the code', () => {
    const all = files.map((f) => read(`backend/migrations/${f}`)).join('\n');
    for (const col of ['node_version', 'project_dir', 'runtime', 'python_version', 'detected_version']) expect(all).toContain(col);
  });
});

describe('CI and Android configuration', () => {
  it('CI does not use setup-node npm caching while no lockfile is committed', () => {
    const haveLock = exists('package-lock.json') && exists('mobile/package-lock.json');
    if (!haveLock) expect(read('.github/workflows/ci.yml').split('\n').filter((l) => !l.trim().startsWith('#')).map((l) => l.replace(/\s#.*$/, '')).join('\n')).not.toMatch(/cache:\s*npm/);
  });
  it('workflows keep their EAS inputs and do not embed secrets', () => {
    const w = read('.github/workflows/android-apk.yml'); expect(w).toContain('secrets.EXPO_TOKEN'); expect(w).toContain('vars.EAS_PROJECT_ID'); expect(w).not.toMatch(/EXPO_TOKEN:\s*[A-Za-z0-9]{20,}/);
  });
  it('EAS profiles, package name and icons are preserved', () => {
    const eas = JSON.parse(read('mobile/eas.json')); for (const p of ['preview', 'preview-insecure', 'production']) expect(eas.build[p].android.buildType).toBe('apk');
    expect(read('mobile/app.config.js')).toContain("package: 'com.itzbot.manager'");
    for (const a of ['icon', 'splash', 'adaptive-icon']) expect(exists(`mobile/assets/${a}.png`)).toBe(true);
  });
  it('compose: only the OPTIONAL bundled Caddy publishes public ports; backend is loopback-only; Postgres/Docker proxy never published', () => {
    const svc = (load(read('docker-compose.yml')) as any).services;
    expect(svc.postgres.ports).toBeUndefined(); expect(svc['docker-proxy'].ports).toBeUndefined();
    expect(svc.backend.ports.every((p: string) => p.startsWith('127.0.0.1:'))).toBe(true);
    expect(svc.caddy.profiles).toEqual(['caddy']);
    const [http, https] = svc.caddy.ports as string[]; expect(http).toMatch(/^\$\{CADDY_HTTP_PORT:-80\}:80$/); expect(https).toMatch(/^\$\{CADDY_HTTPS_PORT:-443\}:443$/); // container ports 80/443, host defaults 80/443, overridable
    for (const [name, v] of Object.entries<any>(svc)) if (name !== 'caddy' && name !== 'backend') expect(v.ports).toBeUndefined();
  });
  it('compose: the Docker socket is mounted only (read-only) into the filtering proxy', () => {
    const svc = (load(read('docker-compose.yml')) as any).services;
    for (const [name, v] of Object.entries<any>(svc)) { const m = (v.volumes ?? []).filter((x: string) => String(x).includes('docker.sock')); expect(m.length).toBe(name === 'docker-proxy' ? 1 : 0); if (m.length) expect(m[0]).toMatch(/:ro$/); }
  });
  it('compose: bundled Caddy stays the default for new installs (COMPOSE_PROFILES=caddy) but can be switched off for an existing proxy', () => {
    expect(read('.env.example')).toMatch(/^COMPOSE_PROFILES=caddy$/m); expect(read('.env.example')).toMatch(/CADDY_HTTP_PORT/);
  });
  it('compose: override file attaches the backend to an external proxy network under a stable alias', () => {
    const o = load(read('docker-compose.proxy-network.yml')) as any;
    expect(o.services.backend.networks.proxy.aliases).toEqual(['itzbot-backend']); expect(o.services.backend.networks.internal).toBeDefined();
    expect(o.networks.proxy.external).toBe(true); expect(o.networks.proxy.name).toContain('PROXY_NETWORK');
    const base = (load(read('docker-compose.yml')) as any).services; for (const v of Object.values<any>(base)) expect(Array.isArray(v.networks)).toBe(false); // map form merges cleanly
  });
});
