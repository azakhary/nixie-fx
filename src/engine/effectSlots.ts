import type { Vec3 } from "./math";
import { isRecord, normalizeVec3 } from "./particleModuleSettingUtils";

const PLACE_LIMIT = 100000;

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
    slots.push({
      id,
      name: normalizeHostName(item.name) ?? id,
      ...(preview ? { preview } : {}),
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
