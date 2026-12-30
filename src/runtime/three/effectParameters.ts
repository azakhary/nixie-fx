import { Vector2, Vector3, Vector4 } from "three";
import {
  effectParameterChannels,
  effectParameterSize,
  sampleEffectParameterInto,
  type VfxEffectParameter,
} from "../../engine/effectParameters";

/** The uniform that carries the seconds of the effect. */
export const EFFECT_TIME_UNIFORM = "nfxTime";

type EffectUniform = { value: unknown };

interface EffectParameterEntry {
  parameter: VfxEffectParameter;
  layout: string;
  uniform: EffectUniform;
  /** One number for each channel, what the uniform shows. */
  values: Float64Array;
  /** The host has set it; curves and defaults wait until it is cleared. */
  held: boolean;
  /** Most recent component output, independent of a temporary host hold. */
  component: Float64Array;
  hasComponent: boolean;
}

/**
 * The parameters of one playing effect. Each one is a uniform that all its
 * materials share, so a value is written once and nothing has to be bound.
 */
export class ThreeEffectParameters {
  readonly uniforms: Record<string, EffectUniform> = {
    [EFFECT_TIME_UNIFORM]: { value: 0 },
  };
  /** Counts changes that need new uniforms, hence new materials. */
  revision = 0;
  private readonly entries = new Map<string, EffectParameterEntry>();
  /** Those that move by themselves. */
  private curved: EffectParameterEntry[] = [];
  private readonly unknown = new Set<string>();
  private time = 0;

  constructor(private readonly effectId: string) {}

  /** Takes an edited list. What the host holds stays, also its values. */
  define(parameters: readonly VfxEffectParameter[] = []): void {
    for (const name of this.entries.keys()) {
      if (parameters.some((parameter) => parameter.name === name)) continue;
      this.entries.delete(name);
      delete this.uniforms[name];
      this.revision++;
    }
    for (const parameter of parameters) {
      const layout = `${parameter.type}:${parameter.count ?? 0}`;
      const known = this.entries.get(parameter.name);
      if (known?.layout === layout) {
        known.parameter = parameter;
        if (!known.held) this.show(known);
        continue;
      }
      const entry: EffectParameterEntry = {
        parameter,
        layout,
        uniform: { value: createUniformValue(parameter) },
        values: new Float64Array(effectParameterSize(parameter)),
        held: false,
        component: new Float64Array(effectParameterSize(parameter)),
        hasComponent: false,
      };
      this.entries.set(parameter.name, entry);
      this.uniforms[parameter.name] = entry.uniform;
      this.show(entry);
      this.revision++;
    }
    this.curved = [...this.entries.values()].filter(
      (entry) => entry.parameter.curves,
    );
  }

  set(name: string, value: number | boolean | ArrayLike<number>): void {
    const entry = this.find(name);
    if (!entry) return;
    const { values } = entry;
    if (typeof value === "object") {
      const size = Math.min(value.length, values.length);
      for (let i = 0; i < size; i++) values[i] = value[i]!;
    } else values.fill(Number(value));
    entry.held = true;
    writeUniform(entry);
  }

  setComponent(name: string, value: number | ArrayLike<number> | null): void {
    const entry = this.find(name);
    if (!entry) return;
    if (value === null) {
      if (!entry.hasComponent) return;
      entry.hasComponent = false;
    } else {
      if (typeof value === "number") entry.component.fill(value);
      else {
        if (value.length !== entry.component.length)
          throw new Error(`Component value for "${name}" has the wrong size.`);
        entry.component.set(value);
      }
      entry.hasComponent = true;
    }
    if (!entry.held) this.show(entry);
  }

  clear(name: string): void {
    const entry = this.find(name);
    if (!entry?.held) return;
    entry.held = false;
    this.show(entry);
  }

  /** Seconds of the effect. Moves every curve that the host has not taken. */
  update(timeSeconds: number): void {
    this.time = timeSeconds;
    this.uniforms[EFFECT_TIME_UNIFORM]!.value = timeSeconds;
    for (const entry of this.curved)
      if (!entry.held && !entry.hasComponent) this.show(entry);
  }

  private show(entry: EffectParameterEntry): void {
    if (entry.hasComponent) entry.values.set(entry.component);
    else sampleEffectParameterInto(entry.parameter, this.time, entry.values);
    writeUniform(entry);
  }

  private find(name: string): EffectParameterEntry | undefined {
    const entry = this.entries.get(name);
    if (!entry && !this.unknown.has(name)) {
      this.unknown.add(name);
      console.warn(`Effect "${this.effectId}" has no parameter "${name}".`);
    }
    return entry;
  }
}

function createUniformValue(parameter: VfxEffectParameter): unknown {
  if (parameter.count) return new Float32Array(effectParameterSize(parameter));
  switch (effectParameterChannels(parameter.type)) {
    case 2:
      return new Vector2();
    case 3:
      return new Vector3();
    case 4:
      return new Vector4();
    default:
      return parameter.type === "bool" ? false : 0;
  }
}

function writeUniform({ uniform, values }: EffectParameterEntry): void {
  const { value } = uniform;
  if (typeof value === "number") uniform.value = values[0];
  else if (typeof value === "boolean") uniform.value = values[0] !== 0;
  else if (value instanceof Float32Array) value.set(values);
  else (value as Vector4).fromArray(values as unknown as number[]);
}
