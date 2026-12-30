/**
 * Limits how hard the app leans on the NAS, by watching how it copes.
 *
 * Concurrency creeps up while answers are quick, halves when they turn slow, and stops
 * altogether for a while after a timeout. A small NAS that is swapping gets worse with every
 * extra request, so waiting is the fastest way to get it back.
 */

export class Busy extends Error {}

interface Options {
  max: number;
  /** Answers slower than this, in ms, mean the NAS is struggling. */
  slow: number;
  /** First pause after a timeout, in ms. Doubles up to `maxPause`. */
  pause: number;
  maxPause: number;
  now?: () => number;
}

interface Job {
  start: () => void;
  drop: (e: Error) => void;
  signal?: AbortSignal;
}

export class Gate {
  limit = 2;
  active = 0;
  private urgent: Job[] = [];
  private normal: Job[] = [];
  private pausedUntil = 0;
  private failures = 0;
  private lastCut = 0;
  private o: Options;
  private now: () => number;

  constructor(o: Options) {
    this.o = o;
    this.now = o.now ?? Date.now;
  }

  get paused() {
    return this.now() < this.pausedUntil;
  }

  /**
   * Run `fn` when there's room. `signal` only removes work that hasn't started: cancelling
   * a running request would cost the NAS a new TLS handshake and save it nothing.
   */
  async run<T>(fn: () => Promise<T>, o: { urgent?: boolean; signal?: AbortSignal; failed: (e: unknown) => boolean }): Promise<T> {
    if (this.paused) throw new Busy();
    if (this.active >= Math.floor(this.limit))
      await new Promise<void>((start, drop) => (o.urgent ? this.urgent : this.normal).push({ start, drop, signal: o.signal }));
    else this.active++;
    const t0 = this.now();
    try {
      const r = await fn();
      this.succeeded(this.now() - t0, t0);
      return r;
    } catch (e) {
      if (o.failed(e)) this.tripped(t0);
      else this.succeeded(this.now() - t0, t0);
      throw e;
    } finally {
      this.active--;
      this.next();
    }
  }

  private succeeded(ms: number, began: number) {
    this.failures = 0;
    if (ms > this.o.slow) {
      // One cut per slow spell: ignore requests that began before the last cut.
      if (began < this.lastCut) return;
      this.lastCut = this.now();
      this.limit = Math.max(1, this.limit / 2);
    } else if (ms < this.o.slow / 2) this.limit = Math.min(this.o.max, this.limit + 0.25 / this.limit);
  }

  private tripped(began: number) {
    this.limit = 1;
    // Requests that failed together count as one failure.
    if (began < this.lastCut) return;
    this.lastCut = this.now();
    this.pausedUntil = this.now() + Math.min(this.o.maxPause, this.o.pause * 2 ** this.failures++);
    for (const j of [...this.urgent.splice(0), ...this.normal.splice(0)]) j.drop(new Busy());
  }

  private next() {
    while (this.active < Math.floor(this.limit)) {
      const j = this.urgent.shift() ?? this.normal.shift();
      if (!j) return;
      if (j.signal?.aborted) {
        j.drop(new Busy());
        continue;
      }
      this.active++;
      j.start();
    }
  }
}
