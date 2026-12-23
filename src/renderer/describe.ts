import type { ApprovalSubject } from '../shared/policy.ts'

/** One line saying what a tool call does. */
export function describeCall(name: string, input: unknown): string {
  const fields: Record<string, unknown> = typeof input === 'object' && input !== null ? { ...input } : {}
  const { command, action, hosts, path, ...rest } = fields
  if (name === 'shell' && typeof command === 'string') return command
  if (name === 'http') return `${String(rest['method'])} ${String(rest['url'])}`
  if (name === 'file' && typeof action === 'string') return `${action[0]?.toUpperCase()}${action.slice(1)} ${String(path)}`
  if (name === 'memory' && typeof action === 'string') return `${action[0]?.toUpperCase()}${action.slice(1)} memory: ${String(rest['key'])}`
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
    case 'step':
      return `“${subject.message}”`
    case 'network':
      return `access to ${subject.host}`
    case 'secret':
      return `sending ${subject.name} to ${subject.host}`
  }
}
