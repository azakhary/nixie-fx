import {
  effectCurveSegment,
  normalizeEffectParameterCurve,
  sampleEffectParameterCurve,
  type VfxEffectParameterCurve,
} from "./effectParameters";
import type { Vec3 } from "./math";
import { isRecord, normalizeVec3 } from "./particleModuleSettingUtils";

const PLACE_LIMIT = 100000;

/** Absolute local transforms. Rotation is XYZ in degrees. */
export const VFX_SLOT_CHANNELS = [
  "position.x",
  "position.y",
  "position.z",
  "rotation.x",
  "rotation.y",
  "rotation.z",
  "scale.x",
  "scale.y",
  "scale.z",
  "pivot.x",
  "pivot.y",
  "pivot.z",
  "visible",
] as const;
export type VfxSlotChannel = (typeof VFX_SLOT_CHANNELS)[number];
export interface VfxSlotEase {
  power: number;
  direction: "in" | "out";
}

/** Optional power easing for linear tracks. Entries start at the corresponding key. */
export interface VfxSlotCurve extends VfxEffectParameterCurve {
  ease?: VfxSlotEase;
  segmentEasing?: (VfxSlotEase | null)[];
}

export type VfxSlotAnimation = Partial<Record<VfxSlotChannel, VfxSlotCurve>>;

export function isSlotEase(value: unknown): value is VfxSlotEase {
  return (
    isRecord(value) &&
    typeof value.power === "number" &&
    Number.isFinite(value.power) &&
    value.power > 0 &&
    (value.direction === "in" || value.direction === "out")
  );
}
function readEase(value: unknown): VfxSlotEase | null {
  return isSlotEase(value)
    ? { power: value.power, direction: value.direction }
    : null;
}

/** Where a slot stands within the effect while the host gives no matrix. */
export interface VfxEffectSlotPreview {
  position?: Vec3;
  /** Degrees, like the rotation of an emitter. */
  rotation?: Vec3;
  scale?: Vec3;
}

/** A place in the world that the host moves; emitters name it in render.slot. */
export interface VfxEffectSlot {
  id: string;
  name: string;
  preview?: VfxEffectSlotPreview;
  parentId?: string;
  animation?: VfxSlotAnimation;
}

export function normalizeEffectSlots(value: unknown): VfxEffectSlot[] {
  if (!Array.isArray(value)) return [];
  const ids = new Set<string>();
  const slots: VfxEffectSlot[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    const id = normalizeHostName(item.id);
    if (!id || ids.has(id)) continue;
    ids.add(id);
    const preview = normalizeSlotPreview(item.preview);
    const parentId = normalizeHostName(item.parentId);
    const animation = normalizeSlotAnimation(item.animation);
    slots.push({
      id,
      name: normalizeHostName(item.name) ?? id,
      ...(preview ? { preview } : {}),
      ...(parentId ? { parentId } : {}),
      ...(animation ? { animation } : {}),
    });
  }
  return slots;
}

/** Names that host code repeats are kept as they were written. */
export function normalizeHostName(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function normalizeSlotPreview(
  value: unknown,
): VfxEffectSlotPreview | undefined {
  if (!isRecord(value)) return undefined;
  const read = (key: "position" | "rotation" | "scale", rest: number) => {
    const vector = normalizeVec3(
      value[key],
      [rest, rest, rest],
      -PLACE_LIMIT,
      PLACE_LIMIT,
    );
    return vector.some((n) => n !== rest) ? { [key]: vector } : {};
  };
  const preview: VfxEffectSlotPreview = {
    ...read("position", 0),
    ...read("rotation", 0),
    ...read("scale", 1),
  };
  return Object.keys(preview).length ? preview : undefined;
}

function normalizeSlotAnimation(value: unknown): VfxSlotAnimation | undefined {
  if (!isRecord(value)) return;
  let animation: VfxSlotAnimation | undefined;
  for (const channel of VFX_SLOT_CHANNELS) {
    if (!Object.prototype.hasOwnProperty.call(value, channel)) continue;
    const source = value[channel];
    const curve: VfxSlotCurve = normalizeEffectParameterCurve(source);
    if (!curve.keys.length) continue;
    if (channel === "visible") curve.mode = "step";
    if (curve.mode === "linear" && isRecord(source)) {
      const ease = readEase(source.ease);
      if (ease) curve.ease = ease;
      if (Array.isArray(source.segmentEasing))
        curve.segmentEasing = source.segmentEasing
          .slice(0, curve.keys.length - 1)
          .map(readEase);
    }
    (animation ??= {})[channel] = curve;
  }
  return animation;
}

/** Sample the same local pose in the inspector, script inputs and renderer. */
export function sampleSlotChannel(
  slot: VfxEffectSlot,
  channel: VfxSlotChannel,
  time: number,
): number {
  const curve = slot.animation?.[channel];
  if (curve?.keys.length) {
    // A same-time pair represents the left and right limits of an impact.
    // The shared parameter sampler holds the first key at the start boundary.
    if (time === curve.keys[0]![0] && curve.keys[1]?.[0] === time)
      return curve.keys[1][1];
    if (curve.mode === "linear" && (curve.ease || curve.segmentEasing)) {
      const { keys } = curve;
      if (time <= keys[0]![0]) return keys[0]![1];
      const last = keys[keys.length - 1]!;
      if (time >= last[0]) return last[1];
      const i = effectCurveSegment(keys, time);
      const from = keys[i]!,
        to = keys[i + 1]!;
      const ease = curve.segmentEasing?.[i] ?? curve.ease;
      const t = (time - from[0]) / (to[0] - from[0]);
      const weight = !ease
        ? t
        : ease.direction === "in"
          ? t ** ease.power
          : 1 - (1 - t) ** ease.power;
      return from[1] + (to[1] - from[1]) * weight;
    }
    return sampleEffectParameterCurve(curve, time);
  }
  if (channel === "visible") return 1;
  const index = channel.endsWith(".x") ? 0 : channel.endsWith(".y") ? 1 : 2;
  if (channel.startsWith("position."))
    return slot.preview?.position?.[index] ?? 0;
  if (channel.startsWith("rotation."))
    return slot.preview?.rotation?.[index] ?? 0;
  if (channel.startsWith("scale.")) return slot.preview?.scale?.[index] ?? 1;
  return 0;
}
