/**
 * Clock 端口（D13）。业务代码只接受 Clock，不允许直接 Date.now()/setTimeout()。
 * SystemClock 是唯一允许触碰真实时钟的实现；ManualClock 用于测试快进。
 */

export interface Clock {
  now(): number;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

export class SystemClock implements Clock {
  now(): number {
    return Date.now();
  }

  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(abortError());
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, Math.max(0, ms));
      const onAbort = (): void => {
        clearTimeout(timer);
        reject(abortError());
      };
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
}

interface ManualTimer {
  readonly due: number;
  readonly seq: number;
  readonly resolve: () => void;
  readonly reject: (reason: unknown) => void;
  readonly signal: AbortSignal | undefined;
  readonly onAbort: (() => void) | undefined;
}

export class ManualClock implements Clock {
  #now: number;
  #seq = 0;
  #timers: ManualTimer[] = [];
  #advancing = false;

  constructor(start = Date.UTC(2026, 0, 1, 0, 0, 0)) {
    this.#now = start;
  }

  now(): number {
    return this.#now;
  }

  get pendingTimers(): number {
    return this.#timers.length;
  }

  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(abortError());
    return new Promise<void>((resolve, reject) => {
      const timer: ManualTimer = {
        due: this.#now + Math.max(0, ms),
        seq: (this.#seq += 1),
        resolve,
        reject,
        signal,
        onAbort: signal ? (): void => {
          this.#timers = this.#timers.filter((candidate) => candidate !== timer);
          reject(abortError());
        } : undefined,
      };
      if (signal && timer.onAbort) {
        signal.addEventListener("abort", timer.onAbort, { once: true });
      }
      this.#timers.push(timer);
    });
  }

  /** 同步快进仅唤醒当前已登记的等待者；连续 await / 退避链使用 advanceAsync。 */
  advance(ms: number): void {
    if (this.#advancing) throw new Error("ManualClock advance already in progress");
    if (!Number.isFinite(ms) || ms < 0) throw new RangeError("advance(ms) expects a finite non-negative number");
    const target = this.#now + ms;
    for (;;) {
      const due = this.#timers.filter((timer) => timer.due <= target).sort(compareTimers)[0];
      if (due === undefined) break;
      this.#timers = this.#timers.filter((timer) => timer !== due);
      this.#now = due.due;
      if (due.signal && due.onAbort) due.signal.removeEventListener("abort", due.onAbort);
      due.resolve();
    }
    this.#now = target;
  }

  /** 逐个到期推进，排空 Promise 续接后再寻找下一个等待者；不等待真实时间。 */
  async advanceAsync(ms: number, maxTimers = 100_000): Promise<void> {
    if (!Number.isFinite(ms) || ms < 0) throw new RangeError("advanceAsync expects a finite non-negative number");
    if (!Number.isSafeInteger(maxTimers) || maxTimers < 1) throw new RangeError("invalid timer limit");
    if (this.#advancing) throw new Error("ManualClock advance already in progress");
    this.#advancing = true;
    const target = this.#now + ms;
    let count = 0;
    try {
      // setImmediate 排在 Promise 微任务之后，也允许多层 await 完成续接。
      await new Promise<void>((resolve) => setImmediate(resolve));
      for (;;) {
        const due = this.#timers.filter((timer) => timer.due <= target).sort(compareTimers)[0];
        if (!due) break;
        if (++count > maxTimers) throw new Error("ManualClock timer limit exceeded (possible zero-delay loop)");
        this.#timers = this.#timers.filter((timer) => timer !== due);
        this.#now = due.due;
        if (due.signal && due.onAbort) due.signal.removeEventListener("abort", due.onAbort);
        due.resolve();
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      this.#now = target;
    } finally {
      this.#advancing = false;
    }
  }

  /** 直接设置时钟读数（不唤醒等待者），用于夹具构造固定时间。 */
  set(epochMs: number): void {
    if (this.#advancing) throw new Error("ManualClock advance already in progress");
    if (!Number.isFinite(epochMs)) throw new RangeError("set(epochMs) expects a finite number");
    this.#now = epochMs;
  }

  /** 丢弃所有等待者（测试清理用）。 */
  reset(start = Date.UTC(2026, 0, 1, 0, 0, 0)): void {
    if (this.#advancing) throw new Error("ManualClock advance already in progress");
    for (const timer of this.#timers) {
      if (timer.signal && timer.onAbort) timer.signal.removeEventListener("abort", timer.onAbort);
      timer.reject(new Error("ManualClock reset"));
    }
    this.#timers = [];
    this.#now = start;
    this.#seq = 0;
  }
}

function compareTimers(a: ManualTimer, b: ManualTimer): number {
  if (a.due !== b.due) return a.due - b.due;
  return a.seq - b.seq;
}

function abortError(): Error {
  const error = new Error("The operation was aborted");
  error.name = "AbortError";
  return error;
}

/** 让 Promise 在微任务队列中推进（不引入墙钟等待）。 */
export function tick(): Promise<void> {
  return Promise.resolve();
}
