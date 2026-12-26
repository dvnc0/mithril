import { z } from 'zod'
import type { BotConfig } from './bot.ts'
import { commandsToAllow, StandingCommand } from './commands.ts'
import { isMcpToolId } from './mcp.ts'
import type { ApprovalSubject } from './policy.ts'
import { SecretName } from './secret.ts'

/** What a bot may do without asking, where its policy says to ask. Never opens what the policy blocks. */
export const Always = z.strictObject({
  /** Whole commands, not just how they start. `*` stands for any text. */
  commands: z.array(StandingCommand).max(500).default([]),
  /** Only with the sites each secret is bound to. */
  secrets: z.array(SecretName).max(100).default([]),
  /** Connected tools, by the name the model sees. */
  tools: z.array(z.string().min(1).max(64)).max(500).default([]),
})
export type Always = z.infer<typeof Always>
export const NO_ALWAYS: Always = { commands: [], secrets: [], tools: [] }

export type Standing =
  | { kind: 'site'; host: string }
  | { kind: 'command'; commands: string[] }
  | { kind: 'secret'; name: string }
  | { kind: 'tool'; id: string }
  | { kind: 'search' }

/** What "always allow" would mean for a request, or null if it cannot be put into a narrow rule. `config` is what the run uses. */
export function standingFor(subject: ApprovalSubject, config: BotConfig): Standing | null {
  if (subject.kind === 'network') return { kind: 'site', host: subject.host }
  if (subject.kind === 'secret') return { kind: 'secret', name: subject.name }
  if (subject.kind !== 'tool') return null
  if (isMcpToolId(subject.name)) return { kind: 'tool', id: subject.name }
  if (subject.name === 'web_search') return { kind: 'search' }
  if (subject.name !== 'shell') return null
  const commands = commandsToAllow(writtenCommand(subject, config))
  return commands && { kind: 'command', commands }
}

/** For a workflow step, the command as the user wrote it, since the values filled in differ each time. */
function writtenCommand({ toolUseId, input }: Extract<ApprovalSubject, { kind: 'tool' }>, config: BotConfig): string {
  if (!toolUseId.startsWith('step:')) return typeof input === 'object' && input !== null && 'command' in input ? String(input.command) : ''
  const step = config.workflow?.steps.find(({ id }) => id === toolUseId.slice('step:'.length))
  return step?.type === 'shell' ? step.command : ''
}

export function withStanding(config: BotConfig, standing: Standing): BotConfig {
  const { always, network, policy } = config
  const add = (list: string[], ...items: string[]) => [...new Set([...list, ...items])]
  switch (standing.kind) {
    case 'site':
      return { ...config, network: { allow: add(network.allow, standing.host) } }
    case 'command':
      return { ...config, always: { ...always, commands: add(always.commands, ...standing.commands) } }
    case 'secret':
      return { ...config, always: { ...always, secrets: add(always.secrets, standing.name) } }
    case 'tool':
      return { ...config, always: { ...always, tools: add(always.tools, standing.id) } }
    case 'search':
      return { ...config, policy: { ...policy, 'web.search': 'allow' } }
  }
}

export function describeStanding(standing: Standing): string {
  switch (standing.kind) {
    case 'site':
      return `Always lets this bot reach ${standing.host}.`
    case 'command':
      return `Always lets this bot run exactly: ${standing.commands.join('  and  ')}`
    case 'secret':
      return `Always lets this bot use ${standing.name} with the sites you set for it.`
    case 'tool':
      return 'Always lets this bot use this tool, whatever it fills in.'
    case 'search':
      return 'Always lets this bot search the web.'
  }
}
