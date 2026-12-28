import type { Scheduler } from "../../src/sync/engine";

interface Entry {
  readonly callback: () => void;
  readonly interval: boolean;
  readonly ms: number;
  due: number;
}

// Timers only fire when the test moves the clock, so a debounce never depends on a real wait.
export class ManualScheduler implements Scheduler {
  private clock = 0;
  private next = 1;
  private readonly entries = new Map<number, Entry>();

  setTimeout(callback: () => void, ms: number): unknown {
    const id = this.next++;
    this.entries.set(id, { callback, interval: false, ms, due: this.clock + ms });
    return id;
  }

  clearTimeout(handle: unknown): void {
    this.entries.delete(handle as number);
  }

  setInterval(callback: () => void, ms: number): unknown {
    const id = this.next++;
    this.entries.set(id, { callback, interval: true, ms, due: this.clock + ms });
    return id;
  }

  clearInterval(handle: unknown): void {
    this.entries.delete(handle as number);
  }

  get pending(): number {
    return this.entries.size;
  }

  advance(ms: number): void {
    const until = this.clock + ms;
    for (;;) {
      const due = [...this.entries].filter(([, entry]) => entry.due <= until).sort((left, right) => left[1].due - right[1].due)[0];
      if (due === undefined) break;
      const [id, entry] = due;
      if (entry.interval) entry.due += entry.ms;
      else this.entries.delete(id);
      this.clock = entry.due;
      entry.callback();
    }
    this.clock = until;
  }
}
