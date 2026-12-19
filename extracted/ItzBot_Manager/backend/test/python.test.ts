import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { analyzeProject, stripDotEnv } from '../src/analyze';
import { extractZip } from '../src/fsafe';
import { detectPythonEntry, missingPythonDists, parsePyproject, parseRequirements, readPythonProject } from '../src/pyDeps';
import { pep440ToRange, pickPythonVersion } from '../src/pythonVersion';
import { validateStartCommand } from '../src/validation';
import { makeZip } from './helpers/zip';

let tmp: string;
beforeEach(async () => { tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'itz-py-')); });
const w = (rel: string, data = '') => fs.mkdir(path.dirname(path.join(tmp, rel)), { recursive: true }).then(() => fs.writeFile(path.join(tmp, rel), data));
const SUP = ['3.10', '3.11', '3.12', '3.13'];

describe('Python project detection', () => {
  it('detects a requirements.txt project with discord.py, entry file and start command', async () => {
    await w('requirements.txt', 'discord.py>=2.3\naiohttp==3.9\n'); await w('bot.py', 'print(1)'); await w('.env', 'TOKEN=abc\nGUILD=1\n');
    const keys = await stripDotEnv(tmp); const a = await analyzeProject(tmp, keys);
    expect(a.runtime).toBe('python'); expect(a.language).toBe('Python'); expect(a.depsFile).toBe('requirements.txt');
    expect(a.discordLib?.name).toBe('discord.py'); expect(a.suggestedEntry).toBe('bot.py'); expect(a.suggestedStartCommand).toBe('python bot.py');
    expect(a.hasPackageJson).toBe(false); expect(Object.keys(a.dependencies)).toEqual(['discord.py', 'aiohttp']);
    expect(keys.sort()).toEqual(['GUILD', 'TOKEN']); expect(await fs.stat(path.join(tmp, '.env')).then(() => true, () => false)).toBe(false);
  });
  it('detects pyproject.toml (PEP 621) with requires-python', async () => {
    await w('pyproject.toml', '[project]\nname = "b"\nrequires-python = ">=3.11"\ndependencies = [\n  "py-cord>=2.5",\n  "python-dotenv",\n]\n'); await w('main.py');
    const a = await analyzeProject(tmp); expect(a.runtime).toBe('python'); expect(a.depsFile).toBe('pyproject.toml'); expect(a.discordLib?.name).toBe('py-cord'); expect(a.versionRange).toBe('>=3.11'); expect(a.suggestedStartCommand).toBe('python main.py');
  });
  it('detects a bare .py project (no dependency file) and warns', async () => {
    await w('main.py', 'x'); const a = await analyzeProject(tmp);
    expect(a.runtime).toBe('python'); expect(a.warnings.join(' ')).toMatch(/standard library/);
  });
  it('takes the start command from Procfile or .replit, and supports python -m packages', async () => {
    await w('requirements.txt', 'discord.py'); await w('Procfile', 'worker: python -u src/runner.py\n'); await w('src/runner.py');
    expect((await detectPythonEntry(tmp)).command).toBe('python src/runner.py');
    await fs.rm(path.join(tmp, 'Procfile')); await w('.replit', 'run = "python3 mybot.py"\n'); await w('mybot.py');
    expect((await detectPythonEntry(tmp))).toMatchObject({ entry: 'mybot.py', from: '.replit' });
    await fs.rm(path.join(tmp, '.replit')); await fs.rm(path.join(tmp, 'mybot.py')); await fs.rm(path.join(tmp, 'src'), { recursive: true }); await w('botpkg/__main__.py');
    expect((await detectPythonEntry(tmp)).command).toBe('python -m botpkg');
  });
  it('finds a Python project in a sub-folder', async () => {
    await w('README.md'); await w('bot/requirements.txt', 'discord.py'); await w('bot/main.py');
    const a = await analyzeProject(tmp); expect(a.runtime).toBe('python'); expect(a.projectDir).toBe('bot'); expect(a.suggestedEntry).toBe('main.py');
  });
  it('lets the Discord library decide when both ecosystems are present; ties keep Node.js', async () => {
    await w('package.json', JSON.stringify({ dependencies: { 'discord.js': '14' } })); await w('requirements.txt', 'requests'); await w('index.js');
    expect((await analyzeProject(tmp)).runtime).toBe('node');
    await fs.writeFile(path.join(tmp, 'package.json'), JSON.stringify({ dependencies: { lodash: '4' } })); await fs.writeFile(path.join(tmp, 'requirements.txt'), 'discord.py');
    const a = await analyzeProject(tmp); expect(a.runtime).toBe('python'); expect(a.warnings.join(' ')).toMatch(/only it declares a Discord library/);
  });
  it('Node.js analysis is unchanged (regression)', async () => {
    await w('package.json', JSON.stringify({ name: 'b', main: 'bot.js', scripts: { start: 'node bot.js' }, engines: { node: '>=22.9.0' }, dependencies: { 'discord.js': '^14.0.0' } })); await w('bot.js');
    const a = await analyzeProject(tmp);
    expect(a).toMatchObject({ runtime: 'node', language: 'Node.js', depsFile: 'package.json', suggestedEntry: 'bot.js', suggestedStartCommand: 'npm start', hasPackageJson: true, nodeRange: '>=22.9.0' });
  });
  it('still fails clearly when nothing recognisable is present', async () => {
    await w('readme.txt'); await expect(analyzeProject(tmp)).rejects.toMatchObject({ code: 'MISSING_PACKAGE_JSON' });
  });
});

describe('Python requirements & pyproject parsing', () => {
  it('parses names from common requirement syntaxes and skips options/comments', () => {
    const { reqs, notes } = parseRequirements('# c\n-r base.txt\n--index-url https://x\ndiscord.py[voice]>=2.3 ; python_version>"3.8"\nrequests==2.31 # pinned\ngit+https://github.com/a/b.git#egg=mypkg\nflask @ https://x/y.zip\n');
    expect(reqs.map((r) => r.name)).toEqual(['discord.py', 'requests', 'mypkg', 'flask']); expect(notes.join(' ')).toMatch(/includes another file/);
  });
  it('parses pyproject dependencies, requires-python and poetry names', () => {
    expect(parsePyproject('[project]\ndependencies = ["a>=1", "b"]\nrequires-python = "~=3.10"\n')).toMatchObject({ deps: ['a>=1', 'b'], requiresPython: '~=3.10', hasProjectTable: true });
    const p = parsePyproject('[tool.poetry.dependencies]\npython = "^3.11"\ndiscord-py = "^2"\n'); expect(p.deps).toEqual(['discord-py']); expect(p.poetry).toBe(true); expect(p.requiresPython).toBe('^3.11');
  });
  it('reads the declared Python version from runtime.txt, .python-version and Pipfile', async () => {
    await w('requirements.txt', 'discord.py'); await w('runtime.txt', 'python-3.11.4\n');
    expect(await readPythonProject(tmp)).toMatchObject({ versionSpec: '3.11.4', versionSource: 'runtime.txt' });
    await fs.rm(path.join(tmp, 'runtime.txt')); await w('.python-version', '3.13\n'); expect((await readPythonProject(tmp))!.versionSpec).toBe('3.13');
  });
  it('detects a partially installed virtualenv', async () => {
    await w('.venv/lib/python3.12/site-packages/discord_py-2.4.0.dist-info/METADATA'); await w('.venv/lib/python3.12/site-packages/aiohttp/__init__.py');
    expect(await missingPythonDists(tmp, ['discord.py', 'aiohttp', 'Missing_Pkg'])).toEqual(['aiohttp', 'Missing_Pkg']);
    expect(await missingPythonDists(path.join(tmp, 'nope'), ['x'])).toEqual(['x']);
  });
});

describe('Python version selection', () => {
  it('maps PEP 440 specifiers', () => { expect(pep440ToRange('>=3.10,<3.13')).toBe('>=3.10 <3.13'); expect(pep440ToRange('~=3.10')).toBe('>=3.10 <4'); expect(pep440ToRange('==3.11.*')).toBe('3.11.x'); });
  it('chooses default when allowed, lowest otherwise, null when impossible', () => {
    expect(pickPythonVersion('>=3.10', SUP, '3.12').version).toBe('3.12'); expect(pickPythonVersion('>=3.10,<3.12', SUP, '3.12').version).toBe('3.10');
    expect(pickPythonVersion('>=3.14', SUP, '3.12').version).toBe(null); expect(pickPythonVersion('<3.9', SUP, '3.12').version).toBe(null);
    expect(pickPythonVersion(undefined, SUP, '3.12').version).toBe('3.12');
  });
  it('exact versions select their minor line', () => { expect(pickPythonVersion('3.11.4', SUP, '3.12').version).toBe('3.11'); expect(pickPythonVersion('3.8.1', SUP, '3.12').version).toBe(null); });
});

describe('start command validation per runtime', () => {
  it.each(['python main.py', 'python3 -u bot.py', 'python -m mybot', 'python manage.py migrate && python bot.py'])('accepts python: %s', (c) => expect(validateStartCommand(c, 'python')).toBe(c));
  it.each(['python -c x', 'python3 -c import', 'python -ic foo', 'python -c print(1)', 'python bot.py; rm -rf /', 'node index.js', 'npm start', 'python $(id)', 'python a.py | tee x', 'bash run.sh'])('rejects python: %s', (c) => expect(() => validateStartCommand(c, 'python')).toThrow());
  it('node commands are rejected for node runtime when they are python and vice versa', () => { expect(() => validateStartCommand('python main.py')).toThrow(); expect(validateStartCommand('npm start')).toBe('npm start'); });
});

describe('ZIP import of Python projects', () => {
  it('skips foreign virtualenvs and bytecode caches, keeps sources', async () => {
    const z = path.join(tmp, 'p.zip');
    await fs.writeFile(z, makeZip([{ name: 'bot/requirements.txt', data: 'discord.py' }, { name: 'bot/main.py', data: 'x' }, { name: 'bot/.venv/bin/python', data: 'evil' }, { name: 'bot/venv/lib/x.py', data: 'x' }, { name: 'bot/__pycache__/m.pyc', data: 'x' }]));
    const out = path.join(tmp, 'out'); await extractZip(z, out);
    const ex = (p: string) => fs.stat(path.join(out, p)).then(() => true, () => false);
    expect(await ex('bot/main.py')).toBe(true); expect(await ex('bot/requirements.txt')).toBe(true);
    expect(await ex('bot/.venv')).toBe(false); expect(await ex('bot/venv')).toBe(false); expect(await ex('bot/__pycache__')).toBe(false);
  });
  it('rejects traversal inside Python archives as well', async () => {
    const z = path.join(tmp, 'e.zip'); await fs.writeFile(z, makeZip([{ name: '../../main.py', data: 'x' }]));
    await expect(extractZip(z, path.join(tmp, 'o'))).rejects.toMatchObject({ code: 'ZIP_PATH_TRAVERSAL' });
  });
});
