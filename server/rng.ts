/**
 * Deterministic PRNG mirroring numpy.random.default_rng usage for reproducible simulations.
 */
export class SeededRandom {
  private state: number;

  constructor(seed: number) {
    this.state = seed >>> 0;
  }

  /** Returns float in [0, 1). */
  random(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(this.state ^ (this.state >>> 15), 1 | this.state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  uniform(min: number, max: number): number {
    return min + this.random() * (max - min);
  }

  normal(mean = 0, std = 1): number {
    const u1 = Math.max(this.random(), 1e-12);
    const u2 = this.random();
    const z0 = Math.sqrt(-2.0 * Math.log(u1)) * Math.cos(2.0 * Math.PI * u2);
    return mean + z0 * std;
  }

  exponential(scale = 1): number {
    const u = Math.max(this.random(), 1e-12);
    return -scale * Math.log(u);
  }

  choice<T>(items: T[]): T {
    return items[Math.floor(this.random() * items.length)];
  }
}

export function clip(val: number, min: number, max?: number): number {
  if (val < min) return min;
  if (max !== undefined && val > max) return max;
  return val;
}
