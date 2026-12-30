import { join } from 'node:path'
import type { Channel } from './ipc.ts'

/** Where other programs of the same user reach the running app. */
export const controlSocket = (dataDir: string) => join(dataDir, 'control.sock')

/** These belong to the window: they show dialogs, stream the screen, or are for a person. Assistants have `bot save` instead of a chat. */
const WINDOW_ONLY = ['desktop:open', 'desktop:send', 'desktop:close', 'runs:export', 'artifacts:save', 'system:openLink', 'system:help', 'system:copy', 'workspaces:chooseFolder', 'chats:list', 'chats:events', 'chats:say', 'chats:approve', 'chats:save', 'chats:stop', 'chats:delete'] as const satisfies Channel[]
export type ControlChannel = Exclude<Channel, (typeof WINDOW_ONLY)[number]>
export const isControlChannel = (channel: Channel): channel is ControlChannel => !WINDOW_ONLY.some((other) => other === channel)

/** Everything else changes something, so it is logged with where it came from. */
const READS = [
  'overview:get', 'bots:asked', 'settings:get', 'spending:get', 'storage:get', 'notices:get', 'triggers:look', 'tests:results', 'bots:list', 'bots:versions', 'workspaces:list', 'folders:status', 'providers:list', 'providers:models', 'models:info', 'memory:list', 'mcp:list', 'search:get', 'search:test', 'secrets:list', 'ideas:list', 'approvals:pending',
  'chats:list', 'chats:events', 'runs:list', 'runs:events', 'runs:report', 'blobs:image', 'audit:verify', 'system:status',
] as const satisfies Channel[]
export const isRead = (channel: Channel) => READS.some((other) => other === channel)

/** JSON, with file contents as base64. */
export function encode(value: unknown): string {
  return JSON.stringify(value, function (this: Record<string, unknown>, key: string, item: unknown) {
    // Buffers turn themselves into something else before they get here, so this looks at the original.
    const original = this[key]
    return original instanceof Uint8Array ? { $bytes: Buffer.from(original).toString('base64') } : item
  }) ?? 'null'
}

export function decode(text: string): unknown {
  return JSON.parse(text, (_key, item: unknown) =>
    typeof item === 'object' && item !== null && '$bytes' in item && typeof item.$bytes === 'string' && Object.keys(item).length === 1
      ? new Uint8Array(Buffer.from(item.$bytes, 'base64'))
      : item,
  )
}
