#!/usr/bin/env node
/**
 * Bundle the standalone workbench demo into one HTML file.
 *
 * The esbuild JavaScript API spawns a child with piped stdio, which the DSH
 * Windows sandbox rejects with EPERM. The CLI binary is spawned with inherited
 * stdio instead; this script only reads the files it wrote and assembles the HTML.
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const esbuild = join(root, 'node_modules', '@esbuild', 'win32-x64', 'esbuild.exe')
const tmpRoot = join(root, '.tmp')
mkdirSync(tmpRoot, { recursive: true })
const outDir = mkdtempSync(join(tmpRoot, 'workbench-'))

const result = spawnSync(
  esbuild,
  [
    'src/demo/main.tsx',
    '--bundle',
    '--minify',
    `--outdir=${outDir}`,
    '--platform=browser',
    '--format=iife',
    '--target=es2022',
    '--jsx=automatic',
    '--external:/fonts/*',
    '--define:process.env.NODE_ENV="production"',
    '--legal-comments=inline',
    '--charset=utf8',
    '--log-level=warning',
  ],
  { cwd: root, stdio: 'inherit' },
)
if (result.error) {
  console.error(`[demo] esbuild failed: ${result.error.message}`)
  rmSync(outDir, { recursive: true, force: true })
  process.exit(1)
}
if (result.status !== 0) {
  rmSync(outDir, { recursive: true, force: true })
  process.exit(result.status ?? 1)
}

const js = readFileSync(join(outDir, 'main.js'), 'utf8').replace(/<\/script/gi, '<\\/script')
const css = readFileSync(join(outDir, 'main.css'), 'utf8').replace(
  '/fonts/geist-mono/GeistMono-Regular.woff2',
  'data:font/woff2;base64,' + readFileSync(join(root, 'public/fonts/geist-mono/GeistMono-Regular.woff2')).toString('base64'),
)
rmSync(outDir, { recursive: true, force: true })

const scriptHash = createHash('sha256').update(js).digest('base64')
const notices = [
  'licenses/pi-app-LICENSE',
  'licenses/phosphor-LICENSE',
  'licenses/GeistMono-OFL.txt',
  'node_modules/react/LICENSE',
  'node_modules/react-dom/LICENSE',
  'node_modules/scheduler/LICENSE',
]
  .map((p) => p + '\n' + readFileSync(join(root, p), 'utf8'))
  .join('\n\n')
  .replaceAll('&', '&amp;')
  .replaceAll('<', '&lt;')
const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'sha256-${scriptHash}'; style-src 'unsafe-inline'; font-src data:; img-src data:; connect-src http://127.0.0.1:* http://localhost:*; object-src 'none'; base-uri 'none'">
<title>SuperAgentPi · SuperAgent 工作台</title><style>${css}</style></head>
<body><div id="root"></div><noscript>请使用启用了 JavaScript 的浏览器打开工作台。</noscript><template id="third-party-notices">${notices}</template><script>${js}</script></body></html>`
mkdirSync(join(root, 'demo'), { recursive: true })
writeFileSync(join(root, 'demo', '工作台.html'), html, 'utf8')
const stat = statSync(join(root, 'demo', '工作台.html'))
console.log(`已生成 demo/工作台.html（${stat.size} B）`)
