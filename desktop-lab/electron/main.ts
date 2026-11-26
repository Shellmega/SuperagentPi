import { app, BrowserWindow, ipcMain } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { debugLog } from './debug'
import { runCapture } from './capture'
import { runSmoke } from './smoke'
import { APP_ORIGIN, createLabWindow, installAppProtocol, installSessionGuards, registerPrivilegedScheme } from './window'

debugLog('main:module', process.argv)
const userDataDir = path.resolve(process.cwd(), 'artifacts', 'electron-user-data')
fs.mkdirSync(userDataDir, { recursive: true })
app.setPath('userData', userDataDir)
debugLog('main:userData', userDataDir)
debugLog('main:before-scheme')
registerPrivilegedScheme()
debugLog('main:after-scheme')
debugLog('main:after-switches')

const captureMode = process.argv.includes('--capture')
const smokeMode = process.argv.includes('--smoke')
let mainWindow: BrowserWindow | null = null

if (captureMode) app.disableHardwareAcceleration()

// G0: single-instance locking is opt-in. On this host, Windows denies the
// Chromium singleton lock file even outside the lab sandbox, so a failed lock
// must not quit the demo shell. This does not replace the control service's
// database writer lock.
if (!captureMode && !smokeMode && process.env.SAP_LAB_SINGLE_INSTANCE === '1') {
  const gotLock = app.requestSingleInstanceLock()
  debugLog('main:single-instance-lock', gotLock)
  if (!gotLock) {
    app.quit()
  } else {
    app.on('second-instance', () => {
      if (!mainWindow) return
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.show()
      mainWindow.focus()
    })
  }
}

function installIpc(): void {
  ipcMain.handle('shell:info', (event) => {
    const senderUrl = event.senderFrame?.url ?? event.sender.getURL()
    if (!senderUrl.startsWith(`${APP_ORIGIN}/`)) {
      throw new Error('E_IPC_SENDER_REJECTED')
    }
    return {
      platform: process.platform,
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      appProtocol: APP_ORIGIN,
    }
  })

  ipcMain.handle('shell:window', (event, action: unknown) => {
    const senderUrl = event.senderFrame?.url ?? event.sender.getURL()
    if (!senderUrl.startsWith(`${APP_ORIGIN}/`)) {
      throw new Error('E_IPC_SENDER_REJECTED')
    }
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win || win.isDestroyed()) throw new Error('E_WINDOW_NOT_FOUND')
    if (action === 'minimize') {
      win.minimize()
    } else if (action === 'toggle-maximize') {
      if (win.isMaximized()) win.unmaximize()
      else win.maximize()
    } else if (action === 'close') {
      win.close()
    } else if (action !== 'is-maximized') {
      throw new Error('E_WINDOW_ACTION_REJECTED')
    }
    return { maximized: win.isMaximized() }
  })
}

debugLog('main:before-whenReady')
app.whenReady().then(async () => {
  debugLog('app:ready')
  installAppProtocol()
  installSessionGuards()
  installIpc()
  debugLog('app:services-installed')

  if (smokeMode) {
    debugLog('smoke:begin-main')
    try {
      await runSmoke()
      debugLog('smoke:done')
      app.exit(0)
    } catch (error) {
      debugLog('smoke:failed', error instanceof Error ? error.stack : String(error))
      console.error('[smoke] failed:', error)
      app.exit(1)
    }
    return
  }

  if (captureMode) {
    debugLog('capture:begin')
    try {
      await runCapture()
      debugLog('capture:done')
      app.exit(0)
    } catch (error) {
      debugLog('capture:failed', error instanceof Error ? error.stack : String(error))
      console.error('[capture] failed:', error)
      app.exit(1)
    }
    return
  }

  mainWindow = createLabWindow({ show: false })
  debugLog('main:window-created')
  mainWindow.on('maximize', () => {
    mainWindow?.webContents.send('shell:maximized', true)
  })
  mainWindow.on('unmaximize', () => {
    mainWindow?.webContents.send('shell:maximized', false)
  })
  mainWindow.on('closed', () => {
    mainWindow = null
  })

  app.on('activate', () => {
    if (!mainWindow) mainWindow = createLabWindow({ show: true })
  })
})

process.on('uncaughtException', (error) => {
  debugLog('process:uncaught', error.stack)
})
process.on('unhandledRejection', (reason) => {
  debugLog('process:unhandledRejection', reason instanceof Error ? reason.stack : String(reason))
})

app.on('window-all-closed', () => {
  if (captureMode || smokeMode) return
  if (process.platform !== 'darwin') app.quit()
})

app.on('before-quit', () => debugLog('app:before-quit'))
app.on('will-quit', () => debugLog('app:will-quit'))
