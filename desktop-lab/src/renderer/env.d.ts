import type { ShellInfo } from '../shared/dto'

declare global {
  interface Window {
    sapShell?: {
      getShellInfo: () => Promise<ShellInfo>
      windowControl: (
        action: 'minimize' | 'toggle-maximize' | 'close' | 'is-maximized',
      ) => Promise<{ maximized: boolean }>
      onMaximized: (listener: (maximized: boolean) => void) => () => void
    }
    __SAP_READY__?: boolean
    __SAP_CAPTURE__?: boolean
  }
}

export {}
