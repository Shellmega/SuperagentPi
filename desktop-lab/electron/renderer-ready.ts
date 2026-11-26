import type { BrowserWindow } from 'electron'

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export async function waitForRenderer(win: BrowserWindow, timeoutMs = 20000): Promise<void> {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (win.isDestroyed()) throw new Error('window destroyed while waiting for renderer')
    try {
      const ready = await win.webContents.executeJavaScript(
        'Boolean(window.__SAP_READY__)',
        true,
      )
      if (ready) return
    } catch {
      // Navigation may still be in flight; keep polling.
    }
    await delay(120)
  }
  const probe = await win.webContents
    .executeJavaScript(
      `(() => ({
        ready: Boolean(window.__SAP_READY__),
        rootHtmlLength: document.getElementById('root')?.innerHTML.length ?? 0,
        bodyText: (document.body?.innerText ?? '').slice(0, 300),
        title: document.title,
        statePill: document.querySelector('.state-pill')?.innerText ?? null,
        emptyWorkbench: Boolean(document.querySelector('.workbench-empty')),
        boot: Boolean(document.querySelector('.boot-screen')),
        timelineRows: document.querySelectorAll('.timeline-row').length,
        visibility: document.visibilityState,
        hidden: document.hidden
      }))()`,
      true,
    )
    .catch((error) => ({ probeError: String(error) }))
  throw new Error(`renderer never signalled window.__SAP_READY__: ${JSON.stringify(probe)}`)
}

export async function waitForExpression(
  win: BrowserWindow,
  expression: string,
  timeoutMs = 8000,
): Promise<boolean> {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (win.isDestroyed()) return false
    try {
      if (await win.webContents.executeJavaScript(`Boolean(${expression})`, true)) return true
    } catch {
      // keep polling
    }
    await delay(80)
  }
  return false
}
