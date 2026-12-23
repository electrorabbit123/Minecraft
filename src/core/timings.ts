/** Smoothed durations of named pieces of work. */
export class Timings {
  private readonly average = new Map<string, number>();

  /** Runs `work` and counts its time under `name`. */
  measure<T>(name: string, work: () => T): T {
    const start = performance.now();
    const result = work();
    const ms = performance.now() - start;
    const old = this.average.get(name);
    this.average.set(name, old === undefined ? ms : old + (ms - old) * 0.05);
    return result;
  }

  entries(): [string, number][] {
    return [...this.average];
  }
}
