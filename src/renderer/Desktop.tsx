import RFB, { type RawChannel } from '@novnc/novnc'
import { useEffect, useRef, useState } from 'react'
import { call } from './api.ts'

function openChannel(runId: string): RawChannel {
  const viewId = crypto.randomUUID()
  const channel: RawChannel = {
    binaryType: 'arraybuffer',
    protocol: '',
    readyState: 'open',
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
    // noVNC reuses its send buffer, so copy before handing the bytes over.
    send: (data) => void call('desktop:send', { viewId, data: new Uint8Array(data).slice() }).catch(() => end()),
    close: () => {
      void call('desktop:close', viewId).catch(() => {})
      end()
    },
  }
  const end = () => {
    if (channel.readyState === 'closed') return
    channel.readyState = 'closed'
    unsubscribe()
    channel.onclose?.({ code: 1000, reason: '', wasClean: true })
  }
  const unsubscribe = window.mithril.onDesktopData(viewId, (data) => {
    if (data) channel.onmessage?.({ data: new Uint8Array(data).buffer })
    else end()
  })
  void call('desktop:open', { runId, viewId }).catch(end)
  return channel
}

/** A live view of a bot's screen. Input is ignored unless the user has taken control. */
export function Desktop({ runId, interactive }: { runId: string; interactive: boolean }) {
  const holder = useRef<HTMLDivElement>(null)
  const client = useRef<RFB | null>(null)
  const [connected, setConnected] = useState(false)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    if (!holder.current) return
    let retry: ReturnType<typeof setTimeout> | undefined
    const rfb = new RFB(holder.current, openChannel(runId), { shared: true })
    rfb.viewOnly = true
    rfb.scaleViewport = true
    rfb.background = 'transparent'
    rfb.addEventListener('connect', () => setConnected(true))
    rfb.addEventListener('disconnect', () => {
      setConnected(false)
      // The screen takes a moment to appear after the computer starts.
      retry = setTimeout(() => setAttempt((count) => count + 1), 700)
    })
    client.current = rfb
    return () => {
      clearTimeout(retry)
      client.current = null
      rfb.disconnect()
    }
  }, [runId, attempt])

  useEffect(() => {
    if (!client.current) return
    client.current.viewOnly = !interactive
    if (interactive) client.current.focus()
  }, [interactive, connected])

  return (
    <div className="screen" data-connected={connected}>
      {!connected && <p className="hint">Connecting to the bot’s screen…</p>}
      <div ref={holder} className="screen-canvas" />
    </div>
  )
}
