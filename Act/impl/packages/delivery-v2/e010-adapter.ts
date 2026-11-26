/**
 * F1b E010 adapter: the only place the delivery shard touches E010 control/input/effect ports.
 *
 * It does not reimplement the repository. Each method delegates to an E010Repository whose
 * trusted ports were supplied by the host, so authorization, idempotency, label rules and the
 * operation receipts stay the frozen E010 implementation. Delivery effects are sealed as a full
 * inventory: the caller must enumerate every applicable member, never an empty "done" list.
 */
import type { EffectItemInput, EffectProof, E010Repository, OperationView, WriteContext } from '../contracts/sql/e010-repository.ts';

export interface DeliveryEffectInput {
  readonly deliveryId: string;
  readonly runNamespace: 'core' | 'service';
  readonly runId: string;
  readonly epoch: number;
  readonly taskId: string;
  readonly taskRevision: number;
  readonly assignmentId: string;
  readonly leaseEpoch: number;
}

export class E010Adapter {
  readonly #repo: E010Repository;

  constructor(repo: E010Repository) {
    this.#repo = repo;
  }

  submitInput(raw: unknown): OperationView { return this.#repo.submitInput(raw); }
  readOperation(operationId: string): OperationView { return this.#repo.readOperation(operationId); }
  readWriteContext(spaceId: string): WriteContext { return this.#repo.readWriteContext(spaceId); }
  publishQuestionOptions(input: { questionId: unknown; options: unknown; artifactId: unknown; optionsDigest: unknown }) {
    return this.#repo.publishQuestionOptions(input);
  }

  sealDeliveryInventory(input: {
    readonly operationId: string; readonly inventoryRef: string; readonly items: readonly DeliveryEffectInput[];
  }): { operationId: string; disposition: 'required' | 'not_applicable'; version: number; members: number } {
    // Only the items actually handed in are sealed. An empty list is legal only when the caller has
    // proved there is no applicable delivery; it is never produced by "the UI said done".
    const items: EffectItemInput[] = input.items.map(item => ({
      id: `eff-${item.deliveryId}`,
      goal: 'delivered',
      runNamespace: item.runNamespace,
      runId: item.runId,
      epoch: item.epoch,
      requestedRevision: item.taskRevision,
      assignmentId: item.assignmentId,
      leaseEpoch: item.leaseEpoch,
      deliveryId: item.deliveryId,
    }));
    return this.#repo.sealEffects({ operationId: input.operationId, domain: 'delivery', items, inventoryRef: input.inventoryRef });
  }

  /** Adoption is appended as a fact against the already sealed adoption domain item. */
  appendAdoptionProof(input: {
    readonly itemId: string; readonly artifactRef: string; readonly digest: string; readonly adoptedRevision: number;
  }): Record<string, unknown> {
    const proof: EffectProof = {
      itemId: input.itemId,
      state: 'settled',
      kind: 'adoption_recorded',
      artifactRef: input.artifactRef,
      digest: input.digest,
      adoptedRevision: input.adoptedRevision,
    };
    return this.#repo.appendEffect(proof);
  }

  /** Seal the adoption domain for a Task-bound operation with its original assignment/lease. */
  sealAdoptionForOperation(input: {
    readonly operationId: string; readonly runId: string; readonly epoch: number;
    readonly assignmentId: string; readonly leaseEpoch: number; readonly requestedRevision: number; readonly workItemId?: string;
  }): { readonly itemId: string; readonly members: number } {
    const itemId = `adopt-${input.operationId}`;
    const sealed = this.#repo.sealEffects({
      operationId: input.operationId,
      domain: 'adoption',
      inventoryRef: `f1b:adoption:${input.operationId}`,
      items: [{
        id: itemId, goal: 'adopted', runNamespace: 'core', runId: input.runId, epoch: input.epoch,
        assignmentId: input.assignmentId, leaseEpoch: input.leaseEpoch, requestedRevision: input.requestedRevision,
        ...(input.workItemId === undefined ? {} : { workItemId: input.workItemId }),
      }],
    });
    return { itemId, members: sealed.members };
  }

  sealAdoptionInventory(input: {
    readonly operationId: string; readonly inventoryRef: string; readonly items: readonly DeliveryEffectInput[];
  }): { operationId: string; disposition: 'required' | 'not_applicable'; version: number; members: number } {
    return this.#repo.sealEffects({
      operationId: input.operationId,
      domain: 'adoption',
      inventoryRef: input.inventoryRef,
      items: input.items.map(item => ({
        id: `adopt-${item.deliveryId}`,
        goal: 'adopted',
        runNamespace: item.runNamespace,
        runId: item.runId,
        epoch: item.epoch,
        requestedRevision: item.taskRevision,
        assignmentId: item.assignmentId,
        leaseEpoch: item.leaseEpoch,
        deliveryId: item.deliveryId,
      })),
    });
  }
}
