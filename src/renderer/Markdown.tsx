import { memo } from 'react'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { call } from './api.ts'

const COMPONENTS: Components = {
  // A bot can be tricked into writing any link, so opening one asks first and shows the whole address.
  a: ({ href, children }) => (
    <button type="button" className="link" title={href} onClick={() => href && void call('system:openLink', href).catch(() => {})}>
      {children}
    </button>
  ),
  // Loading a picture would tell its site that the text was read.
  img: ({ alt, src }) => <span className="hint">[Picture: {alt || String(src)}]</span>,
  table: ({ children }) => (
    <div className="table-wrap">
      <table>{children}</table>
    </div>
  ),
}

/** Text from a bot. Raw HTML in it stays text. */
export const Markdown = memo(({ text }: { text: string }) => (
  <div className="markdown">
    <ReactMarkdown remarkPlugins={[remarkGfm]} components={COMPONENTS}>
      {text}
    </ReactMarkdown>
  </div>
))
Markdown.displayName = 'Markdown'
