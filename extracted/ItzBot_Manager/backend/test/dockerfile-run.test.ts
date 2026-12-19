// Executes the dependency-install RUN blocks of docker/Dockerfile.backend in a real shell with a FAKE `npm` that records its arguments
// and, like the real one, writes package-lock.json on `npm install`. Verifies the lockfile logic and the build→runtime hand-over
// preconditions. It is NOT a Docker build.
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

const df = fs.readFileSync(path.resolve(__dirname, '../../docker/Dockerfile.backend'), 'utf8').replace(/\\\n/g, ' ');
const runs = df.split('\n').filter((l) => l.startsWith('RUN ')).map((l) => l.slice(4));
const build = runs.find((r) => r.includes('.pinned-lock'))!; const runtime = runs.find((r) => r.startsWith('npm ci --omit=dev'))!;

function exec(block: string, o: { pinned?: 'file' | 'empty'; ciFails?: boolean; installWritesNoLock?: boolean }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'itz-run-')); const bin = path.join(dir, 'bin'); fs.mkdirSync(bin); fs.mkdirSync(path.join(dir, '.pinned-lock'));
  fs.writeFileSync(path.join(dir, '.pinned-lock', '.gitkeep'), ''); fs.writeFileSync(path.join(dir, '.pinned-lock', 'README.md'), 'x');
  if (o.pinned === 'file') fs.writeFileSync(path.join(dir, '.pinned-lock', 'package-lock.json'), 'PINNED');
  fs.writeFileSync(path.join(bin, 'npm'), `#!/bin/sh
echo "$*" >> "$SIM_LOG"
[ "$1" = ci ] && [ "$SIM_CI_FAIL" = 1 ] && exit 1
[ "$1" = install ] && [ "$SIM_NO_LOCK" != 1 ] && echo GENERATED > package-lock.json
exit 0
`, { mode: 0o755 });
  const log = path.join(dir, 'log'); fs.writeFileSync(log, '');
  const r = spawnSync('sh', ['-e', '-c', block], { cwd: dir, encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, SIM_LOG: log, SIM_CI_FAIL: o.ciFails ? '1' : '0', SIM_NO_LOCK: o.installWritesNoLock ? '1' : '0' } });
  const lock = path.join(dir, 'package-lock.json');
  return { rc: r.status, out: r.stdout + r.stderr, calls: fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean), lock: fs.existsSync(lock) ? fs.readFileSync(lock, 'utf8').trim() : null };
}

describe('Dockerfile install steps (real shell, fake npm; not a Docker build)', () => {
  it('finds the build-stage and runtime-stage install blocks', () => { expect(build).toBeTruthy(); expect(runtime).toBeTruthy(); });
  it('build, no pinned lockfile (folder holds only .gitkeep/README): npm install generates package-lock.json', () => {
    const r = exec(build, {}); expect(r.rc).toBe(0); expect(r.calls).toEqual(['install']); expect(r.lock).toBe('GENERATED'); expect(r.out).toMatch(/No pinned lockfile/);
  });
  it('build, pinned lockfile: npm ci only, the pinned file is kept', () => {
    const r = exec(build, { pinned: 'file' }); expect(r.rc).toBe(0); expect(r.calls).toEqual(['ci']); expect(r.lock).toBe('PINNED');
  });
  it('build, pinned lockfile out of sync: warning, pinned file discarded, fresh lockfile generated', () => {
    const r = exec(build, { pinned: 'file', ciFails: true }); expect(r.rc).toBe(0); expect(r.out).toMatch(/WARNING: docker\/lock\/package-lock\.json is out of sync/); expect(r.calls).toEqual(['ci', 'install']); expect(r.lock).toBe('GENERATED');
  });
  it('build FAILS (no half-built image) if no package-lock.json exists at the end of the stage', () => {
    const r = exec(build, { installWritesNoLock: true }); expect(r.rc === 0).toBe(false);
  });
  it('runtime stage installs production dependencies strictly from the handed-over lockfile and cleans the cache', () => {
    const r = exec(runtime, {}); expect(r.rc).toBe(0); expect(r.calls).toEqual(['ci --omit=dev', 'cache clean --force']);
  });
  it('runtime stage fails (does not silently re-resolve) when npm ci fails', () => {
    const r = exec(runtime, { ciFails: true }); expect(r.rc === 0).toBe(false); expect(r.calls).toEqual(['ci --omit=dev']);
  });
});
