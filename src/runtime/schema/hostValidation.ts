import { collectPrefabIssues } from "./prefabValidation";
import type {
  ParticleEffectDefinition,
  ParticleEmitterDefinition,
} from "../../engine/particles";
import {
  VFX_EFFECT_PARAMETER_COUNT_LIMIT,
  VFX_EFFECT_PARAMETER_TYPES,
  effectParameterChannels,
  effectParameterSize,
  type VfxEffectParameter,
  type VfxEffectParameterType,
} from "../../engine/effectParameters";
import { normalizeHostName } from "../../engine/effectSlots";
import { materialParamChannels, type ShaderGraph } from "./materials";

export type VfxHostIssueCode =
  | "effect-parameter"
  | "effect-slot"
  | "object-emitter"
  | "effect-component"
  | "unsupported-module";

export interface VfxHostIssue {
  severity: "error" | "warning";
  code: VfxHostIssueCode;
  path: string;
  message: string;
}

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * What a host drives from outside: parameters, slots, objects and ribbons.
 * Normalizing drops or repairs bad entries silently, so this reads the raw
 * effect beside the normalized one. Errors block the export.
 */
export function collectHostIssues(
  raw: Record<string, unknown>,
  effect: ParticleEffectDefinition,
  findGraph: (shaderId: string) => ShaderGraph | null,
): VfxHostIssue[] {
  const issues: VfxHostIssue[] = [];
  collectParameterIssues(raw.parameters, issues);
  collectSlotIssues(raw.slots, issues);
  collectPrefabIssues(raw, effect, issues);
  const slots = new Set(effect.slots?.map((slot) => slot.id));
  effect.emitters.forEach((emitter, index) => {
    const path = `emitters.${index}`;
    const { slot } = emitter.render;
    if (slot && !slots.has(slot))
      issues.push({
        severity: "error",
        code: "effect-slot",
        path: `${path}.render.slot`,
        message: `The effect has no slot "${slot}".`,
      });
    const rawEmitter = Array.isArray(raw.emitters) ? raw.emitters[index] : null;
    collectObjectIssues(emitter, rawEmitter, path, issues);
    if (emitter.render.material)
      collectMaterialIssues(
        findGraph(emitter.render.material.shaderId),
        effect.parameters ?? [],
        `${path}.render.material`,
        issues,
      );
    const trailMaterial = emitter.modules.trails
      ? emitter.advanced.trails.material
      : null;
    if (trailMaterial)
      collectMaterialIssues(
        findGraph(trailMaterial.shaderId),
        effect.parameters ?? [],
        `${path}.advanced.trails.material`,
        issues,
      );
  });
  return issues;
}

function collectParameterIssues(value: unknown, issues: VfxHostIssue[]): void {
  const add = (
    severity: VfxHostIssue["severity"],
    path: string,
    message: string,
  ) => issues.push({ severity, code: "effect-parameter", path, message });
  if (value === undefined) return;
  if (!Array.isArray(value)) {
    add("error", "parameters", "Effect parameters must be an array.");
    return;
  }
  const names = new Set<string>();
  value.forEach((item: unknown, index) => {
    const path = `parameters.${index}`;
    const name = isRecord(item) ? normalizeHostName(item.name) : undefined;
    if (!isRecord(item) || !name) {
      add("error", `${path}.name`, "A parameter needs a name.");
      return;
    }
    if (
      !IDENTIFIER.test(name) ||
      name.startsWith("gl_") ||
      name.startsWith("nfx") ||
      name.includes("__")
    )
      add(
        "error",
        `${path}.name`,
        `"${name}" cannot name a uniform. Use letters, digits and single underscores, and leave "gl_" and "nfx" at the start to GLSL and the runtime.`,
      );
    if (names.has(name))
      add("error", `${path}.name`, `There are two parameters "${name}".`);
    names.add(name);
    const type = item.type as VfxEffectParameterType;
    if (!VFX_EFFECT_PARAMETER_TYPES.includes(type)) {
      add(
        "error",
        `${path}.type`,
        `Unknown type. Use one of ${VFX_EFFECT_PARAMETER_TYPES.join(", ")}.`,
      );
      return;
    }
    const { count } = item;
    if (
      count !== undefined &&
      (type === "bool" ||
        !Number.isInteger(count) ||
        (count as number) < 1 ||
        (count as number) > VFX_EFFECT_PARAMETER_COUNT_LIMIT)
    )
      add(
        "error",
        `${path}.count`,
        `The count of an array is a whole number from 1 to ${VFX_EFFECT_PARAMETER_COUNT_LIMIT}, and a bool has none.`,
      );
    else
      collectValueIssues(
        item,
        effectParameterSize({ type, count: count as number | undefined }),
        path,
        add,
      );
  });
}

function collectValueIssues(
  item: Record<string, unknown>,
  size: number,
  path: string,
  add: (
    severity: VfxHostIssue["severity"],
    path: string,
    message: string,
  ) => void,
): void {
  if (Array.isArray(item.default) && item.default.length !== size)
    add(
      "warning",
      `${path}.default`,
      `The default has ${item.default.length} numbers instead of ${size}.`,
    );
  if (!Array.isArray(item.curves)) return;
  if (item.curves.length > size)
    add(
      "warning",
      `${path}.curves`,
      `Only the first ${size} curves are used, one for each number.`,
    );
  item.curves.forEach((curve: unknown, index) => {
    const keys = isRecord(curve) ? curve.keys : undefined;
    const usable =
      Array.isArray(keys) &&
      keys.every(
        (key) =>
          Array.isArray(key) &&
          Number.isFinite(key[0]) &&
          Number.isFinite(key[1]),
      );
    if (!usable)
      add(
        "warning",
        `${path}.curves.${index}.keys`,
        "Keys that are not pairs of time and value are left out.",
      );
  });
}

function collectSlotIssues(value: unknown, issues: VfxHostIssue[]): void {
  const add = (path: string, message: string) =>
    issues.push({ severity: "error", code: "effect-slot", path, message });
  if (value === undefined) return;
  if (!Array.isArray(value)) {
    add("slots", "Effect slots must be an array.");
    return;
  }
  const ids = new Set<string>();
  value.forEach((item: unknown, index) => {
    const path = `slots.${index}.id`;
    const id = isRecord(item) ? normalizeHostName(item.id) : undefined;
    if (!id) add(path, "A slot needs an id.");
    else if (ids.has(id)) add(path, `There are two slots "${id}".`);
    else ids.add(id);
  });
}

function collectObjectIssues(
  emitter: ParticleEmitterDefinition,
  raw: unknown,
  path: string,
  issues: VfxHostIssue[],
): void {
  if (!emitter.object) {
    if (isRecord(raw) && raw.ribbon != null)
      issues.push({
        severity: "error",
        code: "object-emitter",
        path: `${path}.ribbon`,
        message: "Only an object emitter can draw a ribbon.",
      });
    return;
  }
  if (emitter.ribbon && emitter.ribbon.path.points.length < 2)
    issues.push({
      severity: "warning",
      code: "object-emitter",
      path: `${path}.ribbon.path.points`,
      message:
        "A ribbon with fewer than two points draws nothing until the host calls setRibbon.",
    });
}

function collectMaterialIssues(
  graph: ShaderGraph | null,
  parameters: readonly VfxEffectParameter[],
  path: string,
  issues: VfxHostIssue[],
): void {
  if (!graph?.code) return;
  for (const param of graph.params) {
    if (param.scope !== "effect") continue;
    const parameter = parameters.find(({ name }) => name === param.name);
    if (!parameter) {
      issues.push({
        severity: "warning",
        code: "effect-parameter",
        path,
        message: `Material "${graph.name}" reads the effect parameter "${param.name}", which the effect does not have. It keeps the value of the material.`,
      });
      continue;
    }
    const same =
      effectParameterChannels(parameter.type) ===
        materialParamChannels(param.type) &&
      (parameter.count ?? 0) === (param.count ?? 0) &&
      (parameter.type === "bool") === (param.type === "bool");
    if (!same)
      issues.push({
        severity: "error",
        code: "effect-parameter",
        path,
        message: `Material "${graph.name}" declares "${param.name}" as ${described(param)}, the effect as ${described(parameter)}.`,
      });
  }
}

function described(value: { type: string; count?: number }): string {
  return value.count ? `${value.type}[${value.count}]` : value.type;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
