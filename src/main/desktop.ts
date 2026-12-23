import type { DesktopConnection, SandboxRuntime } from '../sandbox/runtime.ts'

/** Streams bots' screens to the window. No port is opened: data goes through `docker exec` and IPC. */
export class DesktopViews {
  private readonly views = new Map<string, DesktopConnection>()

  constructor(
    private readonly sandbox: SandboxRuntime,
    private readonly publish: (viewId: string, data: Uint8Array | null) => void,
  ) {}

  open(viewId: string, container: string): void {
    this.close(viewId)
    const connection = this.sandbox.openDesktop(container)
    this.views.set(viewId, connection)
    connection.onData((data) => this.publish(viewId, data))
    connection.onClose(() => {
      if (this.views.get(viewId) !== connection) return
      this.views.delete(viewId)
      this.publish(viewId, null)
    })
  }

  send(viewId: string, data: Uint8Array): void {
    this.views.get(viewId)?.send(data)
  }

  close(viewId: string): void {
    const connection = this.views.get(viewId)
    this.views.delete(viewId)
    connection?.close()
  }

  closeAll(): void {
    for (const viewId of [...this.views.keys()]) this.close(viewId)
  }
}
