import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runNixieFxCli } from "./index";
import { digest } from "./prefabFiles";
import { servePrefabs } from "./prefabCommands";
import { applyStage, prefabOperation } from "./prefabs";
import { createDefaultParticleEffect } from "../engine/particles";

let root: string;
const file = "bell.json";
const curve = {
  mode: "linear",
  keys: [
    [0, 2],
    [1, 0],
  ],
};
const original = JSON.stringify({
  ...createDefaultParticleEffect("test", "test"),
  targetProfile: "three-world-3d",
  slots: [{ name: "Body", id: "body" }],
  editorMetadata: "retained",
});
const edit = {
  file,
  slot: "body",
  channel: "position.y",
  curve,
  expectedRevision: digest(original),
};
const project = {
  app: "vfx-editor",
  kind: "project",
  version: 2,
  id: "test",
  name: "Test",
  createdAt: "now",
  updatedAt: "now",
  settings: { effectDataPath: "effects", assetRootPath: "assets" },
};
const call = (op: string, args: unknown = {}) =>
  prefabOperation(root, op, args);
const staged = async (op: string, args: unknown) =>
  ((await call(op, args)) as { stageId: string }).stageId;
const effect = () => join(root, "effects", file);

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nixie-agent-"));
  await mkdir(join(root, "assets"));
  await mkdir(join(root, "effects"));
  await writeFile(join(root, "vfx-editor.prj"), JSON.stringify(project));
  await writeFile(effect(), original);
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("local prefab proposals", () => {
  it("proposes a diff without modifying the source and samples applied keys", async () => {
    expect(await call("inspect")).toMatchObject({
      packRevision: "none",
      files: [file],
    });
    expect(await call("inspect", { file })).toMatchObject({
      revision: digest(original),
    });
    const id = await staged("edit_track", edit);
    expect(await readFile(effect(), "utf8")).toBe(original);
    const lines: string[] = [];
    expect(
      await runNixieFxCli(["prefab", "apply", root, id], {
        stdout: (t) => lines.push(t),
      }),
    ).toBe(0);
    expect(JSON.parse(lines[0]).diff).toMatchObject({
      before: null,
      after: curve,
    });
    expect(JSON.parse(await readFile(effect(), "utf8"))).toMatchObject({
      version: 3,
      editorMetadata: "retained",
    });
    expect(await call("diagnostics", { file, time: 0.5 })).toMatchObject({
      valid: true,
      pose: [{ slot: "body", local: { "position.y": 1 } }],
    });
    await expect(applyStage(root, id)).rejects.toThrow("Revision conflict");
  });
  it("refuses stale, malformed or changed proposals and old projects", async () => {
    const id = await staged("edit_track", edit);
    await writeFile(join(root, ".nixie/staged", id + ".json"), "{}");
    await expect(applyStage(root, id)).rejects.toThrow("Revision conflict");
    await expect(
      call("edit_track", { ...edit, expectedRevision: "stale" }),
    ).rejects.toThrow("Revision conflict");
    await expect(
      call("edit_track", { ...edit, channel: "visible" }),
    ).rejects.toThrow("Invalid change");
    await writeFile(
      join(root, "vfx-editor.prj"),
      JSON.stringify({ ...project, version: 1 }),
    );
    await expect(call("edit_track", edit)).rejects.toThrow("upgraded copy");
  });
  it("checks the script without evaluating it and binds its exact revision", async () => {
    await mkdir(join(root, "assets/components"));
    const script = "components/behavior.mjs",
      module = join(root, "assets", script);
    const source =
      'throw Error("do not execute"); export function sample(ctx,out) {}';
    await writeFile(module, source);
    const request = {
      file,
      expectedRevision: digest(original),
      component: { id: "behavior", script, writes: ["slot:body"] },
    };
    const id = await staged("attach_component", request);
    await writeFile(module, source + "\n");
    await expect(applyStage(root, id)).rejects.toThrow("Revision conflict");
    await writeFile(module, "import './remote'; export function sample() {}");
    await expect(call("attach_component", request)).rejects.toThrow(
      "Invalid change",
    );
    await writeFile(module, source);
    await applyStage(root, id);
    expect(await call("validate", { file })).toMatchObject({
      scripts: { [script]: digest(source) },
      valid: true,
    });
  });
  it("refuses traversal and symlinks on reads and writes", async () => {
    await expect(call("inspect", { file: "../outside.json" })).rejects.toThrow(
      "project-relative",
    );
    await symlink(effect(), join(root, "effects", "alias.json"));
    await expect(call("inspect", { file: "alias.json" })).rejects.toThrow(
      "without links",
    );
    await symlink(join(root, "assets"), join(root, ".nixie"), "dir");
    await expect(call("edit_track", edit)).rejects.toThrow("without symlinks");
  });
  it("verifies the incoming preview pack again before switching", async () => {
    const dir = join(root, ".nixie/incoming");
    await mkdir(dir, { recursive: true });
    const source = 'throw Error("inert"); export function prepare() {}';
    const manifest = {
      schemaVersion: 1,
      adapterApi: 1,
      id: "demo",
      name: "Demo",
      version: "1",
      entry: "pipeline.mjs",
      three: "0.187.0",
      runtime: "0.1.0",
      backend: "three3d",
      scenarios: ["Default"],
      files: [
        { path: "pipeline.mjs", size: source.length, sha256: digest(source) },
      ],
    };
    await writeFile(join(dir, "manifest.json"), JSON.stringify(manifest));
    await writeFile(join(dir, "pipeline.mjs"), source);
    const id = await staged("stage_pack", { expectedRevision: "none" });
    await writeFile(
      join(dir, "pipeline.mjs"),
      source.replace("inert", "other"),
    );
    await expect(applyStage(root, id)).rejects.toThrow("digest mismatch");
    await writeFile(join(dir, "pipeline.mjs"), source);
    await applyStage(root, id);
    expect(await call("validate")).toMatchObject({
      valid: true,
      manifest,
      warnings: [expect.stringContaining("nixie-fx")],
    });
  });
  it("negotiates stdio MCP and never offers apply, trust or execution", async () => {
    const requests = [
      {
        id: 0,
        method: "initialize",
        params: { protocolVersion: "2025-11-25" },
      },
      { method: "notifications/initialized" },
      { id: 1, method: "tools/list" },
      {
        id: 2,
        method: "tools/call",
        params: { name: "nixie_edit_track", arguments: edit },
      },
      { id: 3, method: "tools/call", params: { name: "nixie_apply" } },
      {
        id: 4,
        method: "tools/call",
        params: {
          name: "nixie_inspect",
          arguments: { file: "../escape.json" },
        },
      },
    ];
    const lines = Readable.from(
      requests.map((r) => JSON.stringify({ jsonrpc: "2.0", ...r })),
    );
    const res: string[] = [];
    await servePrefabs(root, lines, (line) => res.push(line));
    const replies = res.map((row) => JSON.parse(row));
    expect(replies.map((r) => r.id)).toEqual([0, 1, 2, 3, 4]);
    expect(replies[1].result.tools).toHaveLength(6);
    expect(JSON.parse(replies[2].result.content[0].text).stageId).toHaveLength(
      64,
    );
    expect(replies[3].error.code).toBe(-32602);
    expect(replies[4].result.isError).toBe(true);
    expect(await readFile(effect(), "utf8")).toBe(original);
  });
});
