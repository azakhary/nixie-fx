import type { Vec4 } from "../../engine/math";
import { isRecord } from "../../engine/particleModuleSettingUtils";

/**
 * Hand-written GLSL of a material. A `ShaderGraph` with `code` has no nodes;
 * its `params` are the uniforms. Drawn by the Three WebGL backend only.
 */
export type MaterialCodeBase = "raw" | "standard";
export type MaterialCodeBlending =
  "none" | "normal" | "additive" | "premultiplied";
export type MaterialCodeAttributeType = "float" | "vec2" | "vec3" | "vec4";

export interface MaterialCodeAttribute {
  name: string;
  type: MaterialCodeAttributeType;
  instanced?: boolean;
}

export interface MaterialCodeState {
  /** `premultiplied` is One, OneMinusSrcAlpha. */
  blending: MaterialCodeBlending;
  transparent: boolean;
  depthTest: boolean;
  depthWrite: boolean;
  side: "double" | "front" | "back";
  polygonOffset?: [factor: number, units: number];
  /** Absent keeps Three's default: one pass for raw, two for standard. */
  forceSinglePass?: boolean;
}

/** Colors are linear, exactly the numbers the shader receives. */
export interface MaterialCodeStandard {
  /** The fourth channel is the opacity. */
  color?: Vec4;
  roughness?: number;
  metalness?: number;
  emissive?: Vec4;
  emissiveIntensity?: number;
  vertexColors?: boolean;
  flatShading?: boolean;
}

export interface MaterialShaderCode {
  version: 1;
  /** "raw": the source holds both main(). "standard": chunks for Three's MeshStandardMaterial. */
  base: MaterialCodeBase;
  /** Before both stages. */
  common: string;
  /** raw: the whole stage. standard: declarations before the stage. */
  vertex: string;
  fragment: string;
  /** standard only: replaces `#include <name>`. Write the include inside to keep the original. */
  vertexChunks?: Record<string, string>;
  fragmentChunks?: Record<string, string>;
  /** Attributes that the mesh must bring. */
  attributes?: MaterialCodeAttribute[];
  /** `#define` lines. */
  defines?: Record<string, string>;
  state: MaterialCodeState;
  standard?: MaterialCodeStandard;
}

export const DEFAULT_MATERIAL_CODE_STATE: Readonly<MaterialCodeState> = {
  blending: "normal",
  transparent: true,
  depthTest: true,
  depthWrite: false,
  side: "double",
};

const BLENDINGS = ["none", "normal", "additive", "premultiplied"] as const;
const SIDES = ["double", "front", "back"] as const;
const ATTRIBUTE_TYPES = ["float", "vec2", "vec3", "vec4"] as const;

function oneOf<T extends string>(
  value: unknown,
  allowed: readonly T[],
  fallback: T,
): T {
  return allowed.includes(value as T) ? (value as T) : fallback;
}

/** Source text is kept exactly, whitespace included. */
function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function textRecord(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined;
  const entries = Object.entries(value).filter(
    (entry): entry is [string, string] => typeof entry[1] === "string",
  );
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function vec4(value: unknown): Vec4 | undefined {
  if (!Array.isArray(value)) return undefined;
  return [0, 1, 2, 3].map(
    (i) => finite(value[i]) ?? (i === 3 ? 1 : 0),
  ) as unknown as Vec4;
}

function normalizeState(value: unknown): MaterialCodeState {
  const source = isRecord(value) ? value : {};
  const fallback = DEFAULT_MATERIAL_CODE_STATE;
  const flag = (
    key: "transparent" | "depthTest" | "depthWrite",
    preset: boolean,
  ) => (typeof source[key] === "boolean" ? (source[key] as boolean) : preset);
  const blending = oneOf(source.blending, BLENDINGS, fallback.blending);
  const transparent = flag("transparent", blending !== "none");
  const state: MaterialCodeState = {
    blending,
    transparent,
    depthTest: flag("depthTest", fallback.depthTest),
    depthWrite: flag("depthWrite", !transparent),
    side: oneOf(source.side, SIDES, fallback.side),
  };
  if (Array.isArray(source.polygonOffset)) {
    state.polygonOffset = [
      finite(source.polygonOffset[0]) ?? 0,
      finite(source.polygonOffset[1]) ?? 0,
    ];
  }
  if (typeof source.forceSinglePass === "boolean") {
    state.forceSinglePass = source.forceSinglePass;
  }
  return state;
}

function normalizeStandard(value: unknown): MaterialCodeStandard | undefined {
  if (!isRecord(value)) return undefined;
  const out: MaterialCodeStandard = {};
  const color = vec4(value.color);
  if (color) out.color = color;
  const roughness = finite(value.roughness);
  if (roughness !== undefined) out.roughness = roughness;
  const metalness = finite(value.metalness);
  if (metalness !== undefined) out.metalness = metalness;
  const emissive = vec4(value.emissive);
  if (emissive) out.emissive = emissive;
  const intensity = finite(value.emissiveIntensity);
  if (intensity !== undefined) out.emissiveIntensity = intensity;
  if (value.vertexColors === true) out.vertexColors = true;
  if (value.flatShading === true) out.flatShading = true;
  return Object.keys(out).length > 0 ? out : undefined;
}

export function normalizeMaterialShaderCode(
  value: unknown,
): MaterialShaderCode | undefined {
  if (!isRecord(value)) return undefined;
  const code: MaterialShaderCode = {
    version: 1,
    base: oneOf(value.base, ["raw", "standard"] as const, "raw"),
    common: text(value.common),
    vertex: text(value.vertex),
    fragment: text(value.fragment),
    state: normalizeState(value.state),
  };
  const vertexChunks = textRecord(value.vertexChunks);
  if (vertexChunks) code.vertexChunks = vertexChunks;
  const fragmentChunks = textRecord(value.fragmentChunks);
  if (fragmentChunks) code.fragmentChunks = fragmentChunks;
  if (Array.isArray(value.attributes)) {
    const attributes = value.attributes.flatMap((entry) => {
      if (!isRecord(entry) || typeof entry.name !== "string") return [];
      const attribute: MaterialCodeAttribute = {
        name: entry.name,
        type: oneOf(entry.type, ATTRIBUTE_TYPES, "float"),
      };
      if (entry.instanced === true) attribute.instanced = true;
      return [attribute];
    });
    if (attributes.length > 0) code.attributes = attributes;
  }
  const defines = textRecord(value.defines);
  if (defines) code.defines = defines;
  const standard = normalizeStandard(value.standard);
  if (standard) code.standard = standard;
  return code;
}

/** Fixed key order for stable hashes; absent options stay absent. */
export function serializeMaterialShaderCode(
  code: MaterialShaderCode,
): Record<string, unknown> {
  return JSON.parse(
    JSON.stringify(normalizeMaterialShaderCode(code)),
  ) as Record<string, unknown>;
}

/** Every string of the source with the section that it belongs to. */
export function materialCodeSections(
  code: MaterialShaderCode,
): { section: string; stage: "both" | "vertex" | "fragment"; text: string }[] {
  const standard = code.base === "standard";
  return [
    { section: "common", stage: "both", text: code.common },
    { section: "vertex", stage: "vertex", text: code.vertex },
    ...Object.entries((standard && code.vertexChunks) || {}).map(
      ([name, chunk]) => ({
        section: `vertexChunk:${name}`,
        stage: "vertex" as const,
        text: chunk,
      }),
    ),
    { section: "fragment", stage: "fragment", text: code.fragment },
    ...Object.entries((standard && code.fragmentChunks) || {}).map(
      ([name, chunk]) => ({
        section: `fragmentChunk:${name}`,
        stage: "fragment" as const,
        text: chunk,
      }),
    ),
  ];
}
