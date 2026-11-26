import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { AppError } from '../contracts/errors.ts';
import { sha256Hex } from '../contracts/text.ts';
import type { RunStart } from './run-start.ts';

export interface SessionRecord {
  runId: string; sessionId: string; sessionFile?: string; historyCreated: boolean; stopped: boolean;
  parentRunId?: string; sourceDigest?: string; forked: boolean; finalSha256?: string;
}
/** Host-owned registry; sourceSessionRef is a registered run identity, never a path. */
export class SessionStore {
  readonly #root: string;
  constructor(root: string) { this.#root = resolve(root); mkdirSync(join(this.#root, 'sessions'), { recursive: true }); }
  #directory(runId: string) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(runId)) throw new AppError('E_PATH_INVALID', 'Invalid session reference');
    return join(this.#root, 'sessions', runId);
  }
  record(runId: string): SessionRecord {
    const path = join(this.#directory(runId), 'record.json');
    if (!existsSync(path)) throw new AppError('E_NOT_FOUND', 'Session reference is not registered');
    const value = JSON.parse(readFileSync(path, 'utf8')) as SessionRecord;
    if (value.runId !== runId || (value.sessionFile && dirname(resolve(value.sessionFile)) !== this.#directory(runId)))
      throw new AppError('E_EVIDENCE_INVALID', 'Session registry binding mismatch');
    return value;
  }
  #save(record: SessionRecord) { writeFileSync(join(this.#directory(record.runId), 'record.json'), JSON.stringify(record, null, 2) + '\n'); }
  prepare(start: RunStart, cwd: string): SessionManager {
    let parent: SessionRecord | undefined;
    if (start.sourceSessionRef) {
      parent = this.record(start.sourceSessionRef);
      if (!parent.stopped) throw new AppError('E_FORBIDDEN', 'Source session is still live');
      if (parent.historyCreated) {
        if (!parent.sessionFile || !existsSync(parent.sessionFile)) throw new AppError('E_EVIDENCE_INVALID', 'Source session is missing');
        const bytes = readFileSync(parent.sessionFile);
        this.#header(bytes, parent.sessionId);
        if (!parent.finalSha256 || sha256Hex(bytes) !== parent.finalSha256) throw new AppError('E_EVIDENCE_INVALID', 'Source session changed');
      } else if (parent.sessionFile && existsSync(parent.sessionFile)) {
        throw new AppError('E_EVIDENCE_INVALID', 'Unexpected source history');
      }
    }
    const directory = this.#directory(start.runId);
    if (existsSync(directory)) throw new AppError('E_IDEMPOTENCY_CONFLICT', 'Run already owns a session directory');
    mkdirSync(directory);
    const forked = parent?.historyCreated === true;
    const manager = forked ? SessionManager.forkFrom(parent!.sessionFile!, cwd, directory) : SessionManager.create(cwd, directory);
    this.#save({ runId: start.runId, sessionId: manager.getSessionId(), sessionFile: manager.getSessionFile(),
      historyCreated: !!manager.getSessionFile() && existsSync(manager.getSessionFile()!), stopped: false, forked,
      ...(parent ? { parentRunId: parent.runId, ...(forked ? { sourceDigest: parent.finalSha256 } : {}) } : {}) });
    return manager;
  }
  #header(bytes: Buffer, id: string) {
    try {
      const header = JSON.parse(bytes.toString('utf8').split('\n')[0]);
      if (header.type !== 'session' || header.id !== id) throw new Error('header');
    } catch { throw new AppError('E_EVIDENCE_INVALID', 'Empty or invalid session header'); }
  }
  checkpoint(runId: string): SessionRecord {
    const record = this.record(runId);
    if (!record.stopped) {
      record.historyCreated = !!record.sessionFile && existsSync(record.sessionFile);
      this.#save(record); // Live files carry no final hash.
    }
    return record;
  }
  /** Caller must have aborted and disposed the SDK before sealing. */
  sealStopped(runId: string): SessionRecord {
    const record = this.record(runId);
    if (record.stopped) return record;
    record.stopped = true; record.historyCreated = !!record.sessionFile && existsSync(record.sessionFile);
    if (record.historyCreated) {
      const bytes = readFileSync(record.sessionFile!); this.#header(bytes, record.sessionId);
      record.finalSha256 = sha256Hex(bytes);
    }
    this.#save(record); return record;
  }
}
