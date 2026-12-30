import {
  VFX_EFFECT_COMPONENT_COUNT_LIMIT,
  type VfxEffectComponent,
} from "../../engine/effectComponents";
import {
  effectParameterSize,
  sampleEffectParameterInto,
} from "../../engine/effectParameters";
import {
  VFX_SLOT_CHANNELS,
  sampleSlotChannel,
  type VfxSlotChannel,
  type VfxEffectSlot,
} from "../../engine/effectSlots";
import {
  commandValidator,
  type ComponentBatch,
  type ComponentDefinition,
  type ComponentRequest,
  type LocalPatch,
} from "./commands";
import { prepareComponentVM } from "./vm";

export * from "./history";
export type {
  ComponentDefinition,
  ComponentRequest,
  LocalPatch,
} from "./commands";

export interface ComponentTarget {
  setSlotLocal(id: string, patch: LocalPatch | null): void;
  /** This layer sits beneath explicit host holds. */
  setComponentParameter?(name: string, value: number | number[] | null): void;
  /** Simple targets may use these instead, applying host holds after sample. */
  setParameter(name: string, value: number | number[]): void;
  clearParameter(name: string): void;
}

export interface ComponentDiagnostic {
  id: string;
  script: string;
  time: number;
  required: boolean;
  message: string;
}

export interface ComponentDriver {
  readonly diagnostics: readonly ComponentDiagnostic[];
  /** Absolute local seconds. Sample before advanceTo. Inputs must be plain data. */
  sample(
    time: number,
    seed: number,
    inputs: Record<string, unknown>,
  ): ComponentRequest[];
  /** Clear component output and failures when recycling an effect. */
  reset(): void;
  dispose(): void;
}

export interface PreparedComponents {
  create(effect: ComponentDefinition, target: ComponentTarget): ComponentDriver;
  dispose(): void;
}

type VM = Awaited<ReturnType<typeof prepareComponentVM>>;

/**
 * Use only with sources the host has approved and integrity checked.
 * No asset, renderer, filesystem or network capability enters the script.
 */
export async function prepareComponents(
  sources: Record<string, string>,
  options?: { wasmModule?: object },
): Promise<PreparedComponents> {
  const vm = await prepareComponentVM(sources, options);
  const available = new Set(Object.keys(sources));
  const drivers = new Set<ComponentDriver>();
  let disposed = false;
  return {
    create(effect, target) {
      if (disposed) throw new Error("Component library was disposed");
      if ((effect.components?.length ?? 0) > VFX_EFFECT_COMPONENT_COUNT_LIMIT)
        throw new Error("Component attachment limit exceeded");
      for (const component of effect.components ?? []) {
        if (component.enabled === false || component.required === false)
          continue;
        const { id, script } = component;
        const error = vm.errors.get(script);
        if (!available.has(script) || error)
          throw new Error(
            'Cannot prepare component "' +
              id +
              '" (' +
              script +
              "): " +
              (error?.message ?? "missing approved script"),
          );
      }
      const driver = bind(vm, effect, target, drivers);
      drivers.add(driver);
      return driver;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const driver of drivers) driver.dispose();
      vm.dispose();
    },
  };
}

/** Allocate the script-visible Animator pose once per effect instance. */
function createPose(effect: ComponentDefinition) {
  const enabled = effect.components?.filter((c) => c.enabled !== false) ?? [];
  const reads = enabled.every((c) => c.reads !== undefined)
    ? new Set(enabled.flatMap((c) => c.reads!))
    : null;
  const parameters = (effect.parameters ?? []).filter(
    (p) => !reads || reads.has("param:" + p.name),
  );
  const pose: Record<string, Record<VfxSlotChannel, number>> = Object.create(
    null,
  );
  const params: Record<string, number[]> = Object.create(null);
  const animated: {
    slot: VfxEffectSlot;
    channel: VfxSlotChannel;
  }[] = [];
  for (const slot of effect.slots ?? []) {
    if (reads && !reads.has("slot:" + slot.id)) continue;
    const point = (pose[slot.id] = Object.create(null));
    for (const channel of VFX_SLOT_CHANNELS) {
      point[channel] = sampleSlotChannel(slot, channel, 0);
      if (slot.animation?.[channel]) animated.push({ slot, channel });
    }
  }
  for (const param of parameters)
    params[param.name] = new Array(effectParameterSize(param));
  return {
    // Share preallocated values, but never serialize unrelated fields to a guest.
    select(keys: string[] | undefined) {
      if (!keys) return { pose, params };
      const selectedPose: typeof pose = Object.create(null);
      const selectedParams: typeof params = Object.create(null);
      for (const key of keys) {
        const id = key.slice(key.indexOf(":") + 1);
        if (key.startsWith("slot:") && pose[id]) selectedPose[id] = pose[id]!;
        else if (key.startsWith("param:") && params[id])
          selectedParams[id] = params[id]!;
        else throw new Error("Unknown component read target " + key);
      }
      return { pose: selectedPose, params: selectedParams };
    },
    sample(time: number) {
      for (const { slot, channel } of animated)
        pose[slot.id]![channel] = sampleSlotChannel(slot, channel, time);
      for (const param of parameters)
        sampleEffectParameterInto(param, time, params[param.name]!);
    },
  };
}

function bind(
  vm: VM,
  effect: ComponentDefinition,
  target: ComponentTarget,
  drivers: Set<ComponentDriver>,
): ComponentDriver {
  const diagnostics: ComponentDiagnostic[] = [];
  const disabled = new Set<string>();
  const { select, sample } = createPose(effect);
  const owners = new Set<string>();
  const ids = new Set<string>();
  const active = (effect.components ?? [])
    .filter((c) => c.enabled !== false)
    .map((component) => {
      if (ids.has(component.id))
        throw new Error("Duplicate component " + component.id);
      ids.add(component.id);
      if (component.slot && !effect.slots?.some((s) => s.id === component.slot))
        throw new Error("Missing component slot " + component.slot);
      for (const write of component.writes) {
        if (owners.has(write))
          throw new Error("Multiple components drive " + write);
        owners.add(write);
      }
      const validate = commandValidator(effect, component);
      const inputs: Record<string, unknown> = Object.create(null);
      const context = {
        time: 0,
        seed: 0,
        inputs,
        ...select(component.reads),
        props: component.props ?? {},
        slot: component.slot ?? null,
      };
      return {
        component,
        validate,
        context,
        inputKeys: [...(component.inputs ?? [])],
      };
    });

  function fail(component: VfxEffectComponent, time: number, reason: unknown) {
    const { id, script } = component;
    const required = component.required !== false;
    const detail = reason instanceof Error ? reason.message : String(reason);
    const message =
      'Component "' + id + '" (' + script + ") at " + time + "s: " + detail;
    diagnostics.push({ id, script, time, required, message });
    disabled.add(id);
    if (required) throw new Error(message);
  }

  function parameter(name: string, value: number | number[] | null) {
    if (target.setComponentParameter) target.setComponentParameter(name, value);
    else if (value === null) target.clearParameter(name);
    else target.setParameter(name, value);
  }

  let previous: ComponentBatch[] = [];
  function clear() {
    for (const batch of previous) {
      for (const id of batch.locals.keys()) target.setSlotLocal(id, null);
      for (const name of batch.params.keys()) parameter(name, null);
    }
    previous = [];
  }

  function reset() {
    clear();
    for (const { context } of active) context.inputs = Object.create(null);
    diagnostics.length = 0;
    disabled.clear();
  }

  function execute(
    time: number,
    seed: number,
    inputs: Record<string, unknown>,
  ) {
    const failed = diagnostics.find((diagnostic) => diagnostic.required);
    if (failed) throw new Error(failed.message);
    if (!Number.isFinite(time) || time < 0 || !Number.isFinite(seed))
      throw new Error("Invalid component time or seed");
    sample(time);
    const batches: ComponentBatch[] = [];
    for (const { component, validate, context, inputKeys } of active) {
      if (disabled.has(component.id)) continue;
      context.time = time;
      context.seed = seed;
      for (const key of inputKeys) {
        context.inputs[key] = Object.prototype.hasOwnProperty.call(inputs, key)
          ? inputs[key]
          : undefined;
      }
      try {
        batches.push(validate(vm.sample(component.script, context)));
      } catch (error) {
        fail(component, time, error);
      }
    }
    return batches;
  }

  const driver: ComponentDriver = {
    diagnostics,
    sample(time, seed, inputs) {
      if (!drivers.has(driver))
        throw new Error("Component driver was disposed");
      let batches: ComponentBatch[];
      try {
        batches = execute(time, seed, inputs);
      } catch (error) {
        clear();
        throw error;
      }
      // Only commit once all required scripts have succeeded. Remove previous
      // values that were not written this frame, including optional failures.
      for (const old of previous) {
        for (const id of old.locals.keys())
          if (!batches.some((batch) => batch.locals.has(id)))
            target.setSlotLocal(id, null);
        for (const name of old.params.keys())
          if (!batches.some((batch) => batch.params.has(name)))
            parameter(name, null);
      }
      previous = batches;
      const requests: ComponentRequest[] = [];
      for (const batch of batches) {
        for (const [id, patch] of batch.locals) target.setSlotLocal(id, patch);
        for (const [name, value] of batch.params) parameter(name, value);
        requests.push(...batch.requests);
      }
      return requests;
    },
    reset,
    dispose() {
      if (drivers.delete(driver)) reset();
    },
  };
  return driver;
}
