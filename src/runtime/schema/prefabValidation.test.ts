import { describe, expect, it } from "vitest";
import { VFX_EFFECT_COMPONENT_COUNT_LIMIT } from "../../engine/effectComponents";
import { sampleSlotChannel } from "../../engine/effectSlots";
import { createGpuSimulation } from "../../engine/particleSimulation";
import {
  cloneParticleEffect,
  normalizeParticleEffect,
} from "../../engine/particles";
import { validateVfxAuthoringEffect } from "./validation";

const check = (raw: Record<string, unknown>) =>
  validateVfxAuthoringEffect({
    id: "cast",
    targetProfile: "three-world-3d",
    ...raw,
  });
const component = {
  id: "rock",
  script: "components/rock.mjs",
  slot: "lip",
  props: { duration: 1.1, enabled: true, marker: "start" },
  required: true,
  enabled: true,
  writes: ["slot:lip", "param:light"],
  inputs: ["target"],
  requests: ["illuminate"],
};
const drop = {
  mode: "linear",
  keys: [
    [0.33, 5.2],
    [0.5, 0],
    [0.5, -0.05],
    [0.535, -0.05],
    [0.59, 0.035],
    [0.645, -0.05],
  ],
  segmentEasing: [
    { power: 1.6, direction: "in" },
    null,
    null,
    { power: 2, direction: "out" },
    { power: 2, direction: "in" },
  ],
};
const example = {
  id: "cast",
  targetProfile: "three-world-3d",
  parameters: [{ name: "light", type: "float", default: 0 }],
  slots: [
    { id: "lip", parentId: "body", preview: { scale: [-1, 1, 1] } },
    {
      id: "body",
      animation: {
        "position.y": drop,
        "rotation.x": {
          mode: "smooth",
          keys: [
            [0, 30],
            [1, 60],
          ],
        },
        "pivot.z": {
          mode: "step",
          keys: [
            [0, -0.98],
            [0, 0.98],
            [0.6, -0.98],
          ],
        },
        "scale.z": {
          mode: "linear",
          keys: [
            [0, 1],
            [1, 4],
          ],
          ease: { direction: "out", power: 2.1 },
        },
        visible: {
          mode: "step",
          keys: [
            [0, 0],
            [0.33, 1],
          ],
        },
      },
    },
  ],
  components: [component],
  emitters: [{ id: "iron", object: true, render: { slot: "lip" } }],
};

describe("prefab source and local tracks", () => {
  it("preserves snapshot reads and rejects stale references", () => {
    const reads = ["slot:lip", "param:light"];
    const raw = { ...example, components: [{ ...component, reads }] };
    expect(normalizeParticleEffect(raw).components?.[0]?.reads).toEqual(reads);
    expect(check(raw).blockers).toEqual([]);
    expect(
      check({
        ...example,
        components: [{ ...component, reads: ["slot:oops"] }],
      }).blockers.map((b) => b.path),
    ).toContain("components.0.reads.0");
  });
  it("chooses only the required format and deep clones each attachment and track", () => {
    expect(
      normalizeParticleEffect({ slots: [{ id: "a", animation: {} }] }).version,
    ).toBe(1);
    expect(
      normalizeParticleEffect({
        emitters: [{ simulation: createGpuSimulation() }],
      }).version,
    ).toBe(2);
    expect(
      normalizeParticleEffect({
        slots: [{ id: "a" }, { id: "b", parentId: "a" }],
      }).version,
    ).toBe(3);
    expect(normalizeParticleEffect({ components: [component] }).version).toBe(
      3,
    );
    expect(normalizeParticleEffect({ slots: [example.slots[1]] }).version).toBe(
      3,
    );
    const normalized = normalizeParticleEffect(example);
    expect(check({ ...normalized })).toMatchObject({
      valid: true,
      blockers: [],
    });
    const copy = cloneParticleEffect(normalized);
    expect(copy).toEqual(normalized);
    expect(copy.components).toEqual([component]);
    copy.components![0]!.props!.duration = 4;
    copy.components![0]!.writes.pop();
    const curve = copy.slots![1]!.animation!["position.y"]!;
    curve.segmentEasing![0]!.power = 3;
    curve.keys[0]![0] = 0.12;
    expect(normalized.components).toEqual([component]);
    expect(normalized.slots![1]!.animation!["position.y"]).toEqual(drop);
  });

  it("samples exact power segments, collision limits, steps and signed local defaults", () => {
    const [lip, body] = normalizeParticleEffect(example).slots!;
    expect(sampleSlotChannel(lip!, "scale.x", 0)).toBe(-1);
    expect(sampleSlotChannel(lip!, "visible", 0)).toBe(1);
    expect(sampleSlotChannel(lip!, "pivot.y", 0)).toBe(0);
    expect(sampleSlotChannel(body!, "position.y", 0.415)).toBeCloseTo(
      5.2 * (1 - 0.5 ** 1.6),
      12,
    );
    expect(sampleSlotChannel(body!, "position.y", 0.5 - 1e-12)).toBeCloseTo(
      0,
      9,
    );
    expect(sampleSlotChannel(body!, "position.y", 0.5)).toBe(-0.05);
    for (const time of [0.5625, 0.6175])
      expect(sampleSlotChannel(body!, "position.y", time)).toBeCloseTo(
        -0.05 + 0.085 * 0.75,
        12,
      );
    expect(sampleSlotChannel(body!, "scale.z", 0.75)).toBeCloseTo(
      1 + 3 * (1 - 0.25 ** 2.1),
      12,
    );
    expect(sampleSlotChannel(body!, "rotation.x", 0.25)).toBeCloseTo(
      30 + 30 * 0.15625,
    );
    expect(sampleSlotChannel(body!, "pivot.z", 0)).toBe(0.98);
    expect(sampleSlotChannel(body!, "pivot.z", 0.6)).toBe(-0.98);
    expect(sampleSlotChannel(body!, "visible", 0.329)).toBe(0);
    expect(sampleSlotChannel(body!, "visible", 0.33)).toBe(1);
  });

  it("diagnoses cycles, broken links and malformed raw animation before data loss", () => {
    const issues = check({
      slots: [
        { id: "a", parentId: "b" },
        { id: "b", parentId: "a" },
        {
          id: "c",
          parentId: "unknown",
          animation: {
            "position.r": drop,
            "position.x": {
              mode: "smooth",
              keys: [
                [0, 4],
                [0, 3],
                [0, 2],
              ],
            },
            "position.y": {
              mode: "linear",
              keys: [[0.5, NaN]],
              segmentEasing: [{ power: 0, direction: "in" }],
            },
            "position.z": {
              mode: "linear",
              keys: [
                [0.5, 2],
                [0.2, 4],
              ],
            },
            visible: { mode: "linear", keys: [[0, 0.5]] },
          },
        },
      ],
    });
    expect(issues.blockers.map((b) => b.path)).toEqual(
      expect.arrayContaining([
        "slots.0.parentId",
        "slots.2.parentId",
        "slots.2.animation.position.r",
        "slots.2.animation.position.x.keys.2",
        "slots.2.animation.position.y.keys.0",
        "slots.2.animation.position.y.segmentEasing",
        "slots.2.animation.position.z.keys.1",
        "slots.2.animation.visible.mode",
        "slots.2.animation.visible.keys.0",
      ]),
    );
  });

  it("checks module paths, typed properties, binding targets and single-writer ownership", () => {
    const broken = {
      ...component,
      script: "../unsafe.mjs",
      slot: "unknown",
      props: { duration: {} },
      inputs: ["constructor"],
      writes: ["param:light", "slot:missing"],
    };
    const issues = check({ ...example, components: [component, broken] });
    expect(issues.blockers.map((b) => b.path)).toEqual(
      expect.arrayContaining([
        "components.1.id",
        "components.1.script",
        "components.1.slot",
        "components.1.props",
        "components.1.inputs",
        "components.1.writes.0",
        "components.1.writes.1",
      ]),
    );
    expect(
      check({
        ...example,
        components: [
          component,
          { ...component, id: "alternate", enabled: false },
        ],
      }).valid,
    ).toBe(true);
  });
  it("limits aggregate attachment work without silently truncating on load", () => {
    const components = Array.from(
      { length: VFX_EFFECT_COMPONENT_COUNT_LIMIT + 1 },
      (_, i) => ({ ...component, id: `part${i}`, enabled: false }),
    );
    const tooMany = { ...example, components };
    expect(normalizeParticleEffect(tooMany).components).toHaveLength(
      components.length,
    );
    expect(check(tooMany).blockers.map((b) => b.path)).toEqual(["components"]);
    components.pop();
    expect(check(tooMany).valid).toBe(true);
  });

  it("blocks unsupported target, GPU and particle attachments to a moving ancestor", () => {
    const result = check({
      ...example,
      targetProfile: "portable",
      components: [],
      emitters: [
        { id: "spark", render: { slot: "lip" } },
        { id: "other", simulation: createGpuSimulation() },
      ],
    });
    expect(result.blockers.map((b) => b.path)).toEqual(
      expect.arrayContaining([
        "targetProfile",
        "emitters.0.render.slot",
        "emitters.1.simulation",
      ]),
    );
  });
});
