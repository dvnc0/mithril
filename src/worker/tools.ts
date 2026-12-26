import { ImageBlock, TextBlock, tool, type JSONSchema, type Tool } from '@strands-agents/sdk'
import { z } from 'zod'
import { BUILDER_TOOLS, type BuilderTool } from '../shared/chat.ts'
import { BROWSER_COMMAND, readBrowserReply } from '../shared/browser.ts'
import { BrowserInput, computerCommand, ComputerInput } from '../shared/computer.ts'
import type { ToolName } from '../shared/policy.ts'
import type { WorkerStart } from '../shared/worker.ts'
import type { ResultField } from '../shared/workflow.ts'
import type { EngineDeps } from './engine.ts'

const DEFAULT_TIMEOUT_SEC = 120
const MAX_TIMEOUT_SEC = 600

type ToolDeps = Pick<EngineDeps, 'exec' | 'host' | 'onDelta' | 'signal'>

/** Every tool acts through `exec`, inside the bot's container, or through the main process. */
export function createTools(enabled: ToolName[], deps: ToolDeps, gateNotes: Map<string, string>, { connected = [], fields = [], canSearch = false }: Partial<Pick<WorkerStart, 'connected' | 'fields' | 'canSearch'>> = {}): Tool[] {
  const optional: Record<ToolName, () => Tool> = {
    shell: () => shellTool(deps),
    browser: () => browserTool(deps),
    computer: () => computerTool(deps),
  }
  return [...enabled.map((name) => optional[name]()), requestSitesTool(gateNotes), saveArtifactTool(deps), memoryTool(deps), ...(canSearch ? [searchTool(deps)] : []), ...(fields.length > 0 ? [resultTool(fields)] : []), ...connected.map((item) => connectedTool(item, deps))]
}

/** For the assistant that helps to build bots. The main process does all of it. */
export const createBuilderTools = ({ host }: Pick<EngineDeps, 'host'>): Tool[] =>
  (Object.keys(BUILDER_TOOLS) as BuilderTool[]).map((name) =>
    tool({ name, description: BUILDER_TOOLS[name].about, inputSchema: BUILDER_TOOLS[name].input as z.ZodObject, callback: (input) => host({ kind: 'build', tool: name, input }) }),
  )

function shellTool({ exec, onDelta, signal }: ToolDeps): Tool {
  return tool({
    name: 'shell',
    description: "Run a bash command on the bot's own computer. Returns combined stdout and stderr with the exit code.",
    inputSchema: z.object({
      command: z.string().min(1),
      timeout_seconds: z.number().int().min(1).max(MAX_TIMEOUT_SEC).optional().describe(`Default ${DEFAULT_TIMEOUT_SEC}`),
    }),
    callback: async ({ command, timeout_seconds }, context) => {
      const toolUseId = context?.toolUse.toolUseId ?? ''
      const result = await exec(command, {
        timeoutSec: timeout_seconds ?? DEFAULT_TIMEOUT_SEC,
        signal,
        onOutput: (text) => onDelta({ kind: 'output', toolUseId, text }),
      })
      const status = result.timedOut ? 'timed out' : `exit code ${result.exitCode}`
      return `${result.output}\n[${status}]`.trimStart()
    },
  })
}

function browserTool({ exec, signal }: ToolDeps): Tool {
  return tool({
    name: 'browser',
    description: [
      'Use the web browser on the bot’s desktop. Every action returns the page as text, where elements have refs like e12.',
      'Actions: open (url), look (read the page again), click (ref), type (ref, text, submit), select (ref, text = option label),',
      'press (text = key such as Enter or Control+a), scroll (text = up or down), back. Refs are only valid for the latest page text.',
      'Downloads go to /workspace/downloads.',
    ].join(' '),
    inputSchema: BrowserInput,
    callback: async (action) => {
      const { output, exitCode } = await exec(BROWSER_COMMAND, { timeoutSec: 110, signal, stdin: JSON.stringify(action), maxOutput: 400_000 })
      if (exitCode !== 0) throw new Error(`The browser did not respond: ${output}`)
      const reply = readBrowserReply(output)
      if (!reply.ok) throw new Error(reply.text)
      return reply.text
    },
  })
}

function computerTool({ exec, signal }: ToolDeps): Tool {
  return tool({
    name: 'computer',
    description: [
      'Control the bot’s 1280x800 desktop with the mouse and keyboard. Every action returns a new screenshot.',
      'Actions: screenshot, click (x, y, button), double_click (x, y), move (x, y), drag (x, y, to_x, to_y), type (text),',
      'key (text = combination such as ctrl+s or Return), scroll (x, y, direction).',
      'Prefer the browser tool for web pages and the shell for files.',
    ].join(' '),
    inputSchema: ComputerInput,
    callback: async (input) => {
      const { output, exitCode } = await exec(computerCommand(input), { timeoutSec: 60, signal, maxOutput: 8_000_000 })
      if (exitCode !== 0) throw new Error(`That did not work: ${output}`)
      const image = new ImageBlock({ format: 'jpeg', source: { bytes: Buffer.from(output, 'base64') } })
      return [new TextBlock(input.action === 'screenshot' ? 'Screenshot' : 'Done. The screen now:'), image]
    },
  })
}

function requestSitesTool(gateNotes: Map<string, string>): Tool {
  return tool({
    name: 'request_sites',
    description: 'Ask the user to let this run reach more websites, for example ones a page needs to work. Ask for everything you need in one call, and leave out ads and trackers. Returns what was decided for each. Open the page again afterwards.',
    inputSchema: z.object({ hosts: z.array(z.string()).min(1).max(10).describe('Exact names, like cdn.example.com') }),
    callback: (_input, context) => gateNotes.get(context?.toolUse.toolUseId ?? '') ?? 'No decision was made.',
  })
}

function connectedTool({ id, description, inputSchema }: WorkerStart['connected'][number], { host }: ToolDeps): Tool {
  return tool({
    name: id,
    description: description || id,
    inputSchema: inputSchema as JSONSchema,
    callback: (input) => host({ kind: 'mcp', id, input: (input ?? {}) as Record<string, unknown> }),
  })
}

function searchTool({ host }: ToolDeps): Tool {
  return tool({
    name: 'web_search',
    description: 'Search the web. Returns titles, addresses and short texts of the best results. Open a page to read more.',
    inputSchema: z.object({ query: z.string().min(1).max(400) }),
    callback: ({ query }) => host({ kind: 'search', query }),
  })
}

export const RESULT_TOOL = 'give_result'

/** Mithril reads the values from the log, so there is nothing to do here but check them. */
function resultTool(fields: ResultField[]): Tool {
  const types = { text: z.string(), number: z.number(), boolean: z.boolean(), list: z.array(z.string()) }
  return tool({
    name: RESULT_TOOL,
    description: 'Hand over the results of your task, which later steps need. Call this once, when you have them all, and before you finish.',
    inputSchema: z.object(Object.fromEntries(fields.map(({ name, type, about }) => [name, about ? types[type].describe(about) : types[type]]))),
    callback: () => 'Noted. Finish with a short answer.',
  })
}

function memoryTool({ host }: ToolDeps): Tool {
  return tool({
    name: 'memory',
    description: 'Keep short facts between runs. Actions: remember (key, value), recall (key), forget (key). Your briefing lists the keys you have. Never store passwords or other secrets.',
    inputSchema: z.object({
      action: z.enum(['remember', 'recall', 'forget']),
      key: z.string().min(1).max(200),
      value: z.string().max(50_000).optional(),
    }),
    callback: ({ action, key, value = '' }) => host({ kind: 'memory', action, key, value }),
  })
}

function saveArtifactTool({ host }: ToolDeps): Tool {
  return tool({
    name: 'save_artifact',
    description: 'Give the user a finished file from your computer, such as a report or a spreadsheet. They see it in Mithril and can download it.',
    inputSchema: z.object({ path: z.string().min(1).describe('Path of the file, like /workspace/report.pdf') }),
    callback: ({ path }) => host({ kind: 'artifact', path }),
  })
}
