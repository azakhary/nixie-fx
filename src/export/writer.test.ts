import {
  normalizeShaderGraph,
  createMaterialInstance,
} from "../runtime/schema/materials";
import { makeTexelEvaluator } from "../runtime/materials/bake";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import {
  resolveProjectExportDirectory,
  resolveProjectOutputDirectory,
} from "./writer";
import { writeVfxExportFromProject } from "./nodeWriter";
import { loadVfxExportBundle } from "./loader";
import { VFX_ASSET_REDIRECTS_FILE } from "../runtime/assets/assetRedirects";

const tempRoots: string[] = [];

describe("vfx export writer", () => {
  afterEach(() => {
    for (const root of tempRoots.splice(0)) {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects absolute and escaping project-relative paths", () => {
    const projectRoot = createTempProject();

    expect(() =>
      resolveProjectExportDirectory(projectRoot, "../outside", "Output path"),
    ).toThrow("Output path must stay inside the project root");
    expect(() =>
      resolveProjectExportDirectory(projectRoot, "/tmp/out", "Output path"),
    ).toThrow("Output path must be relative to the project root");
  });

  it("allows external output only when explicitly opted in", () => {
    const workspaceRoot = createTempProject();
    const projectRoot = resolve(workspaceRoot, "project");
    mkdirSync(projectRoot, { recursive: true });

    expect(() =>
      resolveProjectOutputDirectory(projectRoot, "../game-vfx", false),
    ).toThrow("Output path must stay inside the project root");
    expect(
      resolveProjectOutputDirectory(projectRoot, "../game-vfx", true),
    ).toMatchObject({
      absolutePath: resolve(workspaceRoot, "game-vfx").replace(/\\/g, "/"),
      relativePath: "../game-vfx",
    });
  });

  it("writes a self-contained export and preserves asset bytes", async () => {
    const projectRoot = createTempProject();
    writeJson(resolve(projectRoot, "particle-data/effects/spark.json"), {
      id: "spark",
      name: "Spark",
      emitters: [
        {
          id: "emitter",
          modules: { velocity: true },
          spawn: {
            rateValue: {
              mode: "constant",
              value: 12,
              editorMin: 0,
              editorMax: 100,
            },
          },
          render: { texture: "spark.png" },
        },
      ],
    });
    const assetPath = resolve(projectRoot, "assets/spark.png");
    mkdirSync(dirname(assetPath), { recursive: true });
    writeFileSync(assetPath, "raw");

    const result = await writeVfxExportFromProject({
      projectRoot,
      effectDataPath: "particle-data/effects",
      assetRootPath: "assets",
      outputPath: "out/vfx",
      generatedAt: "2026-06-15T00:00:00.000Z",
    });

    expect(result.ok).toBe(true);
    expect(result.blocked).toBe(false);
    expect(result.effectCount).toBe(1);
    expect(result.assetRootPath).toBe("assets");
    expect(result.writtenFiles.map((file) => file.path).sort()).toEqual([
      "out/vfx/effects/spark.json",
      "out/vfx/manifest.json",
      "out/vfx/spark.png",
    ]);
    expect(existsSync(resolve(projectRoot, "assets/spark.png"))).toBe(true);
    expect(
      readFileSync(resolve(projectRoot, "out/vfx/spark.png"), "utf8"),
    ).toBe("raw");
    expect(
      existsSync(resolve(projectRoot, "out/vfx/export-diagnostics.json")),
    ).toBe(false);

    const effect = JSON.parse(
      readFileSync(resolve(projectRoot, "out/vfx/effects/spark.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(effect.kind).toBe("vfx-effect");
    expect(effect.generatedAt).toBe("2026-06-15T00:00:00.000Z");
    expect(effect.sourceEffectFile).toBe("spark.json");
    expect(effect.sourceEffectId).toBe("spark");
    expect(effect.sourceHash).toEqual(expect.stringMatching(/^fnv1a32:/));
    expect(JSON.stringify(effect)).not.toContain("editorMin");
    expect(JSON.stringify(effect)).not.toContain("editorMax");

    const manifest = JSON.parse(
      readFileSync(resolve(projectRoot, "out/vfx/manifest.json"), "utf8"),
    ) as { effects?: { path?: string }[]; assets?: { path?: string }[] };
    expect(manifest.effects?.[0]?.path).toBe("effects/spark.json");
    expect(manifest.effects?.[0]).toMatchObject({
      sourceEffectFile: "spark.json",
      sourceEffectId: "spark",
    });
    expect(manifest.assets?.[0]?.path).toBe("spark.png");
  });

  it("loads effects whose textures share a file name, exported together or one by one", async () => {
    const projectRoot = createTempProject();
    const effect = (id: string, textures: string[]) =>
      writeJson(resolve(projectRoot, `effects/${id}.json`), {
        id,
        name: id,
        emitters: textures.map((texture, i) => ({
          id: `e${i}`,
          render: { texture },
        })),
      });
    effect("bell", ["bell/floor.png"]);
    // Its own first "floor" is the other file.
    effect("storm", ["storm/floor.png", "bell/floor.png"]);
    for (const folder of ["bell", "storm"]) {
      mkdirSync(resolve(projectRoot, "assets", folder), { recursive: true });
      writeFileSync(resolve(projectRoot, "assets", folder, "floor.png"), "");
    }
    const load = () => {
      const readJson = (path: string) =>
        JSON.parse(readFileSync(resolve(projectRoot, "out", path), "utf8"));
      return loadVfxExportBundle({
        manifest: readJson("manifest.json"),
        effectsByPath: Object.fromEntries(
          ["effects/bell.json", "effects/storm.json"].map((path) => [
            path,
            readJson(path),
          ]),
        ),
      });
    };
    const options = {
      projectRoot,
      effectDataPath: "effects",
      assetRootPath: "assets",
      outputPath: "out",
    };
    const assets = [
      { id: "floor", type: "texture", path: "bell/floor.png" },
      { id: "floor-2", type: "texture", path: "storm/floor.png" },
    ];
    expect((await writeVfxExportFromProject(options)).ok).toBe(true);
    expect(load().manifest.assets).toEqual(assets);
    const again = await writeVfxExportFromProject({
      ...options,
      effectFile: "storm.json",
    });
    expect(again.ok).toBe(true);
    expect(load().manifest.assets).toEqual(assets);
  });

  it("exports the shader includes of code materials, and blocks on missing ones", async () => {
    const projectRoot = createTempProject();
    const material = (common: string) =>
      writeJson(resolve(projectRoot, "assets/glow.material"), {
        id: "glow",
        name: "Glow",
        params: [{ name: "sheet", type: "texture", default: "sheet.png" }],
        code: {
          version: 1,
          base: "raw",
          common,
          vertex: "void main() {}\n",
          fragment: "void main() {}\n",
          state: { blending: "premultiplied", transparent: true },
        },
      });
    writeJson(resolve(projectRoot, "effects/spark.json"), {
      id: "spark",
      name: "Spark",
      emitters: [
        { id: "a", render: { material: { id: "i", shaderId: "glow" } } },
      ],
    });
    mkdirSync(resolve(projectRoot, "assets/lib"), { recursive: true });
    writeFileSync(resolve(projectRoot, "assets/sheet.png"), "raw");
    writeFileSync(
      resolve(projectRoot, "assets/lib/noise.glsl"),
      '#include "lib/hash.glsl"\nfloat noise;\n',
    );
    writeFileSync(resolve(projectRoot, "assets/lib/hash.glsl"), "float hash;");
    const options = {
      projectRoot,
      effectDataPath: "effects",
      assetRootPath: "assets",
      outputPath: "out",
    };

    material('#include "lib/noise.glsl"');
    const result = await writeVfxExportFromProject(options);
    expect(result.validation.blockers).toEqual([]);
    expect(result.manifest?.assets).toEqual([
      { id: "sheet", type: "texture", path: "sheet.png" },
      { id: "glow", type: "material", path: "glow.material" },
      { id: "lib/noise.glsl", type: "shaderInclude", path: "lib/noise.glsl" },
      { id: "lib/hash.glsl", type: "shaderInclude", path: "lib/hash.glsl" },
    ]);
    expect(
      readFileSync(resolve(projectRoot, "out/lib/hash.glsl"), "utf8"),
    ).toBe("float hash;");
    const readJson = (path: string) =>
      JSON.parse(readFileSync(resolve(projectRoot, "out", path), "utf8"));
    expect(() =>
      loadVfxExportBundle({
        manifest: readJson("manifest.json"),
        effectsByPath: { "effects/spark.json": readJson("effects/spark.json") },
      }),
    ).not.toThrow();

    material('\n#include "lib/gone.glsl"');
    const blocked = await writeVfxExportFromProject(options);
    expect(blocked.ok).toBe(false);
    expect(blocked.validation.blockers.map((b) => b.message)).toContain(
      'Material "Glow", common line 2: Include "lib/gone.glsl" was not found.',
    );
  });

  it("ignores non-effect JSON (prepared meshes, manifests) sharing the effect root", async () => {
    // Unified project layout: effect data path "." holds effects/, meshes/
    // and textures side by side. The mesh JSON must not be mistaken for an
    // effect (it would block the whole export with "Effect id is required").
    const projectRoot = createTempProject();
    writeJson(resolve(projectRoot, "effects/embers.json"), {
      app: "vfx-editor",
      kind: "particle-effect",
      version: 1,
      id: "embers",
      name: "Embers",
      emitters: [
        {
          id: "emitter",
          modules: { velocity: true },
          render: { texture: "glow.png" },
        },
      ],
    });
    writeJson(resolve(projectRoot, "meshes/digit.json"), {
      metadata: { version: 4.7, type: "BufferGeometry" },
      uuid: "not-an-effect",
      type: "BufferGeometry",
      data: { attributes: {} },
    });
    const assetPath = resolve(projectRoot, "glow.png");
    mkdirSync(dirname(assetPath), { recursive: true });
    writeFileSync(assetPath, "png");

    const result = await writeVfxExportFromProject({
      projectRoot,
      effectDataPath: ".",
      assetRootPath: ".",
      outputPath: "out/vfx",
      generatedAt: "2026-08-15T00:00:00.000Z",
    });

    expect(result.ok).toBe(true);
    expect(result.blocked).toBe(false);
    expect(result.effectCount).toBe(1);
    expect(result.validation.blockers).toEqual([]);
  });

  it("exports only the requested effect and its referenced assets", async () => {
    const projectRoot = createTempProject();
    writeJson(resolve(projectRoot, "particle-data/effects/fire.json"), {
      id: "fire",
      name: "Fire",
      emitters: [{ id: "fire-emitter", render: { texture: "fire.png" } }],
    });
    writeJson(resolve(projectRoot, "particle-data/effects/smoke.json"), {
      id: "smoke",
      name: "Smoke",
      emitters: [{ id: "smoke-emitter", render: { texture: "smoke.png" } }],
    });
    mkdirSync(resolve(projectRoot, "assets"), { recursive: true });
    writeFileSync(resolve(projectRoot, "assets/fire.png"), "fire");
    writeFileSync(resolve(projectRoot, "assets/smoke.png"), "smoke");

    const result = await writeVfxExportFromProject({
      projectRoot,
      effectDataPath: "particle-data/effects",
      effectFile: "smoke.json",
      assetRootPath: "assets",
      outputPath: "out/vfx",
      generatedAt: "2026-06-15T00:00:00.000Z",
    });

    expect(result.ok).toBe(true);
    expect(result.effectCount).toBe(1);
    expect(result.manifest?.effects).toEqual([
      expect.objectContaining({
        sourceEffectFile: "smoke.json",
        path: "effects/smoke.json",
      }),
    ]);
    expect(result.writtenFiles.map((file) => file.path).sort()).toEqual([
      "out/vfx/effects/smoke.json",
      "out/vfx/manifest.json",
      "out/vfx/smoke.png",
    ]);
    expect(existsSync(resolve(projectRoot, "out/vfx/fire.png"))).toBe(false);
    expect(existsSync(resolve(projectRoot, "out/vfx/effects/fire.json"))).toBe(
      false,
    );
  });

  it("rejects a requested effect that is outside or missing from the effect root", async () => {
    const projectRoot = createTempProject();
    writeJson(resolve(projectRoot, "particle-data/effects/spark.json"), {
      id: "spark",
      name: "Spark",
      emitters: [],
    });
    const options = {
      projectRoot,
      effectDataPath: "particle-data/effects",
      assetRootPath: "assets",
      outputPath: "out/vfx",
    };

    await expect(
      writeVfxExportFromProject({ ...options, effectFile: "../spark.json" }),
    ).rejects.toThrow("Effect file path must stay inside the project root");
    await expect(
      writeVfxExportFromProject({ ...options, effectFile: "missing.json" }),
    ).rejects.toThrow('Effect file "missing.json" was not found');
  });

  it("exports effects and assets from folders outside the project root", async () => {
    const workspaceRoot = createTempProject();
    const projectRoot = resolve(workspaceRoot, "project");
    const effectsRoot = resolve(workspaceRoot, "shared-effects");
    const assetsRoot = resolve(workspaceRoot, "shared-assets");
    mkdirSync(projectRoot, { recursive: true });
    writeJson(resolve(effectsRoot, "nested/spark.json"), {
      id: "external-spark",
      name: "External Spark",
      emitters: [{ id: "emitter", render: { texture: "particles/spark.png" } }],
    });
    const assetPath = resolve(assetsRoot, "particles/spark.png");
    mkdirSync(dirname(assetPath), { recursive: true });
    writeFileSync(assetPath, "raw");

    const result = await writeVfxExportFromProject({
      projectRoot,
      effectDataPath: "../shared-effects",
      assetRootPath: "../shared-assets",
      outputPath: "out/vfx",
      generatedAt: "2026-06-15T00:00:00.000Z",
    });

    expect(result.ok).toBe(true);
    expect(result.effectDataPath).toBe("../shared-effects");
    expect(result.assetRootPath).toBe("../shared-assets");
    expect(result.effectCount).toBe(1);
    expect(result.writtenFiles.map((file) => file.path).sort()).toEqual([
      "out/vfx/effects/nested/spark.json",
      "out/vfx/manifest.json",
      "out/vfx/particles/spark.png",
    ]);

    const effect = JSON.parse(
      readFileSync(
        resolve(projectRoot, "out/vfx/effects/nested/spark.json"),
        "utf8",
      ),
    ) as Record<string, unknown>;
    expect(effect.sourceEffectFile).toBe("nested/spark.json");
    expect(effect.sourceEffectId).toBe("external-spark");
    const manifest = JSON.parse(
      readFileSync(resolve(projectRoot, "out/vfx/manifest.json"), "utf8"),
    ) as { assets?: { path?: string }[] };
    expect(manifest.assets?.[0]?.path).toBe("particles/spark.png");
  });

  it("writes export output outside the project when external output is opted in", async () => {
    const workspaceRoot = createTempProject();
    const projectRoot = resolve(workspaceRoot, "project");
    mkdirSync(projectRoot, { recursive: true });
    writeJson(resolve(projectRoot, "particle-data/effects/spark.json"), {
      id: "external-output-spark",
      name: "External Output Spark",
      emitters: [{ id: "emitter" }],
    });

    const result = await writeVfxExportFromProject({
      projectRoot,
      effectDataPath: "particle-data/effects",
      assetRootPath: "assets",
      outputPath: "../game-vfx",
      allowExternalOutput: true,
      generatedAt: "2026-06-15T00:00:00.000Z",
    });

    expect(result.ok).toBe(true);
    expect(result.outputPath).toBe("../game-vfx");
    expect(
      existsSync(resolve(workspaceRoot, "game-vfx/effects/spark.json")),
    ).toBe(true);
    expect(
      existsSync(resolve(projectRoot, "game-vfx/effects/spark.json")),
    ).toBe(false);
  });

  it("does not re-ingest prior output when the effect source root is the project root", async () => {
    const projectRoot = createTempProject();
    writeJson(resolve(projectRoot, "spark.json"), {
      id: "source-spark",
      name: "Source Spark",
      emitters: [{ id: "emitter" }],
    });
    writeJson(resolve(projectRoot, "out/vfx/effects/old-export.json"), {
      id: "old-export",
      name: "Old Export",
      emitters: [{ id: "stale" }],
    });

    const result = await writeVfxExportFromProject({
      projectRoot,
      effectDataPath: ".",
      assetRootPath: "assets",
      outputPath: "out/vfx",
      generatedAt: "2026-06-15T00:00:00.000Z",
    });

    expect(result.ok).toBe(true);
    expect(result.effectCount).toBe(1);
    expect(result.writtenFiles.map((file) => file.path).sort()).toEqual([
      "out/vfx/effects/spark.json",
      "out/vfx/manifest.json",
    ]);
  });

  it("writes diagnostics instead of supported output when raw assets are missing", async () => {
    const projectRoot = createTempProject();
    writeJson(
      resolve(projectRoot, "particle-data/effects/missing-asset.json"),
      {
        id: "missing-asset",
        name: "Missing Asset",
        emitters: [
          {
            id: "emitter",
            render: { texture: "missing/spark.png" },
          },
        ],
      },
    );

    const result = await writeVfxExportFromProject({
      projectRoot,
      effectDataPath: "particle-data/effects",
      assetRootPath: "assets",
      outputPath: "out/vfx",
      generatedAt: "2026-06-15T00:00:00.000Z",
    });

    expect(result.ok).toBe(false);
    expect(result.blocked).toBe(true);
    expect(result.validation.blockers).toEqual([
      expect.objectContaining({
        code: "invalid-asset-ref",
        path: "missing-asset.json.assets.0.path",
        message:
          'Missing raw texture asset "missing/spark.png" in asset root "assets".',
      }),
    ]);
    expect(result.writtenFiles.map((file) => file.path)).toEqual([
      "out/vfx/export-diagnostics.json",
    ]);
    expect(existsSync(resolve(projectRoot, "out/vfx/manifest.json"))).toBe(
      false,
    );

    const diagnostics = JSON.parse(
      readFileSync(
        resolve(projectRoot, "out/vfx/export-diagnostics.json"),
        "utf8",
      ),
    ) as {
      assetRootPath?: string;
      validation?: { blockers?: unknown[] };
    };
    expect(diagnostics.assetRootPath).toBe("assets");
    expect(diagnostics.validation?.blockers).toHaveLength(1);
  });

  it("rewrites redirected asset paths before export", async () => {
    const projectRoot = createTempProject();
    writeJson(resolve(projectRoot, "particle-data/effects/redirected.json"), {
      id: "redirected",
      name: "Redirected",
      emitters: [
        {
          id: "emitter",
          render: { texture: "TEXTURES/old.png" },
        },
      ],
    });
    const assetPath = resolve(projectRoot, "assets/Textures/live.png");
    mkdirSync(dirname(assetPath), { recursive: true });
    writeFileSync(assetPath, "raw");
    writeJson(resolve(projectRoot, "assets", VFX_ASSET_REDIRECTS_FILE), {
      version: 1,
      redirects: [{ from: "TEXTURES/old.png", to: "Textures/live.png", at: 1 }],
    });

    const result = await writeVfxExportFromProject({
      projectRoot,
      effectDataPath: "particle-data/effects",
      assetRootPath: "assets",
      outputPath: "out/vfx",
      generatedAt: "2026-06-15T00:00:00.000Z",
    });

    expect(result.ok).toBe(true);
    expect(result.manifest?.assets).toContainEqual({
      id: "live",
      type: "texture",
      path: "Textures/live.png",
    });
    const effect = JSON.parse(
      readFileSync(
        resolve(projectRoot, "out/vfx/effects/redirected.json"),
        "utf8",
      ),
    ) as { emitters?: { render?: { texture?: string } }[] };
    expect(effect.emitters?.[0]?.render?.texture).toBe("Textures/live.png");
  });

  it("writes diagnostics and removes stale generated output when blocked", async () => {
    const projectRoot = createTempProject();
    writeJson(resolve(projectRoot, "particle-data/effects/bad-sheet.json"), {
      id: "bad-sheet",
      name: "Bad Sheet",
      emitters: [
        {
          id: "emitter",
          modules: { textureSheetAnimation: true },
          advanced: {
            textureSheetAnimation: {
              mode: "atlas",
              frames: ["spark-a", "spark-b"],
            },
          },
        },
      ],
    });
    writeJson(resolve(projectRoot, "out/vfx/manifest.json"), {
      stale: true,
    });
    writeJson(resolve(projectRoot, "out/vfx/effects/stale.json"), {
      stale: true,
    });

    const result = await writeVfxExportFromProject({
      projectRoot,
      effectDataPath: "particle-data/effects",
      assetRootPath: "assets",
      outputPath: "out/vfx",
      generatedAt: "2026-06-15T00:00:00.000Z",
    });

    expect(result.ok).toBe(false);
    expect(result.blocked).toBe(true);
    expect(result.validation.blockers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: "emitters.0.advanced.textureSheetAnimation.mode",
        }),
      ]),
    );
    expect(result.writtenFiles.map((file) => file.path)).toEqual([
      "out/vfx/export-diagnostics.json",
    ]);
    expect(existsSync(resolve(projectRoot, "out/vfx/manifest.json"))).toBe(
      false,
    );
    expect(existsSync(resolve(projectRoot, "out/vfx/effects/stale.json"))).toBe(
      false,
    );

    const diagnostics = JSON.parse(
      readFileSync(
        resolve(projectRoot, "out/vfx/export-diagnostics.json"),
        "utf8",
      ),
    ) as { validation?: { blockers?: unknown[] } };
    expect(diagnostics.validation?.blockers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: "emitters.0.advanced.textureSheetAnimation.mode",
        }),
      ]),
    );
  });

  it("exports material asset refs with real project .material paths", async () => {
    const projectRoot = createTempProject();
    writeJson(resolve(projectRoot, "assets/materials/gvidon.material"), {
      id: "M_Gvidon",
      name: "Gvidon",
      blend: "normal",
      nodes: [
        {
          id: "round",
          type: "sphericalParticleOpacity",
          inputs: {},
          params: { density: 0.32, center: [0.5, 0.5, 0, 0], radius: 0.4 },
          position: { x: 0, y: 0 },
        },
      ],
      edges: [
        {
          id: "e-base",
          source: "round",
          sourceHandle: "Opacity",
          target: "output",
          targetHandle: "baseColor",
        },
        {
          id: "e-opacity",
          source: "round",
          sourceHandle: "Opacity",
          target: "output",
          targetHandle: "opacity",
        },
      ],
      params: [],
      outputs: { baseColor: "e-base", opacity: "e-opacity" },
    });
    writeJson(resolve(projectRoot, "particle-data/effects/round.json"), {
      id: "round",
      name: "Round",
      emitters: [
        {
          id: "emitter",
          render: {
            material: { id: "inst-gvidon", shaderId: "M_Gvidon" },
          },
        },
      ],
    });

    const result = await writeVfxExportFromProject({
      projectRoot,
      effectDataPath: "particle-data/effects",
      assetRootPath: "assets",
      outputPath: "out/vfx",
      generatedAt: "2026-06-15T00:00:00.000Z",
    });

    expect(result.ok).toBe(true);
    expect(result.manifest?.assets).toContainEqual({
      id: "M_Gvidon",
      type: "material",
      path: "materials/gvidon.material",
    });

    const manifest = JSON.parse(
      readFileSync(resolve(projectRoot, "out/vfx/manifest.json"), "utf8"),
    ) as { assets?: unknown[] };
    expect(manifest.assets).toContainEqual({
      id: "M_Gvidon",
      type: "material",
      path: "materials/gvidon.material",
    });
  });

  it("exports current subgraph definitions as portable material logic", async () => {
    const projectRoot = createTempProject();
    const fn = normalizeShaderGraph({
      id: "function",
      name: "Gain",
      params: [{ name: "Strength", type: "float", default: 0.2 }],
      nodes: [
        {
          id: "param",
          type: "param",
          params: { name: "Strength" },
          inputs: {},
        },
      ],
      subgraph: {
        outputs: [
          {
            id: "result",
            name: "Result",
            type: "float",
            nodeId: "param",
            handle: "Out",
          },
        ],
      },
    });
    const graph = normalizeShaderGraph({
      id: "parent",
      name: "Parent",
      nodes: [
        {
          id: "call",
          type: "subgraph",
          params: { path: "Gain.material", graph: fn },
          inputs: {},
        },
      ],
      edges: [
        {
          id: "out",
          source: "call",
          sourceHandle: "result",
          target: "output",
          targetHandle: "baseColor",
        },
      ],
      outputs: { baseColor: "out" },
    });
    writeJson(resolve(projectRoot, "assets/materials/Parent.material"), graph);
    fn.params[0].default = 0.6;
    writeJson(resolve(projectRoot, "assets/materials/Gain.material"), fn);
    writeJson(resolve(projectRoot, "particle-data/effects/gain.json"), {
      id: "gain",
      emitters: [
        {
          id: "emitter",
          render: { material: { id: "i", shaderId: "parent" } },
        },
      ],
    });
    const result = await writeVfxExportFromProject({
      projectRoot,
      effectDataPath: "particle-data/effects",
      assetRootPath: "assets",
      outputPath: "out/vfx",
    });
    expect(result.ok).toBe(true);
    const exported = normalizeShaderGraph(
      JSON.parse(
        readFileSync(
          resolve(projectRoot, "out/vfx/materials/Parent.material"),
          "utf8",
        ),
      ),
    );
    expect(exported.nodes.some((n) => n.type === "subgraph")).toBe(false);
    expect(
      makeTexelEvaluator(exported, createMaterialInstance(exported, "i"))(
        [1, 1, 1, 1],
        [0, 0],
      )[0],
    ).toBe(0.6);
  });

  it("exports material asset refs from any folder in the asset root", async () => {
    const projectRoot = createTempProject();
    writeJson(resolve(projectRoot, "assets/Effects/Fire/gvidon.material"), {
      id: "M_CustomFolder",
      name: "Custom Folder Material",
      blend: "normal",
      nodes: [],
      edges: [],
      params: [],
      outputs: {},
    });
    writeJson(resolve(projectRoot, "particle-data/effects/custom-mat.json"), {
      id: "custom-mat",
      name: "Custom Mat",
      emitters: [
        {
          id: "emitter",
          render: {
            material: { id: "inst-custom", shaderId: "M_CustomFolder" },
          },
        },
      ],
    });

    const result = await writeVfxExportFromProject({
      projectRoot,
      effectDataPath: "particle-data/effects",
      assetRootPath: "assets",
      outputPath: "out/vfx",
      generatedAt: "2026-06-15T00:00:00.000Z",
    });

    expect(result.ok).toBe(true);
    expect(result.manifest?.assets).toContainEqual({
      id: "M_CustomFolder",
      type: "material",
      path: "Effects/Fire/gvidon.material",
    });
  });

  it("ignores exported bundle copies of materials inside the asset root", async () => {
    const projectRoot = createTempProject();
    const material = (name: string) => ({
      id: "M_Fire",
      name,
      blend: "normal",
      nodes: [],
      edges: [],
      params: [],
      outputs: {},
    });
    writeJson(
      resolve(projectRoot, "Effects/Fire/fire.material"),
      material("Fresh"),
    );
    // An older export copied back into the project, outside the current output.
    writeJson(resolve(projectRoot, "old-out/vfx/manifest.json"), {
      kind: "vfx-manifest",
      effects: [],
      assets: [],
    });
    writeJson(
      resolve(projectRoot, "old-out/vfx/Effects/Fire/fire.material"),
      material("Stale"),
    );
    writeJson(resolve(projectRoot, "effects/fire.json"), {
      id: "fire",
      name: "Fire",
      emitters: [
        {
          id: "emitter",
          render: { material: { id: "inst-fire", shaderId: "M_Fire" } },
        },
      ],
    });

    const result = await writeVfxExportFromProject({
      projectRoot,
      effectDataPath: "effects",
      assetRootPath: ".",
      outputPath: "out/vfx",
      generatedAt: "2026-06-15T00:00:00.000Z",
    });

    expect(result.ok).toBe(true);
    expect(result.manifest?.assets).toContainEqual({
      id: "M_Fire",
      type: "material",
      path: "Effects/Fire/fire.material",
    });
    expect(
      readJson(resolve(projectRoot, "out/vfx/Effects/Fire/fire.material")),
    ).toMatchObject({ name: "Fresh" });
  });

  it("blocks project export when an effect references a missing material graph", async () => {
    const projectRoot = createTempProject();
    writeJson(resolve(projectRoot, "particle-data/effects/missing-mat.json"), {
      id: "missing-mat",
      name: "Missing Material",
      emitters: [
        {
          id: "emitter",
          render: {
            texture: "spark.png",
            material: {
              id: "inst-missing",
              shaderId: "M_Missing",
              mainTex: { type: "texture", id: "spark", path: "spark.png" },
            },
          },
        },
      ],
    });
    const assetPath = resolve(projectRoot, "assets/spark.png");
    mkdirSync(dirname(assetPath), { recursive: true });
    writeFileSync(assetPath, "raw");

    const result = await writeVfxExportFromProject({
      projectRoot,
      effectDataPath: "particle-data/effects",
      assetRootPath: "assets",
      outputPath: "out/vfx",
      generatedAt: "2026-06-15T00:00:00.000Z",
    });

    expect(result.ok).toBe(false);
    expect(result.blocked).toBe(true);
    expect(result.validation.blockers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "missing-material",
          path: "emitters.0.render.material",
        }),
      ]),
    );
    expect(result.writtenFiles.map((file) => file.path)).toEqual([
      "out/vfx/export-diagnostics.json",
    ]);
    expect(existsSync(resolve(projectRoot, "out/vfx/manifest.json"))).toBe(
      false,
    );
  });

  describe("incremental single-effect export", () => {
    const createTwoEffectProject = (): string => {
      const projectRoot = createTempProject();
      writeJson(resolve(projectRoot, "particle-data/effects/fire.json"), {
        id: "fire",
        name: "Fire",
        emitters: [{ id: "fire-emitter", render: { texture: "fire.png" } }],
      });
      writeJson(resolve(projectRoot, "particle-data/effects/smoke.json"), {
        id: "smoke",
        name: "Smoke",
        emitters: [{ id: "smoke-emitter", render: { texture: "smoke.png" } }],
      });
      mkdirSync(resolve(projectRoot, "assets"), { recursive: true });
      writeFileSync(resolve(projectRoot, "assets/fire.png"), "fire");
      writeFileSync(resolve(projectRoot, "assets/smoke.png"), "smoke");
      return projectRoot;
    };

    const exportOptions = (projectRoot: string) => ({
      projectRoot,
      effectDataPath: "particle-data/effects",
      assetRootPath: "assets",
      outputPath: "out/vfx",
    });

    it("keeps the other effects and their assets in the bundle", async () => {
      const projectRoot = createTwoEffectProject();
      await writeVfxExportFromProject({
        ...exportOptions(projectRoot),
        generatedAt: "2026-06-15T00:00:00.000Z",
      });

      writeJson(resolve(projectRoot, "particle-data/effects/smoke.json"), {
        id: "smoke",
        name: "Smoke",
        emitters: [
          {
            id: "smoke-emitter",
            render: { texture: "smoke.png" },
            forces: { gravity: -1 },
          },
        ],
      });
      const result = await writeVfxExportFromProject({
        ...exportOptions(projectRoot),
        effectFile: "smoke.json",
        generatedAt: "2026-06-16T00:00:00.000Z",
      });

      expect(result.ok).toBe(true);
      expect(result.effectCount).toBe(1);
      expect(
        existsSync(resolve(projectRoot, "out/vfx/effects/fire.json")),
      ).toBe(true);
      expect(existsSync(resolve(projectRoot, "out/vfx/fire.png"))).toBe(true);

      const manifest = readJson(
        resolve(projectRoot, "out/vfx/manifest.json"),
      ) as {
        generatedAt: string;
        effects: { path: string }[];
        assets: { path: string }[];
      };
      expect(manifest.generatedAt).toBe("2026-06-16T00:00:00.000Z");
      expect(manifest.effects.map((entry) => entry.path)).toEqual([
        "effects/fire.json",
        "effects/smoke.json",
      ]);
      expect(manifest.assets.map((asset) => asset.path).sort()).toEqual([
        "fire.png",
        "smoke.png",
      ]);
      // Carried effect files are refreshed to the manifest's generatedAt so the
      // loader's manifest/effect consistency check still passes.
      const fire = readJson(
        resolve(projectRoot, "out/vfx/effects/fire.json"),
      ) as { generatedAt: string; id: string };
      expect(fire.generatedAt).toBe("2026-06-16T00:00:00.000Z");
      expect(fire.id).toBe("fire");
    });

    it("changes only the re-exported effect: no timestamp churn, same order", async () => {
      const projectRoot = createTwoEffectProject();
      await writeVfxExportFromProject(exportOptions(projectRoot));
      const out = (path: string) =>
        readFileSync(resolve(projectRoot, "out/vfx", path), "utf8");
      const smokeBefore = out("effects/smoke.json");
      const manifestBefore = readJson(
        resolve(projectRoot, "out/vfx/manifest.json"),
      ) as { generatedAt: string; effects: { path: string }[] };

      writeJson(resolve(projectRoot, "particle-data/effects/fire.json"), {
        id: "fire",
        name: "Fire",
        emitters: [
          {
            id: "fire-emitter",
            render: { texture: "fire.png" },
            forces: { gravity: 2 },
          },
        ],
      });
      const result = await writeVfxExportFromProject({
        ...exportOptions(projectRoot),
        effectFile: "fire.json",
      });

      expect(result.ok).toBe(true);
      // The untouched effect's compiled file is byte-identical and not rewritten.
      expect(out("effects/smoke.json")).toBe(smokeBefore);
      expect(
        result.writtenFiles.some((file) => file.path.endsWith("smoke.json")),
      ).toBe(false);
      const manifest = readJson(
        resolve(projectRoot, "out/vfx/manifest.json"),
      ) as { generatedAt: string; effects: { path: string }[] };
      expect(manifest.generatedAt).toBe(manifestBefore.generatedAt);
      // The re-exported effect keeps its slot instead of moving to the end.
      expect(manifest.effects.map((entry) => entry.path)).toEqual(
        manifestBefore.effects.map((entry) => entry.path),
      );
    });

    it("re-running a full export on unchanged sources rewrites nothing", async () => {
      const projectRoot = createTwoEffectProject();
      await writeVfxExportFromProject(exportOptions(projectRoot));
      const snapshot = () =>
        ["manifest.json", "effects/fire.json", "effects/smoke.json"].map(
          (path) => readFileSync(resolve(projectRoot, "out/vfx", path), "utf8"),
        );
      const before = snapshot();
      await writeVfxExportFromProject(exportOptions(projectRoot));
      expect(snapshot()).toEqual(before);
    });

    it("produces a merged manifest the official loader accepts", async () => {
      const projectRoot = createTwoEffectProject();
      await writeVfxExportFromProject({
        ...exportOptions(projectRoot),
        generatedAt: "2026-06-15T00:00:00.000Z",
      });
      await writeVfxExportFromProject({
        ...exportOptions(projectRoot),
        effectFile: "smoke.json",
        generatedAt: "2026-06-16T00:00:00.000Z",
      });

      const manifest = readJson(
        resolve(projectRoot, "out/vfx/manifest.json"),
      ) as { effects: { path: string }[]; assets: { path: string }[] };
      const bundle = loadVfxExportBundle(
        {
          manifest,
          effectsByPath: Object.fromEntries(
            manifest.effects.map((entry) => [
              entry.path,
              readJson(resolve(projectRoot, "out/vfx", entry.path)),
            ]),
          ),
          assetPaths: manifest.assets.map((asset) => asset.path),
        },
        { requireEveryAsset: true },
      );

      expect([...bundle.effectsById.keys()].sort()).toEqual(["fire", "smoke"]);
    });

    it("prunes assets no longer referenced by any exported effect", async () => {
      const projectRoot = createTwoEffectProject();
      await writeVfxExportFromProject({
        ...exportOptions(projectRoot),
        generatedAt: "2026-06-15T00:00:00.000Z",
      });
      expect(existsSync(resolve(projectRoot, "out/vfx/smoke.png"))).toBe(true);

      writeJson(resolve(projectRoot, "particle-data/effects/smoke.json"), {
        id: "smoke",
        name: "Smoke",
        emitters: [{ id: "smoke-emitter", render: { texture: "fire.png" } }],
      });
      const result = await writeVfxExportFromProject({
        ...exportOptions(projectRoot),
        effectFile: "smoke.json",
        generatedAt: "2026-06-16T00:00:00.000Z",
      });

      expect(result.ok).toBe(true);
      expect(existsSync(resolve(projectRoot, "out/vfx/smoke.png"))).toBe(false);
      // fire.png is still referenced by the carried fire effect.
      expect(existsSync(resolve(projectRoot, "out/vfx/fire.png"))).toBe(true);
      expect(
        result.writtenFiles.filter((file) => file.kind === "removed"),
      ).toEqual([{ kind: "removed", path: "out/vfx/smoke.png", bytes: 0 }]);
      const manifest = readJson(
        resolve(projectRoot, "out/vfx/manifest.json"),
      ) as { assets: { path: string }[] };
      expect(manifest.assets.map((asset) => asset.path)).toEqual(["fire.png"]);
    });

    it("leaves the existing bundle intact when the requested effect is blocked", async () => {
      const projectRoot = createTwoEffectProject();
      await writeVfxExportFromProject({
        ...exportOptions(projectRoot),
        generatedAt: "2026-06-15T00:00:00.000Z",
      });
      const before = readFileSync(
        resolve(projectRoot, "out/vfx/manifest.json"),
        "utf8",
      );

      writeJson(resolve(projectRoot, "particle-data/effects/smoke.json"), {
        id: "smoke",
        name: "Smoke",
        emitters: [
          { id: "smoke-emitter", render: { texture: "missing/gone.png" } },
        ],
      });
      const result = await writeVfxExportFromProject({
        ...exportOptions(projectRoot),
        effectFile: "smoke.json",
        generatedAt: "2026-06-16T00:00:00.000Z",
      });

      expect(result.ok).toBe(false);
      expect(result.blocked).toBe(true);
      expect(result.writtenFiles.map((file) => file.path)).toEqual([
        "out/vfx/export-diagnostics.json",
      ]);
      expect(
        readFileSync(resolve(projectRoot, "out/vfx/manifest.json"), "utf8"),
      ).toBe(before);
      expect(
        existsSync(resolve(projectRoot, "out/vfx/effects/fire.json")),
      ).toBe(true);
      expect(
        existsSync(resolve(projectRoot, "out/vfx/effects/smoke.json")),
      ).toBe(true);
      expect(existsSync(resolve(projectRoot, "out/vfx/smoke.png"))).toBe(true);
    });

    it("does not block on another effect's problems", async () => {
      const projectRoot = createTwoEffectProject();
      // fire.json references an asset that does not exist: a full export is
      // blocked, but exporting smoke.json alone must still succeed.
      writeJson(resolve(projectRoot, "particle-data/effects/fire.json"), {
        id: "fire",
        name: "Fire",
        emitters: [{ id: "fire-emitter", render: { texture: "gone.png" } }],
      });

      expect(
        (
          await writeVfxExportFromProject({
            ...exportOptions(projectRoot),
            generatedAt: "2026-06-15T00:00:00.000Z",
          })
        ).ok,
      ).toBe(false);

      const result = await writeVfxExportFromProject({
        ...exportOptions(projectRoot),
        effectFile: "smoke.json",
        generatedAt: "2026-06-16T00:00:00.000Z",
      });
      expect(result.ok).toBe(true);
      expect(result.manifest?.effects.map((entry) => entry.path)).toEqual([
        "effects/smoke.json",
      ]);
    });

    it("recreates a valid bundle when the previous manifest is corrupt", async () => {
      const projectRoot = createTwoEffectProject();
      await writeVfxExportFromProject({
        ...exportOptions(projectRoot),
        generatedAt: "2026-06-15T00:00:00.000Z",
      });
      writeFileSync(
        resolve(projectRoot, "out/vfx/manifest.json"),
        "{ not json",
      );

      const result = await writeVfxExportFromProject({
        ...exportOptions(projectRoot),
        effectFile: "smoke.json",
        generatedAt: "2026-06-16T00:00:00.000Z",
      });

      expect(result.ok).toBe(true);
      expect(result.manifest?.effects.map((entry) => entry.path)).toEqual([
        "effects/smoke.json",
      ]);
    });
  });

  it("skips nested projects when walking the effect data path", async () => {
    const projectRoot = createTempProject();
    writeJson(resolve(projectRoot, "vfx-editor.prj"), { app: "vfx-editor" });
    writeJson(resolve(projectRoot, "effects/spark.json"), {
      id: "spark",
      name: "Spark",
      emitters: [{ id: "emitter" }],
    });
    // A nested project with its own assets: it owns its export, and its
    // missing asset must not block the parent's.
    writeJson(resolve(projectRoot, "3d/vfx-editor.prj"), { app: "vfx-editor" });
    writeJson(resolve(projectRoot, "3d/effects/nested.json"), {
      id: "nested",
      name: "Nested",
      emitters: [{ id: "emitter", render: { texture: "nested-only.png" } }],
    });
    writeJson(resolve(projectRoot, "3d/materials/nested.material"), {
      id: "M_Nested",
      name: "Nested Material",
      nodes: [],
      edges: [],
    });

    const result = await writeVfxExportFromProject({
      projectRoot,
      effectDataPath: ".",
      assetRootPath: ".",
      outputPath: "out/vfx",
      generatedAt: "2026-06-15T00:00:00.000Z",
    });

    expect(result.ok).toBe(true);
    expect(result.effectCount).toBe(1);
    expect(result.manifest?.effects.map((entry) => entry.path)).toEqual([
      "effects/effects/spark.json",
    ]);
  });
});

function createTempProject(): string {
  const root = mkdtempSync(resolve(tmpdir(), "vfx-export-writer-"));
  tempRoots.push(root);
  return root;
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8")) as unknown;
}

function writeJson(path: string, data: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`);
}
