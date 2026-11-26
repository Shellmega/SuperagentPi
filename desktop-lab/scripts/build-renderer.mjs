#!/usr/bin/env node
/**
 * Bundle the renderer with the esbuild CLI binary.
 *
 * The Vite/esbuild JavaScript API spawns a child with piped stdio, which the
 * DSH Windows sandbox rejects with EPERM. The CLI binary writes directly and
 * needs no named pipes.
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const root = process.cwd()
const esbuild = path.join(root, 'node_modules', '@esbuild', 'win32-x64', 'esbuild.exe')
if (!fs.existsSync(esbuild)) {
  console.error(`[build] missing esbuild binary: ${esbuild}`)
  process.exit(1)
}

const args = [
  'src/renderer/main.tsx',
  '--bundle',
  '--outdir=dist/renderer',
  '--entry-names=main',
  '--format=esm',
  '--platform=browser',
  '--target=chrome134',
  '--jsx=automatic',
  '--loader:.tsx=tsx',
  '--define:process.env.NODE_ENV="production"',
  '--charset=utf8',
  '--external:/fonts/*',
  '--sourcemap',
  '--log-level=info',
  '--color=false',
]

const result = spawnSync(esbuild, args, { stdio: 'inherit', cwd: root })
if (result.error) {
  console.error(`[build] esbuild failed: ${result.error.message}`)
  process.exit(1)
}
if (result.status !== 0) {
  process.exit(result.status ?? 1)
}

fs.copyFileSync(path.join(root, 'index.html'), path.join(root, 'dist', 'renderer', 'index.html'))
const publicDir = path.join(root, 'public')
if (fs.existsSync(publicDir)) {
  fs.cpSync(publicDir, path.join(root, 'dist', 'renderer'), { recursive: true })
}
for (const file of ['main.js', 'main.css', 'index.html']) {
  const target = path.join(root, 'dist', 'renderer', file)
  const stat = fs.statSync(target)
  console.log(`[build] ${file} ${stat.size} bytes`)
}
