export function redactText(text: string, values: string[]): string {
  return values.reduce((current, value) => current.replaceAll(value, '[redacted]'), text)
}

/** Removes secret values from every string inside a JSON-like value, including object keys. */
export function redactDeep<T>(input: T, values: string[]): T {
  const visit = (value: unknown): unknown => {
    if (typeof value === 'string') return redactText(value, values)
    if (Array.isArray(value)) return value.map(visit)
    if (typeof value === 'object' && value !== null) {
      return Object.fromEntries(Object.entries(value).map(([key, entry]) => [redactText(key, values), visit(entry)]))
    }
    return value
  }
  return values.length === 0 ? input : (visit(input) as T)
}
