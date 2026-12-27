import type { Software } from '../shared/software.ts'

export type SandboxSpec = {
  botId: string
  runId: string
  memoryMb: number
  cpus: number
  /** Has to be installed already. */
  software: Software
  /** Host directory holding the egress proxy's socket and certificates. */
  egressDir: string
  /** Host directory with files that the bot can read but not change. */
  referenceDir?: string | undefined
  /** Visible to the bot, so never real secret values. */
  env: Record<string, string>
}

export type ExecOptions = {
  timeoutSec: number
  signal?: AbortSignal
  stdin?: string
  /** Characters of output to keep. Longer output loses its middle. */
  maxOutput?: number
  onOutput?: (text: string) => void
}

export type ExecResult = { exitCode: number; output: string; timedOut: boolean }

export type DesktopConnection = {
  send(data: Uint8Array): void
  onData(listener: (data: Buffer) => void): void
  onClose(listener: () => void): void
  close(): void
}

/** Everything Mithril needs from an isolation backend. Docker today; a microVM could implement it later. */
export interface SandboxRuntime {
  readonly image: string
  /** Null when the backend is usable, otherwise why it is not. */
  problem(): Promise<string | null>
  imageReady(): Promise<boolean>
  buildImage(): Promise<void>
  hasSoftware(software: Software): Promise<boolean>
  /** Prepares computers with this software. Takes minutes, and needs the internet. */
  install(software: Software, signal?: AbortSignal): Promise<void>
  /** Forgets prepared software that none of these need. */
  forgetSoftware(needed: Software[]): Promise<void>
  /** Starts the bot's computer and returns its name. The workspace survives between starts. */
  start(spec: SandboxSpec): Promise<string>
  exec(name: string, command: string, options: ExecOptions): Promise<ExecResult>
  stop(name: string): Promise<void>
  /** Reads a file as the bot would, so links can only lead to places inside its computer. */
  readFile(name: string, path: string, maxBytes: number): Promise<Buffer>
  /** Adds a file to the bot's uploads folder, whether or not its computer is running. */
  upload(botId: string, fileName: string, data: Uint8Array): Promise<void>
  /** A raw VNC connection to the bot's screen. */
  openDesktop(name: string): DesktopConnection
  resetWorkspace(botId: string): Promise<void>
  /** Whose files exist, whether or not a computer is running. */
  computers(): Promise<string[]>
  /** Bytes used by the files of each. */
  diskUse(botIds: string[]): Promise<Map<string, number>>
  /** Writes the files of a computer to an archive on the host. False if some could not be read or changed meanwhile. */
  exportFiles(botId: string, archive: string): Promise<boolean>
  importFiles(botId: string, archive: string): Promise<void>
  /** Removes computers left behind by a crash. */
  removeOrphans(): Promise<void>
}
