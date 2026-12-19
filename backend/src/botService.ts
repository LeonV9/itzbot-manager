import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { BotRuntime, RuntimeState } from '@itzbot/worker';
import type { Analysis, BotStatus, BotView } from '@itzbot/shared';
import { imageFor, pythonImageFor, supportedMajors, supportedPython, type Config } from './config';
import { locateProject, missingOnDisk, readProject } from './deps';
import { pickNodeMajor } from './nodeVersion';
import { pickPythonVersion } from './pythonVersion';
import { missingPythonDists, readPythonProject, venvPythonExists } from './pyDeps';
import type { Db } from './db';
import { decryptSecret, encryptSecret } from './crypto';
import { AppError } from './errors';
import { LogHub } from './hub';
import { Redactor, SECRET_KEY_RE } from './redact';
import { analyzeProject, stripDotEnv } from './analyze';
import { flattenSingleRoot } from './fsafe';
import { validateEnvKey, validateStartCommand, type Runtime } from './validation';

type Row = Record<string, any>;
interface Plan {
  runtime: Runtime; version: string; label: string; image: string; why: string; hasManifest: boolean; deps: string[]; critical: string[];
  includeDev: boolean; useCi: boolean; notes: string[]; cleanName: string; manifests: string[]; tool: string; missing: () => Promise<string[]>;
}
const DIAG: [RegExp, (m: RegExpExecArray) => string][] = [
  [/TokenInvalid|invalid token was provided|Incorrect login details/i, () => 'Discord rejected the bot token. Replace the token in Bot Details.'],
  [/DisallowedIntents|disallowed intents/i, () => 'Required Gateway Intents are not enabled. Enable them in the Discord Developer Portal → Bot → Privileged Gateway Intents.'],
  [/Cannot find module '([^'./][^']*)'/i, (m) => `Missing dependency "${m[1]}". Add it to package.json and re-import the project.`],
  [/Cannot find package '(?:\/app\/node_modules\/)?(@[^'\/]+\/[^'\/]+|[^'\/]+)/i, (m) => `The package "${m[1]}" is missing or only partly installed in node_modules. Re-import the project (or restart the bot to trigger a clean reinstall) and check the install output above.`],
  [/ERR_REQUIRE_ESM|Unsupported engine|requires Node(?:\.js)?|node:\S+ is not a function|is not supported on Node/i, () => 'The bot code or a dependency needs a different Node.js version than the one used. Set the Node.js version in Bot Details (supported: see server settings) or fix "engines.node" in package.json.'],
  [/ModuleNotFoundError: No module named '([^']+)'/, (m) => `Missing Python package "${m[1].split('.')[0]}". Add it to requirements.txt (the pip name can differ from the import name) and restart the bot; dependencies are reinstalled when the file changes.`],
  [/LoginFailure|Improper token has been passed/i, () => 'Discord rejected the bot token. Replace the token in Bot Details.'],
  [/PrivilegedIntentsRequired|Privileged message content intent is missing/i, () => 'Required Gateway Intents are not enabled. Enable them in the Discord Developer Portal → Bot → Privileged Gateway Intents.'],
  [/ENOTFOUND|EAI_AGAIN/i, () => 'The bot could not resolve a hostname (network/DNS problem).'],
];

export class BotService {
  private locks = new Map<string, Promise<unknown>>();
  private followers = new Map<string, { stop: () => void; lastTs: string }>();
  private hints = new Map<string, string>();
  private recovery = new Map<string, number>();
  private monitorTimer?: NodeJS.Timeout;

  constructor(private d: { db: Db; runtime: BotRuntime; hub: LogHub; cfg: Config }) {
    d.hub.on('log', (e: { botId: string; stream: string; line: string }) => {
      if (e.stream === 'system') return;
      for (const [re, f] of DIAG) { const m = re.exec(e.line); if (m) { this.hints.set(e.botId, f(m)); break; } }
    });
  }

  // ---------- paths / locking ----------
  botDir = (id: string) => path.join(this.d.cfg.DATA_DIR, 'bots', id);
  srcDir = (id: string) => path.join(this.botDir(id), 'src');
  private async withLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(id) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(fn);
    const tail = run.catch(() => undefined);
    this.locks.set(id, tail);
    try { return await run; } finally { if (this.locks.get(id) === tail) this.locks.delete(id); }
  }
  private async setProc(id: string, p: { desired?: string; status?: string; error?: string | null; containerId?: string | null; started?: boolean; exit?: number | null; restarts?: number }) {
    await this.d.db.query(
      `UPDATE bot_processes SET desired_state = COALESCE($2, desired_state), status = COALESCE($3, status),
         last_error = CASE WHEN $4::boolean THEN $5 ELSE last_error END, container_id = CASE WHEN $6::boolean THEN $7 ELSE container_id END,
         last_started_at = CASE WHEN $8::boolean THEN now() ELSE last_started_at END,
         last_exit_code = CASE WHEN $9::boolean THEN $10 ELSE last_exit_code END, restart_count = COALESCE($11, restart_count), updated_at = now()
       WHERE bot_id = $1`,
      [id, p.desired ?? null, p.status ?? null, p.error !== undefined, p.error ?? null, p.containerId !== undefined, p.containerId ?? null,
        !!p.started, p.exit !== undefined, p.exit ?? null, p.restarts ?? null]);
    this.d.hub.emit('status', { botId: id });
  }

  // ---------- queries ----------
  private async rows(where: string, params: unknown[]): Promise<Row[]> {
    return (await this.d.db.query(
      `SELECT b.*, c.start_command, c.entry_file, c.env_enc, c.allow_install_scripts, c.memory_mb, c.cpus, c.node_version, c.project_dir, c.runtime, c.python_version, c.detected_version,
              p.desired_state, p.status AS proc_status, p.last_error, p.last_exit_code, p.restart_count
         FROM bots b JOIN bot_configs c ON c.bot_id = b.id JOIN bot_processes p ON p.bot_id = b.id ${where} ORDER BY b.created_at`, params)).rows;
  }
  private async hasSource(id: string) { return fs.stat(this.srcDir(id)).then((s) => s.isDirectory(), () => false); }

  private derive(r: Row, st: RuntimeState | null): { status: BotStatus; error: string | null } {
    const hint = this.hints.get(r.id) ?? null;
    if (this.locks.has(r.id) && r.proc_status === 'installing') return { status: 'installing', error: null };
    if (!st) return r.desired_state === 'running' ? { status: 'error', error: r.last_error ?? 'Container is missing.' } : { status: r.proc_status === 'error' ? 'error' : 'offline', error: r.proc_status === 'error' ? r.last_error : null };
    if (st.restarting) return { status: 'restarting', error: hint ?? `Crashed (exit code ${st.exitCode ?? '?'}); Docker is restarting it.` };
    if (st.running) {
      if (st.health === 'unhealthy') return { status: 'unhealthy', error: 'Health check failing: the Node.js process is not running.' };
      return { status: st.health === 'starting' ? 'starting' : 'online', error: null };
    }
    if (r.desired_state === 'running') return { status: 'error', error: hint ?? (st.oomKilled ? 'Out of memory: raise the memory limit in Bot Details.' : `Exited with code ${st.exitCode}.`) };
    return r.proc_status === 'error' ? { status: 'error', error: r.last_error } : { status: 'offline', error: null };
  }

  private async view(r: Row): Promise<BotView> {
    const st = await this.d.runtime.inspect(r.id).catch(() => null);
    const { status, error } = this.derive(r, st);
    const env = r.env_enc ? JSON.parse(decryptSecret(r.env_enc, this.d.cfg.MASTER_KEY)) : {};
    return {
      id: r.id, name: r.name, applicationId: r.application_id, sourceType: r.source_type, sourceUrl: r.source_url,
      hasSource: await this.hasSource(r.id), hasToken: true,
      config: { startCommand: r.start_command, entryFile: r.entry_file, envKeys: Object.keys(env), memoryMb: r.memory_mb, cpus: r.cpus === null ? null : Number(r.cpus), allowInstallScripts: r.allow_install_scripts, nodeVersion: r.node_version, runtime: r.runtime, pythonVersion: r.python_version, detectedVersion: r.detected_version },
      status, uptimeSeconds: st?.running && st.startedAt ? Math.max(0, Math.floor((Date.now() - Date.parse(st.startedAt)) / 1000)) : 0,
      restartCount: st?.restartCount ?? r.restart_count, lastExitCode: st && !st.running ? st.exitCode : r.last_exit_code,
      lastError: error ?? r.last_error ?? null, health: st?.health ?? 'none', createdAt: r.created_at,
      depsInstalled: await fs.stat(path.join(this.srcDir(r.id), r.project_dir ?? '', r.runtime === 'python' ? '.venv' : 'node_modules', '.itzbot-installed')).then(() => true, () => false),
    };
  }

  async list(owner: string): Promise<BotView[]> { return Promise.all((await this.rows('WHERE b.owner_id = $1', [owner])).map((r) => this.view(r))); }
  private async owned(owner: string, id: string): Promise<Row> {
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new AppError(404, 'BOT_NOT_FOUND', 'Bot not found.');
    const r = (await this.rows('WHERE b.id = $1 AND b.owner_id = $2', [id, owner]))[0];
    if (!r) throw new AppError(404, 'BOT_NOT_FOUND', 'Bot not found.');
    return r;
  }
  async get(owner: string, id: string): Promise<BotView> { return this.view(await this.owned(owner, id)); }
  async assertOwner(owner: string, id: string) { await this.owned(owner, id); }

  // ---------- create / update ----------
  async create(owner: string, i: { name: string; applicationId: string; token: string; startCommand?: string; env?: Record<string, string> }): Promise<BotView> {
    const key = this.d.cfg.MASTER_KEY;
    const sc = i.startCommand ? validateStartCommand(i.startCommand) : 'npm start';
    const env = Object.fromEntries(Object.entries(i.env ?? {}).map(([k, v]) => [validateEnvKey(k), v]));
    const id = randomUUID();
    const client = await this.d.db.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(7001)');
      const n = (await client.query('SELECT count(*)::int AS n FROM bots')).rows[0].n;
      if (n >= this.d.cfg.MAX_BOTS) throw new AppError(409, 'BOT_LIMIT', `Bot limit reached (${this.d.cfg.MAX_BOTS}). Delete a bot before adding another.`);
      await client.query('INSERT INTO bots(id, owner_id, name, application_id) VALUES ($1,$2,$3,$4)', [id, owner, i.name, i.applicationId]);
      await client.query('INSERT INTO bot_configs(bot_id, start_command, env_enc) VALUES ($1,$2,$3)', [id, sc, Object.keys(env).length ? encryptSecret(JSON.stringify(env), key) : null]);
      await client.query('INSERT INTO bot_credentials(bot_id, token_enc) VALUES ($1,$2)', [id, encryptSecret(i.token, key)]);
      await client.query('INSERT INTO bot_processes(bot_id) VALUES ($1)', [id]);
      await client.query('COMMIT');
    } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
    await fs.mkdir(path.join(this.botDir(id), 'data'), { recursive: true });
    return this.get(owner, id);
  }

  async updateConfig(owner: string, id: string, p: { name?: string; startCommand?: string; entryFile?: string | null; env?: Record<string, string | null>; memoryMb?: number | null; cpus?: number | null; allowInstallScripts?: boolean; nodeVersion?: number | null; runtime?: Runtime; pythonVersion?: string | null }): Promise<BotView> {
    const r = await this.owned(owner, id);
    if (p.name !== undefined) await this.d.db.query('UPDATE bots SET name=$2, updated_at=now() WHERE id=$1', [id, p.name]);
    const rt: Runtime = p.runtime ?? r.runtime;
    if (p.runtime !== undefined && p.runtime !== r.runtime) {
      if (p.startCommand === undefined) throw new AppError(400, 'START_COMMAND_REQUIRED', `Changing the runtime to ${p.runtime} requires a matching start command (e.g. ${p.runtime === 'python' ? '"python main.py"' : '"npm start"'}).`);
      await this.d.db.query('UPDATE bot_configs SET runtime=$2, detected_version=NULL WHERE bot_id=$1', [id, p.runtime]);
    }
    if (p.startCommand !== undefined) await this.d.db.query('UPDATE bot_configs SET start_command=$2 WHERE bot_id=$1', [id, validateStartCommand(p.startCommand, rt)]);
    if (p.pythonVersion !== undefined) {
      if (p.pythonVersion !== null && !supportedPython(this.d.cfg).includes(p.pythonVersion)) throw new AppError(400, 'PYTHON_VERSION_UNSUPPORTED', `Python ${p.pythonVersion} is not available on this server. Supported: ${supportedPython(this.d.cfg).join(', ')}.`);
      await this.d.db.query('UPDATE bot_configs SET python_version=$2 WHERE bot_id=$1', [id, p.pythonVersion]);
    }
    if (p.entryFile !== undefined) {
      if (p.entryFile) { const f = path.resolve(this.srcDir(id), p.entryFile); if (!f.startsWith(path.resolve(this.srcDir(id)) + path.sep)) throw new AppError(400, 'INVALID_ENTRY', 'Entry file must be inside the project.'); }
      await this.d.db.query('UPDATE bot_configs SET entry_file=$2 WHERE bot_id=$1', [id, p.entryFile]);
    }
    if (p.memoryMb !== undefined) await this.d.db.query('UPDATE bot_configs SET memory_mb=$2 WHERE bot_id=$1', [id, p.memoryMb]);
    if (p.cpus !== undefined) await this.d.db.query('UPDATE bot_configs SET cpus=$2 WHERE bot_id=$1', [id, p.cpus]);
    if (p.allowInstallScripts !== undefined) await this.d.db.query('UPDATE bot_configs SET allow_install_scripts=$2 WHERE bot_id=$1', [id, p.allowInstallScripts]);
    if (p.nodeVersion !== undefined) {
      if (p.nodeVersion !== null && !supportedMajors(this.d.cfg).includes(p.nodeVersion)) throw new AppError(400, 'NODE_VERSION_UNSUPPORTED', `Node.js ${p.nodeVersion} is not available on this server. Supported: ${supportedMajors(this.d.cfg).join(', ')}.`);
      await this.d.db.query('UPDATE bot_configs SET node_version=$2 WHERE bot_id=$1', [id, p.nodeVersion]);
    }
    if (p.env) {
      const cur: Record<string, string> = r.env_enc ? JSON.parse(decryptSecret(r.env_enc, this.d.cfg.MASTER_KEY)) : {};
      for (const [k, v] of Object.entries(p.env)) { validateEnvKey(k); if (v === null) delete cur[k]; else cur[k] = v; }
      if (Object.keys(cur).length > 50) throw new AppError(400, 'INVALID_ENV', 'At most 50 environment variables are allowed.');
      await this.d.db.query('UPDATE bot_configs SET env_enc=$2 WHERE bot_id=$1', [id, Object.keys(cur).length ? encryptSecret(JSON.stringify(cur), this.d.cfg.MASTER_KEY) : null]);
    }
    await this.loadSecrets(id); // refresh redactor
    return this.get(owner, id);
  }

  async replaceToken(owner: string, id: string, token: string): Promise<void> {
    await this.owned(owner, id);
    await this.d.db.query('UPDATE bot_credentials SET token_enc=$2, updated_at=now() WHERE bot_id=$1', [id, encryptSecret(token, this.d.cfg.MASTER_KEY)]);
    this.hints.delete(id);
    await this.loadSecrets(id);
    this.d.hub.publish(id, 'system', 'Bot token was replaced. Restart the bot to use it.');
  }
  async applicationId(owner: string, id: string): Promise<string> { return (await this.owned(owner, id)).application_id; }

  private async loadSecrets(id: string) {
    const r = (await this.rows('WHERE b.id = $1', [id]))[0];
    const token = decryptSecret((await this.d.db.query('SELECT token_enc FROM bot_credentials WHERE bot_id=$1', [id])).rows[0].token_enc, this.d.cfg.MASTER_KEY);
    const env: Record<string, string> = r.env_enc ? JSON.parse(decryptSecret(r.env_enc, this.d.cfg.MASTER_KEY)) : {};
    this.d.hub.setRedactor(id, new Redactor([token, ...Object.entries(env).filter(([k]) => SECRET_KEY_RE.test(k)).map(([, v]) => v)]));
    return { token, env, row: r };
  }

  async history(owner: string, id: string, limit: number, before?: number) {
    await this.owned(owner, id);
    const rows = (await this.d.db.query(
      `SELECT id, ts, stream, line FROM bot_logs WHERE bot_id=$1 AND ($3::bigint IS NULL OR id < $3) ORDER BY id DESC LIMIT $2`, [id, limit, before ?? null])).rows;
    return rows.reverse().map((r) => ({ id: Number(r.id), botId: id, ts: new Date(r.ts).toISOString(), stream: r.stream, line: r.line }));
  }

  // ---------- lifecycle ----------
  start(owner: string, id: string) { return this.owned(owner, id).then((r) => this.withLock(id, () => this._start(r))).then(() => this.get(owner, id)); }
  stop(owner: string, id: string) { return this.owned(owner, id).then(() => this.withLock(id, () => this._stop(id))).then(() => this.get(owner, id)); }
  restart(owner: string, id: string) {
    return this.owned(owner, id).then((r) => this.withLock(id, async () => { this.d.hub.publish(id, 'system', 'Restart requested.'); await this._stop(id); await this._start(await this.owned(owner, id)); })).then(() => this.get(owner, id));
  }
  async delete(owner: string, id: string) {
    await this.owned(owner, id);
    await this.withLock(id, async () => {
      await this.detach(id); await this.d.runtime.stop(id, 10); await this.d.runtime.remove(id);
      await this.d.db.query('DELETE FROM bots WHERE id=$1', [id]);
      this.d.hub.forget(id); this.hints.delete(id);
      await fs.rm(this.botDir(id), { recursive: true, force: true });
    });
  }

  private async _start(r: Row) {
    const id = r.id;
    const st = await this.d.runtime.inspect(id);
    if (st && (st.running || st.restarting)) throw new AppError(409, 'ALREADY_RUNNING', 'This bot is already running.');
    if (!(await this.hasSource(id))) throw new AppError(400, 'NO_SOURCE', 'No source code has been imported yet. Import a ZIP, GitHub repository or files first.');
    this.hints.delete(id);
    await this.setProc(id, { desired: 'running', status: 'installing', error: null });
    this.d.hub.publish(id, 'system', 'Starting bot…');
    try {
      const proj = await this.projectPath(r);
      const plan = await this.resolvePlan(r, proj);
      this.d.hub.publish(id, 'system', `Runtime: ${plan.label} (${plan.image}): ${plan.why}.`);
      await this.d.db.query('UPDATE bot_configs SET detected_version=$2 WHERE bot_id=$1', [id, plan.version]);
      try { await this.d.runtime.ensureImage(plan.image); }
      catch (e) { throw new AppError(503, 'IMAGE_PULL_FAILED', (e as Error).message); }
      await this.ensureDeps(r, proj, plan);
      const { token, env, row } = await this.loadSecrets(id);
      const cfg = this.d.cfg;
      const defaults = await this.userDefaults(r.owner_id);
      const memoryMb = Math.min(row.memory_mb ?? defaults.memoryMb, cfg.MAX_BOT_MEMORY_MB);
      const cpus = Math.min(row.cpus === null ? defaults.cpus : Number(row.cpus), cfg.MAX_BOT_CPUS);
      const cid = await this.d.runtime.start({
        botId: id, startCommand: validateStartCommand(row.start_command, r.runtime), memoryMb, cpus, image: plan.image, projectDir: r.project_dir ?? '', runtime: r.runtime,
        env: { TOKEN: token, BOT_TOKEN: token, CLIENT_ID: r.application_id, APPLICATION_ID: r.application_id, DISCORD_CLIENT_ID: r.application_id, ...env, DISCORD_TOKEN: token },
      });
      await this.setProc(id, { status: 'starting', containerId: cid, started: true, error: null });
      this.d.hub.publish(id, 'system', `Container started on ${plan.label} (limits: ${memoryMb} MB RAM, ${cpus} CPU, no swap, read-only filesystem).`);
      await this.attach(id, new Date(Date.now() - 1000));
      const after = await this.probe(id, this.d.cfg.START_PROBE_MS);
      if (!after || !after.running || after.restarting || after.restartCount > 0) {
        const why = this.hints.get(id) ?? `The bot exited right after starting (exit code ${after?.exitCode ?? 'unknown'}). Open the console for details.`;
        await this.detach(id); await this.d.runtime.stop(id, 2).catch(() => undefined); await this.d.runtime.remove(id).catch(() => undefined);
        throw new AppError(500, 'BOT_EXITED_EARLY', why);
      }
      await this.setProc(id, { status: 'online' });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      await this.setProc(id, { desired: 'stopped', status: 'error', error: msg });
      this.d.hub.publish(id, 'system', `Start failed: ${msg}`);
      if (e instanceof AppError) throw e;
      const code = (e as { code?: string }).code;
      throw new AppError(code === 'DOCKER_UNAVAILABLE' ? 503 : 500, code ?? 'START_FAILED', msg);
    }
  }

  private async probe(id: string, ms: number): Promise<RuntimeState | null> {
    const end = Date.now() + ms; let st: RuntimeState | null = null;
    while (Date.now() < end) {
      st = await this.d.runtime.inspect(id);
      if (!st || !st.running || st.restarting) return st;
      await new Promise((r) => setTimeout(r, 500));
    }
    return st;
  }

  private projectPath = async (r: Row) => path.join(this.srcDir(r.id), r.project_dir ?? '');
  private installChain: Promise<unknown> = Promise.resolve(); // one install at a time: protects a small VPS from running out of memory

  /** Resolves language, version, image and dependency manifest of a bot. Node.js and Python never share anything. */
  private async resolvePlan(r: Row, proj: string): Promise<Plan> {
    const cfg = this.d.cfg;
    if (r.runtime === 'python') {
      const info = await readPythonProject(proj);
      const pick = r.python_version
        ? { version: r.python_version as string, why: `Python ${r.python_version} selected manually in Bot Details` }
        : pickPythonVersion(info?.versionSpec, supportedPython(cfg), cfg.DEFAULT_PYTHON_VERSION);
      if (pick.version === null) throw new AppError(400, 'PYTHON_VERSION_UNSUPPORTED', `${pick.why}. Add a matching version to SUPPORTED_PYTHON_VERSIONS on the server, or choose a version in Bot Details.`);
      return {
        runtime: 'python', version: pick.version, label: `Python ${pick.version}`, image: pythonImageFor(cfg, pick.version), why: pick.why,
        hasManifest: !!info?.depsFile, deps: info?.deps ?? [], critical: info?.critical ?? [], includeDev: false, useCi: false, notes: info?.notes ?? [],
        cleanName: '.venv', manifests: ['requirements.txt', 'pyproject.toml', 'runtime.txt', '.python-version'], tool: 'pip install',
        missing: async () => ((await venvPythonExists(proj)) ? missingPythonDists(proj, info?.deps ?? []) : ['.venv (virtual environment)']),
      };
    }
    const info = await readProject(proj);
    const pick = r.node_version
      ? { major: r.node_version as number, why: `Node ${r.node_version} selected manually in Bot Details` }
      : pickNodeMajor(info?.nodeRange, supportedMajors(cfg), cfg.DEFAULT_NODE_MAJOR);
    if (pick.major === null) throw new AppError(400, 'NODE_VERSION_UNSUPPORTED', `${pick.why}. Add a matching major to SUPPORTED_NODE_MAJORS on the server, or choose a version in Bot Details.`);
    return {
      runtime: 'node', version: String(pick.major), label: `Node.js ${pick.major}`, image: imageFor(cfg, pick.major), why: pick.why,
      hasManifest: !!info, deps: info?.deps ?? [], critical: info?.critical ?? [], includeDev: !!info?.includeDev, useCi: !!info?.useCi, notes: info?.notes ?? [],
      cleanName: 'node_modules', manifests: ['package.json', 'package-lock.json'], tool: 'npm install', missing: () => missingOnDisk(proj, info?.deps ?? []),
    };
  }

  /**
   * Guarantees that every dependency is really installed (and the Discord library really loads on the bot's runtime version)
   * BEFORE the bot is started. Any failure aborts the start; nothing is started "anyway".
   */
  private async ensureDeps(r: Row, proj: string, plan: Plan) {
    const id = r.id; const log = (l: string) => this.d.hub.publish(id, 'system', l);
    if (!plan.hasManifest) { log(plan.runtime === 'python' ? 'No requirements.txt / pyproject.toml found: skipping dependency installation (only the Python standard library is available).' : 'No package.json found: skipping dependency installation.'); return; }
    for (const n of plan.notes) log(`Note: ${n}`);
    const markerPath = path.join(proj, plan.cleanName, '.itzbot-installed');
    const mtimes = (await Promise.all(plan.manifests.map((f) => fs.stat(path.join(proj, f)).then((x) => x.mtimeMs, () => 0)))).filter(Boolean);
    const marker = await fs.readFile(markerPath, 'utf8').then((t) => JSON.parse(t) as { node?: number; version?: string | number; runtime?: string }, () => null);
    const mStat = marker ? await fs.stat(markerPath).catch(() => null) : null;
    const markerVersion = marker ? String(marker.version ?? marker.node) : null; // older markers only stored {node}
    const fresh = !!mStat && markerVersion === plan.version && (marker!.runtime ?? 'node') === plan.runtime && mtimes.every((t) => mStat.mtimeMs >= t);
    if (fresh) {
      const missing = await plan.missing();
      if (!missing.length) { log('Dependencies already installed and verified.'); return; }
      log(`${plan.cleanName} is incomplete (missing: ${missing.slice(0, 5).join(', ')}): reinstalling.`);
    } else if (marker && markerVersion !== plan.version) log(`${plan.label.split(' ')[0]} version changed (${markerVersion} → ${plan.version}): reinstalling dependencies for the new version.`);

    const run = this.installChain.catch(() => undefined).then(() => this.installAndVerify(r, proj, plan, log));
    this.installChain = run.catch(() => undefined);
    await run;
  }

  private async installAndVerify(r: Row, proj: string, plan: Plan, log: (l: string) => void) {
    const id = r.id; let useCi = plan.useCi; let lastErr = 'unknown error';
    const nm = path.join(proj, plan.cleanName);
    for (let attempt = 1; attempt <= 2; attempt++) {
      let sawExitBug = false; const tail: string[] = [];
      try {
        await fs.rm(nm, { recursive: true, force: true }); // always start from a clean tree: never build on a partial install
        log(`Installing dependencies with ${plan.runtime === 'python' ? 'pip (private virtualenv .venv)' : useCi ? 'npm ci (lockfile)' : plan.tool} on ${plan.label}${proj !== this.srcDir(id) ? ` in ${path.relative(this.srcDir(id), proj)}/` : ''} (attempt ${attempt}/2)…`);
        await this.d.runtime.install({ botId: id, image: plan.image, projectDir: r.project_dir ?? '', allowScripts: r.allow_install_scripts, includeDev: plan.includeDev, useCi, runtime: plan.runtime }, (l) => {
          if (/exit handler never called/i.test(l)) sawExitBug = true;
          tail.push(l); if (tail.length > 8) tail.shift();
          log(`[${plan.runtime === 'python' ? 'pip' : 'npm'}] ${l}`);
        });
        // npm can print "Exit handler never called!" and still exit 0 with a half-written node_modules: never trust the exit code alone.
        if (sawExitBug) throw new Error('npm crashed ("Exit handler never called!"), the installation is incomplete');
        log('Verifying installed packages…');
        const v = await this.d.runtime.verifyDeps({ botId: id, image: plan.image, projectDir: r.project_dir ?? '', deps: plan.deps, critical: plan.critical, runtime: plan.runtime });
        for (const l of v.lines) log(`[verify] ${l}`);
        if (!v.ok) throw new Error(`verification failed: ${v.problems.slice(0, 5).join('; ')}`);
        await fs.mkdir(nm, { recursive: true });
        await fs.writeFile(path.join(nm, '.itzbot-installed'), JSON.stringify({ runtime: plan.runtime, version: plan.version, node: plan.runtime === 'node' ? Number(plan.version) : undefined, at: new Date().toISOString() }));
        log(`Dependencies installed and verified (${plan.deps.length} packages declared${plan.critical.length ? `; ${plan.critical.join(', ')} loads correctly` : ''}).`);
        return;
      } catch (e) {
        lastErr = e instanceof Error ? e.message : String(e);
        log(`Install attempt ${attempt} failed: ${lastErr}`);
        await fs.rm(nm, { recursive: true, force: true }).catch(() => undefined);
        if (attempt === 1) { log(`Retrying once with a clean ${plan.cleanName}${plan.runtime === 'node' ? ' and "npm install"' : ''}…`); useCi = false; }
        else if (plan.runtime === 'python' && /no matching distribution|only-binary|failed building wheel|could not find a version|gcc|metadata-generation-failed/i.test(`${lastErr} ${tail.join(' ')}`) && !r.allow_install_scripts) {
          lastErr += ' Hint: a package has no prebuilt wheel for this Python version. Enable "Allow install scripts" in Bot Details to build from source, or pin a version that ships wheels.';
        }
      }
    }
    throw new AppError(500, 'INSTALL_FAILED', `Dependency installation failed, so the bot was NOT started. ${lastErr}`);
  }

  private async userDefaults(owner: string) {
    const rows = (await this.d.db.query(`SELECT key, value FROM settings WHERE user_id=$1 AND key IN ('defaultMemoryMb','defaultCpus')`, [owner])).rows;
    const m = Object.fromEntries(rows.map((r) => [r.key, r.value]));
    return { memoryMb: Number(m.defaultMemoryMb ?? this.d.cfg.DEFAULT_BOT_MEMORY_MB), cpus: Number(m.defaultCpus ?? this.d.cfg.DEFAULT_BOT_CPUS) };
  }

  private async _stop(id: string) {
    this.d.hub.publish(id, 'system', 'Stopping bot (SIGTERM, up to 20 s grace period)…');
    await this.setProc(id, { desired: 'stopped' });
    try { await this.d.runtime.stop(id, 20); }
    catch (e) { const m = (e as Error).message; await this.setProc(id, { status: 'error', error: m }); throw new AppError(503, 'STOP_FAILED', m); }
    const st = await this.d.runtime.inspect(id);
    await this.detach(id);
    await this.setProc(id, { status: 'offline', error: null, exit: st?.exitCode ?? null });
    this.d.hub.publish(id, 'system', `Bot stopped${st?.exitCode !== null && st?.exitCode !== undefined ? ` (exit code ${st.exitCode})` : ''}.`);
  }

  // ---------- log following ----------
  private async attach(id: string, since: Date) {
    if (this.followers.has(id)) return;
    await this.loadSecrets(id).catch(() => undefined);
    const entry = { stop: () => undefined, lastTs: '' } as { stop: () => void; lastTs: string };
    this.followers.set(id, entry);
    try {
      entry.stop = await this.d.runtime.followLogs(id, since, (l) => {
        if (entry.lastTs && l.ts <= entry.lastTs) return; // de-duplicate on reconnect
        entry.lastTs = l.ts; this.d.hub.publish(id, l.stream, l.line, l.ts);
      }, () => { if (this.followers.get(id) === entry) this.followers.delete(id); });
    } catch { this.followers.delete(id); }
  }
  private async detach(id: string) { const f = this.followers.get(id); if (f) { f.stop(); this.followers.delete(id); } }

  // ---------- GitHub/ZIP/manual source installation ----------
  async installSource(owner: string, id: string, method: 'zip' | 'github' | 'manual', source: string, fill: (staging: string) => Promise<void>): Promise<{ analysis: Analysis; appliedDefaults: boolean }> {
    const r = await this.owned(owner, id);
    return this.withLock(id, async () => {
      const st = await this.d.runtime.inspect(id);
      if (st && (st.running || st.restarting)) throw new AppError(409, 'STOP_BOT_FIRST', 'Stop the bot before importing new files.');
      const staging = path.join(this.botDir(id), `staging-${randomUUID()}`);
      const hist = async (status: 'success' | 'failed', detail: unknown, error?: string) => {
        await this.d.db.query('INSERT INTO import_history(bot_id, user_id, method, source, status, detail, error) VALUES ($1,$2,$3,$4,$5,$6,$7)', [id, owner, method, source.slice(0, 300), status, detail ? JSON.stringify(detail) : null, error ?? null]).catch(() => undefined);
      };
      try {
        await fs.mkdir(staging, { recursive: true });
        await fill(staging);
        await flattenSingleRoot(staging);
        const pd = (await locateProject(staging, ['package.json', 'requirements.txt', 'pyproject.toml'])) ?? '';
        const envKeys = [...new Set([...(await stripDotEnv(staging)), ...(pd ? await stripDotEnv(path.join(staging, pd)) : [])])];
        const analysis = await analyzeProject(staging, envKeys);
        this.enrich(analysis);
        await fs.rm(this.srcDir(id), { recursive: true, force: true });
        await fs.rename(staging, this.srcDir(id));
        await fs.mkdir(path.join(this.botDir(id), 'data'), { recursive: true });
        await this.d.db.query('UPDATE bot_configs SET project_dir=$2 WHERE bot_id=$1', [id, analysis.projectDir]);
        const first = r.source_type === null || r.runtime !== analysis.runtime; // a changed language resets start command + entry
        await this.d.db.query('UPDATE bot_configs SET runtime=$2, detected_version=$3 WHERE bot_id=$1', [id, analysis.runtime, analysis.runtimeVersion ?? null]);
        await this.d.db.query('UPDATE bots SET source_type=$2, source_url=$3, updated_at=now() WHERE id=$1', [id, method, method === 'github' ? source : null]);
        if (first) await this.d.db.query('UPDATE bot_configs SET entry_file=$2, start_command=COALESCE($3, start_command) WHERE bot_id=$1', [id, analysis.suggestedEntry, analysis.suggestedStartCommand]);
        await hist('success', { files: analysis.fileCount, entry: analysis.suggestedEntry, lib: analysis.discordLib });
        return { analysis, appliedDefaults: first };
      } catch (e) {
        await fs.rm(staging, { recursive: true, force: true }).catch(() => undefined);
        await hist('failed', null, e instanceof Error ? e.message : String(e));
        throw e;
      }
    });
  }
  async analysis(owner: string, id: string): Promise<Analysis> {
    await this.owned(owner, id);
    if (!(await this.hasSource(id))) throw new AppError(400, 'NO_SOURCE', 'No source code has been imported yet.');
    return this.enrich(await analyzeProject(this.srcDir(id)));
  }

  /** Adds the version the server would actually use (and warnings) to an analysis. */
  private enrich(a: Analysis): Analysis {
    const cfg = this.d.cfg;
    if (a.runtime === 'python') {
      const pick = pickPythonVersion(a.versionRange, supportedPython(cfg), cfg.DEFAULT_PYTHON_VERSION);
      a.runtimeVersion = pick.version;
      a.warnings.push(pick.version === null ? `${pick.why}. Starting will fail until the server offers a matching Python version.` : `Runtime: ${pick.why}.`);
    } else {
      const pick = pickNodeMajor(a.nodeRange, supportedMajors(cfg), cfg.DEFAULT_NODE_MAJOR);
      a.nodeMajor = pick.major; a.runtimeVersion = pick.major === null ? null : String(pick.major);
      a.warnings.push(pick.major === null ? `${pick.why}. Starting will fail until the server offers a matching Node version.` : `Runtime: ${pick.why}.`);
    }
    return a;
  }
  async importHistory(owner: string) {
    return (await this.d.db.query('SELECT id, bot_id, method, source, status, error, created_at FROM import_history WHERE user_id=$1 ORDER BY created_at DESC LIMIT 50', [owner])).rows;
  }

  // ---------- monitor / recovery ----------
  startMonitor(everyMs = 10_000) {
    const run = () => void this.tick().catch(() => undefined);
    run(); this.monitorTimer = setInterval(run, everyMs); this.monitorTimer.unref();
  }
  async stopMonitor() { if (this.monitorTimer) clearInterval(this.monitorTimer); for (const [id] of this.followers) await this.detach(id); }

  /** Reconciles desired vs. actual state: recovers bots after a server/Docker restart, tracks crashes, re-attaches log streams. */
  async tick() {
    const rows = await this.rows(`WHERE p.desired_state = 'running'`, []);
    await Promise.all(rows.map(async (r) => {
      const id = r.id;
      if (this.locks.has(id)) return;
      const st = await this.d.runtime.inspect(id).catch(() => undefined);
      if (st === undefined) return; // Docker unreachable: try again next tick
      if (!st) {
        const n = this.recovery.get(id) ?? 0;
        if (n >= 3) { await this.setProc(id, { desired: 'stopped', status: 'error', error: 'Automatic recovery failed 3 times. Start the bot manually after checking the console.' }); this.recovery.delete(id); return; }
        this.recovery.set(id, n + 1);
        this.d.hub.publish(id, 'system', `Container missing: recovering (attempt ${n + 1}/3)…`);
        await this.withLock(id, () => this._start(r)).catch(() => undefined);
        return;
      }
      this.recovery.delete(id);
      if (st.restartCount > r.restart_count) this.d.hub.publish(id, 'system', `Bot crashed and was restarted automatically (restart #${st.restartCount}).`);
      const { status } = this.derive(r, st);
      if (status !== r.proc_status || st.restartCount !== r.restart_count) await this.setProc(id, { status, restarts: st.restartCount, exit: st.running ? undefined : st.exitCode });
      if (st.running && !this.followers.has(id)) {
        const last = (await this.d.db.query('SELECT max(ts) AS ts FROM bot_logs WHERE bot_id=$1', [id])).rows[0].ts as Date | null;
        await this.attach(id, last ?? new Date(Date.now() - 60_000));
      }
    }));
  }
}
