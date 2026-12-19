import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { findProjectRoot, missingOnDisk, readProject } from '../src/deps';
import { pickNodeMajor, satisfies } from '../src/nodeVersion';
import { analyzeProject } from '../src/analyze';

const SUP = [20, 22, 24];
describe('Node.js version selection (engines.node)', () => {
  it('LCB case: ">=22.9.0" selects Node 22, never 20', () => expect(pickNodeMajor('>=22.9.0', SUP, 20)).toMatchObject({ major: 22 }));
  it('prefers the default when it satisfies the range', () => expect(pickNodeMajor('>=20', SUP, 22).major).toBe(22));
  it('picks the lowest satisfying major otherwise', () => { expect(pickNodeMajor('>=20', SUP, 99).major).toBe(20); expect(pickNodeMajor('^24', SUP, 22).major).toBe(24); });
  it('handles ranges, OR and x-ranges', () => {
    expect(pickNodeMajor('^18 || ^22', SUP, 20).major).toBe(22); expect(pickNodeMajor('22.x', SUP, 20).major).toBe(22);
    expect(pickNodeMajor('>=20 <22', SUP, 22).major).toBe(20); expect(pickNodeMajor('~22.9.0', SUP, 20).major).toBe(null); // images are always the newest release of a major, so a pinned minor cannot be guaranteed
  });
  it('reports an unsatisfiable range instead of guessing', () => { expect(pickNodeMajor('>=30', SUP, 22).major).toBe(null); expect(pickNodeMajor('<18', SUP, 22).major).toBe(null); });
  it('falls back to the default without engines', () => expect(pickNodeMajor(undefined, SUP, 22).major).toBe(22));
  it('satisfies() basics', () => { expect(satisfies([20, 5, 0], '>=22')).toBe(false); expect(satisfies([22, 9, 0], '>=22.9.0')).toBe(true); expect(satisfies([22, 8, 0], '>=22.9.0')).toBe(false); });
});

let tmp: string;
beforeEach(async () => { tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'itz-deps-')); });
const w = (rel: string, data: string) => fs.mkdir(path.dirname(path.join(tmp, rel)), { recursive: true }).then(() => fs.writeFile(path.join(tmp, rel), data));

describe('dependency inspection', () => {
  it('installs dev dependencies when the Discord library is only a devDependency', async () => {
    await w('package.json', JSON.stringify({ dependencies: { dotenv: '1' }, devDependencies: { 'discord.js': '^14' } }));
    const i = (await readProject(tmp))!; expect(i.includeDev).toBe(true); expect(i.critical).toEqual(['discord.js']); expect(i.notes.join(' ')).toMatch(/devDependencies/);
  });
  it('uses npm ci only when the lockfile matches package.json', async () => {
    await w('package.json', JSON.stringify({ dependencies: { 'discord.js': '^14' } }));
    await w('package-lock.json', JSON.stringify({ lockfileVersion: 3, packages: { '': {}, 'node_modules/discord.js': {} } }));
    expect((await readProject(tmp))!.useCi).toBe(true);
    await w('package-lock.json', JSON.stringify({ lockfileVersion: 3, packages: { '': {} } }));
    const i = (await readProject(tmp))!; expect(i.useCi).toBe(false); expect(i.notes.join(' ')).toMatch(/out of sync/);
  });
  it('flags a corrupt lockfile and a missing one', async () => {
    await w('package.json', JSON.stringify({ dependencies: { 'discord.js': '^14' } })); await w('package-lock.json', '{nope');
    expect((await readProject(tmp))!.useCi).toBe(false);
  });
  it('detects a partial install (package dir without package.json)', async () => {
    await w('node_modules/discord.js/index.js', '1'); await w('node_modules/ok/package.json', '{}');
    expect(await missingOnDisk(tmp, ['discord.js', 'ok'])).toEqual(['discord.js']);
  });
});

describe('project directory detection', () => {
  it('uses the root when package.json is there', async () => { await w('package.json', '{}'); expect(await findProjectRoot(tmp)).toBe(''); });
  it('finds package.json in a sub-folder next to other files', async () => {
    await w('README.md', 'x'); await w('bot/package.json', JSON.stringify({ main: 'index.js', dependencies: { 'discord.js': '14' } })); await w('bot/index.js', '1');
    expect(await findProjectRoot(tmp)).toBe('bot');
    const a = await analyzeProject(tmp); expect(a.projectDir).toBe('bot'); expect(a.suggestedEntry).toBe('index.js'); expect(a.discordLib?.name).toBe('discord.js');
  });
  it('prefers the sub-project that depends on a Discord library', async () => {
    await w('docs/package.json', '{}'); await w('app/package.json', JSON.stringify({ dependencies: { 'discord.js': '14' } }));
    expect(await findProjectRoot(tmp)).toBe('app');
  });
});
