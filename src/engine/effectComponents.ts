import { normalizeHostName } from "./effectSlots";
import { isRecord } from "./particleModuleSettingUtils";

/** Bound aggregate script work in a single effect, including inactive attachments. */
export const VFX_EFFECT_COMPONENT_COUNT_LIMIT = 32;

/** Asset-root-relative module and the only bindings it may access. */
export interface VfxEffectComponent {
  id: string;
  script: string;
  slot?: string;
  enabled?: boolean;
  required?: boolean;
  props?: Record<string, number | string | boolean>;
  /** Entries are slot:<id> or param:<name>. */
  writes: string[];
  /** Authored slot:<id> and param:<name> snapshots. Omit to receive the entire pose. */
  reads?: string[];
  inputs?: string[];
  requests?: string[];
}

export function isComponentKey(key: unknown): key is string {
  return (
    typeof key === "string" &&
    !!key.trim() &&
    key === key.trim() &&
    key !== "__proto__" &&
    key !== "prototype" &&
    key !== "constructor"
  );
}

export function isComponentProp(
  value: unknown,
): value is number | string | boolean {
  return (
    typeof value === "string" ||
    typeof value === "boolean" ||
    Number.isFinite(value)
  );
}

function names(value: unknown): string[] {
  return Array.isArray(value) ? [...new Set(value.filter(isComponentKey))] : [];
}

/** Keep unfinished attachments editable without importing, resolving or running code. */
export function normalizeEffectComponents(
  value: unknown,
): VfxEffectComponent[] {
  if (!Array.isArray(value)) return [];
  const components: VfxEffectComponent[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    const slot = normalizeHostName(item.slot);
    const props: VfxEffectComponent["props"] = {};
    if (isRecord(item.props)) {
      for (const [key, prop] of Object.entries(item.props)) {
        if (isComponentKey(key) && isComponentProp(prop)) props[key] = prop;
      }
    }
    components.push({
      id: normalizeHostName(item.id) ?? "",
      script: normalizeHostName(item.script) ?? "",
      ...(slot ? { slot } : {}),
      ...(item.enabled !== undefined ? { enabled: item.enabled === true } : {}),
      ...(item.required !== undefined
        ? { required: item.required !== false }
        : {}),
      ...(isRecord(item.props) ? { props } : {}),
      writes: names(item.writes),
      ...(Array.isArray(item.reads) ? { reads: names(item.reads) } : {}),
      ...(Array.isArray(item.inputs) ? { inputs: names(item.inputs) } : {}),
      ...(Array.isArray(item.requests)
        ? { requests: names(item.requests) }
        : {}),
    });
  }
  return components;
}
