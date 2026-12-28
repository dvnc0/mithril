import { describeStanding, standingFor, type Standing } from './always.ts'
import type { BotConfig } from './bot.ts'
import { commandsToAllow, isStanding } from './commands.ts'
import { matchesHost, normalizeHost } from './hosts.ts'
import { toolId, toolsOf, type McpServer } from './mcp.ts'
import type { ApprovalSubject } from './policy.ts'

/** What a bot asked for in earlier runs, newest first. */
export type Asked = { subject: ApprovalSubject; /** The user said no. Not answering in time does not count. */ refused: boolean }

type World = { servers: McpServer[]; secrets: { name: string; hosts: string[] }[] }

/** The rules that would have covered earlier requests. What the user last refused is left out. */
export function standingsFrom(asked: Asked[], config: BotConfig): Standing[] {
  const latest = new Map<string, { standing: Standing; refused: boolean }>()
  for (const { subject, refused } of asked) {
    const standing = standingFor(subject, config)
    if (standing && !latest.has(JSON.stringify(standing))) latest.set(JSON.stringify(standing), { standing, refused })
  }
  return [...latest.values()].flatMap(({ standing, refused }) => (refused ? [] : [standing]))
}

/**
 * What a bot will probably stop to ask for, as far as that can be allowed ahead of time: what its settings show, and
 * what it asked for before. Nobody may be there to answer when it starts by itself.
 */
export function foreseen(config: BotConfig, world: World, earlier: Standing[]): Standing[] {
  const steps = config.kind === 'workflow' ? (config.workflow?.steps ?? []) : []
  const chosen = config.connections.filter(({ tools }) => tools !== null)
  const all: Standing[] = [
    ...config.secrets.map((name) => ({ kind: 'secret', name }) as const),
    // A connection with all its tools could mean hundreds, so only tools picked one by one count.
    ...(config.kind === 'agent' ? toolsOf(chosen, world.servers).map(({ id }) => ({ kind: 'tool', id }) as const) : []),
    ...steps.flatMap((step): Standing[] => {
      if (step.type === 'mcp') return [{ kind: 'tool', id: toolId(step.server, step.tool) }]
      if (step.type === 'shell') {
        const commands = commandsToAllow(step.command)
        return commands ? [{ kind: 'command', commands }] : []
      }
      const address = step.type === 'http' || (step.type === 'browser' && step.action === 'open') ? step.url : ''
      const host = normalizeHost(URL.parse(address)?.hostname ?? '')
      return host ? [{ kind: 'site', host }] : []
    }),
    ...earlier,
  ]
  const unique = new Map(all.map((standing) => [JSON.stringify(standing), standing]))
  return [...unique.values()].filter((standing) => wouldAsk(config, standing, world))
}

/** Whether the bot has to ask for this as things are. False too if it is blocked, since allowing it would not help. */
function wouldAsk({ policy, always, network, secrets: granted, connections }: BotConfig, standing: Standing, { secrets }: World): boolean {
  switch (standing.kind) {
    case 'site': {
      const open = [...network.allow, ...secrets.filter(({ name }) => granted.includes(name)).flatMap(({ hosts }) => hosts)]
      return policy['network.newDomain'] === 'ask' && !open.some((pattern) => matchesHost(pattern, standing.host))
    }
    case 'command':
      return policy.shell === 'ask' && !standing.commands.every((command) => isStanding(always.commands, command))
    case 'secret':
      return policy['secrets.use'] === 'ask' && granted.includes(standing.name) && !always.secrets.includes(standing.name)
    case 'tool':
      return policy['mcp.use'] === 'ask' && connections.some(({ server }) => standing.id.startsWith(`${server}__`)) && !always.tools.includes(standing.id)
    case 'search':
      return policy['web.search'] === 'ask'
  }
}

/** What stops the bot every time and cannot be allowed ahead. */
export function alwaysStops(config: BotConfig): string[] {
  const steps = config.kind === 'workflow' ? (config.workflow?.steps ?? []) : []
  const { policy } = config
  return [
    ...steps.filter(({ type }) => type === 'approval' || type === 'question').map(({ id }) => `the step ${id}`),
    ...(policy.shell === 'ask' && steps.some(({ type }) => type === 'code') ? ['TypeScript steps'] : []),
    ...(policy.browser === 'ask' && (config.kind === 'agent' || steps.some(({ type }) => type === 'browser' || type === 'agent')) ? ['the web browser'] : []),
    ...(policy.computer === 'ask' && (config.kind === 'agent' || steps.some(({ type }) => type === 'agent')) ? ['the mouse and keyboard'] : []),
  ]
}

/** For lists, where nothing else says which tool is meant. */
export const describeAhead = (standing: Standing) => (standing.kind === 'tool' ? `Always lets this bot use the tool ${standing.id}, whatever it fills in.` : describeStanding(standing))
