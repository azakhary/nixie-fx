import { isRecord, numberOr } from "./particleModuleSettingUtils";

/**
 * Named values of an effect that a host can drive while it plays. Materials
 * read them through params with scope "effect".
 */
export type VfxEffectParameterType =
  "float" | "vec2" | "vec3" | "vec4" | "color" | "bool";

export const VFX_EFFECT_PARAMETER_TYPES: readonly VfxEffectParameterType[] = [
  "float",
  "vec2",
  "vec3",
  "vec4",
  "color",
  "bool",
];

/** `smooth` eases between neighbouring keys, `step` holds the earlier key. */
export type VfxEffectParameterCurveMode = "linear" | "smooth" | "step";

export type VfxEffectParameterKey = [time: number, value: number];

export interface VfxEffectParameterCurve {
  mode: VfxEffectParameterCurveMode;
  /** Sorted by time, in seconds of the effect. The ends hold their value. */
  keys: VfxEffectParameterKey[];
}

export interface VfxEffectParameter {
  /** Also the name of the uniform, so a GLSL identifier. */
  name: string;
  label?: string;
  group?: string;
  type: VfxEffectParameterType;
  /** Makes it an array of this many values; numbers then lie flat. */
  count?: number;
  default: number | number[] | boolean;
  min?: number;
  max?: number;
  /** Used until the host sets a value. One curve for each channel. */
  curves?: VfxEffectParameterCurve[];
}

export const VFX_EFFECT_PARAMETER_COUNT_LIMIT = 256;

const CHANNELS: Record<VfxEffectParameterType, number> = {
  float: 1,
  bool: 1,
  vec2: 2,
  vec3: 3,
  vec4: 4,
  color: 4,
};

/** Numbers in one value of this type: 3 for a vec3. */
export function effectParameterChannels(type: VfxEffectParameterType): number {
  return CHANNELS[type];
}

/** Numbers in the whole parameter, arrays included. */
export function effectParameterSize(
  parameter: Pick<VfxEffectParameter, "type" | "count">,
): number {
  return CHANNELS[parameter.type] * (parameter.count ?? 1);
}

/** Unusable entries are dropped; of two with one name the first stays. */
export function normalizeEffectParameters(
  value: unknown,
): VfxEffectParameter[] {
  if (!Array.isArray(value)) return [];
  const names = new Set<string>();
  const parameters: VfxEffectParameter[] = [];
  for (const item of value) {
    const parameter = normalizeEffectParameter(item);
    if (!parameter || names.has(parameter.name)) continue;
    names.add(parameter.name);
    parameters.push(parameter);
  }
  return parameters;
}

function normalizeEffectParameter(value: unknown): VfxEffectParameter | null {
  if (!isRecord(value)) return null;
  const name = trimmed(value.name);
  if (!name) return null;
  const type = VFX_EFFECT_PARAMETER_TYPES.includes(
    value.type as VfxEffectParameterType,
  )
    ? (value.type as VfxEffectParameterType)
    : "float";
  const count =
    type !== "bool" && typeof value.count === "number" && value.count >= 1
      ? Math.min(VFX_EFFECT_PARAMETER_COUNT_LIMIT, Math.floor(value.count))
      : undefined;
  const label = trimmed(value.label);
  const group = trimmed(value.group);
  const size = effectParameterSize({ type, count });
  const curves = normalizeCurves(value.curves, size);
  return {
    name,
    ...(label ? { label } : {}),
    ...(group ? { group } : {}),
    type,
    ...(count ? { count } : {}),
    default: normalizeDefault(value.default, type, count, size),
    ...(isFiniteNumber(value.min) ? { min: value.min } : {}),
    ...(isFiniteNumber(value.max) ? { max: value.max } : {}),
    ...(curves.length ? { curves } : {}),
  };
}

function normalizeDefault(
  value: unknown,
  type: VfxEffectParameterType,
  count: number | undefined,
  size: number,
): VfxEffectParameter["default"] {
  if (type === "bool") return value === true || value === 1;
  if (type === "float" && !count)
    return numberOr(Array.isArray(value) ? value[0] : value, 0);
  // Opaque black is more useful than nothing for a colour without a value.
  const missing = (index: number) =>
    type === "color" && index % 4 === 3 ? 1 : 0;
  return Array.from({ length: size }, (_, index) =>
    numberOr(Array.isArray(value) ? value[index] : value, missing(index)),
  );
}

function normalizeCurves(
  value: unknown,
  size: number,
): VfxEffectParameterCurve[] {
  if (!Array.isArray(value)) return [];
  const curves = value.slice(0, size).map(normalizeEffectParameterCurve);
  return curves.some((curve) => curve.keys.length) ? curves : [];
}

export function normalizeEffectParameterCurve(
  value: unknown,
): VfxEffectParameterCurve {
  const source = isRecord(value) ? value : {};
  return {
    mode:
      source.mode === "smooth" || source.mode === "step"
        ? source.mode
        : "linear",
    keys: normalizeParameterKeys(source.keys),
  };
}

export function normalizeParameterKeys(
  value: unknown,
): VfxEffectParameterKey[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter(
      (key): key is [number, number] =>
        Array.isArray(key) && isFiniteNumber(key[0]) && isFiniteNumber(key[1]),
    )
    .map(([time, amount]): VfxEffectParameterKey => [time, amount])
    .sort((a, b) => a[0] - b[0]);
}

/** Index of the left key between the curve bounds, preferring the last of equal keys. */
export function effectCurveSegment(
  keys: readonly VfxEffectParameterKey[],
  timeSeconds: number,
): number {
  let low = 0;
  let high = keys.length - 1;
  while (high - low > 1) {
    const middle = (low + high) >> 1;
    if (keys[middle]![0] <= timeSeconds) low = middle;
    else high = middle;
  }
  return low;
}

/** The value of a curve at a time of the effect. 0 without keys. */
export function sampleEffectParameterCurve(
  curve: VfxEffectParameterCurve,
  timeSeconds: number,
): number {
  const { keys, mode } = curve;
  const last = keys.length - 1;
  if (last < 0) return 0;
  if (timeSeconds <= keys[0]![0]) return keys[0]![1];
  // A key counts from its own time on, also where two share one.
  if (timeSeconds >= keys[last]![0]) return keys[last]![1];
  const low = effectCurveSegment(keys, timeSeconds);
  const from = keys[low]!;
  const to = keys[low + 1]!;
  if (mode === "step") return from[1];
  let t = (timeSeconds - from[0]) / (to[0] - from[0]);
  if (mode === "smooth") t = t * t * (3 - 2 * t);
  return from[1] + (to[1] - from[1]) * t;
}

/**
 * Writes the authored value (curve, else default) at a time into `out`, one
 * number for each channel. Booleans are 0 or 1.
 */
export function sampleEffectParameterInto(
  parameter: VfxEffectParameter,
  timeSeconds: number,
  out: { [index: number]: number },
): void {
  const size = effectParameterSize(parameter);
  const { curves, default: fallback } = parameter;
  for (let index = 0; index < size; index++) {
    const curve = curves?.[index];
    out[index] = curve?.keys.length
      ? sampleEffectParameterCurve(curve, timeSeconds)
      : typeof fallback === "object"
        ? (fallback[index] ?? 0)
        : Number(fallback);
  }
}

function trimmed(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}
