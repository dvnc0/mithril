/** Keeps the start and end of a stream so a chatty command cannot exhaust memory or the model's context. */
export class BoundedOutput {
  private head = ''
  private tail = ''
  private dropped = 0

  constructor(private readonly half: number) {}

  append(text: string): void {
    const room = this.half - this.head.length
    this.head += text.slice(0, room)
    const rest = this.tail + text.slice(Math.max(room, 0))
    this.dropped += Math.max(rest.length - this.half, 0)
    this.tail = rest.slice(-this.half)
  }

  toString(): string {
    if (this.dropped === 0) return this.head + this.tail
    return `${this.head}\n[... ${this.dropped} characters omitted ...]\n${this.tail}`
  }
}
