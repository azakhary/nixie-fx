/**
 * Painter's order of single meshes in Three: `ranks` upwards, then `depths`
 * from far to near, then the index. Sorts `order[start, end)` in place, stable
 * and without allocating.
 */
export function sortInstances(
  order: Uint32Array,
  scratch: Uint32Array,
  start: number,
  end: number,
  ranks: Float64Array,
  depths: Float64Array,
): void {
  const run = 12;
  for (let low = start; low < end; low += run) {
    const high = Math.min(low + run, end);
    for (let i = low + 1; i < high; i++) {
      const value = order[i]!;
      let at = i;
      while (at > low && after(order[at - 1]!, value, ranks, depths)) {
        order[at] = order[at - 1]!;
        at--;
      }
      order[at] = value;
    }
  }
  let from = order;
  let to = scratch;
  for (let size = run; size < end - start; size *= 2) {
    for (let low = start; low < end; low += size * 2) {
      const middle = Math.min(low + size, end);
      const high = Math.min(low + size * 2, end);
      let left = low;
      let right = middle;
      for (let at = low; at < high; at++) {
        const takeRight =
          left >= middle ||
          (right < high && after(from[left]!, from[right]!, ranks, depths));
        to[at] = takeRight ? from[right++]! : from[left++]!;
      }
    }
    const swap = from;
    from = to;
    to = swap;
  }
  if (from !== order) for (let i = start; i < end; i++) order[i] = from[i]!;
}

function after(
  a: number,
  b: number,
  ranks: Float64Array,
  depths: Float64Array,
): boolean {
  const rank = ranks[a]! - ranks[b]!;
  if (rank !== 0) return rank > 0;
  const depth = depths[b]! - depths[a]!;
  return depth !== 0 ? depth > 0 : a > b;
}
