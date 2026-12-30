import { resolveParticleSimulation } from "../../engine/particleSimulation";
import type { ThreeGpuEmitter } from "./renderAdapter";
import {
  BufferGeometry,
  Group,
  type Camera,
  type Matrix4,
  type Mesh,
} from "three";
import type { Vec3 } from "../../engine/math";
import {
  ParticleEffectRunner,
  compileParticleScalarValue,
  normalizeParticleGradient,
  normalizeParticleScalarValue,
  type ParticleBurstEmitOptions,
  type ParticleEffectDefinition,
  type ParticleEffectRuntimeParameterPatch,
  type ParticleMeshAssetRef,
  type ParticleMotionSampler,
} from "../../engine/particles";
import { type VfxEffectInstance, type VfxWorldTransform } from "../backends";
import { collectThreeBackendSupport } from "../support";
import { threeGeometryToEmissionInput } from "./emissionGeometry";
import { clearThreeTrailView } from "./trailGeometry";
import type {
  ThreeVfxEffectInstanceOptions,
  ThreeVfxEffectStats,
  ThreeVfxEmitterRuntimeParameterPatch,
  ThreeVfxParticleDebugTransform,
} from "./types";

import { ThreeEffectParameters } from "./effectParameters";
import { ThreeEffectSlots, type ThreeSlotLocalPatch } from "./effectSlots";
import { ThreeEmitterDrawer } from "./emitterDraw";
import {
  createEmitterView,
  destroyEmitterView,
  emitterStaticViewKey,
  hideViewMeshes,
  isMeshAssetEmitter,
  updateViewSources,
} from "./emitterView";
import { normalizeThreeVfxEffect } from "./normalizeEffect";
import type {
  ThreeEmitterDrawParameters,
  ThreeEmitterView,
  ThreeViewBuildContext,
} from "./rendererState";
import {
  clamp,
  clampTintChannel,
  copyVec3,
  SteadyList,
  createEmptyEffectStats,
  exactRenderOrder,
  normalizeSeed,
  updateEmitterLayerRanks,
} from "./rendererUtils";
import { ThreeEffectLightCandidates } from "./effectLightCandidates";
const FIXED_SEEK_STEP_SECONDS = 1 / 60;
/** A longer gap is walked in small steps, or particles would spawn in a heap. */
const LONGEST_STEP_SECONDS = 0.1;
export class ThreeVfxEffectInstance implements VfxEffectInstance {
  readonly root = new Group();
  lightRevision = 0;
  private readonly lightCandidates = new ThreeEffectLightCandidates(this.root);
  get lightsPaused(): boolean {
    return this.paused;
  }
  get lightCandidateStats() {
    return this.lightCandidates.stats;
  }
  getGpuLightSources() {
    let attachedToScene = false;
    for (
      let node: import("three").Object3D | null = this.root;
      node;
      node = node.parent
    ) {
      if (!node.visible) return [];
      if ((node as import("three").Scene).isScene) attachedToScene = true;
    }
    if (!attachedToScene) return [];
    return [...this.gpuEmitters.values()].flatMap((e) =>
      e.lightSource && e.active ? [e.lightSource] : [],
    );
  }
  getLightCandidates() {
    return this.lightCandidates.getWorldCandidates();
  }
  readonly stats: ThreeVfxEffectStats = createEmptyEffectStats();

  private effect: ParticleEffectDefinition;
  private readonly gpuEmitters = new Map<string, ThreeGpuEmitter>();
  private simulationMessages: string[] = [];
  get hasGpuSimulation(): boolean {
    return this.gpuEmitters.size > 0;
  }
  private readonly runner: ParticleEffectRunner;
  private readonly emitterViews: ThreeEmitterView[] = [];
  private readonly debugTransforms: ThreeVfxParticleDebugTransform[] = [];
  private readonly emitterLayerRanks: number[] = [];
  private readonly position: Vec3;
  private seed: number;
  private timeSeconds: number;
  private paused = false;
  private destroyed = false;
  private visible = true;
  private readonly captureDebugTransforms: boolean;
  private renderOrder = 0;
  private camera: Camera;
  private previewBloomEnabled: boolean;
  private previewBloomThreshold: number;
  private previewExposureStops: number;

  /** Host-injected emission geometry, taking precedence over meshProvider. */
  private readonly emissionOverrides = new Map<string, BufferGeometry>();
  /** Host-injected render geometry for meshAsset emitters (view-rebuilding). */
  private readonly renderGeometryOverrides = new Map<
    string,
    { geometry: BufferGeometry; generation: number }
  >();
  private renderGeometryGeneration = 0;
  /** Meshes of the host that object emitters draw in place of their own. */
  private readonly renderMeshOverrides = new Map<string, Mesh>();
  /** Draw-time per-emitter host parameters (size multiplier, color tint). */
  private readonly emitterDrawParameters = new Map<
    string,
    ThreeEmitterDrawParameters
  >();
  /**
   * Last emission source processed per emitter (identity comparison), so the
   * per-frame sync only re-adapts when the provider/override actually swaps
   * the geometry object.
   */
  private readonly emissionBoundSources = new Map<
    string,
    BufferGeometry | null
  >();
  private readonly drawer: ThreeEmitterDrawer;
  private readonly options: ThreeVfxEffectInstanceOptions;
  private readonly parameters: ThreeEffectParameters;
  private readonly slots: ThreeEffectSlots;
  /** The time of play(); seconds of the effect count from here. */
  private startedAt = 0;
  /** It has a place in time: played or sought, and not stopped since. */
  private begun = false;
  /** What the support report says about the definition alone. */
  private supportMessages: string[] = [];
  private readonly missingMeshes = new SteadyList<ParticleMeshAssetRef>();
  private readonly missingMaterials = new SteadyList<string>();
  private readonly features = new SteadyList<string>();

  constructor(options: ThreeVfxEffectInstanceOptions) {
    options.softParticles?.exclude(this.root);
    // Getters retain live host state without allocating a context every frame.
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const owner = this;
    this.drawer = new ThreeEmitterDrawer({
      get lightCandidates() {
        return owner.lightCandidates;
      },
      get root() {
        return owner.root;
      },
      get runner() {
        return owner.runner;
      },
      get position() {
        return owner.position;
      },
      get camera() {
        return owner.camera;
      },
      get emitterDrawParameters() {
        return owner.emitterDrawParameters;
      },
      get renderOrder() {
        return owner.renderOrder;
      },
      get emitterLayerRanks() {
        return owner.emitterLayerRanks;
      },
      get captureDebugTransforms() {
        return owner.captureDebugTransforms;
      },
      get debugTransforms() {
        return owner.debugTransforms;
      },
      get previewBloomEnabled() {
        return owner.previewBloomEnabled;
      },
      get previewBloomThreshold() {
        return owner.previewBloomThreshold;
      },
      get previewExposureStops() {
        return owner.previewExposureStops;
      },
      get renderGeometryOverrides() {
        return owner.renderGeometryOverrides;
      },
      get renderMeshOverrides() {
        return owner.renderMeshOverrides;
      },
      get options() {
        return owner.options;
      },
    });
    this.effect = normalizeThreeVfxEffect(options.effect);
    this.parameters = new ThreeEffectParameters(this.effect.id);
    this.slots = new ThreeEffectSlots(this.effect.id);
    this.options = {
      ...options,
      effectUniforms: this.parameters.uniforms,
    };
    this.adoptDefinition();
    this.camera = options.camera;
    this.runner = new ParticleEffectRunner(this.cpuDefinition());
    this.position = copyVec3(options.position ?? [0, 0, 0]);
    this.captureDebugTransforms = options.captureDebugTransforms !== false;
    this.seed = normalizeSeed(options.seed);
    this.timeSeconds = Math.max(0, options.timeSeconds ?? 0);
    this.previewBloomThreshold = Math.max(
      0,
      options.previewBloomThreshold ?? 1,
    );
    this.previewBloomEnabled = options.previewBloomEnabled === true;
    this.previewExposureStops = clamp(options.previewExposureStops ?? 0, -2, 2);
    this.runner.setRuntimeParameters(options.runtimeParameters ?? {});
    this.syncEmissionGeometries();
    this.setTransform({
      position: this.position,
      rotation: options.rotation,
      scale: options.scale,
    });
    try {
      this.rebuildGpuEmitters();
      if (options.autoStart !== false) this.play();
    } catch (error) {
      this.destroy();
      throw error;
    }
  }

  get isActive(): boolean {
    if (this.runner.isActive || !this.gpuEmitters.size)
      return this.runner.isActive;
    for (const e of this.gpuEmitters.values()) if (e.active) return true;
    return false;
  }

  /** Everything that follows from the definition and not from the time. */
  private adoptDefinition(effect = this.effect): void {
    this.slots.define(effect);
    this.effect = effect;
    this.parameters.define(effect.parameters);
    updateEmitterLayerRanks(this.effect.emitters, this.emitterLayerRanks);
    this.supportMessages = collectThreeBackendSupport(this.effect).blockers.map(
      (blocker) => `${blocker.path}: ${blocker.message}`,
    );
  }

  /** Drives a parameter until it is cleared. The numbers are copied. */
  setParameter(
    name: string,
    value: number | boolean | ArrayLike<number>,
  ): void {
    this.parameters.set(name, value);
  }

  /** Component output yields to a host hold. Null restores the authored value. */
  setComponentParameter(
    name: string,
    value: number | ArrayLike<number> | null,
  ): void {
    this.parameters.setComponent(name, value);
  }

  /** Gives a parameter back to its component, curve or default. */
  clearParameter(name: string): void {
    this.parameters.clear(name);
  }

  /**
   * Puts a slot at a matrix in the world, whatever the place of the effect.
   * The matrix is copied. Null restores the sampled slot and its parent.
   */
  setSlot(id: string, matrixWorld: Matrix4 | null): void {
    this.slots.set(id, matrixWorld);
  }

  /** Hold local channels over their curves. Each call replaces the patch.
   * Use null to resume animation. World-space setSlot takes precedence. */
  setSlotLocal(id: string, patch: ThreeSlotLocalPatch | null): void {
    this.slots.setLocal(id, patch);
  }

  /** Read the evaluated world transform without exposing a mutable slot. */
  getSlotMatrixWorld(id: string, out: Matrix4): boolean {
    const slot = this.slots.get(id);
    if (!slot) return false;
    slot.world(this.root, out);
    return true;
  }

  /** Visibility of the slot hierarchy within this effect. */
  isSlotVisible(id: string): boolean {
    this.slots.resolve();
    return this.visible && this.slots.get(id)?.visible === true;
  }

  /** Release world, local and visibility holds before reusing a pooled effect. */
  clearSlotOverrides(): void {
    this.slots.clearOverrides();
  }

  setSlotVisible(id: string, visible: boolean): void {
    this.slots.setVisible(id, visible);
  }

  /**
   * Lays the strip of a ribbon emitter through `count` points, x, y, z each,
   * in the space of its slot or effect. The numbers are copied. Null returns
   * to the authored path.
   */
  setRibbon(
    emitterId: string,
    points: ArrayLike<number> | null,
    count = points ? points.length / 3 : 0,
  ): void {
    if (this.destroyed) return;
    this.ensureViews();
    for (let i = 0; i < this.effect.emitters.length; i++)
      if (this.effect.emitters[i]!.id === emitterId)
        this.emitterViews[i]?.ribbon?.setPoints(points, count);
  }

  play(): void {
    if (this.destroyed) return;
    this.paused = false;
    this.begun = true;
    if (!this.gpuEmitters.size) this.rebuildGpuEmitters();
    if (!this.runner.isActive) {
      if (![...this.gpuEmitters.values()].some((e) => e.active))
        for (const e of this.gpuEmitters.values())
          e.reset(this.seed, this.timeSeconds);
      this.startedAt = this.timeSeconds;
      this.lightCandidates.startedAt = this.timeSeconds;
      this.runner.reset(
        this.cpuDefinition(),
        this.position,
        this.timeSeconds,
        this.seed,
      );
    } else {
      this.runner.resumeEmission();
    }
    for (const e of this.gpuEmitters.values()) e.resumeEmission();
    this.draw(this.timeSeconds);
  }

  pause(): void {
    this.paused = true;
  }

  stop(): void {
    this.begun = false;
    this.lightCandidates.clear();
    this.lightRevision++;
    this.runner.stop();
    for (const e of this.gpuEmitters.values()) e.dispose();
    this.gpuEmitters.clear();
    this.clearViews();
    this.syncStats(0, 0, 0, 0, 0);
  }

  allowCompletion(): void {
    this.runner.allowCompletion();
    for (const e of this.gpuEmitters.values()) e.allowCompletion();
  }

  /**
   * Bind a host motion sampler to one emitter's runtime state (null unbinds).
   * Returns false when no emitter has that ID. Draws, lights and trails then
   * sample the host trajectory; see `ParticleMotionSampler`.
   */
  setMotionSampler(
    emitterId: string,
    sampler: ParticleMotionSampler | null,
  ): boolean {
    if (this.gpuEmitters.has(emitterId)) return false;
    const index = this.effect.emitters.findIndex(
      (emitter) => emitter.id === emitterId,
    );
    const state = index < 0 ? undefined : this.runner.states[index];
    if (!state) return false;
    state.motionSampler = sampler;
    return true;
  }

  setRuntimeParameters(parameters: ParticleEffectRuntimeParameterPatch): void {
    for (const e of this.gpuEmitters.values())
      e.setRuntimeParameters(parameters);
    this.runner.setRuntimeParameters(parameters);
  }

  setRenderOrder(renderOrder: number): void {
    this.renderOrder = Number.isFinite(renderOrder) ? renderOrder : 0;
    this.root.renderOrder = this.renderOrder;
    for (let i = 0; i < this.emitterViews.length; i++) {
      const view = this.emitterViews[i];
      if (!view) continue;
      const order = exactRenderOrder(
        this.effect.emitters[i]!,
        this.renderOrder + (this.emitterLayerRanks[i] ?? i),
      );
      view.instanced?.setRenderOrder(order);
      view.trailMesh.renderOrder = order;
    }
  }

  seek(timeSeconds: number): void {
    if (this.destroyed) return;
    this.begun = true;
    if (!this.gpuEmitters.size) this.rebuildGpuEmitters();
    this.lightRevision++;
    this.lightCandidates.startedAt = 0;
    this.startedAt = 0;
    const target = Math.max(0, Number.isFinite(timeSeconds) ? timeSeconds : 0);
    if (this.runner.isTimeless && !this.gpuEmitters.size) {
      this.timeSeconds = target;
      this.runner.rewind(this.position, 0, this.seed);
      this.runner.update(target, target);
      this.draw(target);
      return;
    }
    // A reset reuses particle seeds/timestamps; old trails must not join the
    // new run or survive a backwards seek.
    for (const view of this.emitterViews) if (view) clearThreeTrailView(view);
    this.timeSeconds = 0;
    this.runner.reset(this.cpuDefinition(), this.position, 0, this.seed);
    for (const e of this.gpuEmitters.values()) e.reset(this.seed);
    this.root.updateWorldMatrix(true, false);
    let cursor = 0;
    while (cursor < target) {
      const dt = Math.min(FIXED_SEEK_STEP_SECONDS, target - cursor);
      cursor += dt;
      this.runner.update(dt, cursor);
      for (const e of this.gpuEmitters.values())
        e.update(dt, cursor, this.root.matrixWorld);
    }
    this.timeSeconds = target;
    this.draw(target);
  }

  update(deltaSeconds: number): void {
    if (this.destroyed || this.paused) return;
    const dt = Math.max(0, Number.isFinite(deltaSeconds) ? deltaSeconds : 0);
    this.syncEmissionGeometries();
    if (dt > 0) this.step(dt, this.timeSeconds + dt);
    this.draw(this.timeSeconds);
  }

  /**
   * Shows the effect at a time of an outside clock, in seconds of the effect.
   * Goes on from the last time, and seeks when the clock went back. Works
   * while paused, so that a host can pause the effect against
   * `ThreeVfxRenderer.update` and drive it alone.
   */
  advanceTo(timeSeconds: number): void {
    if (this.destroyed || !Number.isFinite(timeSeconds)) return;
    const target = this.startedAt + Math.max(0, timeSeconds);
    if (!this.begun || target < this.timeSeconds) {
      this.seek(timeSeconds);
      return;
    }
    this.syncEmissionGeometries();
    if (!this.runner.isTimeless || this.gpuEmitters.size)
      while (target - this.timeSeconds > LONGEST_STEP_SECONDS)
        this.step(
          FIXED_SEEK_STEP_SECONDS,
          this.timeSeconds + FIXED_SEEK_STEP_SECONDS,
        );
    if (target > this.timeSeconds) this.step(target - this.timeSeconds, target);
    this.draw(target);
  }

  private step(dt: number, timeSeconds: number): void {
    this.timeSeconds = timeSeconds;
    this.runner.update(dt, timeSeconds);
    if (!this.gpuEmitters.size) return;
    this.root.updateWorldMatrix(true, false);
    for (const e of this.gpuEmitters.values())
      e.update(dt, timeSeconds, this.root.matrixWorld);
  }

  /**
   * Merges emitter-scoped runtime parameters. Emission-rate and
   * initial-velocity multipliers reach the shared engine runner; size
   * multiplier (scalar and over-lifetime value) plus color tint / gradient
   * override apply at draw time. Identity values (1 / [1,1,1,1] / null)
   * restore authored behavior.
   */
  setEmitterRuntimeParameters(
    emitterId: string,
    parameters: ThreeVfxEmitterRuntimeParameterPatch,
  ): void {
    if (this.destroyed) return;
    this.gpuEmitters.get(emitterId)?.setRuntimeParameters(parameters, true);
    const {
      sizeMultiplier,
      colorTint,
      sizeMultiplierValue,
      colorOverLifetimeGradient,
      ...engineParameters
    } = parameters;
    if (
      engineParameters.emissionRateMultiplier !== undefined ||
      engineParameters.initialVelocityMultiplier !== undefined
    ) {
      this.runner.setEmitterRuntimeParameters(emitterId, engineParameters);
    }
    if (
      sizeMultiplier === undefined &&
      colorTint === undefined &&
      sizeMultiplierValue === undefined &&
      colorOverLifetimeGradient === undefined
    ) {
      return;
    }
    const current = this.emitterDrawParameters.get(emitterId) ?? {
      sizeMultiplier: 1,
      colorTint: [1, 1, 1, 1] as [number, number, number, number],
      sizeMultiplierValue: null,
      colorOverLifetimeGradient: null,
    };
    if (sizeMultiplier !== undefined) {
      current.sizeMultiplier = Number.isFinite(sizeMultiplier)
        ? Math.max(0, sizeMultiplier)
        : 1;
    }
    if (colorTint !== undefined) {
      current.colorTint = [
        clampTintChannel(colorTint[0]),
        clampTintChannel(colorTint[1]),
        clampTintChannel(colorTint[2]),
        clampTintChannel(colorTint[3]),
      ];
    }
    if (sizeMultiplierValue !== undefined) {
      current.sizeMultiplierValue = sizeMultiplierValue
        ? compileParticleScalarValue(
            normalizeParticleScalarValue(sizeMultiplierValue, 1, 0, 100),
          )
        : null;
    }
    if (colorOverLifetimeGradient !== undefined) {
      current.colorOverLifetimeGradient = colorOverLifetimeGradient
        ? normalizeParticleGradient(
            colorOverLifetimeGradient,
            [1, 1, 1, 1],
            [1, 1, 1, 1],
          )
        : null;
    }
    this.emitterDrawParameters.set(emitterId, current);
  }

  /**
   * Emits an immediate burst from one emitter (capacity-clamped; returns the
   * emitted count). If the effect already completed, it is restarted first so
   * the burst always lands — the way hosts trigger moments like "the digit
   * changed" without authoring burst schedules around wall-clock time.
   */
  emitBurst(emitterId: string, options: ParticleBurstEmitOptions = {}): number {
    if (this.destroyed) return 0;
    if (this.gpuEmitters.has(emitterId))
      throw new Error(
        "GPU emitBurst is unsupported; use authored burst schedules.",
      );
    this.paused = false;
    if (!this.runner.isActive) this.play();
    this.syncEmissionGeometries();
    return this.runner.emitBurst(emitterId, options);
  }

  /** Rewinds to t=0 and plays — one call for "run the one-shot again". */
  restart(): void {
    if (this.destroyed) return;
    this.paused = false;
    this.seek(0);
  }

  /**
   * Injects live geometry for a meshAsset-rendered emitter (each particle
   * renders as a copy of it), overriding the authored mesh.asset — or
   * supplying one when no asset is authored. Passing null returns to the
   * provider/asset. Rebuilds that emitter's view (the swap is intentional and
   * identity-keyed, so mutating a bound geometry requires re-injecting it).
   * An object emitter takes any geometry as it is, instanced and interleaved
   * ones too: changes to its buffers, `drawRange` or `instanceCount` show in
   * the next draw, and a swap keeps the material.
   */
  setRenderGeometry(emitterId: string, geometry: BufferGeometry | null): void {
    if (this.destroyed) return;
    if (geometry) {
      this.renderGeometryOverrides.set(emitterId, {
        geometry,
        generation: ++this.renderGeometryGeneration,
      });
    } else {
      if (!this.renderGeometryOverrides.has(emitterId)) return;
      this.renderGeometryOverrides.delete(emitterId);
    }
    this.rebindObject(emitterId);
  }

  /**
   * Draws a mesh of the host, for example a `BatchedMesh`, in place of the
   * mesh of an object emitter and with the material of the emitter. Goes before
   * `setRenderGeometry`, the mesh asset and the ribbon; null returns to them.
   *
   * While it is lent, the runtime owns its parent, material, depth materials,
   * shadow flags, `renderOrder` and `visible`. Its geometry, transform and
   * `frustumCulled` stay with the host. It is never disposed, and gets back what
   * it had when it is released. A mesh serves one emitter at a time.
   */
  setRenderMesh(emitterId: string, mesh: Mesh | null): void {
    if (this.destroyed) return;
    if ((this.renderMeshOverrides.get(emitterId) ?? null) === mesh) return;
    if (mesh) {
      if (!this.effect.emitters.some((e) => e.object && e.id === emitterId))
        console.warn(
          `Effect "${this.effect.id}" has no object emitter "${emitterId}" that could draw a mesh.`,
        );
      for (const [id, lent] of this.renderMeshOverrides)
        if (lent === mesh) this.setRenderMesh(id, null);
      this.renderMeshOverrides.set(emitterId, mesh);
    } else this.renderMeshOverrides.delete(emitterId);
    this.rebindObject(emitterId);
  }

  private rebindObject(emitterId: string): void {
    this.ensureViews();
    for (let i = 0; i < this.effect.emitters.length; i++) {
      const emitter = this.effect.emitters[i]!;
      if (emitter.object && emitter.id === emitterId)
        this.drawer.bindObjectMesh(this.emitterViews[i]!, emitter);
    }
  }

  /**
   * Injects live geometry as the emission source for a "mesh"-shaped emitter,
   * overriding the authored spawn.meshAsset. Passing null returns the emitter
   * to provider/asset-driven emission. The geometry is copied on bind; later
   * mutations require calling this again with the (new) geometry object.
   */
  setEmissionGeometry(
    emitterId: string,
    geometry: BufferGeometry | null,
  ): void {
    if (this.destroyed) return;
    if (geometry) this.emissionOverrides.set(emitterId, geometry);
    else this.emissionOverrides.delete(emitterId);
    this.emissionBoundSources.delete(emitterId);
    this.syncEmissionGeometries();
  }

  /**
   * Keeps the runner's emission bindings in step with host overrides and the
   * mesh provider. Runs per frame: identity checks make the steady state
   * cheap, while provider lookups double as load triggers for editor-style
   * async mesh providers.
   */
  private syncEmissionGeometries(): void {
    for (const emitter of this.effect.emitters) {
      if (emitter.spawn.shape !== "mesh" || emitter.object) continue;
      const override = this.emissionOverrides.get(emitter.id);
      const provided =
        !override && emitter.spawn.meshAsset
          ? (this.options.meshProvider?.getMeshGeometry(
              emitter.spawn.meshAsset,
            ) ?? null)
          : null;
      const source = override ?? provided;
      const previous = this.emissionBoundSources.get(emitter.id);
      if (previous === source && this.emissionBoundSources.has(emitter.id)) {
        continue;
      }
      const input = source ? threeGeometryToEmissionInput(source) : null;
      this.runner.setEmissionGeometry(emitter.id, input);
      this.emissionBoundSources.set(emitter.id, source);
    }
  }

  setTransform(transform: VfxWorldTransform): void {
    if (transform.position) {
      this.position[0] = transform.position[0];
      this.position[1] = transform.position[1];
      this.position[2] = transform.position[2];
      this.runner.setPosition(this.position);
      this.root.position.set(
        transform.position[0],
        transform.position[1],
        transform.position[2],
      );
    }
    if (transform.rotation) {
      this.root.rotation.set(
        transform.rotation[0],
        transform.rotation[1],
        transform.rotation[2],
      );
    }
    if (transform.scale) {
      this.root.scale.set(
        transform.scale[0],
        transform.scale[1],
        transform.scale[2],
      );
    }
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
    this.root.visible = visible;
    this.lightRevision++;
  }

  setCamera(camera: Camera): void {
    this.camera = camera;
    this.draw(this.timeSeconds);
  }

  setPreviewBloomOptions(options: {
    enabled?: boolean;
    threshold?: number;
    exposureStops?: number;
  }): void {
    if (typeof options.enabled === "boolean") {
      this.previewBloomEnabled = options.enabled;
    }
    this.previewBloomThreshold = Math.max(
      0,
      options.threshold ?? this.previewBloomThreshold,
    );
    this.previewExposureStops = clamp(
      options.exposureStops ?? this.previewExposureStops,
      -2,
      2,
    );
    this.draw(this.timeSeconds);
  }

  updateDefinition(
    effect: unknown,
    options: { preserveViews?: boolean } = {},
  ): ParticleEffectDefinition {
    this.adoptDefinition(normalizeThreeVfxEffect(effect));
    this.lightRevision++;
    this.runner.updateDefinition(this.cpuDefinition());
    this.rebuildGpuEmitters();
    if (this.hasGpuSimulation) this.seek(0);
    // Re-resolve emission sources: the edited definition may have switched an
    // emitter's spawn shape or its emission mesh asset.
    this.emissionBoundSources.clear();
    this.syncEmissionGeometries();
    if (!options.preserveViews) {
      this.rebuildViews();
    }
    return this.effect;
  }

  getParticleDebugTransforms(
    out: ThreeVfxParticleDebugTransform[] = [],
  ): ThreeVfxParticleDebugTransform[] {
    out.push(...this.debugTransforms);
    return out;
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.stop();
    this.rebuildViews();
    this.root.removeFromParent();
    this.options.softParticles?.include(this.root);
  }

  private cpuDefinition(): ParticleEffectDefinition {
    this.simulationMessages = [];
    return {
      ...this.effect,
      emitters: this.effect.emitters.map((e) => {
        const resolved = resolveParticleSimulation(
          e,
          this.options.renderAdapter?.computeCapabilities,
        );
        this.simulationMessages.push(
          ...resolved.messages.map((m) => `${e.name}: ${m}`),
        );
        if (e.simulation?.target !== "gpu") return e;
        return {
          ...e,
          simulation: undefined,
          maxParticles: resolved.target === "cpu" ? resolved.capacity : 1,
          enabled: e.enabled && resolved.target === "cpu",
        };
      }),
    };
  }
  private rebuildGpuEmitters(): void {
    for (const e of this.gpuEmitters.values()) e.dispose();
    this.gpuEmitters.clear();
    for (const e of this.effect.emitters) {
      if (
        !e.enabled ||
        resolveParticleSimulation(
          e,
          this.options.renderAdapter?.computeCapabilities,
        ).target !== "gpu"
      )
        continue;
      const gpu = this.options.renderAdapter?.createGpuEmitter?.(e, {
        ...this.options,
        seed: this.seed,
        timeSeconds: this.timeSeconds,
      });
      if (!gpu)
        throw new Error("Native GPU simulation adapter is unavailable.");
      this.gpuEmitters.set(e.id, gpu);
      this.root.add(gpu.root);
    }
  }

  private draw(timeSeconds: number): void {
    this.lightCandidates.clear();
    this.slots.update(timeSeconds - this.startedAt);
    if (!this.visible) return;
    this.ensureViews();
    this.parameters.update(timeSeconds - this.startedAt);
    this.debugTransforms.length = 0;
    let visibleParticles = 0;
    let bloomSourceParticles = 0;
    let drawCalls = 0;
    let instancedDrawCalls = 0;
    let legacyParticleDrawCalls = 0;
    for (
      let emitterIndex = 0;
      emitterIndex < this.effect.emitters.length;
      emitterIndex++
    ) {
      const emitter = this.runner.definition.emitters[emitterIndex];
      const state = this.runner.states[emitterIndex];
      const view = this.emitterViews[emitterIndex];
      if (!emitter || !state || !view || !emitter.enabled) {
        if (view) {
          hideViewMeshes(view, 0);
          view.instanced?.commit(0);
          clearThreeTrailView(view);
          view.trailMesh.removeFromParent();
        }
        continue;
      }
      this.lightCandidates.beginEmitter(
        emitter,
        state,
        timeSeconds,
        this.runner.isActive,
        view.parent,
      );
      const drawResult = this.drawer.drawEmitter(
        view,
        emitter,
        state,
        emitterIndex,
        timeSeconds,
      );
      visibleParticles += drawResult.visibleParticles;
      bloomSourceParticles += drawResult.bloomSourceParticles;
      drawCalls += drawResult.drawCalls;
      instancedDrawCalls += drawResult.instancedDrawCalls;
      legacyParticleDrawCalls += drawResult.legacyParticleDrawCalls;
    }
    this.syncStats(
      visibleParticles,
      bloomSourceParticles,
      drawCalls,
      instancedDrawCalls,
      legacyParticleDrawCalls,
    );
  }

  private ensureViews(): void {
    for (let i = 0; i < this.effect.emitters.length; i++) {
      const emitter = this.runner.definition.emitters[i]!;
      const before = this.emitterViews[i];
      const override = this.renderGeometryOverrides.get(emitter.id) ?? null;
      const generation = override?.generation ?? 0;
      const { revision } = this.parameters;
      if (
        before &&
        !updateViewSources(
          before.checked,
          emitter,
          this.options,
          this.effect,
          generation,
          revision,
        )
      )
        continue;
      const context: ThreeViewBuildContext = {
        effect: this.effect,
        root: this.root,
        slots: this.slots,
        parameterRevision: revision,
        renderGeometryOverride: override,
      };
      const key = emitterStaticViewKey(emitter, this.options, context);
      // Delete and undo can both occur before an editor redraw. A restored
      // slot with the same ID has a new graph node and no old host holds.
      if (
        before?.staticKey === key &&
        (!emitter.render.slot ||
          before.anchor?.slot === this.slots.get(emitter.render.slot))
      )
        continue;
      const view = createEmitterView(emitter, this.options, context);
      if (before) destroyEmitterView(before, this.options);
      this.emitterViews[i] = view;
      if (emitter.object) this.drawer.prepareObject(view, emitter);
    }
    while (this.emitterViews.length > this.effect.emitters.length) {
      const view = this.emitterViews.pop();
      if (view) destroyEmitterView(view, this.options);
    }
  }

  private rebuildViews(): void {
    for (const view of this.emitterViews)
      destroyEmitterView(view, this.options);
    this.emitterViews.length = 0;
  }

  private clearViews(): void {
    for (const view of this.emitterViews) {
      hideViewMeshes(view, 0);
      view.instanced?.commit(0);
    }
  }

  private syncStats(
    visibleParticles: number,
    bloomSourceParticles: number,
    drawCalls: number,
    instancedDrawCalls: number,
    legacyParticleDrawCalls: number,
  ): void {
    let gpuCount = 0;
    let gpuCapacity = 0;
    if (this.gpuEmitters.size)
      for (const e of this.gpuEmitters.values()) {
        gpuCount += e.estimatedCount;
        gpuCapacity += e.capacity - 1;
      }
    const { stats, features } = this;
    stats.activeParticles = this.runner.stats.activeParticles + gpuCount;
    stats.visibleParticles = visibleParticles + gpuCount;
    stats.capacity = this.runner.stats.capacity + gpuCapacity;
    stats.emittedLastFrame = this.runner.stats.emittedLastFrame;
    stats.bloomSourceParticles = bloomSourceParticles + gpuCount;
    stats.drawCalls = drawCalls + this.gpuEmitters.size;
    stats.instancedDrawCalls = instancedDrawCalls + this.gpuEmitters.size;
    stats.legacyParticleDrawCalls = legacyParticleDrawCalls;
    stats.missingMeshRefs = this.collectMissingMeshRefs();
    stats.missingMaterialRefs = this.collectMissingMaterialRefs();
    features.begin();
    features.addAll(this.simulationMessages);
    if (this.hasGpuSimulation)
      features.add(
        "GPU counts are occupied-slot upper bounds, not live particle readback.",
      );
    features.addAll(this.supportMessages);
    for (const view of this.emitterViews)
      features.addAll(view.unsupportedFeatures);
    stats.unsupportedFeatures = features.end();
  }

  private collectMissingMeshRefs(): ParticleMeshAssetRef[] {
    const missing = this.missingMeshes;
    missing.begin();
    for (const emitter of this.effect.emitters) {
      if (
        emitter.mesh.asset &&
        isMeshAssetEmitter(emitter) &&
        !this.renderGeometryOverrides.has(emitter.id) &&
        !(emitter.object && this.renderMeshOverrides.has(emitter.id)) &&
        !this.options.meshProvider?.getMeshGeometry(emitter.mesh.asset)
      )
        missing.add(emitter.mesh.asset);
      if (
        !emitter.object &&
        emitter.spawn.shape === "mesh" &&
        emitter.spawn.meshAsset &&
        !this.emissionOverrides.has(emitter.id) &&
        !this.options.meshProvider?.getMeshGeometry(emitter.spawn.meshAsset)
      )
        missing.add(emitter.spawn.meshAsset);
    }
    return missing.end();
  }

  private collectMissingMaterialRefs(): string[] {
    const missing = this.missingMaterials;
    missing.begin();
    for (const view of this.emitterViews) {
      missing.addOnce(view.missingMaterialRef);
      missing.addOnce(view.trailResolution?.missingMaterialRef);
    }
    return missing.end();
  }
}
