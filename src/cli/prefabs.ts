import { readdir, mkdir, rmdir } from "node:fs/promises";
import { join } from "node:path";
import { validateComponentScript } from "../engine/componentScript";
import type { VfxEffectComponent } from "../engine/effectComponents";

import {
  VFX_SLOT_CHANNELS,
  sampleSlotChannel,
  type VfxSlotChannel,
  type VfxSlotCurve,
} from "../engine/effectSlots";
import {
  normalizeParticleEffect,
  type ParticleEffectDefinition,
} from "../engine/particles";
import { isVfxComponentScriptPath } from "../runtime/assets/paths";
import { validateVfxAuthoringEffect } from "../runtime/schema/validation";
import {
  bytes,
  digest,
  folder,
  projectFolder,
  relativeName,
  replaceFile,
  sameRevision,
  type ProjectFolder,
} from "./prefabFiles";
import { installPack, packRevision, readPack } from "./previewPack";

const file = {
  type: "string",
  description: "Effect JSON path relative to the project's effects folder.",
};
const expectedRevision = {
  type: "string",
  description: "Current SHA-256 from inspect, or none for a new pack.",
};
const easing = {
  type: "object",
  required: ["power", "direction"],
  properties: {
    power: { type: "number", exclusiveMinimum: 0 },
    direction: { enum: ["in", "out"] },
  },
};
const tool = (
  name: string,
  description: string,
  properties: Record<string, unknown>,
  required = Object.keys(properties),
) => ({
  name: "nixie_" + name,
  description,
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties,
    required,
  },
});
export const prefabTools = [
  tool(
    "inspect",
    "List project effect files and pack revision, or inspect an effect's tracks and bindings.",
    { file },
    [],
  ),
  tool(
    "validate",
    "Check an effect and script references, or the installed preview pack without running it.",
    { file },
    [],
  ),
  tool(
    "diagnostics",
    "Sample local Animator channels before overrides. Reports structural errors and script digests without executing code.",
    { file, time: { type: "number", minimum: 0 } },
  ),
  tool(
    "edit_track",
    "Stage a local transform curve replacement on an existing slot for review.",
    {
      file,
      expectedRevision,
      slot: { type: "string" },
      channel: { enum: VFX_SLOT_CHANNELS },
      curve: {
        type: "object",
        properties: {
          mode: { enum: ["linear", "smooth", "step"] },
          ease: easing,
          segmentEasing: {
            type: "array",
            items: { anyOf: [easing, { type: "null" }] },
          },
          keys: {
            type: "array",
            items: {
              type: "array",
              minItems: 2,
              maxItems: 2,
              items: { type: "number" },
            },
          },
        },
        required: ["mode", "keys"],
      },
    },
  ),
  tool(
    "attach_component",
    "Stage a component for review. Supply a complete binding to an existing script under components/. A script exports sample(ctx,out). No execution or approval.",
    {
      file,
      expectedRevision,
      component: {
        type: "object",
        required: ["id", "script", "writes"],
        properties: {
          id: { type: "string" },
          script: { type: "string" },
          slot: { type: "string" },
          reads: {
            type: "array",
            description:
              "Authored slot:<id> and param:<name> values read through ctx.pose and ctx.params. Omit for all, use [] for none.",
            items: { type: "string" },
          },
          writes: {
            type: "array",
            description:
              "Exclusive slot:<id> and param:<name> targets for out.local and out.param.",
            items: { type: "string" },
          },
          inputs: {
            type: "array",
            description:
              "Host-provided names under ctx.inputs, such as target.",
            items: { type: "string" },
          },
          requests: {
            type: "array",
            description: "Visual commands the host permits via out.request.",
            items: { type: "string" },
          },
          props: {
            type: "object",
            additionalProperties: { type: ["boolean", "number", "string"] },
          },
          enabled: { type: "boolean" },
          required: { type: "boolean" },
        },
      },
    },
  ),
  tool(
    "stage_pack",
    "Validate .nixie/incoming and stage a preview pack replacement. No code execution, trust or activation.",
    { expectedRevision },
  ),
];

type Args = Record<string, unknown>;
const record = (v: unknown): v is Args =>
  typeof v === "object" && v !== null && !Array.isArray(v);

async function listEffects(root: string, relative = ""): Promise<string[]> {
  const directory = await folder(root, relative || ".");
  const names = await readdir(directory, { withFileTypes: true });
  if (relative && names.some((n) => n.name === "vfx-editor.prj")) return [];
  const found: string[] = [];
  for (const entry of names) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    const path = (relative ? relative + "/" : "") + entry.name;
    if (entry.isDirectory()) found.push(...(await listEffects(root, path)));
    else if (entry.isFile() && /\.json$/i.test(path)) {
      // An asset root can also be the effects root. Only return effect paths.
      try {
        const value = JSON.parse(
          (await bytes(root, relativeName(path))).toString(),
        );
        if (value?.kind === "particle-effect" && value.app === "vfx-editor")
          found.push(path);
      } catch {
        /* Malformed assets can be addressed individually for diagnosis. */
      }
    }
  }
  return found.sort();
}

async function inspectEffect(project: ProjectFolder, path: unknown) {
  const file = relativeName(path);
  if (!/\.json$/i.test(file)) throw new Error("Expected an effect JSON file.");
  const raw = await bytes(project.effects, file);
  let effect: ParticleEffectDefinition;
  try {
    effect = JSON.parse(raw.toString());
  } catch {
    throw new Error("Invalid effect JSON.");
  }
  if (
    effect?.app !== "vfx-editor" ||
    effect.kind !== "particle-effect" ||
    ![1, 2, 3].includes(effect.version) ||
    !Array.isArray(effect.emitters)
  )
    throw new Error("Expected a supported NixieFX effect.");
  return { file, effect, revision: digest(raw) };
}

async function diagnostics(
  project: ProjectFolder,
  effect: ParticleEffectDefinition,
) {
  const validation = validateVfxAuthoringEffect(effect);
  const scripts: Record<string, string> = {};
  for (const { script } of normalizeParticleEffect(effect).components ?? []) {
    if (!isVfxComponentScriptPath(script)) continue;
    try {
      const module = await bytes(
        project.assets,
        relativeName(script),
        128 * 1024,
      );
      const source = new TextDecoder("utf-8", { fatal: true }).decode(module);
      validateComponentScript(source);
      scripts[script] = digest(source);
    } catch (error) {
      validation.valid = false;
      validation.errors.push({
        severity: "error",
        code: "invalid-asset-ref",
        path: script,
        message:
          error instanceof Error ? error.message : "Invalid project script.",
      });
    }
  }
  return { ...validation, scripts };
}

async function stage(
  project: ProjectFolder,
  name: string,
  args: Args,
  diff: unknown,
  apply?: string,
) {
  const payload =
    JSON.stringify(
      { name, args, projectRevision: project.projectRevision, diff },
      null,
      2,
    ) + "\n";
  const stageId = digest(payload);
  if (apply === undefined) {
    if (Buffer.byteLength(payload) > 16 * 1024 * 1024)
      throw new Error("Staged change is too large.");
    const dir = await folder(project.root, ".nixie/staged", true);
    await replaceFile(join(dir, stageId + ".json"), payload);
  } else sameRevision(apply, stageId);
  return { stageId, diff };
}

async function proposeEffect(
  project: ProjectFolder,
  name: string,
  args: Args,
  apply?: string,
) {
  if (project.project.version !== 2)
    throw new Error(
      "Use an upgraded copy of the project (version 2) before editing prefab features.",
    );
  const { file, effect, revision } = await inspectEffect(project, args.file);
  sameRevision(args.expectedRevision, revision);
  if (effect.targetProfile !== "three-world-3d")
    throw new Error("Prefab features require three-world-3d.");
  let before: unknown, after: unknown;
  if (name === "edit_track") {
    const slot = effect.slots?.find((item) => item.id === args.slot);
    const channel = args.channel as VfxSlotChannel;
    if (!slot || !VFX_SLOT_CHANNELS.includes(channel))
      throw new Error("Unknown slot or channel.");
    const curve = args.curve as VfxSlotCurve;
    before = slot.animation?.[channel] ?? null;
    after = curve;
    (slot.animation ??= {})[channel] = curve;
  } else {
    const component = args.component as VfxEffectComponent;
    if (
      !record(component) ||
      !isVfxComponentScriptPath(component.script) ||
      !component.id ||
      !Array.isArray(component.writes)
    )
      throw new Error("Expected a component, script and writes.");
    const list = (effect.components ??= []);
    const i = list.findIndex((c) => c.id === component.id);
    before = list[i] ?? null;
    after = component;
    list[i === -1 ? list.length : i] = component;
  }
  const oldVersion = effect.version;
  effect.version = 3;
  const report = await diagnostics(project, effect);
  if (!report.valid || report.blockers.length)
    throw new Error(
      "Invalid change: " +
        JSON.stringify([...report.errors, ...report.blockers].slice(0, 5)),
    );
  const text = JSON.stringify(effect, null, 2) + "\n";
  const change = await stage(
    project,
    name,
    args,
    {
      file,
      before,
      after,
      oldVersion,
      version: 3,
      scripts: report.scripts,
      newRevision: digest(text),
    },
    apply,
  );
  if (apply) {
    await replaceFile(join(project.effects, file), text, async () => {
      sameRevision(
        project.projectRevision,
        (await projectFolder(project.root, ".")).projectRevision,
      );
      sameRevision(revision, (await inspectEffect(project, file)).revision);
    });
  }
  return change;
}

export async function prefabOperation(
  root: string,
  name: string,
  args: unknown,
  apply?: string,
): Promise<unknown> {
  const spec = prefabTools.find((t) => t.name === "nixie_" + name);
  if (!spec) throw new Error("Unknown prefab operation.");
  if (
    !record(args) ||
    spec.inputSchema.required.some(
      (key) => !Object.prototype.hasOwnProperty.call(args, key),
    ) ||
    Object.keys(args).some(
      (key) =>
        !Object.prototype.hasOwnProperty.call(spec.inputSchema.properties, key),
    )
  )
    throw new Error("Expected arguments for " + spec.name);
  const project = await projectFolder(root, ".");
  if (name === "stage_pack") {
    const revision = await packRevision(root);
    sameRevision(args.expectedRevision, revision);
    const pack = await readPack(root, true);
    const change = await stage(
      project,
      name,
      args,
      {
        previous: revision,
        newRevision: pack.revision,
        manifest: pack.manifest,
        warnings: pack.warnings,
      },
      apply,
    );
    if (apply) return installPack(root, pack, revision);
    return change;
  }
  if (name === "edit_track" || name === "attach_component")
    return proposeEffect(project, name, args, apply);
  if (!Object.prototype.hasOwnProperty.call(args, "file")) {
    const revision = await packRevision(root);
    if (name === "validate") {
      const pack = await readPack(root);
      return {
        valid: true,
        revision: pack.revision,
        manifest: pack.manifest,
        warnings: pack.warnings,
      };
    }
    return {
      project: project.project.name,
      version: project.project.version,
      packRevision: revision,
      files: await listEffects(project.effects),
    };
  }
  const { effect, revision } = await inspectEffect(project, args.file);
  if (name === "inspect")
    return {
      revision,
      id: effect.id,
      name: effect.name,
      version: effect.version,
      slots: effect.slots,
      parameters: effect.parameters,
      components: effect.components,
    };
  const report = await diagnostics(project, effect);
  if (name === "validate") return report;
  const time = args.time;
  if (typeof time !== "number" || !Number.isFinite(time) || time < 0)
    throw new Error("Expected non-negative seconds.");
  const pose = normalizeParticleEffect(effect).slots?.map((s) => ({
    slot: s.id,
    local: Object.fromEntries(
      VFX_SLOT_CHANNELS.map((c) => [c, sampleSlotChannel(s, c, time)]),
    ),
  }));
  return { ...report, time, pose };
}

// CLI only. Replay the original proposal and verify its digest (including
// resolved dependencies and diff) instead of trusting staged file contents.
export async function applyStage(root: string, id: string) {
  if (!/^[a-f0-9]{64}$/.test(id)) throw new Error("Invalid stage ID.");
  const data = await bytes(root, ".nixie/staged/" + id + ".json");
  sameRevision(id, digest(data));
  const { name, args } = JSON.parse(data.toString());
  if (!["stage_pack", "edit_track", "attach_component"].includes(name))
    throw new Error("Invalid staged operation.");
  const lock = join(await folder(root, ".nixie"), ".applying");
  await mkdir(lock);
  try {
    return await prefabOperation(root, name, args, id);
  } finally {
    await rmdir(lock);
  }
}
