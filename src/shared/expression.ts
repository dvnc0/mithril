/** Values a workflow can refer to, by name: `task`, `fetch.output`, `call.status`. */
export type Scope = ReadonlyMap<string, string>

type Node =
  | { kind: 'value'; value: string }
  | { kind: 'reference'; name: string }
  | { kind: 'not'; operand: Node }
  | { kind: 'binary'; operator: string; left: Node; right: Node }

const TOKEN = /\s*(?:("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')|(-?\d+(?:\.\d+)?)|([A-Za-z][\w-]*(?:\.\w+)?)|(==|!=|<=|>=|<|>|\(|\)))/y
const COMPARISONS = ['==', '!=', '<=', '>=', '<', '>', 'contains']
const MAX_LENGTH = 1000

/** A small language for conditions, so workflow files never contain code that Mithril would execute. */
export function parseExpression(source: string): Node {
  if (source.length > MAX_LENGTH) throw new Error('This condition is too long')
  const tokens: { text: string; kind: 'string' | 'number' | 'word' | 'symbol' }[] = []
  let position = 0
  while (source.slice(position).trim() !== '') {
    TOKEN.lastIndex = position
    const match = TOKEN.exec(source)
    if (!match) throw new Error(`Unexpected text in the condition: ${source.slice(position).trim().slice(0, 20)}`)
    const [, string, number, word, symbol] = match
    if (string !== undefined) tokens.push({ kind: 'string', text: string.slice(1, -1).replace(/\\(.)/g, '$1') })
    else if (number !== undefined) tokens.push({ kind: 'number', text: number })
    else if (word !== undefined) tokens.push({ kind: 'word', text: word })
    else tokens.push({ kind: 'symbol', text: symbol ?? '' })
    position = TOKEN.lastIndex
  }

  let index = 0
  const next = (text: string) => {
    const token = tokens[index]
    const matches = token?.text === text && (token.kind === 'symbol' || token.kind === 'word')
    if (matches) index += 1
    return matches
  }
  const either = (): Node => {
    let left = both()
    while (next('or')) left = { kind: 'binary', operator: 'or', left, right: both() }
    return left
  }
  const both = (): Node => {
    let left = negated()
    while (next('and')) left = { kind: 'binary', operator: 'and', left, right: negated() }
    return left
  }
  const negated = (): Node => (next('not') ? { kind: 'not', operand: negated() } : comparison())
  const comparison = (): Node => {
    const left = primary()
    const operator = COMPARISONS.find(next)
    return operator ? { kind: 'binary', operator, left, right: primary() } : left
  }
  const primary = (): Node => {
    if (next('(')) {
      const inner = either()
      if (!next(')')) throw new Error('A closing bracket is missing in the condition')
      return inner
    }
    const token = tokens[index++]
    if (!token) throw new Error('The condition is incomplete')
    if (token.kind === 'symbol') throw new Error(`Unexpected ${token.text} in the condition`)
    if (token.kind !== 'word' || token.text === 'true' || token.text === 'false') return { kind: 'value', value: token.text }
    return { kind: 'reference', name: token.text }
  }

  const tree = either()
  const extra = tokens[index]
  if (extra) throw new Error(`Unexpected ${extra.text} in the condition`)
  return tree
}

export function expressionReferences(source: string): string[] {
  const visit = (node: Node): string[] => {
    if (node.kind === 'reference') return [node.name]
    if (node.kind === 'not') return visit(node.operand)
    return node.kind === 'binary' ? [...visit(node.left), ...visit(node.right)] : []
  }
  return visit(parseExpression(source))
}

export function evaluate(source: string, scope: Scope): boolean {
  const valueOf = (node: Node): string => {
    if (node.kind === 'value') return node.value
    if (node.kind === 'reference') return (scope.get(node.name) ?? '').trim()
    return String(truth(node))
  }
  const truth = (node: Node): boolean => {
    if (node.kind === 'not') return !truth(node.operand)
    if (node.kind !== 'binary') return !['', 'false', '0'].includes(valueOf(node).toLowerCase())
    if (node.operator === 'and') return truth(node.left) && truth(node.right)
    if (node.operator === 'or') return truth(node.left) || truth(node.right)
    return compare(node.operator, valueOf(node.left), valueOf(node.right))
  }
  return truth(parseExpression(source))
}

function compare(operator: string, left: string, right: string): boolean {
  if (operator === 'contains') return left.toLowerCase().includes(right.toLowerCase())
  const numeric = left !== '' && right !== '' && Number.isFinite(Number(left)) && Number.isFinite(Number(right))
  const [a, b] = numeric ? [Number(left), Number(right)] : [left, right]
  switch (operator) {
    case '==':
      return a === b
    case '!=':
      return a !== b
    case '<':
      return a < b
    case '>':
      return a > b
    case '<=':
      return a <= b
    default:
      return a >= b
  }
}

const PLACEHOLDER = /\{\{\s*([\w.-]+)\s*\}\}/g

export const templateReferences = (template: string): string[] => [...template.matchAll(PLACEHOLDER)].map(([, name]) => name ?? '')

/** Fills in `{{name}}`. Values are inserted once and never scanned again, so they cannot add placeholders. */
export function fill(template: string, valueOf: (name: string) => string): string {
  return template.replace(PLACEHOLDER, (_match, name: string) => valueOf(name))
}
