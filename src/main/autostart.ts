import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** Starts without showing the window. */
export const BACKGROUND_FLAG = '--background'

/** Where Linux desktops look for programs to start at login. Electron has no support for this on Linux. */
export const autostartFile = (configDir = process.env['XDG_CONFIG_HOME'] || join(homedir(), '.config')) => join(configDir, 'autostart', 'mithril.desktop')

export const startsAtLogin = (file: string) => existsSync(file)

export function setStartAtLogin(file: string, command: string[] | null): void {
  if (!command) return rmSync(file, { force: true })
  mkdirSync(dirname(file), { recursive: true })
  const lines = [
    '[Desktop Entry]', 'Type=Application', 'Name=Mithril', 'Comment=Runs scheduled bots in the background',
    `Exec=${command.map(quoteExec).join(' ')}`,
    // Gives the keyring and Docker time to be ready.
    'X-GNOME-Autostart-Delay=10',
  ]
  writeFileSync(file, `${lines.join('\n')}\n`, { mode: 0o644 })
}

/** Quotes one argument as the Desktop Entry Specification asks, where the file's own escapes are read first. */
function quoteExec(argument: string): string {
  if (/[\n\r]/.test(argument)) throw new Error('Mithril is in a folder whose name cannot be used here')
  const quoted = argument.replace(/["`$\\]/g, '\\$&').replaceAll('\\', '\\\\').replaceAll('%', '%%')
  return `"${quoted}"`
}
