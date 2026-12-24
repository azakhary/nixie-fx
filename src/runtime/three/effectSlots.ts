import {
  Euler,
  MathUtils,
  Matrix4,
  Object3D,
  Quaternion,
  Vector3,
} from "three";
import type { VfxEffectSlotPreview } from "../../engine/effectSlots";
import type { ParticleEffectDefinition } from "../../engine/particles";

/** One slot of a playing effect. */
export interface ThreeEffectSlot {
  /** What the host gave, in the world. */
  readonly matrixWorld: Matrix4;
  /** Where it stands within the effect while the host gives nothing. */
  readonly preview: Matrix4;
  held: boolean;
  visible: boolean;
}

export class ThreeEffectSlots {
  private readonly slots = new Map<string, ThreeEffectSlot>();
  private readonly unknown = new Set<string>();

  constructor(private readonly effectId: string) {}

  /** Takes an edited effect. Matrices of the host stay. */
  define(effect: ParticleEffectDefinition): void {
    for (const slot of effect.slots ?? [])
      placeSlot(this.open(slot.id).preview, slot.preview);
    // An emitter may name a slot that nobody declared. It then waits for the
    // host in the middle of the effect.
    for (const emitter of effect.emitters)
      if (emitter.render.slot) this.open(emitter.render.slot);
  }

  get(id: string): ThreeEffectSlot | undefined {
    return this.slots.get(id);
  }

  set(id: string, matrixWorld: Matrix4 | null): void {
    const slot = this.find(id);
    if (!slot) return;
    slot.held = matrixWorld !== null;
    if (matrixWorld) slot.matrixWorld.copy(matrixWorld);
  }

  setVisible(id: string, visible: boolean): void {
    const slot = this.find(id);
    if (slot) slot.visible = visible;
  }

  private open(id: string): ThreeEffectSlot {
    let slot = this.slots.get(id);
    if (!slot) {
      slot = {
        matrixWorld: new Matrix4(),
        preview: new Matrix4(),
        held: false,
        visible: true,
      };
      this.slots.set(id, slot);
    }
    return slot;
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

function placeSlot(
  out: Matrix4,
  { position, rotation, scale }: VfxEffectSlotPreview = {},
): void {
  const turn = (rotation ?? [0, 0, 0]).map(MathUtils.degToRad);
  out.compose(
    new Vector3(...(position ?? [0, 0, 0])),
    new Quaternion().setFromEuler(new Euler(turn[0], turn[1], turn[2])),
    new Vector3(...(scale ?? [1, 1, 1])),
  );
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
    if (slot?.held) this.matrixWorld.copy(slot.matrixWorld);
    else {
      effectRoot.updateWorldMatrix(true, false);
      this.matrixWorld.copy(effectRoot.matrixWorld);
      if (slot) this.matrixWorld.multiply(slot.preview);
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
