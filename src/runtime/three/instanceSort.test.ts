import { describe, expect, it } from "vitest";
import { sortInstances } from "./instanceSort";

describe("sortInstances", () => {
  it("orders like single meshes: rank, then far to near, then index", () => {
    let seed = 7;
    const dice = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    for (const count of [0, 1, 5, 12, 13, 40, 97, 500]) {
      const ranks = new Float64Array(count).map(() => Math.floor(dice() * 3));
      const depths = new Float64Array(count).map(() => Math.floor(dice() * 20));
      const start = Math.min(count, 3);
      const order = new Uint32Array(count).map((_, i) => i);
      sortInstances(order, new Uint32Array(count), start, count, ranks, depths);
      const expected = [...order.keys()]
        .slice(start)
        .sort(
          (a, b) => ranks[a]! - ranks[b]! || depths[b]! - depths[a]! || a - b,
        );
      expect([...order]).toEqual([0, 1, 2].slice(0, start).concat(expected));
    }
  });
});
