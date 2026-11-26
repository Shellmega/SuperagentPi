import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/** Keep this connection open until the host exits. No application table is locked. */
export function acquireActDataOwner(dataRoot) {
  fs.mkdirSync(dataRoot, { recursive: true })
  const owner = new DatabaseSync(path.join(dataRoot, 'host-owner.sqlite'))
  try {
    owner.exec('PRAGMA busy_timeout=0')
    owner.exec('BEGIN IMMEDIATE')
    return owner
  } catch (error) {
    owner.close()
    if (error?.errcode === 5 || error?.errcode === 6) {
      throw new Error('E_ACT_DATA_IN_USE: another Act host owns ' + dataRoot, { cause: error })
    }
    throw error
  }
}
