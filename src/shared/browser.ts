import { z } from 'zod'

const SOCKET = '/tmp/mithril/browser.sock'
const SCREENSHOT = '/tmp/mithril/screen.jpg'

/** Sends the JSON action on stdin to the browser in the bot's container. */
export const BROWSER_COMMAND = `until [ -S ${SOCKET} ]; do sleep 0.1; done; curl -sS --max-time 100 --unix-socket ${SOCKET} --data-binary @- http://browser/`
/** Prints a picture of the bot's screen as base64. */
export const SCREENSHOT_COMMAND = `mkdir -p /tmp/mithril && scrot --overwrite --pointer --quality 70 ${SCREENSHOT} && base64 --wrap=0 ${SCREENSHOT}`

const BrowserReply = z.object({ ok: z.boolean(), text: z.string() })

export function readBrowserReply(output: string): { ok: boolean; text: string } {
  try {
    return BrowserReply.parse(JSON.parse(output))
  } catch {
    return { ok: false, text: `The browser did not respond: ${output}` }
  }
}
