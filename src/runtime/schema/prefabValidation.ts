import {
  isComponentKey,
  isComponentProp,
  VFX_EFFECT_COMPONENT_COUNT_LIMIT,
} from "../../engine/effectComponents";
import { isSlotEase, VFX_SLOT_CHANNELS } from "../../engine/effectSlots";
import { isRecord } from "../../engine/particleModuleSettingUtils";
import type { ParticleEffectDefinition } from "../../engine/particles";
import { isVfxComponentScriptPath } from "../assets/paths";
import type { VfxHostIssue } from "./hostValidation";

type Report = (path: string, message: string) => void;

/** Check input before normalization can discard an invalid track or permission. */
export function collectPrefabIssues(
  raw: Record<string, unknown>,
  effect: ParticleEffectDefinition,
  issues: VfxHostIssue[],
): void {
  const report =
    (code: VfxHostIssue["code"]): Report =>
    (path, message) =>
      issues.push({ severity: "error", code, path, message });
  const add = report("effect-slot");
  const slots = new Map(
    effect.slots?.map((s, i) => [s.id, { slot: s, index: i }]),
  );
  if (Array.isArray(raw.slots))
    raw.slots.forEach((slot: unknown, i) => {
      if (!isRecord(slot)) return;
      const path = `slots.${i}`;
      if (
        slot.parentId !== undefined &&
        (!isComponentKey(slot.parentId) || !slots.has(slot.parentId))
      )
        add(`${path}.parentId`, "Choose a parent that exists in this effect.");
      if (slot.animation !== undefined)
        validateTracks(slot.animation, `${path}.animation`, add);
    });
  const writes = validateComponents(
    raw.components,
    effect,
    report("effect-component"),
  );
  if (effect.version !== 3) return;
  if (effect.targetProfile !== "three-world-3d")
    report("unsupported-module")(
      "targetProfile",
      "Animated hierarchies and components require the Three World 3D profile.",
    );

  // Resolve each edge once, even for a long chain declared leaf-first. Never
  // recurse into user-authored relationships or assume a correct topological order.
  const moving = new Map<string, boolean>();
  for (const start of slots.keys()) {
    const path = new Set<string>();
    let id: string | undefined = start;
    while (id && !moving.has(id)) {
      const entry = slots.get(id);
      if (!entry) break;
      if (path.has(id)) {
        add(
          `slots.${entry.index}.parentId`,
          "Slot parenting must not contain a cycle.",
        );
        break;
      }
      path.add(id);
      id = entry.slot.parentId;
    }
    let animated = !!id && !!moving.get(id);
    for (const name of [...path].reverse()) {
      animated ||=
        !!slots.get(name)?.slot.animation || writes.has(`slot:${name}`);
      moving.set(name, animated);
    }
  }
  effect.emitters.forEach((emitter, i) => {
    if (emitter.simulation?.target === "gpu")
      report("unsupported-module")(
        `emitters.${i}.simulation`,
        "GPU simulation does not yet sample prefab motion.",
      );
    if (
      !emitter.object &&
      emitter.render.slot &&
      moving.get(emitter.render.slot)
    )
      add(
        `emitters.${i}.render.slot`,
        "An animated slot requires an object emitter. Particle spawn transforms are separate.",
      );
  });
}

const channels = new Set<string>(VFX_SLOT_CHANNELS);

function validateTracks(value: unknown, path: string, add: Report): void {
  if (!isRecord(value)) {
    add(path, "Animation must map slot channels to curves.");
    return;
  }
  for (const [channel, track] of Object.entries(value)) {
    const row = `${path}.${channel}`;
    if (!channels.has(channel) || !isRecord(track)) {
      add(row, "Expected a curve for a known slot channel.");
      continue;
    }
    if (
      channel === "visible"
        ? track.mode !== "step"
        : track.mode !== "step" &&
          track.mode !== "linear" &&
          track.mode !== "smooth"
    )
      add(
        `${row}.mode`,
        "Expected linear, smooth or step. Visibility requires step.",
      );
    const keys = track.keys;
    if (!Array.isArray(keys) || keys.length === 0) {
      add(`${row}.keys`, "A track requires at least one key.");
      continue;
    }
    let previous = -Infinity,
      repeated = false;
    keys.forEach((key: unknown, i) => {
      if (
        !Array.isArray(key) ||
        key.length !== 2 ||
        !Number.isFinite(key[0]) ||
        key[0] < 0 ||
        !Number.isFinite(key[1]) ||
        (channel === "visible" && key[1] !== 0 && key[1] !== 1)
      ) {
        add(
          `${row}.keys.${i}`,
          "Expected a nonnegative time and a finite value. Visibility takes zero or one.",
        );
        return;
      }
      if (key[0] < previous || (key[0] === previous && repeated))
        add(
          `${row}.keys.${i}`,
          "Sort keys in time order. Only a before/after pair can share a time.",
        );
      repeated = previous === key[0];
      previous = key[0];
    });
    if (
      track.ease !== undefined &&
      (track.mode !== "linear" || !isSlotEase(track.ease))
    )
      add(
        `${row}.ease`,
        "Only linear tracks support in/out easing with a positive power.",
      );
    if (
      track.segmentEasing !== undefined &&
      (track.mode !== "linear" ||
        !Array.isArray(track.segmentEasing) ||
        track.segmentEasing.length >= keys.length ||
        track.segmentEasing.some((e) => e !== null && !isSlotEase(e)))
    )
      add(
        `${row}.segmentEasing`,
        "Provide at most one easing per linear segment, or null for the track default.",
      );
  }
}

function validateComponents(
  value: unknown,
  effect: ParticleEffectDefinition,
  add: Report,
): Set<string> {
  const writers = new Set<string>();
  if (value === undefined) return writers;
  if (!Array.isArray(value)) {
    add("components", "Components must be an array.");
    return writers;
  }
  if (value.length > VFX_EFFECT_COMPONENT_COUNT_LIMIT)
    add(
      "components",
      `An effect supports at most ${VFX_EFFECT_COMPONENT_COUNT_LIMIT} component attachments.`,
    );
  const ids = new Set<string>();
  const slots = new Set(effect.slots?.map((s) => s.id));
  const targets = new Set([
    ...[...slots].map((id) => `slot:${id}`),
    ...(effect.parameters ?? []).map((p) => `param:${p.name}`),
  ]);
  value.forEach((item: unknown, i) => {
    const row = `components.${i}`;
    if (!isRecord(item)) {
      add(row, "Expected a component attachment.");
      return;
    }
    if (!isComponentKey(item.id) || ids.has(item.id))
      add(`${row}.id`, "Provide a unique component id.");
    else ids.add(item.id);
    if (!isVfxComponentScriptPath(item.script))
      add(
        `${row}.script`,
        "Expected a .js or .mjs module under components/ in the asset root.",
      );
    if (
      item.slot !== undefined &&
      (!isComponentKey(item.slot) || !slots.has(item.slot))
    )
      add(`${row}.slot`, "The attachment slot does not exist.");
    for (const key of ["enabled", "required"])
      if (item[key] !== undefined && typeof item[key] !== "boolean")
        add(`${row}.${key}`, "Expected a boolean.");
    if (
      item.props !== undefined &&
      (!isRecord(item.props) ||
        Object.entries(item.props).some(
          ([key, v]) => !isComponentKey(key) || !isComponentProp(v),
        ))
    )
      add(
        `${row}.props`,
        "Properties must be named booleans, strings or finite numbers.",
      );
    for (const key of ["writes", "reads", "inputs", "requests"]) {
      const names = item[key];
      if (names === undefined && key !== "writes") continue;
      if (
        !Array.isArray(names) ||
        !names.every(isComponentKey) ||
        new Set(names).size !== names.length
      ) {
        add(`${row}.${key}`, "Expected an array of unique, non-empty names.");
        continue;
      }
      if (key !== "writes" && key !== "reads") continue;
      names.forEach((target, j) => {
        const path = `${row}.${key}.${j}`;
        if (!targets.has(target))
          add(
            path,
            `Unknown ${key === "reads" ? "read" : "write"} target "${target}". Use slot:<id> or param:<name>.`,
          );
        else if (key === "writes" && item.enabled !== false) {
          if (writers.has(target))
            add(path, `Another component already writes "${target}".`);
          writers.add(target);
        }
      });
    }
  });
  return writers;
}
