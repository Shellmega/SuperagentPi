import { defineTool } from '@earendil-works/pi-coding-agent';
import { Type } from '@earendil-works/pi-ai';
import type { DatabaseSync } from 'node:sqlite';
import type { Clock } from '../contracts/clock.ts';
import type { Command, RouterItem, TrustedExecutionContext } from '../contracts/commands.ts';
import { COMMAND_SCHEMA, checkSchema, validateCommand } from '../contracts/command-validation.ts';
import type { Schema } from '../contracts/command-validation.ts';
import { AppError, toAppError } from '../contracts/errors.ts';
import { newUlid } from '../contracts/ids.ts';
import { stableJson } from '../contracts/text.ts';
import { W2DRepository } from '../contracts/sql/w2-d-repository.ts';
import type { ToolAuditLog } from '../pi-adapter/tool-audit.ts';
import { createCommandFactsReader } from './command-facts-reader.ts';
import { InvokeLedger } from './invoke-ledger.ts';
import type { InvokeRecord, InvokeResponse } from './invoke-ledger.ts';
import { routerIdentity, validateRunStart } from './run-start.ts';
import type { RunStart } from './run-start.ts';
import { createModelAuthorization } from './model-authorization.ts';

export interface RouterArguments { batchId: string; attemptId: string; items: RouterItem[] }
const argumentsSchema: Schema = { type: 'object', additionalProperties: false, required: ['batchId', 'attemptId', 'items'], properties: {
  batchId: { type: 'string', minLength: 1, maxLength: 128 }, attemptId: { type: 'string', minLength: 1, maxLength: 128 },
  items: COMMAND_SCHEMA.oneOf![0].properties!.items,
} };
const parameters = Type.Unsafe<RouterArguments>(argumentsSchema);
const response = (details: Record<string, unknown>, isError = false): InvokeResponse => ({ content: [{ type: 'text', text: stableJson(details) }], details, ...(isError ? { isError: true } : {}) });

/** Host service owns SQL. The runner receives only its narrow tool implementation. */
export function createRouterTool(startInput: RunStart, options: { db: DatabaseSync; clock: Clock; audit: ToolAuditLog }) {
  const start = validateRunStart(startInput), trusted = routerIdentity(start), { db, clock, audit } = options;
  const ledger = new InvokeLedger(db, clock), d = new W2DRepository(db, clock, createCommandFactsReader(db));
  const authority = createModelAuthorization(db, clock);
  function auditedResult(args: unknown, result: InvokeResponse, verdict: 'ok' | 'rejected', code: string | null): InvokeResponse {
    try { audit.record('router_batch_decide', args, verdict, code); }
    catch {
      // Audit failure is independent of business commit. Do not retry the failed sink,
      // overwrite the durable receipt, or let Pi render a raw filesystem exception.
      return response({ message: 'Tool audit unavailable; contact the host before retrying.' }, true);
    }
    return result;
  }
  function executePrepared(record: InvokeRecord, executor: TrustedExecutionContext = record.trusted): InvokeResponse {
    if (record.response) return record.response;
    // The immutable command always stays the original. A takeover changes only current execution authority.
    const result = d.submitCommand(record.command, executor);
    if (record.command.kind !== 'submit_attempt') throw new AppError('E_VALIDATION', 'Invoke is not a router command');
    const attempt = db.prepare('SELECT submissions FROM batch_attempt WHERE id=?').get(record.command.attemptId);
    if (!attempt) throw new AppError('E_STALE_ATTEMPT', 'Attempt missing after command');
    const pendingTriggerIds = db.prepare(`SELECT t.id FROM batch_trigger b JOIN trigger t ON t.id=b.trigger_id
      WHERE b.batch_id=? AND t.disposition='pending' ORDER BY b.ordinal`).all(record.command.batchId).map(r => String(r.id));
    const remainingSubmissions = Math.max(0, 4 - Number(attempt.submissions));
    return ledger.complete(record, response({ ...result, remainingSubmissions, pendingTriggerIds,
      next: pendingTriggerIds.length && remainingSubmissions > 0 ? 'host_review_pending' : 'end_turn' }));
  }
  function invoke(toolCallId: string, value: unknown): InvokeResponse {
    try {
      checkSchema(argumentsSchema, value);
      const args = value as RouterArguments;
      if (start.binding.kind !== 'router' || args.batchId !== start.binding.batchId || args.attemptId !== start.binding.attemptId)
        throw new AppError('E_STALE_ATTEMPT', 'Model batch/attempt differs from host binding');
      authority.assertBound(start);
      const command: Command = { kind: 'submit_attempt', schemaVersion: 'w2.command.v1.5', commandId: newUlid(clock),
        actor: trusted.authenticatedActor, spaceId: start.spaceId, expected: { policyVersion: start.expected.policyVersion, scopeVersion: start.expected.scopeVersion },
        batchId: start.binding.batchId, attemptId: start.binding.attemptId, items: args.items };
      const normalized = validateCommand(command, trusted).command as Extract<Command, { kind: 'submit_attempt' }>;
      const normalizedArgs = { batchId: normalized.batchId, attemptId: normalized.attemptId, items: normalized.items };
      const record = ledger.prepare({ runId: start.runId, toolCallId, args: normalizedArgs, command: normalized, trusted });
      const result = executePrepared(record);
      const receipts = result.details.receipts as { state: string; code?: string }[];
      const rejected = receipts.find(r => r.state !== 'applied');
      return auditedResult(normalizedArgs, result, rejected ? 'rejected' : 'ok', rejected?.code ?? null);
    } catch (cause) {
      const error = toAppError(cause);
      return auditedResult(value, response(error.visibleToModel ? { code: error.code }
        : { message: 'Tool execution failed; contact the host.' }, true), 'rejected', error.code);
    }
  }
  return {
    definition: defineTool({ name: 'router_batch_decide', label: 'Router decisions',
      description: 'Submit decisions for the host-bound router attempt. next is scheduling advice only.', parameters,
      execute: async (toolCallId, args) => invoke(toolCallId, args) }),
    // Host-only. Explicit currentStart is required to execute under a successor owner.
    // An existing command retains origin_run_id; an intent not yet registered is first
    // executed by the current run, while its original run/identity remain in the ledger.
    replay(runId: string, toolCallId: string, options?: { currentStart: RunStart }) {
      const record = ledger.read(runId, toolCallId);
      if (!record) throw new AppError('E_NOT_FOUND', 'Invoke is not registered');
      if (options) {
        const current = validateRunStart(options.currentStart), executor = routerIdentity(current);
        const binding = record.trusted.routerBinding;
        if (current.spaceId !== record.command.spaceId || current.binding.kind !== 'router' || !binding ||
          current.binding.batchId !== binding.batchId || current.binding.attemptId !== binding.attemptId ||
          stableJson({ policyVersion: current.expected.policyVersion, scopeVersion: current.expected.scopeVersion }) !== stableJson(record.command.expected))
          throw new AppError('E_FORBIDDEN', 'Replay profile differs from original command scope');
        authority.assertBound(current);
        if (record.response) return record.response; // Reading an already cached response executes nothing.
        ledger.recordReplay(record, executor);
        return executePrepared(record, executor);
      }
      return executePrepared(record);
    },
    invoke,
  };
}
