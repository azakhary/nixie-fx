import {
  Euler,
  MathUtils,
  Matrix4,
  Object3D,
  Quaternion,
  Vector3,
} from "three";
import {
  VFX_SLOT_CHANNELS,
  sampleSlotChannel,
  type VfxEffectSlot,
  type VfxSlotChannel,
} from "../../engine/effectSlots";
import type { ParticleEffectDefinition } from "../../engine/particles";

export type ThreeSlotLocalPatch = Partial<Record<VfxSlotChannel, number>>;

/** Composed in effect space unless this slot or an ancestor is held in world space. */
class ThreeEffectSlot {
  readonly matrix = new Matrix4();
  readonly patch: ThreeSlotLocalPatch = {};
  parent?: ThreeEffectSlot;
  held = false;
  absolute = false;
  enabled = true;
  visible = true;

  constructor(
    readonly owner: ThreeEffectSlots,
    public definition: VfxEffectSlot,
  ) {}

  channel(key: VfxSlotChannel, time: number): number {
    return this.patch[key] ?? sampleSlotChannel(this.definition, key, time);
  }

  /** Copy channels, including releases. Never retain the caller's scratch object. */
  replace(patch: ThreeSlotLocalPatch | null): void {
    for (const key of VFX_SLOT_CHANNELS) {
      const value = patch?.[key];
      this.patch[key] = Number.isFinite(value) ? value : undefined;
    }
  }

  world(root: Object3D, out: Matrix4): void {
    this.owner.resolve();
    if (this.absolute) out.copy(this.matrix);
    else {
      root.updateWorldMatrix(true, false);
      out.multiplyMatrices(root.matrixWorld, this.matrix);
    }
  }
}

export class ThreeEffectSlots {
  private readonly slots = new Map<string, ThreeEffectSlot>();
  private readonly ordered: ThreeEffectSlot[] = [];
  private readonly unknown = new Set<string>();
  private readonly position = new Vector3();
  private readonly scale = new Vector3();
  private readonly turn = new Euler();
  private readonly rotation = new Quaternion();
  private time = 0;
  private dirty = false;
  private animated = false;

  constructor(private readonly effectId: string) {}

  /** Keep live anchors and host holds for surviving IDs across editor changes. */
  define(effect: ParticleEffectDefinition): void {
    const definitions = new Map((effect.slots ?? []).map((s) => [s.id, s]));
    // Legacy emitters may name a host-only slot with no authored pose.
    for (const emitter of effect.emitters) {
      const id = emitter.render.slot;
      if (id && !definitions.has(id)) definitions.set(id, { id, name: id });
    }

    // Parent order is independent of emitter order. Fail before adopting a
    // partial hierarchy, including when a raw effect bypassed validation.
    const ordered: VfxEffectSlot[] = [];
    const children = new Map<string, VfxEffectSlot[]>();
    for (const def of definitions.values()) {
      if (!def.parentId) ordered.push(def);
      else {
        if (!definitions.has(def.parentId))
          throw new Error(
            `Slot "${def.id}" has unknown parent "${def.parentId}".`,
          );
        const siblings = children.get(def.parentId) ?? [];
        siblings.push(def);
        children.set(def.parentId, siblings);
      }
    }
    for (const parent of ordered) {
      const list = children.get(parent.id);
      if (list) for (const child of list) ordered.push(child);
    }
    if (ordered.length !== definitions.size)
      throw new Error(`Effect "${this.effectId}" has a slot parent cycle.`);

    for (const id of this.slots.keys())
      if (!definitions.has(id)) this.slots.delete(id);
    this.ordered.length = 0;
    this.animated = false;
    for (const def of ordered) {
      const slot = this.slots.get(def.id) ?? new ThreeEffectSlot(this, def);
      this.slots.set(def.id, slot);
      slot.definition = def;
      slot.parent = def.parentId ? this.slots.get(def.parentId) : undefined;
      this.ordered.push(slot);
      if (def.animation) this.animated = true;
    }
    this.dirty = true;
  }

  get(id: string): ThreeEffectSlot | undefined {
    return this.slots.get(id);
  }

  set(id: string, matrixWorld: Matrix4 | null): void {
    const slot = this.find(id);
    if (!slot) return;
    slot.held = matrixWorld !== null;
    if (matrixWorld) slot.matrix.copy(matrixWorld);
    this.dirty = true;
  }

  setLocal(id: string, patch: ThreeSlotLocalPatch | null): void {
    const slot = this.find(id);
    if (!slot) return;
    slot.replace(patch);
    this.dirty = true;
  }

  setVisible(id: string, visible: boolean): void {
    const slot = this.find(id);
    if (!slot || slot.enabled === visible) return;
    slot.enabled = visible;
    this.dirty = true;
  }

  clearOverrides(): void {
    for (const slot of this.ordered) {
      slot.held = false;
      slot.enabled = true;
      slot.replace(null);
    }
    this.dirty = true;
  }

  update(time: number): void {
    if (this.animated && this.time !== time) this.dirty = true;
    this.time = time;
  }

  /** Resolve once for all layers. Host edits after an advance are valid
   * until the scene actually draws, including edits to an ancestor. */
  resolve(): void {
    if (!this.dirty) return;
    this.dirty = false;
    const { position, scale, turn, rotation, time } = this;
    for (const slot of this.ordered) {
      const { parent, matrix } = slot;
      slot.absolute = slot.held || parent?.absolute === true;
      slot.visible =
        slot.enabled &&
        parent?.visible !== false &&
        slot.patch.visible !== 0 &&
        sampleSlotChannel(slot.definition, "visible", time) !== 0;
      if (slot.held) continue;
      position.set(
        slot.channel("position.x", time),
        slot.channel("position.y", time),
        slot.channel("position.z", time),
      );
      scale.set(
        slot.channel("scale.x", time),
        slot.channel("scale.y", time),
        slot.channel("scale.z", time),
      );
      turn.set(
        MathUtils.degToRad(slot.channel("rotation.x", time)),
        MathUtils.degToRad(slot.channel("rotation.y", time)),
        MathUtils.degToRad(slot.channel("rotation.z", time)),
      );
      matrix.compose(position, rotation.setFromEuler(turn), scale);
      // T(p) R S T(-p) changes the translation by p - RS·p. Avoid
      // decomposition so reflected children and zero scale remain exact.
      const x = slot.channel("pivot.x", time);
      const y = slot.channel("pivot.y", time);
      const z = slot.channel("pivot.z", time);
      if (x || y || z) {
        const e = matrix.elements;
        e[12] += x - (e[0] * x + e[4] * y + e[8] * z);
        e[13] += y - (e[1] * x + e[5] * y + e[9] * z);
        e[14] += z - (e[2] * x + e[6] * y + e[10] * z);
      }
      if (parent) matrix.premultiply(parent.matrix);
    }
  }

  private find(id: string): ThreeEffectSlot | undefined {
    const slot = this.slots.get(id);
    if (!slot && !this.unknown.has(id)) {
      this.unknown.add(id);
      console.warn(`Effect "${this.effectId}" has no slot "${id}".`);
    }
    return slot;
  }
}

/**
 * Carries the objects of one emitter that stands in a slot or hangs in a layer
 * of the host. It takes its place in the world from the slot or the effect and
 * never from its parent, and is shown only where the effect itself is shown.
 */
export class ThreeEffectAnchor extends Object3D {
  constructor(
    private readonly effectRoot: Object3D,
    readonly slot: ThreeEffectSlot | undefined,
  ) {
    super();
    this.name = "Nixie anchor";
    this.matrixAutoUpdate = false;
    this.matrixWorldAutoUpdate = false;
    this.place();
  }

  override updateMatrixWorld(): void {
    this.place();
    super.updateMatrixWorld(true);
  }

  override updateWorldMatrix(
    _updateParents: boolean,
    updateChildren: boolean,
  ): void {
    this.place();
    super.updateWorldMatrix(false, updateChildren);
  }

  /** Runs when the scene is about to be drawn, after every move of the host. */
  private place(): void {
    const { slot, effectRoot } = this;
    if (slot) slot.world(effectRoot, this.matrixWorld);
    else {
      effectRoot.updateWorldMatrix(true, false);
      this.matrixWorld.copy(effectRoot.matrixWorld);
    }
    this.visible = slot?.visible !== false && isShown(effectRoot);
  }
}

function isShown(root: Object3D): boolean {
  if (!root.parent) return false;
  for (let node: Object3D | null = root; node; node = node.parent)
    if (!node.visible) return false;
  return true;
}
