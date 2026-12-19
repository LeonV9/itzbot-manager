export type Runtime = 'node' | 'python';
export interface BotRunSpec { botId: string; env: Record<string, string>; startCommand: string; memoryMb: number; cpus: number; image?: string; projectDir?: string; runtime?: Runtime }
/** allowScripts: node = run npm lifecycle scripts; python = allow building source distributions (otherwise wheels only). */
export interface InstallSpec { botId: string; allowScripts: boolean; image?: string; projectDir?: string; includeDev?: boolean; useCi?: boolean; runtime?: Runtime }
/** deps: node = package names, python = distribution names. critical: node = package names, python = import (module) names. */
export interface VerifySpec { botId: string; image?: string; projectDir?: string; deps: string[]; critical: string[]; runtime?: Runtime }
export interface VerifyResult { ok: boolean; problems: string[]; lines: string[] }
export interface RuntimeState {
  exists: true; containerId: string; running: boolean; restarting: boolean; paused: boolean; status: string;
  health: 'none' | 'starting' | 'healthy' | 'unhealthy'; exitCode: number | null; oomKilled: boolean;
  startedAt: string | null; restartCount: number; error: string | null;
}
export interface ContainerStats { cpuPercent: number; memoryBytes: number; memoryLimitBytes: number }
export interface HostInfo { reachable: boolean; version?: string; containersRunning?: number; error?: string }
export interface RuntimeLine { ts: string; stream: 'stdout' | 'stderr'; line: string }

export class RuntimeError extends Error {
  constructor(public code: string, message: string) { super(message); this.name = 'RuntimeError'; }
}

/** Everything the backend needs from the container layer. Tests use an in-memory fake. */
export interface BotRuntime {
  ping(): Promise<HostInfo>;
  prepare(): Promise<void>;
  ensureImage(image: string): Promise<void>;
  install(spec: InstallSpec, onLine: (line: string) => void): Promise<void>;
  /** Runs inside the bot's own image (no network): checks every dependency is on disk and that critical libraries really load. */
  verifyDeps(spec: VerifySpec): Promise<VerifyResult>;
  start(spec: BotRunSpec): Promise<string>;
  stop(botId: string, timeoutSec?: number): Promise<void>;
  remove(botId: string): Promise<void>;
  inspect(botId: string): Promise<RuntimeState | null>;
  stats(botId: string): Promise<ContainerStats | null>;
  followLogs(botId: string, since: Date, onLine: (l: RuntimeLine) => void, onEnd: () => void): Promise<() => void>;
  listManagedIds(): Promise<string[]>;
}
