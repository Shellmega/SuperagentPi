import fs from 'node:fs'
import path from 'node:path'

const enabled = process.env.SAP_LAB_DEBUG_LOG === '1'

export function debugLog(stage: string, detail?: unknown): void {
  if (!enabled) return
  try {
    const dir = path.join(process.cwd(), 'artifacts')
    fs.mkdirSync(dir, { recursive: true })
    const line = `${new Date().toISOString()} ${stage}${
      detail === undefined ? '' : ` ${JSON.stringify(detail)}`
    }\n`
    fs.appendFileSync(path.join(dir, 'debug.log'), line, 'utf8')
  } catch {
    // Diagnostics must never change app behavior.
  }
}
