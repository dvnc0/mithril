import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

export type Reply = { text?: string; command?: string; tool?: { name: string; input: object }; status?: number; body?: string; delayMs?: number; finish?: string; /** Tokens the conversation is said to have. */ inputTokens?: number }
export type SeenRequest = { authorization: string | undefined; body: Record<string, unknown> }

/** A Chat Completions endpoint that plays back scripted replies in order, repeating the last one. */
export async function startMockOpenAI(replies: Reply[], models = ['mock-model']) {
  const requests: SeenRequest[] = []
  const server: Server = createServer((request, response) => {
    if (request.url?.endsWith('/models')) {
      response.setHeader('content-type', 'application/json').end(JSON.stringify({ data: models.map((id) => ({ id })) }))
      return
    }
    let raw = ''
    request.on('data', (chunk) => (raw += chunk))
    request.on('end', () => {
      const reply = replies[Math.min(requests.length, replies.length - 1)] ?? {}
      requests.push({ authorization: request.headers.authorization, body: JSON.parse(raw) })
      if (reply.status) {
        response.writeHead(reply.status, { 'content-type': 'application/json' }).end(reply.body ?? '{}')
        return
      }
      const chunk = (delta: object, finish: string | null = null) =>
        `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 1, model: 'mock-model', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      setTimeout(() => {
        response.write(chunk({ role: 'assistant', content: reply.text ?? '' }))
        const tool = reply.tool ?? (reply.command === undefined ? null : { name: 'shell', input: { command: reply.command } })
        if (tool) {
          const call = { name: tool.name, arguments: JSON.stringify(tool.input) }
          response.write(chunk({ tool_calls: [{ index: 0, id: `call_${requests.length}`, type: 'function', function: call }] }))
        }
        response.write(chunk({}, reply.finish ?? (tool ? 'tool_calls' : 'stop')))
        response.write(
          `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 1, model: 'mock-model', choices: [], usage: { prompt_tokens: reply.inputTokens ?? 10, completion_tokens: 5, total_tokens: (reply.inputTokens ?? 10) + 5 } })}\n\n`,
        )
        response.end('data: [DONE]\n\n')
      }, reply.delayMs ?? 0)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () => {
      server.closeAllConnections()
      server.close()
    },
  }
}
