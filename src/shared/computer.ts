import { z } from 'zod'
import { SCREENSHOT_COMMAND } from './browser.ts'

const BUTTONS = { left: 1, middle: 2, right: 3 } as const
const Coordinate = z.number().int().min(0).max(4000).optional()

/** One action with the mouse or keyboard of a bot's desktop. */
export const ComputerInput = z.object({
  action: z.enum(['screenshot', 'click', 'double_click', 'move', 'drag', 'type', 'key', 'scroll']),
  x: Coordinate,
  y: Coordinate,
  to_x: Coordinate,
  to_y: Coordinate,
  button: z.enum(['left', 'middle', 'right']).optional(),
  text: z.string().max(10_000).optional(),
  direction: z.enum(['up', 'down']).optional(),
})
export type ComputerInput = z.infer<typeof ComputerInput>

/** One action in a bot's browser. */
export const BrowserInput = z.object({
  action: z.enum(['open', 'look', 'click', 'type', 'select', 'press', 'scroll', 'back']),
  url: z.string().optional(),
  ref: z.string().optional(),
  text: z.string().optional(),
  submit: z.boolean().optional().describe('Press Enter after typing'),
})

/** What the user, or a program acting for them, does on a computer they control. */
export const ComputerUse = z.discriminatedUnion('tool', [
  z.strictObject({ tool: z.literal('shell'), input: z.object({ command: z.string().min(1).max(100_000) }), timeoutSec: z.number().int().min(1).max(600).default(120) }),
  z.strictObject({ tool: z.literal('browser'), input: BrowserInput }),
  z.strictObject({ tool: z.literal('computer'), input: ComputerInput }),
])
export type ComputerUse = z.infer<typeof ComputerUse>

/** Does the action, then prints a picture of the screen as base64. */
export function computerCommand(input: ComputerInput): string {
  return [
    'mkdir -p /tmp/mithril',
    `{ ${xdotool(input)}; } >/tmp/mithril/input.log 2>&1 || { cat /tmp/mithril/input.log; exit 3; }`,
    input.action === 'screenshot' ? 'true' : 'sleep 0.6',
    SCREENSHOT_COMMAND,
  ].join('\n')
}

const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`

export function xdotool(input: ComputerInput): string {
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
