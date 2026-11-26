import { BrowserWindow, protocol, session } from 'electron'
import fs from 'node:fs/promises'
import path from 'node:path'
import { debugLog } from './debug'

export const APP_SCHEME = 'app'
export const APP_HOST = 'pisa'
export const APP_ORIGIN = `${APP_SCHEME}://${APP_HOST}`

const RENDERER_ROOT = path.join(__dirname, '..', '..', 'dist', 'renderer')

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self' data:",
  "connect-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
  "worker-src 'none'",
].join('; ')

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
}

export function registerPrivilegedScheme(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: APP_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        corsEnabled: false,
        stream: false,
      },
    },
  ])
}

function safeAssetPath(pathname: string): string | null {
  const decoded = decodeURIComponent(pathname)
  const relative = decoded.replace(/^\/+/, '')
  if (!relative || relative.endsWith('/')) {
    return path.join(RENDERER_ROOT, 'index.html')
  }
  const resolved = path.resolve(RENDERER_ROOT, relative)
  const rootWithSep = path.resolve(RENDERER_ROOT) + path.sep
  if (!resolved.startsWith(rootWithSep)) return null
  return resolved
}

export function installAppProtocol(): void {
  protocol.handle(APP_SCHEME, async (request) => {
    try {
      const url = new URL(request.url)
      if (url.host !== APP_HOST) {
        return new Response('Not found', { status: 404 })
      }
      const filePath = safeAssetPath(url.pathname)
      if (!filePath) {
        return new Response('Forbidden', { status: 403 })
      }
      const data = await fs.readFile(filePath)
      const ext = path.extname(filePath).toLowerCase()
      return new Response(new Uint8Array(data), {
        status: 200,
        headers: {
          'Content-Type': MIME[ext] ?? 'application/octet-stream',
          'Content-Security-Policy': CSP,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        },
      })
    } catch {
      return new Response('Not found', { status: 404 })
    }
  })
}

export function installSessionGuards(): void {
  const defaultSession = session.defaultSession
  defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => {
    callback(false)
  })
  defaultSession.setPermissionCheckHandler(() => false)
}

export interface LabWindowOptions {
  show?: boolean
  query?: string
  width?: number
  height?: number
}

export function createLabWindow(options: LabWindowOptions = {}): BrowserWindow {
  debugLog('window:create:begin', options)
  const win = new BrowserWindow({
    width: options.width ?? 1440,
    height: options.height ?? 900,
    useContentSize: true,
    minWidth: 1000,
    minHeight: 700,
    show: options.show ?? false,
    frame: false,
    titleBarStyle: 'hidden',
    autoHideMenuBar: true,
    title: 'SuperAgentPi Desktop Lab · G0.2',
    backgroundColor: '#f3f3f3',
    roundedCorners: true,
    hasShadow: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      webviewTag: false,
      spellcheck: false,
      devTools: true,
    },
  })
  win.setMenuBarVisibility(false)

  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-navigate', (event, target) => {
    if (!target.startsWith(`${APP_ORIGIN}/`)) event.preventDefault()
  })
  win.webContents.on('will-attach-webview', (event) => {
    event.preventDefault()
  })
  win.webContents.on('render-process-gone', (_event, details) => {
    debugLog('window:render-process-gone', details)
  })
  win.webContents.on('did-fail-load', (_event, code, description, url) => {
    debugLog('window:did-fail-load', { code, description, url })
  })
  win.webContents.on('preload-error', (_event, preloadPath, error) => {
    debugLog('window:preload-error', { preloadPath, message: error.message })
  })
  win.webContents.on('console-message', (details) => {
    debugLog('window:console', {
      level: details.level,
      message: details.message,
      line: details.lineNumber,
      sourceId: details.sourceId,
    })
  })
  debugLog('window:create:done')

  if (!options.show) {
    win.once('ready-to-show', () => win.show())
  }

  const query = options.query ?? ''
  const suffix = query && !query.startsWith('?') ? `?${query}` : query
  debugLog('window:load', `${APP_ORIGIN}/index.html${suffix}`)
  void win.loadURL(`${APP_ORIGIN}/index.html${suffix}`)
  return win
}
