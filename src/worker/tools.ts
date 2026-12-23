import { ImageBlock, TextBlock, tool, type JSONSchema, type Tool } from '@strands-agents/sdk'
import { z } from 'zod'
import { BROWSER_COMMAND, readBrowserReply, SCREENSHOT_COMMAND } from '../shared/browser.ts'
import type { ToolName } from '../shared/policy.ts'
import type { WorkerStart } from '../shared/worker.ts'
import type { EngineDeps } from './engine.ts'

const DEFAULT_TIMEOUT_SEC = 120
const MAX_TIMEOUT_SEC = 600

type ToolDeps = Pick<EngineDeps, 'exec' | 'host' | 'onDelta' | 'signal'>

/** Every tool acts through `exec`, inside the bot's container, or through the main process. */
export function createTools(enabled: ToolName[], deps: ToolDeps, gateNotes: Map<string, string>, connected: WorkerStart['connected'] = []): Tool[] {
  const optional: Record<ToolName, () => Tool> = {
    shell: () => shellTool(deps),
    browser: () => browserTool(deps),
    computer: () => computerTool(deps),
  }
  return [...enabled.map((name) => optional[name]()), requestSitesTool(gateNotes), saveArtifactTool(deps), memoryTool(deps), ...connected.map((item) => connectedTool(item, deps))]
}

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
    inputSchema: z.object({
      action: z.enum(['open', 'look', 'click', 'type', 'select', 'press', 'scroll', 'back']),
      url: z.string().optional(),
      ref: z.string().optional(),
      text: z.string().optional(),
      submit: z.boolean().optional().describe('Press Enter after typing'),
    }),
    callback: async (action) => {
      const { output, exitCode } = await exec(BROWSER_COMMAND, { timeoutSec: 110, signal, stdin: JSON.stringify(action), maxOutput: 400_000 })
      if (exitCode !== 0) throw new Error(`The browser did not respond: ${output}`)
      const reply = readBrowserReply(output)
      if (!reply.ok) throw new Error(reply.text)
      return reply.text
    },
  })
}

const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`
const BUTTONS = { left: 1, middle: 2, right: 3 } as const
const Coordinate = z.number().int().min(0).max(4000).optional()

const ComputerInput = z.object({
  action: z.enum(['screenshot', 'click', 'double_click', 'move', 'drag', 'type', 'key', 'scroll']),
  x: Coordinate,
  y: Coordinate,
  to_x: Coordinate,
  to_y: Coordinate,
  button: z.enum(['left', 'middle', 'right']).optional(),
  text: z.string().max(10_000).optional(),
  direction: z.enum(['up', 'down']).optional(),
})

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
      const command = [
        'mkdir -p /tmp/mithril',
        `{ ${xdotool(input)}; } >/tmp/mithril/input.log 2>&1 || { cat /tmp/mithril/input.log; exit 3; }`,
        input.action === 'screenshot' ? 'true' : 'sleep 0.6',
        SCREENSHOT_COMMAND,
      ].join('\n')
      const { output, exitCode } = await exec(command, { timeoutSec: 60, signal, maxOutput: 8_000_000 })
      if (exitCode !== 0) throw new Error(`That did not work: ${output}`)
      const image = new ImageBlock({ format: 'jpeg', source: { bytes: Buffer.from(output, 'base64') } })
      return [new TextBlock(input.action === 'screenshot' ? 'Screenshot' : 'Done. The screen now:'), image]
    },
  })
}

export function xdotool(input: z.infer<typeof ComputerInput>): string {
  const need = (value: number | undefined, name: string) => {
    if (value === undefined) throw new Error(`${input.action} needs ${name}`)
    return value
  }
  const needText = () => {
    if (!input.text) throw new Error(`${input.action} needs text`)
    return quote(input.text)
  }
  const at = () => `xdotool mousemove --sync ${need(input.x, 'x')} ${need(input.y, 'y')}`
  const button = BUTTONS[input.button ?? 'left']
  switch (input.action) {
    case 'screenshot':
      return 'true'
    case 'move':
      return at()
    case 'click':
      return `${at()} click ${button}`
    case 'double_click':
      return `${at()} click --repeat 2 --delay 120 ${button}`
    case 'drag':
      return `${at()} mousedown ${button} mousemove --sync ${need(input.to_x, 'to_x')} ${need(input.to_y, 'to_y')} mouseup ${button}`
    case 'type':
      return `xdotool type --delay 8 -- ${needText()}`
    case 'key':
      return `xdotool key -- ${needText()}`
    case 'scroll':
      return `${at()} click --repeat 5 ${input.direction === 'up' ? 4 : 5}`
  }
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
