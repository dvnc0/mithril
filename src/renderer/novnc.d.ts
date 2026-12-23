declare module '@novnc/novnc' {
  /** The parts of WebSocket that noVNC needs from a custom connection. */
  export type RawChannel = {
    binaryType: string
    protocol: string
    readyState: string
    onopen: (() => void) | null
    onmessage: ((event: { data: ArrayBuffer }) => void) | null
    onclose: ((event: object) => void) | null
    onerror: ((event: object) => void) | null
    send(data: Uint8Array | ArrayBuffer): void
    close(): void
  }
  export default class RFB extends EventTarget {
    constructor(target: HTMLElement, channel: RawChannel, options?: { shared?: boolean })
    viewOnly: boolean
    scaleViewport: boolean
    background: string
    focus(): void
    disconnect(): void
  }
}
