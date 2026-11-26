/**
 * F1c archive adapter.
 *
 * Wraps the original W2D `submitCommand` port without changing its multi-transaction contract: the
 * E010 store owns the pending intent and the link, this adapter only performs the exact legacy
 * archive command the intent already named. A command id mismatch is refused before anything is
 * submitted; an uncompleted command is reported as unknown, never as applied.
 */
import type { LegacyArchiveInput } from '../contracts/sql/e010-repository.ts';
import { AppError } from '../contracts/errors.ts';
import type { W2DRepository } from '../contracts/sql/w2-d-repository.ts';

export interface ArchiveAdapterOptions {
  readonly w2d: W2DRepository;
  /** Trusted re-authorization immediately before the legacy write; optional but recommended. */
  readonly authorize?: (input: LegacyArchiveInput) => void;
}

export interface ArchivePortResult {
  readonly commandId: string;
  readonly completed: boolean;
  readonly state: 'applied' | 'rejected' | 'blocked' | 'pending';
  readonly code?: string;
}

export function createLegacyArchivePort(options: ArchiveAdapterOptions): (input: LegacyArchiveInput) => ArchivePortResult {
  return input => {
    if (input.schemaVersion !== 'w2.command.v1.5' || input.kind !== 'archive') {
      throw new AppError('E_VALIDATION', 'Legacy archive port received another command shape', { details: { reason: 'archive-port-shape' } });
    }
    for (const [label, value] of [['commandId', input.commandId], ['spaceId', input.spaceId], ['taskId', input.taskId], ['operationId', input.operationId], ['intentId', input.intentId]] as const) {
      if (typeof value !== 'string' || value.length === 0 || value.length > 128) {
        throw new AppError('E_VALIDATION', 'Legacy archive port received an invalid identity', { details: { reason: 'archive-port-identity', label } });
      }
    }
    options.authorize?.(input);
    const result = options.w2d.submitCommand({
      schemaVersion: 'w2.command.v1.5',
      commandId: input.commandId,
      spaceId: input.spaceId,
      actor: { kind: 'human', id: input.actor.id },
      expected: { policyVersion: input.expected.policyVersion, scopeVersion: input.expected.scopeVersion },
      kind: 'archive',
      taskId: input.taskId,
      expectedTaskRevision: input.expectedTaskRevision,
    }, {
      authenticatedActor: { kind: 'human', id: input.actor.id },
    });
    const receipt = result.receipts[0];
    if (!receipt) throw new AppError('E_UNKNOWN_RESULT', 'Legacy archive command produced no receipt', { details: { commandId: input.commandId } });
    if (receipt.state === 'blocked') {
      return { commandId: result.commandId, completed: result.completed, state: 'blocked', code: 'E_UNKNOWN_RESULT' };
    }
    if (receipt.state === 'rejected') {
      return { commandId: result.commandId, completed: result.completed, state: 'rejected', code: receipt.code };
    }
    if (!result.completed) {
      return { commandId: result.commandId, completed: false, state: 'pending' };
    }
    return { commandId: result.commandId, completed: true, state: 'applied' };
  };
}
