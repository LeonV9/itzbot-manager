import { describe, expect, it } from 'vitest';
import { buildBotContainerOptions, buildInstallContainerOptions, buildVerifyContainerOptions, installCommand, withExec, PYTHON_PATH } from '../src/spec';

const o = { image: 'node:20-alpine', hostDataDir: '/opt/itzbot/data', network: 'itzbot-bots', pids: 128 };
const id = '11111111-2222-3333-4444-555555555555';

describe('bot container hardening (pure unit tests, no Docker needed)', () => {
  const c: any = buildBotContainerOptions(o, { botId: id, env: { DISCORD_TOKEN: 'x' }, startCommand: 'node index.js', memoryMb: 256, cpus: 0.5 });
  it('is unprivileged with all capabilities dropped', () => {
    expect(c.HostConfig.Privileged).toBe(false);
    expect(c.HostConfig.CapDrop).toEqual(['ALL']);
    expect(c.HostConfig.SecurityOpt).toContain('no-new-privileges:true');
  });
  it('has resource limits and no swap', () => {
    expect(c.HostConfig.Memory).toBe(256 * 1024 * 1024);
    expect(c.HostConfig.MemorySwap).toBe(c.HostConfig.Memory);
    expect(c.HostConfig.NanoCpus).toBe(5e8);
    expect(c.HostConfig.PidsLimit).toBe(128);
  });
  it('uses a read-only root fs, read-only source mount and non-root user', () => {
    expect(c.HostConfig.ReadonlyRootfs).toBe(true);
    expect(c.HostConfig.Binds).toEqual([`/opt/itzbot/data/bots/${id}/src:/app:ro`, `/opt/itzbot/data/bots/${id}/data:/data:rw`]);
    expect(c.User).toBe('1000:1000');
  });
  it('restarts automatically unless stopped, has a health check and graceful stop', () => {
    expect(c.HostConfig.RestartPolicy.Name).toBe('unless-stopped');
    expect(c.Healthcheck.Test[0]).toBe('CMD-SHELL');
    expect(c.StopTimeout).toBe(20);
  });
  it('never mounts the Docker socket or host root', () => {
    expect(JSON.stringify(c.HostConfig.Binds)).not.toMatch(/docker\.sock|:\/:|:\/host/);
  });
  it('installer skips lifecycle scripts unless allowed', () => {
    const a: any = buildInstallContainerOptions(o, { botId: id, allowScripts: false });
    const b: any = buildInstallContainerOptions(o, { botId: id, allowScripts: true });
    expect(a.Cmd[2]).toContain('--ignore-scripts');
    expect(b.Cmd[2]).not.toContain('--ignore-scripts');
    expect(a.HostConfig.CapDrop).toEqual(['ALL']);
  });
  it('uses the per-bot Node image for install and run, and the project sub-folder as /app', () => {
    const run: any = buildBotContainerOptions(o, { botId: id, env: {}, startCommand: 'node i.js', memoryMb: 128, cpus: 0.5, image: 'node:22-alpine', projectDir: 'bot' });
    const inst: any = buildInstallContainerOptions(o, { botId: id, allowScripts: false, image: 'node:22-alpine', projectDir: 'bot' });
    expect(run.Image).toBe('node:22-alpine'); expect(inst.Image).toBe('node:22-alpine');
    expect(run.HostConfig.Binds[0]).toBe(`/opt/itzbot/data/bots/${id}/src/bot:/app:ro`);
    expect(inst.HostConfig.Binds[0]).toBe(`/opt/itzbot/data/bots/${id}/src/bot:/app:rw`);
  });
  it('rejects project directories that escape the bot folder', () => {
    expect(() => buildBotContainerOptions(o, { botId: id, env: {}, startCommand: 'x', memoryMb: 1, cpus: 1, projectDir: '../../etc' })).toThrow();
  });
  it('builds the right install command', () => {
    expect(installCommand({ botId: id, allowScripts: false })).toBe('npm install --no-audit --no-fund --loglevel=warn --no-update-notifier --omit=dev --ignore-scripts');
    expect(installCommand({ botId: id, allowScripts: true, useCi: true, includeDev: true })).toBe('npm ci --no-audit --no-fund --loglevel=warn --no-update-notifier');
  });
  it('verification container is network-less, read-only and unprivileged', () => {
    const v: any = buildVerifyContainerOptions(o, { botId: id, deps: ['discord.js'], critical: ['discord.js'], image: 'node:22-alpine' });
    expect(v.HostConfig.NetworkMode).toBe('none'); expect(v.HostConfig.ReadonlyRootfs).toBe(true); expect(v.HostConfig.CapDrop).toEqual(['ALL']); expect(v.HostConfig.Binds[0]).toMatch(/:ro$/);
  });
  it('installer memory is configurable and capped Node heap follows it', () => {
    const inst: any = buildInstallContainerOptions({ ...o, installMemoryMb: 1024 }, { botId: id, allowScripts: false });
    expect(inst.HostConfig.Memory).toBe(1024 * 1024 * 1024); expect(inst.Env.join()).toContain('max-old-space-size=716');
  });
  it('Python bots: venv on PATH, unbuffered output, python image, /proc health check, same hardening', () => {
    const c: any = buildBotContainerOptions(o, { botId: id, env: { DISCORD_TOKEN: 'x' }, startCommand: 'python main.py', memoryMb: 256, cpus: 0.5, image: 'python:3.12-slim', runtime: 'python' });
    expect(c.Image).toBe('python:3.12-slim'); expect(c.Env).toContain('PYTHONUNBUFFERED=1'); expect(c.Env).toContain(`PATH=${PYTHON_PATH}`); expect(c.Env).toContain('PYTHONDONTWRITEBYTECODE=1');
    expect(c.Env.join()).not.toMatch(/NODE_ENV/); expect(c.Healthcheck.Test[1]).toMatch(/python\[0-9\.\]\*/); expect(c.Healthcheck.Test[1]).not.toMatch(/pgrep/);
    expect(c.HostConfig.CapDrop).toEqual(['ALL']); expect(c.HostConfig.ReadonlyRootfs).toBe(true); expect(c.HostConfig.Privileged).toBe(false); expect(c.User).toBe('1000:1000');
  });
  it('Node bots keep their previous environment and health check (regression)', () => {
    expect(c.Env).toContain('NODE_ENV=production'); expect(c.Env.join()).not.toMatch(/PYTHON/); expect(c.Healthcheck.Test[1]).toBe('pgrep -x node >/dev/null || exit 1');
  });
  it('the final command is exec\'d (graceful SIGTERM) and tini is used so all processes stop', () => {
    expect(withExec('npm start')).toBe('exec npm start'); expect(withExec('python a.py && python b.py')).toBe('python a.py && exec python b.py');
    expect(c.HostConfig.Init).toBe(true); expect(c.Cmd[2]).toBe('exec node index.js');
  });
  it('python install command builds a venv, uses wheels only unless allowed, and reads pyproject safely', () => {
    const a = installCommand({ botId: id, allowScripts: false, runtime: 'python' }); const b = installCommand({ botId: id, allowScripts: true, runtime: 'python' });
    expect(a).toContain('python -m venv .venv'); expect(a).toContain('--only-binary=:all: -r requirements.txt'); expect(b).not.toContain('--only-binary'); expect(a).toContain('pyproject.toml');
    const inst: any = buildInstallContainerOptions(o, { botId: id, allowScripts: false, runtime: 'python', image: 'python:3.12-slim' });
    expect(inst.Image).toBe('python:3.12-slim'); expect(inst.Env.join()).not.toMatch(/npm_config/); expect(inst.HostConfig.CapDrop).toEqual(['ALL']);
  });
  it('python verification runs the venv interpreter without network', () => {
    const v: any = buildVerifyContainerOptions(o, { botId: id, deps: ['discord.py'], critical: ['discord'], runtime: 'python', image: 'python:3.12-slim' });
    expect(v.Cmd[0]).toBe('/app/.venv/bin/python'); expect(v.HostConfig.NetworkMode).toBe('none'); expect(v.HostConfig.Binds[0]).toMatch(/:ro$/);
  });
  it('a bot can only mount its own folders (no access to other bots)', () => {
    const other = '99999999-8888-7777-6666-555555555555';
    for (const rt of ['node', 'python'] as const) {
      const c: any = buildBotContainerOptions(o, { botId: id, env: {}, startCommand: 'x', memoryMb: 64, cpus: 0.1, runtime: rt });
      for (const b of c.HostConfig.Binds) { expect(b).toContain(id); expect(b).not.toContain(other); }
      expect(c.HostConfig.Binds.length).toBe(2); expect(c.HostConfig.NetworkMode).toBe('itzbot-bots');
    }
  });
});
