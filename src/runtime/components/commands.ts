import type { VfxEffectComponent } from "../../engine/effectComponents";
import {
  effectParameterSize,
  type VfxEffectParameter,
} from "../../engine/effectParameters";
import {
  VFX_SLOT_CHANNELS,
  type VfxSlotChannel,
  type VfxEffectSlot,
} from "../../engine/effectSlots";
import { isRecord } from "../../engine/particleModuleSettingUtils";

export interface ComponentRequest {
  kind: string;
  data: number[];
}

export type LocalPatch = Partial<Record<VfxSlotChannel, number>>;

export interface ComponentDefinition {
  slots?: readonly VfxEffectSlot[];
  parameters?: readonly VfxEffectParameter[];
  components?: readonly VfxEffectComponent[];
}

/** Commands are untrusted data even after they have crossed the VM boundary. */
export interface ComponentBatch {
  locals: Map<string, LocalPatch>;
  params: Map<string, number | number[]>;
  requests: ComponentRequest[];
}

const channels: ReadonlySet<string> = new Set(VFX_SLOT_CHANNELS);
const MAX_COMMANDS = 64;
const MAX_MAGNITUDE = 1e6;

function finite(value: unknown): value is number {
  return typeof value === "number" && Math.abs(value) <= MAX_MAGNITUDE;
}

function vector(value: unknown): value is number[] {
  return Array.isArray(value) && value.length <= 1024 && value.every(finite);
}

function validatePose(
  slot: VfxEffectSlot,
  patch: unknown,
): asserts patch is LocalPatch {
  if (!isRecord(patch)) throw new Error("Invalid pose for " + slot.id);
  for (const [channel, value] of Object.entries(patch)) {
    const path = slot.id + "." + channel;
    if (
      !channels.has(channel) ||
      !finite(value) ||
      (channel === "visible" && value !== 0 && value !== 1)
    )
      throw new Error("Invalid local channel " + path);
    if (slot.animation?.[channel as VfxSlotChannel]?.keys.length)
      throw new Error("Animator already drives " + path);
  }
}

/** Resolve permission names once, rather than looking up unrelated assets on every tick. */
export function commandValidator(
  definition: ComponentDefinition,
  component: VfxEffectComponent,
) {
  const slots = new Map<string, VfxEffectSlot>();
  const params = new Map<string, number>();
  const grants = new Set(component.requests);
  for (const write of component.writes) {
    if (write.startsWith("slot:")) {
      const slot = definition.slots?.find((s) => s.id === write.slice(5));
      if (!slot) throw new Error("Missing " + write);
      slots.set(slot.id, slot);
    } else if (write.startsWith("param:")) {
      const param = definition.parameters?.find(
        (p) => p.name === write.slice(6),
      );
      if (!param) throw new Error("Missing " + write);
      params.set(param.name, effectParameterSize(param));
    } else throw new Error("Unknown output " + write);
  }

  return (commands: unknown): ComponentBatch => {
    if (!Array.isArray(commands) || commands.length > MAX_COMMANDS)
      throw new Error("Invalid component command batch");
    const locals = new Map<string, LocalPatch>();
    const values = new Map<string, number | number[]>();
    const requests: ComponentRequest[] = [];
    for (const cmd of commands) {
      if (!isRecord(cmd)) throw new Error("Invalid component command");
      switch (cmd.op) {
        case "local": {
          const slot = typeof cmd.slot === "string" && slots.get(cmd.slot);
          if (!slot || locals.has(slot.id))
            throw new Error(
              "Undeclared or duplicate slot write: " + String(cmd.slot),
            );
          validatePose(slot, cmd.patch);
          locals.set(slot.id, cmd.patch);
          break;
        }
        case "param": {
          const { name, value } = cmd;
          if (typeof name !== "string" || !params.has(name) || values.has(name))
            throw new Error(
              "Undeclared or duplicate parameter write: " + String(name),
            );
          const size = params.get(name);
          if (finite(value) && size === 1) values.set(name, value);
          else if (vector(value) && size === value.length)
            values.set(name, value);
          else
            throw new Error(
              "Invalid value for " + name + ", expected " + size + " numbers",
            );
          break;
        }
        case "request": {
          const { kind, data } = cmd;
          if (typeof kind !== "string" || !grants.has(kind) || !vector(data))
            throw new Error("Undeclared or invalid request: " + String(kind));
          requests.push({ kind, data });
          break;
        }
        default:
          throw new Error("Unknown component command");
      }
    }
    return { locals, params: values, requests };
  };
}
