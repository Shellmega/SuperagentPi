/**
 * F1b ingress authority.
 *
 * A delivery envelope names an operation, an event and a run. Before the host persists or sends it,
 * the current database must still prove that this operation produced this event for a run that owns
 * the delivery: Task revision/assignment/lease for a Worker, service activity/epoch/thread for a
 * service Router. A stale envelope is refused here, before any inbox record or Pi context exists.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { Clock } from '../contracts/clock.ts';
import { AppError } from '../contracts/errors.ts';
import type { DeliveryEnvelope } from './envelope.ts';

export function assertDeliveryAuthority(db: DatabaseSync, clock: Clock, envelope: DeliveryEnvelope): void {
  const operation = db.prepare(
    `SELECT o.id,o.space_id,o.thread_id,o.task_id,o.task_revision,o.kind,o.action,o.intent_id,s.event_id
       FROM api_operation o LEFT JOIN input_submission s ON s.id=o.input_id WHERE o.id=?`,
  ).get(envelope.operationId) as
    | { id: string; space_id: string; thread_id: string | null; task_id: string | null; task_revision: number | null; kind: string; action: string | null; intent_id: string | null; event_id: string | null }
    | undefined;
  if (!operation) {
    throw new AppError('E_NOT_FOUND', 'Delivery operation is not registered', { details: { reason: 'delivery-operation', operationId: envelope.operationId } });
  }
  if (String(operation.space_id) !== envelope.spaceId) {
    throw new AppError('E_FORBIDDEN', 'Delivery envelope does not belong to its operation/event', {
      details: { reason: 'delivery-operation-binding', operationId: envelope.operationId },
    });
  }
  // A control-produced input (revise) has no input_submission on the operation; its event is named
  // by the durable intent and must be the exact one. Ordinary inputs keep the strict event check.
  if (String(operation.kind) === 'control') {
    if (String(operation.action) !== 'revise' || operation.intent_id === null) {
      throw new AppError('E_FORBIDDEN', 'Only a revise operation may carry a control-produced input', {
        details: { reason: 'delivery-control-action', action: String(operation.action ?? '') },
      });
    }
    const intent = db.prepare('SELECT payload_json FROM control_intent WHERE id=?').get(String(operation.intent_id)) as { payload_json?: string } | undefined;
    let inputEventId = '';
    try { inputEventId = String((JSON.parse(String(intent?.payload_json ?? '{}')) as { inputEventId?: unknown }).inputEventId ?? ''); } catch { inputEventId = ''; }
    if (inputEventId === '' || inputEventId !== envelope.eventId) {
      throw new AppError('E_FORBIDDEN', 'Delivery event is not the one this revise intent produced', {
        details: { reason: 'delivery-control-event', operationId: envelope.operationId },
      });
    }
    const row = db.prepare('SELECT revision FROM task WHERE id=?').get(String(operation.task_id)) as { revision?: number } | undefined;
    if (!row || Number(row.revision) !== Number(envelope.subject.taskRevision)) {
      throw new AppError('E_STALE_REVISION', 'Revision delivery does not target the current Task revision', {
        details: { reason: 'delivery-control-revision', expected: Number(row?.revision ?? -1), actual: Number(envelope.subject.taskRevision ?? -1) },
      });
    }
    requireTaskDeliveryOpen(db, envelope);
    return;
  }
  if (String(operation.event_id) !== envelope.eventId) {
    throw new AppError('E_FORBIDDEN', 'Delivery envelope does not belong to its operation/event', {
      details: { reason: 'delivery-operation-binding', operationId: envelope.operationId },
    });
  }
  if (envelope.recipient.runNamespace === 'service') {
    const row = db.prepare(
      `SELECT r.id,r.owner_epoch,r.activity_id,a.space_id,a.thread_id,a.owner_epoch AS activity_epoch,a.kind,
              COALESCE((SELECT f.state FROM service_run_fact f WHERE f.run_id=r.id ORDER BY version DESC LIMIT 1),'starting') AS state
         FROM service_run r JOIN service_activity a ON a.id=r.activity_id WHERE r.id=?`,
    ).get(envelope.recipient.runId) as Record<string, unknown> | undefined;
    if (!row) throw new AppError('E_NOT_FOUND', 'Service run is not registered', { details: { reason: 'delivery-service-run' } });
    if (String(row.state) !== 'ready') {
      throw new AppError('E_CAPABILITY_UNAVAILABLE', 'Service run is not ready; delivery is withdrawn', { details: { reason: 'delivery-service-state', state: String(row.state) } });
    }
    if (Number(row.owner_epoch) !== Number(envelope.recipient.ownerEpoch)) {
      throw new AppError('E_STALE_EPOCH', 'Service run owner epoch moved', {
        details: { reason: 'delivery-service-epoch', expected: envelope.recipient.ownerEpoch, actual: Number(row.owner_epoch) },
      });
    }
    if (Number(row.activity_epoch) !== Number(envelope.recipient.ownerEpoch)) {
      throw new AppError('E_STALE_EPOCH', 'Service activity epoch moved', { details: { reason: 'delivery-activity-epoch' } });
    }
    if (String(row.space_id) !== envelope.spaceId || String(row.thread_id) !== String(operation.thread_id)) {
      throw new AppError('E_FORBIDDEN', 'Service activity thread does not own this operation event', {
        details: { reason: 'delivery-service-thread' },
      });
    }
    if (operation.task_id !== null) {
      throw new AppError('E_VALIDATION', 'A service Router delivery must not carry a task operation', { details: { reason: 'delivery-service-task' } });
    }
    return;
  }
  if (!envelope.recipient.assignmentId) {
    throw new AppError('E_VALIDATION', 'Worker delivery requires an assignment', { details: { reason: 'delivery-assignment-missing' } });
  }
  const assignment = db.prepare(
    `SELECT a.id,a.task_id,a.run_id,a.lease_epoch,a.lease_until,a.status,t.revision,t.closed_at,t.space_id,
            COALESCE((SELECT r.state FROM w2f_run r WHERE r.id=a.run_id),'missing') AS run_state
       FROM assignment a JOIN task t ON t.id=a.task_id WHERE a.id=?`,
  ).get(envelope.recipient.assignmentId) as Record<string, unknown> | undefined;
  if (!assignment) throw new AppError('E_NOT_FOUND', 'Worker assignment is not registered', { details: { reason: 'delivery-assignment' } });
  if (String(assignment.task_id) !== String(envelope.subject.taskId)
    || String(assignment.run_id) !== envelope.recipient.runId
    || String(assignment.space_id) !== envelope.spaceId) {
    throw new AppError('E_FORBIDDEN', 'Assignment does not own this delivery', { details: { reason: 'delivery-assignment-binding' } });
  }
  if (!['active', 'recovering'].includes(String(assignment.status))) {
    throw new AppError('E_STALE_EPOCH', 'Assignment is not active', { details: { reason: 'delivery-assignment-status', status: String(assignment.status) } });
  }
  if (Number(assignment.lease_epoch) !== Number(envelope.recipient.leaseEpoch)) {
    throw new AppError('E_STALE_EPOCH', 'Assignment lease epoch moved', {
      details: { reason: 'delivery-lease-epoch', expected: envelope.recipient.leaseEpoch, actual: Number(assignment.lease_epoch) },
    });
  }
  if (Date.parse(String(assignment.lease_until)) <= clock.now()) {
    throw new AppError('E_STALE_EPOCH', 'Assignment lease expired', { details: { reason: 'delivery-lease-expired' } });
  }
  if (assignment.closed_at !== null) throw new AppError('E_STALE_CONTEXT', 'Task is closed', { details: { reason: 'delivery-task-closed' } });
  if (Number(assignment.revision) !== Number(envelope.subject.taskRevision)) {
    throw new AppError('E_STALE_REVISION', 'Task revision moved after this delivery was created', {
      details: { reason: 'delivery-task-revision', expected: envelope.subject.taskRevision, actual: Number(assignment.revision) },
    });
  }
  if (String(assignment.run_state) !== 'ready') {
    throw new AppError('E_CAPABILITY_UNAVAILABLE', 'Worker run is not ready; delivery is withdrawn', {
      details: { reason: 'delivery-worker-state', state: String(assignment.run_state) },
    });
  }
  if (operation.task_id !== null && String(operation.task_id) !== String(envelope.subject.taskId)) {
    throw new AppError('E_FORBIDDEN', 'Operation task differs from the delivery subject', { details: { reason: 'delivery-operation-task' } });
  }
  requireTaskDeliveryOpen(db, envelope);
}

/**
 * Paused/cancelled/closed Tasks withdraw new Worker deliveries. The check is additive: it never
 * lets an envelope through that the assignment/run checks above would have refused.
 */
function requireTaskDeliveryOpen(db: DatabaseSync, envelope: DeliveryEnvelope): void {
  if (envelope.subject.taskId === undefined) return;
  const task = db.prepare('SELECT control_mode,closed_at FROM task WHERE id=?').get(String(envelope.subject.taskId)) as
    | { control_mode?: string; closed_at?: string | null }
    | undefined;
  if (!task) throw new AppError('E_NOT_FOUND', 'Task is not registered', { details: { reason: 'delivery-task', taskId: String(envelope.subject.taskId) } });
  if (task.closed_at !== null && task.closed_at !== undefined) {
    throw new AppError('E_STALE_CONTEXT', 'Task is closed; delivery is withdrawn', { details: { reason: 'delivery-task-closed' } });
  }
  if (task.control_mode === 'pause' || task.control_mode === 'cancel') {
    throw new AppError('E_CAPABILITY_UNAVAILABLE', 'Task control mode withdraws delivery', {
      details: { reason: 'delivery-control-mode', controlMode: String(task.control_mode) },
    });
  }
}
