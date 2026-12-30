import type { Source } from './events.ts'
import type { ApprovalSubject } from './policy.ts'

export const SOURCE_NAMES: Record<Source, string> = {
  user: 'you', schedule: 'the schedule', handoff: 'another bot', computer: 'you', cli: 'the command line', mcp: 'an AI assistant (MCP)', remote: 'your message', trigger: 'its trigger', timeout: 'the time limit for answers',
}

/** One line saying what a tool call does. */
export function describeCall(name: string, input: unknown): string {
  const fields: Record<string, unknown> = typeof input === 'object' && input !== null ? { ...input } : {}
  if (name.includes('__')) {
    const [server, tool] = name.split('__')
    return [`${server}: ${tool}`, ...Object.entries(fields).map(([key, value]) => `${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`)].join('\n')
  }
  const { command, action, hosts, path, ...rest } = fields
  if (name === 'shell' && typeof command === 'string') return command
  if (name === 'code') return String(rest['code']).trim()
  if (name === 'http') return `${String(rest['method'])} ${String(rest['url'])}`
  if (name === 'file' && typeof action === 'string') return `${action[0]?.toUpperCase()}${action.slice(1)} ${String(path)}`
  if (name === 'memory' && typeof action === 'string') return `${action[0]?.toUpperCase()}${action.slice(1)} memory: ${String(rest['key'])}`
  if (name === 'improve') return action === 'vote' ? `Vote for idea ${String(rest['id'])}: ${String(rest['how'])}` : `Suggest an improvement: ${String(rest['title'])}`
  if (name === 'web_search') return `Search the web: ${String(rest['query'])}`
  if (name === 'give_result') return ['Results', ...Object.entries(fields).map(([key, value]) => `${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`)].join('\n')
  if (name === 'save_artifact') return `Save ${String(path)}`
  if (name === 'request_sites' && Array.isArray(hosts)) return `Ask to reach ${hosts.join(', ')}`
  if ((name === 'browser' || name === 'computer') && typeof action === 'string') {
    const details = Object.entries(rest).map(([key, value]) => (key === 'url' || key === 'text' ? String(value) : `${key} ${String(value)}`))
    return [name === 'browser' ? 'Browser:' : 'Desktop:', action.replace('_', ' '), ...details].join(' ')
  }
  return `${name} ${JSON.stringify(input)}`
}

export function describeSubject(subject: ApprovalSubject): string {
  switch (subject.kind) {
    case 'tool':
      return describeCall(subject.name, subject.input)
    case 'question':
      return `“${subject.message}”${subject.choices.length > 0 ? ` (${subject.choices.join(' / ')})` : ''}`
    case 'step':
      return `“${subject.message}”`
    case 'network':
      return `access to ${subject.host}`
    case 'secret':
      return `sending ${subject.name} to ${subject.host}`
  }
}
