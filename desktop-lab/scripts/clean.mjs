#!/usr/bin/env node
import fs from 'node:fs/promises'
import path from 'node:path'

const root = process.cwd()
for (const dir of ['dist', 'dist-electron']) {
  await fs.rm(path.join(root, dir), { recursive: true, force: true })
  console.log(`removed ${dir}/`)
}
