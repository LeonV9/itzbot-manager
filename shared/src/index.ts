export const MAX_BOTS = 10;
export type BotStatus = 'online' | 'offline' | 'starting' | 'installing' | 'restarting' | 'unhealthy' | 'error';
export type Runtime = 'node' | 'python';
export type LogStream = 'stdout' | 'stderr' | 'system';

export interface BotConfigView {
  startCommand: string; entryFile: string | null; envKeys: string[];
  memoryMb: number | null; cpus: number | null; allowInstallScripts: boolean; nodeVersion: number | null;
  runtime: Runtime; pythonVersion: string | null; detectedVersion: string | null;
}
export interface BotView {
  id: string; name: string; applicationId: string; sourceType: 'github' | 'zip' | 'manual' | null;
  sourceUrl: string | null; hasSource: boolean; hasToken: true; config: BotConfigView;
  status: BotStatus; uptimeSeconds: number; restartCount: number; lastExitCode: number | null;
  lastError: string | null; health: string; createdAt: string;
  /** true when the dependency install marker matches the current runtime version (node_modules / .venv complete). */
  depsInstalled: boolean;
}
export interface Analysis {
  hasPackageJson: boolean; name?: string; main?: string; scripts: Record<string, string>;
  dependencies: Record<string, string>; discordLib?: { name: string; version: string };
  entryCandidates: string[]; suggestedEntry: string | null; suggestedStartCommand: string | null;
  warnings: string[]; fileCount: number; envKeysFound: string[];
  projectDir: string; nodeRange?: string; nodeMajor?: number | null;
  /** Detected language and what was detected for it (valid for Node.js and Python projects). */
  runtime: Runtime; language: string; depsFile: string | null; versionRange?: string; runtimeVersion?: string | null; versionSource?: string;
}
export interface LogEntry { id?: number; botId: string; ts: string; stream: LogStream; line: string }
export interface HostMetrics {
  cpuPercent: number; cores: number; memUsedBytes: number; memTotalBytes: number;
  diskUsedBytes: number; diskTotalBytes: number; hostUptimeSeconds: number;
}
export interface ServerStatus {
  status: 'healthy' | 'degraded'; docker: { reachable: boolean; version?: string; error?: string };
  database: { ok: boolean }; host: HostMetrics; runningContainers: number;
  backend: { version: string; uptimeSeconds: number }; totalBotUptimeSeconds: number;
  perBot: { botId: string; name: string; cpuPercent: number; memoryBytes: number; memoryLimitBytes: number; uptimeSeconds: number }[];
}
export interface ApiErrorBody { error: { code: string; message: string; details?: unknown } }
