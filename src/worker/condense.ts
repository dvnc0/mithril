import { Message, TextBlock, type ContentBlock } from '@strands-agents/sdk'

/** The latest messages stay as they are, since the agent is still working with them. */
const KEEP = 10
const MAX_BLOCK = 6_000
const NOTES = '[Mithril summed up the earlier part of this work. Its notes:]'
const SAID = '[What the user said during that part, word for word:]'

const isNotes = (block: ContentBlock) => block.type === 'textBlock' && block.text.startsWith(NOTES)
const clip = (text: string) => (text.length <= MAX_BLOCK ? text : `${text.slice(0, MAX_BLOCK / 2)}\n[…]\n${text.slice(-MAX_BLOCK / 2)}`)

function written(block: ContentBlock): string {
  switch (block.type) {
    case 'textBlock':
      return block.text
    case 'toolUseBlock':
      return `Used ${block.name}: ${clip(JSON.stringify(block.input))}`
    case 'toolResultBlock':
      return `Result: ${clip(block.content.map((inner) => (inner.type === 'textBlock' ? inner.text : inner.type === 'jsonBlock' ? JSON.stringify(inner.json) : '[a picture]')).join('\n'))}`
    default:
      return ''
  }
}

/** What the user typed in a message, as opposed to results of tools. */
const said = ({ role, content }: Message): string[] =>
  role === 'user' ? content.flatMap((block) => (block.type === 'textBlock' && !isNotes(block) ? [block.text] : [])) : []

/** Where the part to keep begins. A result has to stay with the call it belongs to, so that is something the agent said. */
const startOfRecent = (messages: Message[]) => messages.findIndex(({ role }, index) => index >= messages.length - KEEP && role === 'assistant')
export const canCondense = (messages: Message[]) => startOfRecent(messages) >= 4

/**
 * Replaces the older part of a conversation with notes on it. The first message keeps the task, and nothing the user
 * said is left to the summary. Returns false if there is too little to sum up.
 */
export async function condense(messages: Message[], summarize: (transcript: string) => Promise<string>): Promise<boolean> {
  const [first] = messages
  const end = startOfRecent(messages)
  if (!first || !canCondense(messages)) return false
  const older = messages.slice(1, end)
  const transcript = [
    ...first.content.map(written),
    ...older.map(({ role, content }) => `${role === 'assistant' ? 'Agent' : 'To the agent'}:\n${content.map(written).filter(Boolean).join('\n')}`),
  ].join('\n\n')
  const notes = await summarize(transcript)
  if (!notes) return false
  const earlier = first.content.flatMap((block) => (block.type === 'textBlock' && isNotes(block) ? (block.text.split(`\n\n${SAID}\n`)[1] ?? []) : []))
  const words = [...earlier, ...older.flatMap(said)]
  const summary = `${NOTES}\n${notes}${words.length > 0 ? `\n\n${SAID}\n${words.join('\n')}` : ''}`
  messages.splice(0, end, new Message({ role: 'user', content: [...first.content.filter((block) => !isNotes(block)), new TextBlock(summary)] }))
  return true
}
