import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createInputHistory,
  createMarkerLedger,
  prepareComponents,
  type ComponentDefinition,
  type PreparedComponents,
} from "./driver";
import type { VfxEffectComponent } from "../../engine/effectComponents";

const libraries: PreparedComponents[] = [];
afterEach(() => {
  for (const library of libraries) library.dispose();
  libraries.length = 0;
});

const behavior: VfxEffectComponent = {
  id: "wind",
  script: "components/wind.mjs",
  slot: "flag",
  props: { speed: 2 },
  inputs: ["gust"],
  writes: ["slot:flag", "param:blend"],
  requests: ["shine"],
};

const definition: ComponentDefinition = {
  slots: [
    {
      id: "flag",
      name: "Flag",
      preview: { scale: [1, 1, -1] },
      animation: {
        "rotation.x": {
          keys: [
            [0, 0],
            [1, 45],
          ],
          mode: "linear",
        },
      },
    },
  ],
  parameters: [
    {
      name: "blend",
      type: "float",
      default: 0,
      curves: [
        {
          keys: [
            [0, 0],
            [1, 1],
          ],
          mode: "linear",
        },
      ],
    },
  ],
};

async function prepare(body: string, components = [behavior]) {
  const scripts = {
    "components/wind.mjs": "export function sample(ctx,out) {" + body + "}",
    "components/gust.mjs":
      "export function sample(ctx,out){out.request('gust',[42])}",
  };
  const library = await prepareComponents(scripts);
  libraries.push(library);
  const target = {
    setSlotLocal: vi.fn(),
    setParameter: vi.fn(),
    clearParameter: vi.fn(),
    setComponentParameter: vi.fn(),
  };
  const driver = library.create({ ...definition, components }, target);
  return { library, driver, target };
}

describe("portable component driver", () => {
  it("samples authored pose and curves at absolute time, isolates inputs, and clears omitted writes", async () => {
    const { driver, target, library } = await prepare(`
      if(ctx.time === 0) return;
      if(ctx.inputs.extra !== undefined) throw Error("leaked input");
      const pose=ctx.pose[ctx.slot];
      out.local(ctx.slot, {'position.y':pose['rotation.x']*ctx.props.speed, visible:1});
      out.param("blend",ctx.params.blend[0]+ctx.inputs.gust);
      out.request("shine",[ctx.seed,ctx.time,pose['scale.z']]);
    `);
    const inputs = { gust: 0.125, extra: 5 };
    const request = driver.sample(0.5, 0.25, inputs);
    expect(request).toEqual([{ kind: "shine", data: [0.25, 0.5, -1] }]);
    expect(target.setSlotLocal).toHaveBeenLastCalledWith("flag", {
      "position.y": 45,
      visible: 1,
    });
    expect(target.setComponentParameter).toHaveBeenLastCalledWith(
      "blend",
      0.625,
    );
    expect(target.setParameter).not.toHaveBeenCalled();
    driver.sample(0, 0.25, inputs);
    expect(target.setComponentParameter).toHaveBeenLastCalledWith(
      "blend",
      null,
    );
    expect(target.setSlotLocal).toHaveBeenLastCalledWith("flag", null);
    expect(driver.sample(0.5, 0.25, inputs)).toEqual(request);
    library.dispose();
    expect(target.setComponentParameter).toHaveBeenLastCalledWith(
      "blend",
      null,
    );
    expect(() => driver.sample(0.5, 0.25, inputs)).toThrow(/disposed/);
  });

  it("isolates optional reads per attachment, retaining legacy full snapshots", async () => {
    const { driver, library, target } = await prepare(
      `
      out.request("shine", [ctx.pose.flag?.["rotation.x"] ?? -1, ctx.params.blend?.[0] ?? -1])
    `,
      [
        { ...behavior, id: "first", writes: [], reads: ["slot:flag"] },
        { ...behavior, id: "second", writes: [], reads: ["param:blend"] },
        { ...behavior, id: "none", writes: [], reads: [] },
        behavior,
      ],
    );
    expect(driver.sample(0.5, 1, {}).map((r) => r.data)).toEqual([
      [22.5, -1],
      [-1, 0.5],
      [-1, -1],
      [22.5, 0.5],
    ]);
    const sparse = library.create(
      { ...definition, components: [{ ...behavior, reads: ["param:blend"] }] },
      target,
    );
    expect(sparse.sample(0.75, 1, {})[0]?.data).toEqual([-1, 0.75]);
    expect(() =>
      library.create(
        {
          ...definition,
          components: [{ ...behavior, reads: ["slot:missing"] }],
        },
        target,
      ),
    ).toThrow(/read target/);
  });

  it.each([
    ["out.local('flag',{'rotation.x':1})", "Animator"],
    ["out.local('flag',{bogus:2})", "channel"],
    ["out.local('flag',{visible:.5})", "channel"],
    ["out.request('other',[0])", "request"],
    ["out.param('blend',[0,1])", "Invalid value"],
    ["out.param('unknown',1)", "parameter"],
    ["out.param('blend',1e30)", "Invalid value"],
    ["out.param('blend',1);out.param('blend',0)", "duplicate parameter"],
  ])("rejects an invalid batch atomically: %s", async (body, expected) => {
    const { driver, target } = await prepare(
      "out.request('shine',[1]);" + body,
    );
    expect(() => driver.sample(1, 42, {})).toThrow(expected);
    expect(target.setSlotLocal).not.toHaveBeenCalled();
    expect(target.setParameter).not.toHaveBeenCalled();
    expect(target.setComponentParameter).not.toHaveBeenCalled();
    expect(driver.diagnostics[0]).toMatchObject({
      time: 1,
      required: true,
      id: "wind",
    });
    expect(() => driver.sample(2, 42, {})).toThrow(expected);
    expect(driver.diagnostics).toHaveLength(1);
    driver.reset();
    expect(driver.diagnostics).toHaveLength(0);
  });

  it("disables a failed optional behavior and clears its prior pose without muting other requests", async () => {
    const { driver, target } = await prepare(
      `
      out.local("flag",{"scale.x":2});
      if(ctx.time>0) throw Error("wind failed");
    `,
      [
        { ...behavior, required: false },
        {
          id: "gust",
          script: "components/gust.mjs",
          writes: [],
          requests: ["gust"],
        },
      ],
    );
    const requests = driver.sample(0, 0, {});
    expect(driver.diagnostics).toEqual([]);
    expect(requests).toEqual([{ kind: "gust", data: [42] }]);
    expect(driver.sample(1, 0, {})).toEqual(requests);
    expect(target.setSlotLocal).toHaveBeenLastCalledWith("flag", null);
    driver.sample(0, 0, {});
    expect(driver.diagnostics).toHaveLength(1);
    driver.reset();
    driver.sample(0, 0, {});
    expect(target.setSlotLocal).toHaveBeenLastCalledWith("flag", {
      "scale.x": 2,
    });
  });

  it("preflights required sources, diagnoses optional ones and ignores disabled code", async () => {
    const missing = { ...behavior, script: "components/absent.mjs" };
    await expect(prepare("", [missing])).rejects.toThrow(
      /missing approved script/,
    );
    await expect(prepare("bad token", [behavior])).rejects.toThrow(
      /Cannot prepare/,
    );
    const { driver } = await prepare("", [
      { ...missing, required: false },
      { ...missing, id: "disabled", enabled: false },
    ]);
    expect(driver.sample(0, 0, {})).toEqual([]);
    expect(driver.diagnostics).toHaveLength(1);
    expect(driver.diagnostics[0]).toMatchObject({
      id: "wind",
      required: false,
    });
  });

  it("rejects ambiguous channel owners before sampling", async () => {
    await expect(
      prepare("", [behavior, { ...behavior, id: "two" }]),
    ).rejects.toThrow(/Multiple/);
  });
});

describe("prefab input history", () => {
  it("keeps original observed times and values across rewinds, late arrival and reuse", () => {
    const history = createInputHistory<{ actor: { x: number } }>([
      0, 0.21, 0.47,
    ]);
    const live = { actor: { x: 1 } };
    const initial = history.observe(0, live);
    live.actor.x = 2;
    expect(initial.actor.x).toBe(1);
    expect(history.observe(0.2, live)).toBe(initial);
    const middle = history.observe(0.216, live);
    live.actor.x = 3;
    const final = history.observe(0.475, live);
    expect(history.observe(0.475, live)).toBe(final);
    expect(history.at(0.47)).toBe(middle);
    expect(history.observe(0.22, live)).toBe(middle);
    expect(history.at(0.7)).toBe(final);
    expect(history.samples.map((s) => s.time)).toEqual([0, 0.216, 0.475]);
    history.reset();
    const late = history.observe(0.55, live);
    expect(history.at(0.49)).toBeUndefined();
    expect(history.observe(0.6, live)).toBe(late);
    expect(history.samples).toHaveLength(1);
  });

  it("never fires markers twice on redraw, seek or replay", () => {
    const ledger = createMarkerLedger([
      { id: "ring", time: 0.59 },
      { id: "impact", time: 0.5 },
    ]);
    expect(ledger.advance(0.5)).toEqual(["impact"]);
    expect(ledger.advance(0.5)).toEqual([]);
    expect(ledger.advance(0.1, false)).toEqual([]);
    expect(ledger.advance(0.6)).toEqual(["ring"]);
    ledger.reset();
    expect(ledger.advance(1, false)).toEqual([]);
    expect(ledger.advance(1)).toEqual([]);
    ledger.reset();
    expect(ledger.advance(1)).toEqual(["impact", "ring"]);
  });
});
