import type { Settings } from './settings';

/** The cap controls presentation only. Input and the fixed-step simulation still run each RAF. */
export function flightFrameLimit(setting: Settings['flightFrameRate'], touchOnlyDevice: boolean): number {
  if (setting === '30' || setting === '60') return Number(setting);
  return setting === 'auto' && touchOnlyDevice ? 30 : 0;
}

export class FramePacer {
  private next = -Infinity;
  private limit = 0;

  reset(): void { this.next = -Infinity; }

  due(now: number, limit: number): boolean {
    if (!limit) {
      this.reset();
      this.limit = 0;
      return true;
    }
    const period = 1000 / limit;
    if (limit !== this.limit || !Number.isFinite(this.next) || now + period < this.next) {
      this.limit = limit;
      this.next = now + period;
      return true;
    }
    // Keep fractional deadlines, including on 90/144 Hz screens. Resetting from the
    // actual callback timestamp would undershoot the requested rate on these screens.
    const late = now + 0.5 - this.next;
    if (late < 0) return false;
    this.next += period * (1 + Math.floor(late / period));
    return true;
  }
}
