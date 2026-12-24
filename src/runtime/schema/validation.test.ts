import { describe, expect, it } from "vitest";
import {
  PARTICLE_EMITTER_MODULE_KEYS,
  PARTICLE_MODULE_SUPPORT,
} from "../../engine/particleModuleSettings";
import { createDefaultParticleEffect } from "../../engine/particles";
import { validateVfxTextureAssetPath } from "../assets/paths";
import { validateVfxAuthoringEffect } from "./validation";

function createValidEffect(): unknown {
  return {
    app: "vfx-editor",
    kind: "particle-effect",
    version: 1,
    id: "spark-burst",
    name: "Spark Burst",
    emitters: [
      {
        id: "spark-emitter",
        modules: {
          velocity: true,
          color: true,
          size: true,
          rotation: true,
        },
        render: {
          texture: "sparks/spark.png",
        },
      },
    ],
  };
}

describe("vfx authoring validation", () => {
  it("accepts a supported authoring effect", () => {
    const result = validateVfxAuthoringEffect(createValidEffect());

    expect(result.valid).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.blockers).toEqual([]);
  });

  it("reports bad envelope values and clamped numeric values without throwing", () => {
    const result = validateVfxAuthoringEffect({
      app: "other-editor",
      kind: "wrong-kind",
      version: 999,
      id: "bad-effect",
      emitters: [
        {
          id: "bad-emitter",
          duration: Infinity,
          spawn: {
            rate: 9000,
          },
        },
      ],
    });

    expect(result.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "bad-kind", path: "app" }),
        expect.objectContaining({ code: "bad-kind", path: "kind" }),
        expect.objectContaining({ code: "bad-version", path: "version" }),
      ]),
    );
    expect(result.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "clamped-value",
          path: "emitters.0.duration",
        }),
        expect.objectContaining({
          code: "clamped-value",
          path: "emitters.0.spawn.rate",
        }),
      ]),
    );
  });

  it("accepts long timing values without legacy clamp warnings", () => {
    const result = validateVfxAuthoringEffect({
      app: "vfx-editor",
      kind: "particle-effect",
      version: 1,
      id: "long-timing",
      timeline: {
        duration: 120,
        loop: { enabled: true, start: 15, end: 110 },
      },
      emitters: [
        {
          id: "long-emitter",
          timeline: { start: 90 },
          duration: 240,
          initializeParticle: {
            lifetime: {
              mode: "constant",
              value: 75,
            },
          },
        },
      ],
    });

    expect(result.warnings).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "clamped-value" }),
      ]),
    );
  });

  it("blocks missing and duplicate emitter ids", () => {
    const result = validateVfxAuthoringEffect({
      app: "vfx-editor",
      kind: "particle-effect",
      version: 1,
      id: "dupes",
      emitters: [{ id: "Smoke Trail" }, { id: "smoke-trail" }, {}],
    });

    expect(result.valid).toBe(false);
    expect(result.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "duplicate-id",
          path: "emitters.1.id",
        }),
        expect.objectContaining({
          code: "missing-id",
          path: "emitters.2.id",
        }),
      ]),
    );
    expect(result.blockers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "duplicate-id" }),
        expect.objectContaining({ code: "missing-id" }),
      ]),
    );
  });

  it("blocks unsafe or unsupported texture refs", () => {
    const result = validateVfxAuthoringEffect({
      app: "vfx-editor",
      kind: "particle-effect",
      version: 1,
      id: "bad-assets",
      emitters: [
        { id: "absolute", render: { texture: "/tmp/spark.png" } },
        { id: "traversal", render: { texture: "../spark.png" } },
        { id: "backslash", render: { texture: "fx\\spark.png" } },
        { id: "url", render: { texture: "https://example.com/spark.png" } },
        { id: "extension", render: { texture: "fx/readme.txt" } },
        {
          id: "bad-trail",
          modules: { trails: true },
          advanced: { trails: { texture: "../trail.png" } },
        },
      ],
    });

    expect(result.valid).toBe(false);
    expect(
      result.errors.filter((issue) => issue.code === "invalid-asset-ref"),
    ).toHaveLength(6);
    expect(
      result.blockers.filter((blocker) => blocker.code === "invalid-asset-ref"),
    ).toHaveLength(6);
    expect(result.blockers).toContainEqual(
      expect.objectContaining({
        path: "emitters.5.advanced.trails.texture",
      }),
    );
  });

  it("allows supported render-time modules, align-to-direction, and grid texture sheets", () => {
    const result = validateVfxAuthoringEffect({
      app: "vfx-editor",
      kind: "particle-effect",
      version: 1,
      id: "supported-runtime-modules",
      emitters: [
        {
          id: "module-emitter",
          modules: {
            forceOverLifetime: true,
            colorBySpeed: true,
            sizeBySpeed: true,
            rotationBySpeed: true,
            externalForces: true,
            noise: true,
            textureSheetAnimation: true,
          },
          spawn: {
            alignToDirection: true,
          },
          render: {
            texture: "sparks/sheet.png",
          },
          advanced: {
            textureSheetAnimation: {
              mode: "grid",
              tiles: [4, 2],
              startFrame: 1,
              endFrame: 8,
              frameOverTime: { mode: "constant", value: 3 },
              cycles: 2,
              randomStartFrame: true,
            },
          },
        },
      ],
    });

    expect(result.valid).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.blockers).toEqual([]);
    expect(result.blockers).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: "emitters.0.advanced.textureSheetAnimation.endFrame",
        }),
      ]),
    );
    expect(result.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "unsupported-module",
          path: "emitters.0.modules.forceOverLifetime",
        }),
        expect.objectContaining({
          code: "unsupported-module",
          path: "emitters.0.modules.noise",
        }),
        expect.objectContaining({
          code: "unsupported-module",
          path: "emitters.0.modules.textureSheetAnimation",
        }),
      ]),
    );
  });

  it("warns for specialized runtime modules and blocks unsupported subfields", () => {
    const result = validateVfxAuthoringEffect({
      app: "vfx-editor",
      kind: "particle-effect",
      version: 1,
      id: "unsupported-modules",
      emitters: [
        {
          id: "module-emitter",
          modules: {
            collision: true,
            triggers: true,
            subEmitters: true,
            lights: true,
            trails: true,
            customData: true,
            inheritVelocity: true,
          },
          advanced: {
            inheritVelocity: {
              mode: "current",
            },
          },
        },
      ],
    });

    expect(result.valid).toBe(false);
    expect(result.blockers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "unsupported-module",
          path: "emitters.0.advanced.inheritVelocity.mode",
        }),
      ]),
    );
    expect(result.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "unsupported-module",
          path: "emitters.0.modules.collision",
        }),
        expect.objectContaining({
          code: "unsupported-module",
          path: "emitters.0.modules.subEmitters",
        }),
        expect.objectContaining({
          code: "unsupported-module",
          path: "emitters.0.modules.lights",
        }),
        expect.objectContaining({
          code: "unsupported-module",
          path: "emitters.0.modules.trails",
        }),
        expect.objectContaining({
          code: "unsupported-module",
          path: "emitters.0.modules.customData",
        }),
        expect.objectContaining({
          code: "unsupported-module",
          path: "emitters.0.modules.inheritVelocity",
        }),
      ]),
    );
  });

  it("blocks unsupported texture sheet animation variants", () => {
    const result = validateVfxAuthoringEffect({
      app: "vfx-editor",
      kind: "particle-effect",
      version: 1,
      id: "atlas-sheet",
      emitters: [
        {
          id: "sheet-emitter",
          modules: {
            textureSheetAnimation: true,
          },
          advanced: {
            textureSheetAnimation: {
              mode: "atlas",
              tiles: [4, 2],
              frames: ["spark-a", "spark-b"],
              frameDurations: [0.1, 0.2],
            },
          },
        },
      ],
    });

    expect(result.valid).toBe(false);
    expect(result.blockers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "unsupported-module",
          path: "emitters.0.advanced.textureSheetAnimation.mode",
        }),
        expect.objectContaining({
          code: "unsupported-module",
          path: "emitters.0.advanced.textureSheetAnimation.frames",
        }),
        expect.objectContaining({
          code: "unsupported-module",
          path: "emitters.0.advanced.textureSheetAnimation.frameDurations",
        }),
      ]),
    );
    expect(result.blockers).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: "emitters.0.modules.textureSheetAnimation",
        }),
      ]),
    );
  });

  it("allows endFrame but still blocks unknown texture sheet range keys", () => {
    const result = validateVfxAuthoringEffect({
      app: "vfx-editor",
      kind: "particle-effect",
      version: 1,
      id: "range-sheet",
      emitters: [
        {
          id: "sheet-emitter",
          modules: {
            textureSheetAnimation: true,
          },
          advanced: {
            textureSheetAnimation: {
              tiles: [4, 4],
              startFrame: 0,
              endFrame: 8,
              frameRange: [0, 8],
            },
          },
        },
      ],
    });

    expect(result.valid).toBe(false);
    expect(result.blockers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "unsupported-module",
          path: "emitters.0.advanced.textureSheetAnimation.frameRange",
        }),
      ]),
    );
    expect(result.blockers).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: "emitters.0.advanced.textureSheetAnimation.endFrame",
        }),
      ]),
    );
  });

  it("derives partial-support warnings from the engine module support map", () => {
    for (const moduleKey of PARTICLE_EMITTER_MODULE_KEYS) {
      const result = validateVfxAuthoringEffect({
        app: "vfx-editor",
        kind: "particle-effect",
        version: 1,
        id: `support-${moduleKey}`,
        emitters: [{ id: "support-emitter", modules: { [moduleKey]: true } }],
      });
      const warnedHere = result.warnings.some(
        (issue) =>
          issue.code === "unsupported-module" &&
          issue.path === `emitters.0.modules.${moduleKey}`,
      );
      if (PARTICLE_MODULE_SUPPORT[moduleKey] === "partial") {
        expect(warnedHere, `${moduleKey} should warn as partial`).toBe(true);
      } else {
        expect(warnedHere, `${moduleKey} should not warn as full`).toBe(false);
      }
    }
  });

  it("keeps authored depth render flags as non-gating pixi2d notes (F4)", () => {
    const noted = validateVfxAuthoringEffect({
      app: "vfx-editor",
      kind: "particle-effect",
      version: 1,
      id: "depth-flags",
      emitters: [
        {
          id: "depth-emitter",
          render: {
            depthTest: true,
            depthWrite: true,
            depthInk: true,
          },
        },
      ],
    });
    const disabled = validateVfxAuthoringEffect({
      app: "vfx-editor",
      kind: "particle-effect",
      version: 1,
      id: "depth-disabled",
      emitters: [
        {
          id: "depth-emitter",
          render: {
            depthTest: false,
            depthWrite: false,
            depthInk: false,
          },
        },
      ],
    });

    expect(noted.valid).toBe(true);
    expect(noted.blockers).toEqual([]);
    // Backend-semantics documentation, not defects: Pixi renders these flags
    // with its designed 2.5D model, Three uses the real depth buffer — so
    // they surface as informational notes and never as gating warnings.
    expect(noted.warnings).toEqual([]);
    expect(noted.infos).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: "emitters.0.render.depthTest",
          backend: "pixi2d",
          severity: "info",
        }),
        expect.objectContaining({ path: "emitters.0.render.depthWrite" }),
        expect.objectContaining({ path: "emitters.0.render.depthInk" }),
      ]),
    );
    expect(disabled.valid).toBe(true);
    expect(disabled.blockers).toEqual([]);
    expect(disabled.infos).toEqual([]);
  });

  it("scopes backend-tagged warnings to the effect's target profile (F4)", () => {
    const shardEmitter = { id: "shards", mode: "mesh" };
    const forProfile = (targetProfile: string) =>
      validateVfxAuthoringEffect({
        app: "vfx-editor",
        kind: "particle-effect",
        version: 1,
        id: `shards-${targetProfile}`,
        targetProfile,
        emitters: [shardEmitter],
      });

    // The pixiShard fidelity warning documents Pixi semantics: it gates
    // pixi-ui-2d and portable targets, and demotes to an informational note
    // for three-world-3d (the Three backend raises its own report warning).
    const pixiTarget = forProfile("pixi-ui-2d");
    expect(pixiTarget.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: "emitters.0.mode" }),
      ]),
    );

    const portableTarget = forProfile("portable");
    expect(portableTarget.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: "emitters.0.mode" }),
      ]),
    );

    const threeTarget = forProfile("three-world-3d");
    expect(
      threeTarget.warnings.some((issue) => issue.path === "emitters.0.mode"),
    ).toBe(false);
    expect(threeTarget.infos).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: "emitters.0.mode",
          backend: "pixi2d",
          severity: "info",
        }),
      ]),
    );
  });

  it("validates a freshly created effect clean for every target profile (F4)", () => {
    for (const targetProfile of [
      "pixi-ui-2d",
      "three-world-3d",
      "portable",
    ] as const) {
      const created = createDefaultParticleEffect(
        `fresh-${targetProfile}`,
        "Fresh",
      );
      const result = validateVfxAuthoringEffect({
        ...created,
        targetProfile,
      });
      expect(result.valid, `${targetProfile} should be valid`).toBe(true);
      expect(result.errors, `${targetProfile} errors`).toEqual([]);
      expect(result.warnings, `${targetProfile} warnings`).toEqual([]);
      expect(result.blockers, `${targetProfile} blockers`).toEqual([]);
    }
  });
});

// ---------------------------------------------------------------------------
// Material validation (techspec §9, §12)
// ---------------------------------------------------------------------------

interface MaterialNodeSpec {
  id: string;
  type: string;
  inputs?: Record<string, string | null>;
  params?: Record<string, unknown>;
}

/**
 * Build a minimal ShaderGraph whose `baseColor` output reaches every supplied
 * node via a single fan-in `combine` node (so the structural reachability walk
 * visits them all). Each spec node is wired through its own edge into `combine`.
 */
function makeGraph(
  id: string,
  nodes: MaterialNodeSpec[],
  params: unknown[] = [],
): unknown {
  const combineInputs: Record<string, string | null> = {};
  const edges: unknown[] = [];
  const graphNodes: unknown[] = [];
  nodes.forEach((node, index) => {
    const edgeId = `e-${node.id}`;
    combineInputs[`in${index}`] = edgeId;
    edges.push({
      id: edgeId,
      source: node.id,
      sourceHandle: "out",
      target: "combine",
      targetHandle: `in${index}`,
    });
    graphNodes.push({
      id: node.id,
      type: node.type,
      inputs: node.inputs ?? {},
      params: node.params ?? {},
      position: { x: index * 100, y: 0 },
    });
  });
  graphNodes.push({
    id: "combine",
    type: "combine",
    inputs: combineInputs,
    params: {},
    position: { x: 0, y: 0 },
  });
  edges.push({
    id: "e-output",
    source: "combine",
    sourceHandle: "out",
    target: "output",
    targetHandle: "baseColor",
  });
  return {
    id,
    name: id,
    blend: "normal",
    nodes: graphNodes,
    edges,
    params,
    outputs: { baseColor: "e-output" },
  };
}

function materialEmitter(
  shaderId: string,
  extra: Record<string, unknown> = {},
): unknown {
  return {
    id: "mat-emitter",
    render: {
      material: {
        id: "mat-inst",
        shaderId,
        ...extra,
      },
    },
  };
}

function materialEffect(emitter: unknown): unknown {
  return {
    app: "vfx-editor",
    kind: "particle-effect",
    version: 1,
    id: "mat-effect",
    name: "Material Effect",
    emitters: [emitter],
  };
}

describe("vfx material validation", () => {
  it("blocks a material with no resolvable MainTex and no fallback texture", () => {
    const result = validateVfxAuthoringEffect(
      materialEffect(materialEmitter("sprite-master")),
    );

    expect(result.valid).toBe(false);
    expect(result.blockers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "missing-material",
          path: "emitters.0.render.material.mainTex",
        }),
      ]),
    );
  });

  it("does not require MainTex when the only texture node is wired to another texture parameter (RealTex)", () => {
    // Shape of the real M_FlickeringParticle: MainTex is declared but unused;
    // the textureSample's `tex` input comes from a second texture param.
    const graph = makeGraph(
      "M_Flicker",
      [
        {
          id: "sample",
          type: "textureSample",
          inputs: { uv: null, tex: "e-real-tex" },
        },
      ],
      [
        { name: "MainTex", type: "texture" },
        { name: "RealTex", type: "texture" },
      ],
    ) as { nodes: unknown[]; edges: unknown[] };
    graph.nodes.push({
      id: "real",
      type: "param",
      inputs: {},
      params: { name: "RealTex" },
      position: { x: 0, y: 0 },
    });
    graph.edges.push({
      id: "e-real-tex",
      source: "real",
      sourceHandle: "out",
      target: "sample",
      targetHandle: "tex",
    });

    const withOverride = validateVfxAuthoringEffect(
      materialEffect(
        materialEmitter("M_Flicker", {
          paramOverrides: { RealTex: "fx/thorn.png" },
        }),
      ),
      { materialGraphs: { M_Flicker: graph } },
    );
    expect(
      withOverride.blockers.filter((b) => b.code === "missing-material"),
    ).toEqual([]);

    // With RealTex unset the node has nothing to read → compiler falls back to
    // MainTex → the missing-MainTex blocker is legitimate again.
    const withoutOverride = validateVfxAuthoringEffect(
      materialEffect(materialEmitter("M_Flicker")),
      { materialGraphs: { M_Flicker: graph } },
    );
    expect(withoutOverride.blockers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "missing-material",
          path: "emitters.0.render.material.mainTex",
        }),
      ]),
    );
  });

  it("does not require MainTex when every texture node picks its own texture inline", () => {
    // Shape of the real M_Beam: noise/gradient/mask textures chosen on the
    // nodes themselves, no parameter wiring, MainTex never read.
    const graph = makeGraph(
      "M_Inline",
      [
        { id: "noise", type: "textureSample", params: { tex: "fx/noise.png" } },
        { id: "ramp", type: "textureSample", params: { tex: "fx/ramp.png" } },
      ],
      [{ name: "MainTex", type: "texture" }],
    );
    const result = validateVfxAuthoringEffect(
      materialEffect(materialEmitter("M_Inline")),
      { materialGraphs: { M_Inline: graph } },
    );

    expect(
      result.blockers.filter((b) => b.code === "missing-material"),
    ).toEqual([]);
  });

  it("still requires MainTex when a texture node is wired to the MainTex parameter", () => {
    const graph = makeGraph(
      "M_Main",
      [
        {
          id: "sample",
          type: "textureSample",
          inputs: { uv: null, tex: "e-main-tex" },
        },
      ],
      [{ name: "MainTex", type: "texture" }],
    ) as { nodes: unknown[]; edges: unknown[] };
    graph.nodes.push({
      id: "main",
      type: "param",
      inputs: {},
      params: { name: "MainTex" },
      position: { x: 0, y: 0 },
    });
    graph.edges.push({
      id: "e-main-tex",
      source: "main",
      sourceHandle: "out",
      target: "sample",
      targetHandle: "tex",
    });
    const result = validateVfxAuthoringEffect(
      materialEffect(materialEmitter("M_Main")),
      { materialGraphs: { M_Main: graph } },
    );

    expect(result.blockers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "missing-material",
          path: "emitters.0.render.material.mainTex",
        }),
      ]),
    );
  });

  it("accepts a textureless procedural material with no MainTex fallback", () => {
    const graph = makeGraph("M_Procedural", [
      { id: "uv", type: "uv" },
      {
        id: "noise",
        type: "noise",
        params: { function: "voronoi", scale: 4 },
      },
      {
        id: "ramp",
        type: "gradientRamp",
        params: {
          stops: [
            { position: 0, color: [1, 0, 0, 1] },
            { position: 1, color: [0, 0, 1, 1] },
          ],
        },
      },
      {
        id: "opacity",
        type: "sphericalParticleOpacity",
        params: { radius: 0.8 },
      },
    ]);
    const result = validateVfxAuthoringEffect(
      materialEffect(materialEmitter("M_Procedural")),
      { materialGraphs: { M_Procedural: graph } },
    );

    expect(result.valid).toBe(true);
    expect(result.blockers).toEqual([]);
    expect(result.errors).toEqual([]);
  });

  it("blocks a texture-sampling material with no MainTex fallback", () => {
    const graph = makeGraph("M_Texture", [
      { id: "tex", type: "textureSample" },
    ]);
    const result = validateVfxAuthoringEffect(
      materialEffect(materialEmitter("M_Texture")),
      { materialGraphs: { M_Texture: graph } },
    );

    expect(result.valid).toBe(false);
    expect(result.blockers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "missing-material",
          path: "emitters.0.render.material.mainTex",
        }),
      ]),
    );
  });

  it("accepts a material that resolves MainTex via its own ref", () => {
    const result = validateVfxAuthoringEffect(
      materialEffect(
        materialEmitter("sprite-master", {
          mainTex: { type: "texture", id: "tex", path: "fx/spark.png" },
        }),
      ),
    );

    expect(result.valid).toBe(true);
    expect(result.blockers).toEqual([]);
  });

  it("accepts a material that falls back to the emitter render.texture", () => {
    const result = validateVfxAuthoringEffect(
      materialEffect({
        id: "mat-emitter",
        render: {
          texture: "fx/fallback.png",
          material: { id: "mat-inst", shaderId: "sprite-master" },
        },
      }),
    );

    expect(result.valid).toBe(true);
    expect(result.blockers).toEqual([]);
  });

  it("blocks a material referencing an unresolvable ShaderGraph asset", () => {
    const result = validateVfxAuthoringEffect(
      materialEffect(
        materialEmitter("M_Ghost", {
          mainTex: { type: "texture", id: "tex", path: "fx/spark.png" },
        }),
      ),
      { materialGraphs: {} },
    );

    expect(result.valid).toBe(false);
    expect(result.blockers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "missing-material",
          path: "emitters.0.render.material",
        }),
      ]),
    );
  });

  it("accepts three taps silently (well inside the sampler budget)", () => {
    const graph = makeGraph("M_Tight", [
      { id: "tex", type: "textureSample" },
      { id: "ramp", type: "textureSample" },
      { id: "mask", type: "textureSample" },
    ]);
    const result = validateVfxAuthoringEffect(
      materialEffect(
        materialEmitter("M_Tight", {
          mainTex: { type: "texture", id: "tex", path: "fx/spark.png" },
        }),
      ),
      { materialGraphs: { M_Tight: graph } },
    );

    expect(result.blockers).toEqual([]);
    expect(
      result.warnings.filter((issue) => issue.code === "material-sampler-cap"),
    ).toEqual([]);
  });

  it("warns (not blocks) at six taps — the mobile bandwidth budget", () => {
    const graph = makeGraph(
      "M_Six",
      Array.from({ length: 6 }, (_, i) => ({
        id: `t${i}`,
        type: "textureSample",
        params: { tex: `fx/noise${i}.png` },
      })),
    );
    const result = validateVfxAuthoringEffect(
      materialEffect(materialEmitter("M_Six")),
      { materialGraphs: { M_Six: graph } },
    );

    expect(result.blockers).toEqual([]);
    expect(result.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "material-sampler-cap",
          path: "emitters.0.render.material",
        }),
      ]),
    );
  });

  it("accepts MainTex plus seven per-node textures (the compiler's exact capacity)", () => {
    const graph = makeGraph("M_Eight", [
      { id: "main", type: "textureSample" },
      ...Array.from({ length: 7 }, (_, i) => ({
        id: `t${i}`,
        type: "textureSample",
        params: { tex: `fx/noise${i}.png` },
      })),
    ]);
    const result = validateVfxAuthoringEffect(
      materialEffect(
        materialEmitter("M_Eight", {
          mainTex: { type: "texture", id: "tex", path: "fx/spark.png" },
        }),
      ),
      { materialGraphs: { M_Eight: graph } },
    );

    expect(result.blockers).toEqual([]);
  });

  it("blocks eight per-node textures (one more than the compiler can bind)", () => {
    const graph = makeGraph(
      "M_TooManyNodes",
      Array.from({ length: 8 }, (_, i) => ({
        id: `t${i}`,
        type: "textureSample",
        params: { tex: `fx/noise${i}.png` },
      })),
    );
    const result = validateVfxAuthoringEffect(
      materialEffect(materialEmitter("M_TooManyNodes")),
      { materialGraphs: { M_TooManyNodes: graph } },
    );

    expect(result.valid).toBe(false);
    expect(result.blockers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "material-sampler-cap" }),
      ]),
    );
  });

  it("blocks a material that taps more than eight textures simultaneously", () => {
    const graph = makeGraph(
      "M_TooMany",
      Array.from({ length: 9 }, (_, i) => ({
        id: `t${i}`,
        type: "textureSample",
      })),
    );
    const result = validateVfxAuthoringEffect(
      materialEffect(
        materialEmitter("M_TooMany", {
          mainTex: { type: "texture", id: "tex", path: "fx/spark.png" },
        }),
      ),
      { materialGraphs: { M_TooMany: graph } },
    );

    expect(result.valid).toBe(false);
    expect(result.blockers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "material-sampler-cap",
          path: "emitters.0.render.material",
        }),
      ]),
    );
  });

  it("blocks a per-particle StaticSwitch feeding an honored output", () => {
    const graph = makeGraph("M_Switch", [
      { id: "tex", type: "textureSample" },
      {
        id: "sw",
        type: "step",
        params: { staticSwitch: true, perParticle: true },
      },
    ]);
    const result = validateVfxAuthoringEffect(
      materialEffect(
        materialEmitter("M_Switch", {
          mainTex: { type: "texture", id: "tex", path: "fx/spark.png" },
        }),
      ),
      { materialGraphs: { M_Switch: graph } },
    );

    expect(result.valid).toBe(false);
    expect(result.blockers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "material-banned-node" }),
      ]),
    );
  });

  it("blocks a node carrying a Custom HLSL/GLSL escape hatch", () => {
    const graph = makeGraph("M_Custom", [
      { id: "tex", type: "textureSample" },
      { id: "hack", type: "multiply", params: { custom: "return vec4(1.0);" } },
    ]);
    const result = validateVfxAuthoringEffect(
      materialEffect(
        materialEmitter("M_Custom", {
          mainTex: { type: "texture", id: "tex", path: "fx/spark.png" },
        }),
      ),
      { materialGraphs: { M_Custom: graph } },
    );

    expect(result.valid).toBe(false);
    expect(result.blockers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "material-banned-node" }),
      ]),
    );
  });

  it("blocks per-particle tint AND a smuggled per-particle scalar (one 8-bit color)", () => {
    const graph = makeGraph(
      "M_Conflict",
      [
        { id: "tex", type: "textureSample" },
        // A reachable particleColor node = per-particle tint into the one 8-bit
        // color attribute (§3.1).
        { id: "ptint", type: "particleColor" },
      ],
      [
        {
          name: "Dissolve",
          type: "float",
          group: "Params",
          default: 0,
          perParticle: true,
          perParticleFeed: "smuggle-8bit",
        },
      ],
    );
    const result = validateVfxAuthoringEffect(
      materialEffect(
        materialEmitter("M_Conflict", {
          mainTex: { type: "texture", id: "tex", path: "fx/spark.png" },
        }),
      ),
      { materialGraphs: { M_Conflict: graph } },
    );

    expect(result.valid).toBe(false);
    expect(result.blockers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "material-channel-conflict",
          path: "emitters.0.render.material",
        }),
      ]),
    );
  });

  it("warns when more than six distinct Tier-2 material programs compile", () => {
    const materialGraphs: Record<string, unknown> = {};
    const emitters: unknown[] = [];
    for (let index = 0; index < 7; index += 1) {
      const shaderId = `M_Tier2_${index}`;
      // A SubUV-blend node forces Tier 2 (second tap + fragment mix, §6.2).
      materialGraphs[shaderId] = makeGraph(shaderId, [
        { id: "tex", type: "textureSample" },
        { id: "subuv", type: "particleSubUV", params: { blend: true } },
      ]);
      emitters.push({
        id: `e-${index}`,
        render: {
          material: {
            id: `inst-${index}`,
            shaderId,
            mainTex: { type: "texture", id: "tex", path: "fx/spark.png" },
          },
        },
      });
    }
    const result = validateVfxAuthoringEffect(
      {
        app: "vfx-editor",
        kind: "particle-effect",
        version: 1,
        id: "variant-effect",
        emitters,
      },
      { materialGraphs },
    );

    expect(result.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "material-variant-cap", path: "$" }),
      ]),
    );
  });

  it("does not flag materials when no graph lookup is provided", () => {
    // Instance-only validation (the runtime view): only missing-MainTex applies.
    const result = validateVfxAuthoringEffect(
      materialEffect(
        materialEmitter("M_Unknown", {
          mainTex: { type: "texture", id: "tex", path: "fx/spark.png" },
        }),
      ),
    );

    expect(result.valid).toBe(true);
    expect(result.blockers).toEqual([]);
  });
});

describe("vfx asset path validation", () => {
  it("normalizes safe texture asset paths", () => {
    expect(validateVfxTextureAssetPath("./fx//spark.webp")).toMatchObject({
      valid: true,
      path: "fx/spark.webp",
    });
  });
});

describe("trail material validation", () => {
  it("accepts graph-default MainTex and reports missing trail graphs at the trail slot", () => {
    const effect = createDefaultParticleEffect();
    const emitter = effect.emitters[0]!;
    emitter.modules.trails = true;
    emitter.advanced.trails.material = {
      id: "trail",
      shaderId: "trail-graph",
      paramOverrides: {},
    };
    const graph = {
      id: "trail-graph",
      name: "Trail",
      blend: "normal",
      params: [{ name: "MainTex", type: "texture", default: "fx/default.png" }],
      nodes: [{ id: "tex", type: "textureSample", inputs: {}, params: {} }],
      edges: [
        {
          id: "out",
          source: "tex",
          sourceHandle: "RGB",
          target: "output",
          targetHandle: "baseColor",
        },
      ],
      outputs: { baseColor: "out" },
    };
    const valid = validateVfxAuthoringEffect(effect, {
      materialGraphs: { "trail-graph": graph },
    });
    expect(
      valid.blockers.filter((issue) => issue.path.includes("trails.material")),
    ).toEqual([]);
    const missing = validateVfxAuthoringEffect(effect, { materialGraphs: {} });
    expect(missing.blockers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "missing-material",
          path: "emitters.0.advanced.trails.material",
        }),
      ]),
    );
  });
});

describe("what a host drives", () => {
  const graph = {
    id: "flow",
    name: "Flow",
    params: [
      { name: "age", type: "float", default: 0, scope: "effect" },
      { name: "bones", type: "vec3", count: 9, default: [], scope: "effect" },
      { name: "heat", type: "float", default: 0, scope: "effect" },
    ],
    code: {
      version: 1,
      base: "raw",
      common: "",
      vertex: "void main() { gl_Position = vec4(position, 1.); }",
      fragment: "void main() { gl_FragColor = vec4(age + heat + bones[0].x); }",
    },
  };
  const check = (effect: Record<string, unknown>) =>
    validateVfxAuthoringEffect(
      { id: "show", targetProfile: "three-world-3d", ...effect },
      { materialGraphs: { flow: graph } },
    );

  it("accepts parameters, slots, objects and ribbons that fit", () => {
    const result = check({
      parameters: [
        { name: "age", type: "float", default: 500000, min: -900000 },
        { name: "bones", type: "vec3", count: 9, default: 0 },
        { name: "heat", type: "float", default: 0 },
      ],
      slots: [{ id: "Body" }],
      emitters: [
        {
          id: "cut",
          object: true,
          ribbon: {},
          render: {
            slot: "Body",
            layer: "world",
            castShadow: true,
            material: { id: "m", shaderId: "flow" },
          },
        },
      ],
    });
    expect(result.errors).toEqual([]);
    expect(result.warnings).toEqual([]);
  });

  it("names what does not fit", () => {
    const result = check({
      parameters: [
        { name: "age", type: "vec2", default: [0, 0] },
        { name: "bones", type: "vec3", count: 4 },
        { name: "2nd", type: "float" },
        { name: "age", type: "float" },
        { name: "odd", type: "matrix" },
        { name: "many", type: "float", count: 9999 },
      ],
      slots: [{ id: "body" }, { id: "body" }, {}],
      emitters: [
        {
          id: "cut",
          object: true,
          render: { slot: "hand", material: { id: "m", shaderId: "flow" } },
        },
        { id: "sparks", ribbon: {} },
      ],
    });
    expect(result.blockers.map((item) => `${item.code} ${item.path}`)).toEqual([
      "effect-parameter parameters.2.name",
      "effect-parameter parameters.3.name",
      "effect-parameter parameters.4.type",
      "effect-parameter parameters.5.count",
      "effect-slot slots.1.id",
      "effect-slot slots.2.id",
      "effect-slot emitters.0.render.slot",
      "effect-parameter emitters.0.render.material",
      "effect-parameter emitters.0.render.material",
      "object-emitter emitters.1.ribbon",
    ]);
    expect(
      result.warnings.filter((item) => item.message.includes('"heat"')),
    ).toHaveLength(1);
  });
});
