import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, expect, afterEach } from "vitest";
import { runNixieFxCli } from "../cli";
import { normalizeEditorProjectFile } from "../project";
import { isVfxComponentScriptPath } from "../runtime/assets/paths";
import { normalizeThreeVfxEffect } from "../runtime/three/normalizeEffect";
import { compileVfxExport } from "./compiler";
import { verifyVfxComponentSources } from "./componentSources";
import { loadVfxExportBundle } from "./loader";
import { nodeExportIo } from "./nodeExportIo";
import { writeVfxExportFromProject } from "./nodeWriter";
import { compareVfxExportToSources } from "./status";
import { writeVfxExportWithIo } from "./writer";

const script = "components/follow.mjs";
const code =
  'throw Error("must not execute"); export function sample(ctx,out) { out.local(ctx.slot,{"position.x":ctx.time}) }';
const asset = {
  type: "componentScript",
  id: script,
  path: script,
  sha256: createHash("sha256").update(code).digest("hex"),
};
const actor = {
  app: "vfx-editor",
  kind: "particle-effect",
  version: 3,
  id: "actor",
  name: "Actor",
  targetProfile: "three-world-3d",
  slots: [
    {
      id: "base",
      name: "Base",
      animation: {
        "position.y": {
          mode: "smooth",
          keys: [
            [0, 0],
            [1, 2],
          ],
        },
      },
    },
    { id: "leaf", name: "Leaf", parentId: "base" },
  ],
  components: [
    {
      id: "follow",
      script,
      slot: "leaf",
      writes: ["slot:leaf"],
      props: { damping: 4 },
      required: true,
    },
  ],
  emitters: [{ id: "main" }],
};
const old = { id: "smoke", name: "Smoke", emitters: [{ id: "p" }] };
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { force: true, recursive: true });
});
function project() {
  const projectRoot = mkdtempSync(join(tmpdir(), "nixie-prefab-"));
  roots.push(projectRoot);
  const options = {
    projectRoot,
    effectDataPath: "effects",
    outputPath: "out",
    assetRootPath: "assets",
  };
  const file = (path: string) => join(projectRoot, path);
  const write = (path: string, data: unknown) =>
    writeFileSync(
      file(path),
      typeof data === "string" ? data : JSON.stringify(data),
    );
  const read = (path: string) => readFileSync(file(path), "utf8");
  mkdirSync(file("assets/components"), { recursive: true });
  mkdirSync(file("effects"));
  const projectFile = {
    app: "vfx-editor",
    kind: "project",
    version: 2,
    id: "sample",
    name: "Sample",
    settings: options,
    createdAt: "a",
    updatedAt: "b",
  };
  write("vfx-editor.prj", projectFile);
  write("effects/actor.json", actor);
  write("effects/smoke.json", old);
  write("assets/" + script, code);
  return { file, read, write, options, projectFile };
}

it("limits scripts to canonical component paths", () => {
  expect(isVfxComponentScriptPath("components/nested/sample.js")).toBe(true);
  for (const path of [
    "a.mjs",
    ".nixie/preview/pipeline.mjs",
    "components/../other.mjs",
    "components/.hidden.js",
    "components/node_modules/import.js",
  ]) {
    expect(isVfxComponentScriptPath(path)).toBe(false);
  }
});

it("keeps the project version and old bundle readers while rejecting future data", () => {
  const { projectFile } = project();
  for (const version of [1, 2])
    expect(
      normalizeEditorProjectFile({ ...projectFile, version }).version,
    ).toBe(version);
  expect(() =>
    normalizeEditorProjectFile({ ...projectFile, version: 3 }),
  ).toThrow("Unsupported");
  const { manifest, effects } = compileVfxExport([old]);
  const { path, effect } = effects[0];
  expect(manifest.version).toBe(1);
  for (const version of [1, 2, 3]) {
    const input = {
      manifest: { ...manifest, version },
      effectsByPath: { [path]: { ...effect, version } },
    };
    expect(loadVfxExportBundle(input).effectsById.get(old.id)?.version).toBe(
      version,
    );
  }
  expect(() =>
    loadVfxExportBundle({
      manifest: { ...manifest, version: 4 },
      effectsByPath: {},
    }),
  ).toThrow("version");
  expect(compileVfxExport([{ ...actor, version: 4 }]).validation.valid).toBe(
    false,
  );
});

it("preserves hierarchy, scripts and digests when incrementally replacing a legacy effect", async () => {
  const { options, read } = project();
  const first = await writeVfxExportFromProject(options);
  expect(first.validation.errors).toEqual([]);
  expect(
    first.validation.warnings.some((warning) =>
      warning.path.endsWith("props.damping"),
    ),
  ).toBe(false);
  const result = await writeVfxExportFromProject({
    ...options,
    effectFile: "smoke.json",
  });
  expect(result.manifest?.version).toBe(3);
  expect(result.manifest?.assets).toEqual([asset]);
  expect(read("out/" + script)).toBe(code);
  const manifest = result.manifest!;
  const effectsByPath = Object.fromEntries(
    manifest.effects.map((e) => [e.path, JSON.parse(read("out/" + e.path))]),
  );
  const loaded = loadVfxExportBundle(
    { manifest, effectsByPath, assetPaths: [script] },
    { requireEveryAsset: true },
  );
  const effect = loaded.effectsById.get(actor.id)!;
  expect(normalizeThreeVfxEffect(effect)).toMatchObject({
    slots: actor.slots,
    components: actor.components,
    version: 3,
  });
  await verifyVfxComponentSources(manifest, { [script]: code });
  expect(manifest.componentDigest).toBe(
    createHash("sha256")
      .update(JSON.stringify([[script, asset.sha256]]))
      .digest("hex"),
  );
  await expect(
    verifyVfxComponentSources(
      { ...manifest, componentDigest: "0".repeat(64) },
      { [script]: code },
    ),
  ).rejects.toThrow("inventory");
  await expect(
    verifyVfxComponentSources(manifest, { [script]: code + " " }),
  ).rejects.toThrow("changed");
  expect(() =>
    loadVfxExportBundle({ manifest, effectsByPath, assetPaths: [] }),
  ).toThrow("missing asset");
  expect(() =>
    loadVfxExportBundle({
      manifest: { ...manifest, version: 1 },
      effectsByPath,
    }),
  ).toThrow("v3");
  expect(() =>
    loadVfxExportBundle({
      manifest,
      effectsByPath: {
        ...effectsByPath,
        "effects/actor.json": {
          ...effect,
          components: [{ script: "other.js" }],
        },
      },
    }),
  ).toThrow("undeclared");
});

it("marks only dependent effects stale after JS-only edits and refreshes a shared module", async () => {
  const { options, write, read } = project();
  write("effects/second.json", { ...actor, id: "second" });
  const result = await writeVfxExportFromProject(options);
  const inputs = [
    { path: "actor.json", source: actor },
    { path: "smoke.json", source: old },
  ];
  expect(
    compareVfxExportToSources(result.manifest, inputs, {
      [script]: asset.sha256,
    }).counts.exported,
  ).toBe(2);
  const status = async () => {
    const output: string[] = [];
    expect(
      await runNixieFxCli(["export-status", "--project", options.projectRoot], {
        stdout: (text) => output.push(text),
      }),
    ).toBe(0);
    return output.join("\n");
  };
  expect(await status()).toContain("3 up to date, 0 stale");
  write("assets/" + script, code + "\n");
  expect(await status()).toContain("1 up to date, 2 stale");
  const second = await writeVfxExportFromProject({
    ...options,
    effectFile: "actor.json",
  });
  expect(second.manifest?.assets[0].sha256).not.toBe(asset.sha256);
  expect(JSON.parse(read("out/effects/second.json")).assets[0]).toEqual(
    second.manifest?.assets[0],
  );
  expect(await status()).toContain("3 up to date, 0 stale");
});

it("keeps previous output intact on missing, external, invalid and interrupted component writes", async () => {
  const { options, file, read, write } = project();
  expect((await writeVfxExportFromProject(options)).ok).toBe(true);
  const manifest = read("out/manifest.json");
  rmSync(file("assets/" + script));
  expect((await writeVfxExportFromProject(options)).blocked).toBe(true);
  write("external.mjs", code);
  symlinkSync(file("external.mjs"), file("assets/" + script));
  expect((await writeVfxExportFromProject(options)).blocked).toBe(true);
  rmSync(file("assets/" + script));
  write("assets/" + script, 'import "elsewhere"; ' + code);
  expect((await writeVfxExportFromProject(options)).blocked).toBe(true);
  write("assets/" + script, code);
  write("effects/actor.json", { ...actor, name: "Renamed" });
  const original = read("out/effects/actor.json");
  await expect(
    writeVfxExportWithIo(
      { ...options, effectFile: "actor.json" },
      {
        ...nodeExportIo,
        writeTextFile: (path, text) => {
          if (path.endsWith(script)) throw Error("disk failure");
          return nodeExportIo.writeTextFile(path, text);
        },
      },
    ),
  ).rejects.toThrow("disk failure");
  expect(read("out/manifest.json")).toBe(manifest);
  expect(read("out/effects/actor.json")).toBe(original);
  expect(read("out/" + script)).toBe(code);
});
