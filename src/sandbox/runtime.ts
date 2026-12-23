export type SandboxSpec = {
  botId: string
  runId: string
  memoryMb: number
  cpus: number
  /** Host directory holding the egress proxy's socket and certificates. */
  egressDir: string
  /** Visible to the bot, so never real secret values. */
  env: Record<string, string>
}

export type ExecOptions = {
  timeoutSec: number
  signal?: AbortSignal
  onOutput?: (text: string) => void
}

export type ExecResult = { exitCode: number; output: string; timedOut: boolean }

/** Everything Mithril needs from an isolation backend. Docker today; a microVM could implement it later. */
export interface SandboxRuntime {
  readonly image: string
  /** Null when the backend is usable, otherwise why it is not. */
  problem(): Promise<string | null>
  imageReady(): Promise<boolean>
  buildImage(contextDir: string): Promise<void>
  /** Starts the bot's computer and returns its name. The workspace survives between starts. */
  start(spec: SandboxSpec): Promise<string>
  exec(name: string, command: string, options: ExecOptions): Promise<ExecResult>
  stop(name: string): Promise<void>
  resetWorkspace(botId: string): Promise<void>
  /** Removes computers left behind by a crash. */
  removeOrphans(): Promise<void>
}
