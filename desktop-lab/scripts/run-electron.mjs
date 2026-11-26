#!/usr/bin/env node
/**
 * Launch the lab's local Electron binary.
 *
 * Why a launcher:
 *  - This environment exports ELECTRON_RUN_AS_NODE=1, which turns electron.exe
 *    into plain Node and would never open a window.
 *  - On this Windows host Chromium's OS sandbox exits with 0x80000003
 *    (STATUS_BREAKPOINT) even with full host access. The renderer boundary
 *    (contextIsolation + sandbox:true + nodeIntegration:false) is unchanged.
 *    Set SAP_LAB_TRY_CHROMIUM_SANDBOX=1 to try the OS sandbox first and fall
 *    back; set SAP_LAB_REQUIRE_CHROMIUM_SANDBOX=1 to require it and fail closed.
 */
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const electronPath = require('electron')
const passthrough = process.argv.slice(2)
const STATUS_BREAKPOINT = 2147483651
const env = { ...process.env }
delete env.ELECTRON_RUN_AS_NODE
const appEntry = 'dist-electron/electron/main.js'

function launch(extraSwitches, label) {
  const args = [...extraSwitches, appEntry, ...passthrough]
  console.log(`[lab] ${label}: electron ${args.join(' ')}`)
  return spawnSync(electronPath, args, {
    stdio: 'inherit',
    env,
    windowsHide: false,
  })
}

const requireSandbox = env.SAP_LAB_REQUIRE_CHROMIUM_SANDBOX === '1'
const trySandbox = requireSandbox || env.SAP_LAB_TRY_CHROMIUM_SANDBOX === '1'

let result
if (trySandbox) {
  result = launch([], 'Chromium sandbox attempt')
  if (result.status === STATUS_BREAKPOINT && !requireSandbox) {
    console.warn(
      '[lab] Chromium OS sandbox unavailable (0x80000003); retrying with --no-sandbox.',
    )
    result = launch(['--no-sandbox'], 'fallback')
  }
} else {
  console.warn(
    '[lab] This lab host cannot initialize Chromium OS sandbox (0x80000003). Launching with --no-sandbox.',
  )
  console.warn(
    '[lab] Renderer isolation stays on: contextIsolation=true, nodeIntegration=false, webPreferences.sandbox=true.',
  )
  result = launch(['--no-sandbox'], 'lab launch')
}

if (result.error) {
  console.error(`[lab] failed to launch electron: ${result.error.message}`)
  process.exit(1)
}
process.exit(result.status ?? 1)
