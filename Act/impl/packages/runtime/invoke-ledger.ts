import type { DatabaseSync } from 'node:sqlite';
import type { Clock } from '../contracts/clock.ts';
import type { Command, TrustedExecutionContext } from '../contracts/commands.ts';
import { AppError } from '../contracts/errors.ts';
import { validateCommand } from '../contracts/command-validation.ts';
import { jsonDigest, stableJson } from '../contracts/text.ts';
import { atomic } from '../contracts/sql/migrate.ts';
import { repositoryOperation } from '../contracts/sql/repository.ts';

export interface InvokeRecord {
  runId: string; toolCallId: string; argsDigest: string; commandId: string; command: Command;
  trusted: TrustedExecutionContext; trustedDigest: string; preparedAt: string; response?: InvokeResponse;
}
export interface InvokeResponse {
  content: { type: 'text'; text: string }[]; details: Record<string, unknown>; isError?: boolean;
}
export interface ReplayAuthorization {
  originalRunId: string; toolCallId: string; commandId: string; commandDigest: string;
  executor: TrustedExecutionContext; executorDigest: string; authorizedAt: string;
}
export const invokeKey = (runId: string, toolCallId: string) => `w3:invoke:${jsonDigest([runId, toolCallId])}`;
/** Host-owned durable intent. No model/network waits, no deletion on failure. */
export class InvokeLedger {
  readonly #db: DatabaseSync; readonly #clock: Clock;
  constructor(db: DatabaseSync, clock: Clock) { this.#db = db; this.#clock = clock; }
  read(runId: string, toolCallId: string): InvokeRecord | undefined {
    const row = repositoryOperation(() => this.#db.prepare('SELECT request_digest,receipt_json FROM idempotency WHERE key=?').get(invokeKey(runId, toolCallId)));
    if (!row) return;
    const record = JSON.parse(String(row.receipt_json)) as InvokeRecord;
    if (record.runId !== runId || record.toolCallId !== toolCallId || row.request_digest !== record.argsDigest ||
      record.trustedDigest !== jsonDigest(record.trusted) || record.commandId !== record.command.commandId || record.trusted.callerRunId !== runId)
      throw new AppError('E_EVIDENCE_INVALID', 'Invoke record integrity failure');
    validateCommand(record.command, record.trusted);
    if (record.command.kind !== 'submit_attempt' || jsonDigest({ batchId: record.command.batchId, attemptId: record.command.attemptId, items: record.command.items }) !== record.argsDigest)
      throw new AppError('E_EVIDENCE_INVALID', 'Invoke arguments differ from persisted command');
    return record;
  }
  prepare(input: { runId: string; toolCallId: string; args: unknown; command: Command; trusted: TrustedExecutionContext }): InvokeRecord {
    if (!input.toolCallId || input.toolCallId.length > 512 || input.trusted.callerRunId !== input.runId)
      throw new AppError('E_VALIDATION', 'Invalid invoke identity');
    const { command } = validateCommand(input.command, input.trusted), argsDigest = jsonDigest(input.args);
    return repositoryOperation(() => atomic(this.#db, () => {
      const old = this.read(input.runId, input.toolCallId);
      if (old) {
        if (old.argsDigest !== argsDigest) throw new AppError('E_DECISION_CONFLICT', 'Tool call identity reused with different parameters');
        return old;
      }
      const record: InvokeRecord = { runId: input.runId, toolCallId: input.toolCallId, argsDigest, commandId: command.commandId,
        command, trusted: structuredClone(input.trusted), trustedDigest: jsonDigest(input.trusted), preparedAt: new Date(this.#clock.now()).toISOString() };
      this.#db.prepare('INSERT INTO idempotency(key,request_digest,receipt_json,created_at) VALUES (?,?,?,?)')
        .run(invokeKey(record.runId, record.toolCallId), argsDigest, stableJson(record), record.preparedAt);
      return record;
    }));
  }
  /** Persist a separate execution authorization before replay; never rewrite original intent/identity. */
  recordReplay(record: InvokeRecord, executor: TrustedExecutionContext): ReplayAuthorization {
    validateCommand(record.command, executor);
    const original = record.trusted.routerBinding, current = executor.routerBinding;
    if (!original || !current || !executor.callerRunId || current.batchId !== original.batchId || current.attemptId !== original.attemptId ||
      stableJson(executor.authenticatedActor) !== stableJson(record.trusted.authenticatedActor) ||
      (executor.callerRunId === record.runId ? current.ownerEpoch !== original.ownerEpoch : current.ownerEpoch <= original.ownerEpoch))
      throw new AppError('E_FORBIDDEN', 'Replay execution identity is not a continuation of this attempt');
    return repositoryOperation(() => atomic(this.#db, () => {
      const persisted = this.read(record.runId, record.toolCallId);
      if (!persisted || stableJson(persisted.command) !== stableJson(record.command)) throw new AppError('E_EVIDENCE_INVALID', 'Replay intent changed');
      const identity = { originalRunId: record.runId, toolCallId: record.toolCallId, commandId: record.commandId,
        commandDigest: jsonDigest(record.command), executor: structuredClone(executor), executorDigest: jsonDigest(executor) };
      const key = `w3:invoke-replay:${jsonDigest([record.runId, record.toolCallId, identity.executorDigest])}`, digest = jsonDigest(identity);
      const old = this.#db.prepare('SELECT request_digest,receipt_json FROM idempotency WHERE key=?').get(key);
      if (old) {
        if (old.request_digest !== digest) throw new AppError('E_IDEMPOTENCY_CONFLICT', 'Replay authorization changed');
        return JSON.parse(String(old.receipt_json)) as ReplayAuthorization;
      }
      const authorization = { ...identity, authorizedAt: new Date(this.#clock.now()).toISOString() };
      this.#db.prepare('INSERT INTO idempotency(key,request_digest,receipt_json,created_at) VALUES (?,?,?,?)')
        .run(key, digest, stableJson(authorization), authorization.authorizedAt);
      return authorization;
    }));
  }
  complete(record: InvokeRecord, response: InvokeResponse): InvokeResponse {
    return repositoryOperation(() => atomic(this.#db, () => {
      const current = this.read(record.runId, record.toolCallId);
      if (!current || current.commandId !== record.commandId || current.argsDigest !== record.argsDigest)
        throw new AppError('E_EVIDENCE_INVALID', 'Invoke completion binding mismatch');
      if (current.response) return current.response;
      current.response = response;
      const changes = this.#db.prepare('UPDATE idempotency SET receipt_json=? WHERE key=? AND request_digest=?')
        .run(stableJson(current), invokeKey(record.runId, record.toolCallId), record.argsDigest).changes;
      if (changes !== 1) throw new AppError('E_EVIDENCE_INVALID', 'Invoke completion lost');
      return response;
    }));
  }
}
