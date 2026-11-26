import type { BrowserWindow } from 'electron'
import { createLabWindow } from './window'
import { delay, waitForExpression, waitForRenderer } from './renderer-ready'

export async function openLab(query = '') {
  const win = createLabWindow({ show: true, width: 1440, height: 900, query: `still=1&${query}` })
  await waitForRenderer(win)
  await delay(120)
  return win
}
export async function evaluate<T>(win: BrowserWindow, script: string): Promise<T> { return win.webContents.executeJavaScript(script, true) as Promise<T> }
export async function click(win: BrowserWindow, selector: string) {
  const found = await evaluate<boolean>(win, `(() => { const e=document.querySelector(${JSON.stringify(selector)}); if (!e || e.disabled) return false; e.click(); return true })()`)
  if (!found) throw new Error(`DOM button missing or disabled: ${selector}`)
  await delay(100)
}
export async function type(win: BrowserWindow, text: string, selector = '#composer-input') {
  await evaluate(win, `(() => { const e=document.querySelector(${JSON.stringify(selector)}); if (!e || e.disabled) throw new Error('input unavailable'); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(e,${JSON.stringify(text)}); e.dispatchEvent(new Event('input',{bubbles:true})); e.focus() })()`)
  await delay(60)
}
export async function key(win: BrowserWindow, keyValue: string, options: Record<string, unknown> = {}) {
  await evaluate(win, `document.querySelector('#composer-input').dispatchEvent(new KeyboardEvent('keydown',${JSON.stringify({ key: keyValue, code: keyValue, bubbles: true, cancelable: true, ...options })}))`)
  await delay(100)
}
export async function wait(win: BrowserWindow, expression: string) { if (!await waitForExpression(win, expression)) throw new Error(`DOM condition timed out: ${expression}`) }
export async function work(win: BrowserWindow, number: number) { await click(win, `#task-T-${number}`); await wait(win, `document.querySelector('.app-viewport')?.dataset.level==='work' && !document.querySelector('#composer-input')?.disabled`) }
export async function worker(win: BrowserWindow, id: string) { await click(win, `[data-worker="${id}"]`); await wait(win, `document.querySelector('.target-chip')?.dataset.targetKind==='worker' && !document.querySelector('#composer-input')?.disabled`) }
export async function panel(win: BrowserWindow, id: string) { await click(win, `[data-panel-tab="${id}"]`) }
export async function scrollMain(win: BrowserWindow, bottom = true) { await evaluate(win, `(() => { const e=document.querySelector('.timeline-viewport'); e.scrollTop=${bottom ? 'e.scrollHeight' : '0'} })()`); await delay(100) }
export async function closeToast(win: BrowserWindow) { await evaluate(win, `document.querySelector('.toast-close')?.click()`); await delay(40) }
export async function send(win: BrowserWindow, text: string, mode?: string) { await closeToast(win); if (mode) await click(win, `[data-mode="${mode}"]`); await type(win, text); await click(win, '#send-button'); await wait(win, `Boolean(document.querySelector('.toast'))`) }
