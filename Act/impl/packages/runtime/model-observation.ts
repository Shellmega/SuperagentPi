/** Minimal SSE accounting. Retains only IDs and actual token counts, never model text. */
import type { ModelRequest } from './model-gateway.ts';
export interface ModelObservation {
  requestId: string; runId: string; status: number; complete: boolean; responseId?: string;
  toolCallIds: string[]; usage?: { inputTokens: number; outputTokens: number };
}
export interface ModelObserver {
  start(request: ModelRequest): void;
  finish(observation: ModelObservation): void;
}
export class SseObservation {
  #pending = ''; #decoder = new TextDecoder(); #done = false; #invalid = false;
  #responseId?: string; #toolIds = new Set<string>(); #usage?: ModelObservation['usage'];
  write(bytes: Uint8Array) {
    this.#pending += this.#decoder.decode(bytes, { stream: true });
    let index: number;
    while ((index = this.#pending.indexOf('\n')) >= 0) {
      const line = this.#pending.slice(0, index).trimEnd(); this.#pending = this.#pending.slice(index + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim(); if (data === '[DONE]') { this.#done = true; continue; }
      try {
        const value = JSON.parse(data);
        if (typeof value.id === 'string') this.#responseId = value.id;
        for (const choice of value.choices ?? []) for (const call of choice.delta?.tool_calls ?? []) if (typeof call.id === 'string') this.#toolIds.add(call.id);
        if (value.usage) {
          const { prompt_tokens: inputTokens, completion_tokens: outputTokens } = value.usage;
          if (![inputTokens, outputTokens].every(n => Number.isSafeInteger(n) && n >= 0) ||
            (this.#usage && (this.#usage.inputTokens !== inputTokens || this.#usage.outputTokens !== outputTokens))) this.#invalid = true;
          else this.#usage = { inputTokens, outputTokens };
        }
      } catch { this.#invalid = true; }
    }
    if (this.#pending.length > 4 * 1024 * 1024) { this.#pending = ''; this.#invalid = true; }
  }
  summary(requestId: string, runId: string, status: number): ModelObservation {
    return { requestId, runId, status, complete: status === 200 && this.#done && !this.#invalid,
      ...(this.#responseId ? { responseId: this.#responseId } : {}), toolCallIds: [...this.#toolIds],
      ...(this.#done && !this.#invalid && this.#usage ? { usage: this.#usage } : {}) };
  }
}
