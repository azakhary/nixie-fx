/** Record only actual committed samples. Display frames read these without
 * quantizing their timestamps to the preview frame rate. */
export interface ComponentInputSample<T> {
  readonly time: number;
  readonly value: T;
}

export interface ComponentInputHistory<T> {
  readonly samples: readonly ComponentInputSample<T>[];
  /** Call on committed ticks only. Returns a stable, deep-copied snapshot. */
  observe(time: number, snapshot: T): T;
  /** Last committed sample at or before the displayed time. */
  at(time: number): T | undefined;
  reset(): void;
}

/**
 * Snapshot a binding on the first tick and the first tick crossing each
 * threshold. Late arrivals coalesce missed thresholds at the observed time.
 * For playback, feed recorded samples using their original timestamps.
 */
export function createInputHistory<T>(
  thresholds: readonly number[],
): ComponentInputHistory<T> {
  for (const t of thresholds)
    if (!Number.isFinite(t) || t < 0)
      throw new Error("Invalid input threshold");
  const times = [...new Set(thresholds)].sort((a, b) => a - b);
  const samples: ComponentInputSample<T>[] = [];
  let next = 0;

  function find(time: number) {
    for (let i = samples.length - 1; i >= 0; --i)
      if (samples[i]!.time <= time) return samples[i];
  }

  return {
    samples,
    observe(time, snapshot) {
      if (!Number.isFinite(time) || time < 0)
        throw new Error("Invalid input sample time");
      const last = samples[samples.length - 1];
      if (last && time < last.time) {
        const entry = find(time);
        if (!entry) throw new Error("No recorded pose at this time");
        return entry.value;
      }
      if (last && (next === times.length || time < times[next]!))
        return last.value;
      const value = structuredClone(snapshot);
      while (next < times.length && time >= times[next]!) ++next;
      samples.push({ time, value });
      return value;
    },
    at: (time) => find(time)?.value,
    reset() {
      samples.length = next = 0;
    },
  };
}

export interface ComponentMarker {
  id: string;
  time: number;
}

/** One ledger per cast. Never emit during a seek, rehearsal or paused redraw.
 * A backwards scrub within the same loop cannot refire a marker. */
export function createMarkerLedger(markers: readonly ComponentMarker[]) {
  const ordered = markers
    .map(({ id, time }) => ({ id, time }))
    .sort((a, b) => a.time - b.time);
  const ids = new Set<string>();
  for (const marker of ordered) {
    if (
      !marker.id ||
      ids.has(marker.id) ||
      !Number.isFinite(marker.time) ||
      marker.time < 0
    )
      throw new Error("Invalid or duplicate component marker");
    ids.add(marker.id);
  }
  let next = 0;
  return {
    /** Call with emit=false to consume skipped markers silently. */
    advance(time: number, emit = true): string[] {
      if (!Number.isFinite(time)) throw new Error("Invalid marker time");
      const result: string[] = [];
      while (next < ordered.length && time >= ordered[next]!.time) {
        if (emit) result.push(ordered[next]!.id);
        ++next;
      }
      return result;
    },
    /** Call explicitly at loop boundaries and when returning to the pool. */
    reset() {
      next = 0;
    },
  };
}
