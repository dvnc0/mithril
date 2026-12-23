import { z } from 'zod'
import { OPERATIONS, type Operation } from './operations.ts'

type Property = { type?: string; description?: string; default?: unknown; enum?: string[]; items?: { type?: string } }

const flagOf = (name: string) => `--${name.replaceAll('_', '-').replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`
const schemaOf = ({ input }: Operation) => z.toJSONSchema(input, { io: 'input' }) as { properties?: Record<string, Property>; required?: string[] }

/** Finds the operation that the first words name. */
export function findOperation(words: string[]): { operation: Operation; rest: string[] } | null {
  const operation = OPERATIONS.find(({ name }) => name === words.slice(0, 2).join(' '))
  return operation ? { operation, rest: words.slice(2) } : null
}

/** Turns command-line words into an operation's input. Lists are flags given more than once. */
export function readArguments(operation: Operation, words: string[]): Record<string, unknown> {
  const { properties = {} } = schemaOf(operation)
  const byFlag = new Map(Object.keys(properties).map((name) => [flagOf(name), name]))
  const input: Record<string, unknown> = {}
  const positional = [...operation.positional]
  const set = (name: string, text: string) => {
    const { type } = properties[name] ?? {}
    if (type === 'array') input[name] = [...((input[name] as string[] | undefined) ?? []), text]
    else if (name in input) throw new Error(`${name} was given twice`)
    else if (type === 'number' || type === 'integer') input[name] = text.trim() === '' ? Number.NaN : Number(text)
    else input[name] = text
  }
  let onlyPositional = false
  for (let index = 0; index < words.length; index++) {
    const word = words[index] ?? ''
    if (word === '--' && !onlyPositional) {
      onlyPositional = true
    } else if (word.startsWith('--') && !onlyPositional) {
      const [flag = '', ...value] = word.split('=')
      const name = byFlag.get(flag)
      if (!name) throw new Error(`Unknown option ${flag}. See: mithril help ${operation.name}`)
      if (properties[name]?.type === 'boolean') {
        if (value.length > 0) throw new Error(`${flag} takes no value`)
        input[name] = true
      } else if (value.length > 0) set(name, value.join('='))
      else if (index + 1 < words.length) set(name, words[++index] ?? '')
      else throw new Error(`${flag} needs a value`)
    } else {
      const name = positional.shift()
      if (!name) throw new Error(`Unexpected “${word}”. Put quotes around text with spaces. See: mithril help ${operation.name}`)
      set(name, word)
    }
  }
  const parsed = operation.input.safeParse(input)
  if (parsed.success) return parsed.data
  throw new Error(parsed.error.issues.map(({ path, message }) => `${path.join('.')}: ${message}`).join('\n'))
}

export function describeOperation(operation: Operation): string {
  const { properties = {}, required = [] } = schemaOf(operation)
  const usage = operation.positional.map((name) => (required.includes(name) ? `<${name}>` : `[${name}]`))
  const lines = Object.entries(properties).map(([name, { description, default: value, enum: choices, type }]) => {
    const label = operation.positional.includes(name) ? name : flagOf(name)
    const notes = [description, choices && `One of: ${choices.join(', ')}`, type === 'array' && 'Can be given more than once', value !== undefined && value !== '' && type !== 'array' && type !== 'boolean' && `Default: ${JSON.stringify(value)}`]
    return `  ${label.padEnd(16)} ${notes.filter(Boolean).join('. ')}`.trimEnd()
  })
  const confirm = operation.kind === 'destroy' ? ['  --yes            Needed, because this cannot be undone'] : []
  return [`mithril ${[operation.name, ...usage].join(' ')}`, '', operation.about, ...(lines.length + confirm.length > 0 ? ['', ...lines, ...confirm] : [])].join('\n')
}

export function overview(): string {
  const width = Math.max(...OPERATIONS.map(({ name }) => name.length))
  const lines = OPERATIONS.map(({ name, about }, index) => {
    const isNewGroup = index > 0 && OPERATIONS[index - 1]?.name.split(' ')[0] !== name.split(' ')[0]
    return `${isNewGroup ? '\n' : ''}  ${name.padEnd(width)}  ${about.split(/(?<=\.) /)[0]}`
  })
  return `Usage: mithril <command> [options]

${lines.join('\n')}

  ${'mcp'.padEnd(width)}  Serves these commands to AI assistants over MCP.

mithril help <command> explains one. Add --json for JSON instead of YAML.`
}
