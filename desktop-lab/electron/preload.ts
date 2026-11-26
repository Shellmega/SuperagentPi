import { contextBridge, ipcRenderer } from 'electron'
import type { ShellInfo } from '../src/shared/dto'

type WindowAction = 'minimize' | 'toggle-maximize' | 'close' | 'is-maximized'
interface WindowControlResult {
  maximized: boolean
}

const api = {
  getShellInfo: (): Promise<ShellInfo> => ipcRenderer.invoke('shell:info') as Promise<ShellInfo>,
  windowControl: (action: WindowAction): Promise<WindowControlResult> =>
    ipcRenderer.invoke('shell:window', action) as Promise<WindowControlResult>,
  onMaximized: (listener: (maximized: boolean) => void): (() => void) => {
    const handler = (_event: unknown, maximized: boolean) => listener(Boolean(maximized))
    ipcRenderer.on('shell:maximized', handler)
    return () => ipcRenderer.removeListener('shell:maximized', handler)
  },
}

contextBridge.exposeInMainWorld('sapShell', api)
