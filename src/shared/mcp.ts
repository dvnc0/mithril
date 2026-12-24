import { z } from 'zod'
import { BaseUrl } from './provider.ts'

/** Short, because it becomes part of tool names, which models limit to 64 characters. */
export const ServerName = z.string().trim().regex(/^[a-z][a-z0-9-]{0,23}$/, 'Use up to 24 lowercase letters, numbers and -, starting with a letter')

export const McpAuth = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('none') }),
  z.strictObject({ type: z.literal('key'), header: z.string().trim().regex(/^[\w-]{1,100}$/, 'Header names use letters, numbers and -').default('Authorization') }),
  /** Signing in through the browser, which covers single sign-on. Most servers need no client id. */
  z.strictObject({ type: z.literal('oauth'), clientId: z.string().trim().max(500).default(''), scope: z.string().trim().max(1000).default('') }),
])
export type McpAuth = z.infer<typeof McpAuth>

export const McpServerInput = z.strictObject({
  id: z.string().optional(),
  name: ServerName,
  /** Null shares it with every workspace. Omitted: keep it where it is. */
  workspaceId: z.string().nullable().optional(),
  url: BaseUrl,
  auth: McpAuth,
  /** The API key, or the OAuth client secret. Omitted: keep the stored one. */
  secret: z.string().trim().min(8, 'That looks too short').max(8000).regex(/^[\x20-\x7e]+$/, 'Use a single line of ordinary characters').optional(),
})

export const McpTool = z.object({ name: z.string(), description: z.string(), inputSchema: z.record(z.string(), z.unknown()) })
export type McpTool = z.infer<typeof McpTool>

/** `tools` is what the user last loaded. Bots get only these, so a server cannot add tools unnoticed. */
export type McpServer = {
  id: string; name: string; workspaceId: string | null; url: string; auth: McpAuth; hasSecret: boolean; signedIn: boolean; tools: McpTool[]
}

/** The connections a bot may use. `tools: null` means all of them. */
export const BotConnection = z.strictObject({ server: ServerName, tools: z.array(z.string().max(200)).max(500).nullable().default(null) })
export type BotConnection = z.infer<typeof BotConnection>

/** The name a model sees for a tool. */
export const toolId = (server: string, tool: string) => `${server}__${tool.replace(/[^\w-]/g, '_')}`.slice(0, 64)
export const isMcpToolId = (name: string) => name.includes('__')

export function toolsOf(connections: BotConnection[], servers: McpServer[]): { id: string; server: string; tool: McpTool }[] {
  const seen = new Set<string>()
  return connections.flatMap(({ server: name, tools }) => {
    const server = servers.find((other) => other.name === name)
    return (server?.tools ?? []).flatMap((tool) => {
      const id = toolId(name, tool.name)
      if (seen.has(id) || (tools && !tools.includes(tool.name))) return []
      seen.add(id)
      return [{ id, server: name, tool }]
    })
  })
}

/** What a tool takes, simplified for a form. */
export function inputFields({ inputSchema }: McpTool): { name: string; type: string; required: boolean; about: string }[] {
  const properties = (inputSchema['properties'] ?? {}) as Record<string, { type?: unknown; description?: unknown } | undefined>
  const required = Array.isArray(inputSchema['required']) ? inputSchema['required'] : []
  return Object.entries(properties).map(([name, field]) => ({
    name,
    type: typeof field?.type === 'string' ? field.type : 'any',
    required: required.includes(name),
    about: typeof field?.description === 'string' ? field.description.slice(0, 300) : '',
  }))
}

/** Turns the text of a workflow step into what the tool expects. Throws a message for the user. */
export function buildInput(tool: McpTool, values: Record<string, string>): Record<string, unknown> {
  const fields = new Map(inputFields(tool).map((field) => [field.name, field.type]))
  return Object.fromEntries(
    Object.entries(values)
      .filter(([name, value]) => value !== '' || fields.get(name) === 'string')
      .map(([name, value]) => {
        const type = fields.get(name) ?? 'any'
        if (type === 'string') return [name, value]
        try {
          return [name, JSON.parse(value)]
        } catch {
          if (type === 'any') return [name, value]
          throw new Error(`${name} must be ${type === 'array' || type === 'object' ? 'JSON' : `a ${type}`}`)
        }
      }),
  )
}
