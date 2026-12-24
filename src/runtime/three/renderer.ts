import { Group, type Camera, type Object3D, type Scene } from "three";
import type {
  ParticleEffectDefinition,
  ParticleMeshAssetRef,
} from "../../engine/particles";
import {
  THREE_3D_BACKEND_CAPABILITIES,
  type VfxBackendSupportReport,
  type VfxEffectOptions,
  type VfxRendererBackend,
} from "../backends";
import { collectThreeBackendSupport } from "../support";
import type { ThreeVfxRendererOptions, ThreeVfxRendererStats } from "./types";

import { ThreeVfxEffectInstance } from "./effectInstance";
import { ThreeProgramCache } from "./programCache";
import { SteadyList, clamp, createEmptyEffectStats } from "./rendererUtils";
export { ThreeVfxEffectInstance } from "./effectInstance";
export { normalizeThreeVfxEffect } from "./normalizeEffect";
export { updateInstancedParticleOrder } from "./rendererUtils";
export class ThreeVfxRenderer implements VfxRendererBackend<Object3D | Scene> {
  readonly backendId = "three3d" as const;
  readonly capabilities = THREE_3D_BACKEND_CAPABILITIES;
  readonly root = new Group();
  readonly stats: ThreeVfxRendererStats = {
    ...createEmptyEffectStats(),
    effectCount: 0,
  };

  private readonly instances = new Set<ThreeVfxEffectInstance>();
  private readonly missing = {
    meshes: new SteadyList<ParticleMeshAssetRef>(),
    materials: new SteadyList<string>(),
    features: new SteadyList<string>(),
  };
  private camera: Camera;
  private previewBloomEnabled: boolean;
  private previewBloomThreshold: number;
  private previewExposureStops: number;
  private destroyed = false;
  private readonly programCache: ThreeProgramCache;

  constructor(private readonly options: ThreeVfxRendererOptions) {
    this.programCache = options.programCache ?? new ThreeProgramCache();
    this.camera = options.camera;
    this.previewBloomThreshold = Math.max(
      0,
      options.previewBloomThreshold ?? 1,
    );
    this.previewBloomEnabled = options.previewBloomEnabled === true;
    this.previewExposureStops = clamp(options.previewExposureStops ?? 0, -2, 2);
    const parent = options.parent ?? options.scene;
    if (parent) this.mount(parent);
  }

  mount(container: Object3D | Scene): void {
    if (this.root.parent !== container) container.add(this.root);
  }

  unmount(): void {
    this.root.removeFromParent();
  }

  createEffect(
    effect: unknown,
    options: VfxEffectOptions = {},
  ): ThreeVfxEffectInstance {
    if (this.destroyed) throw new Error("ThreeVfxRenderer is destroyed.");
    const instance = new ThreeVfxEffectInstance({
      effect,
      renderAdapter: this.options.renderAdapter,
      softParticles: this.options.softParticles,
      camera: this.camera,
      textureProvider: this.options.textureProvider,
      meshProvider: this.options.meshProvider,
      materialProvider: this.options.materialProvider,
      materialGraphProvider: this.options.materialGraphProvider,
      shaderIncludeProvider: this.options.shaderIncludeProvider,
      globalUniforms: this.options.globalUniforms,
      onShaderDiagnostics: this.options.onShaderDiagnostics,
      programCache: this.programCache,
      layers: this.options.layers,
      prepareMaterial: this.options.prepareMaterial,
      position: options.position,
      rotation: options.rotation,
      scale: options.scale,
      seed: options.seed,
      timeSeconds: options.timeSeconds,
      autoStart: options.autoStart,
      runtimeParameters: options.runtimeParameters,
      previewBloomEnabled: this.previewBloomEnabled,
      previewBloomThreshold: this.previewBloomThreshold,
      previewExposureStops: this.previewExposureStops,
      captureDebugTransforms: this.options.captureDebugTransforms,
    });
    this.instances.add(instance);
    this.root.add(instance.root);
    this.refreshStats();
    return instance;
  }

  removeEffect(instance: ThreeVfxEffectInstance, destroy = true): void {
    if (!this.instances.delete(instance)) return;
    this.root.remove(instance.root);
    if (destroy) instance.destroy();
    this.refreshStats();
  }

  update(deltaSeconds: number): void {
    for (const instance of this.instances) instance.update(deltaSeconds);
    this.refreshStats();
  }

  getSupport(effect: ParticleEffectDefinition): VfxBackendSupportReport {
    return collectThreeBackendSupport(effect);
  }

  setCamera(camera: Camera): void {
    this.camera = camera;
    for (const instance of this.instances) instance.setCamera(camera);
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
    for (const instance of this.instances) {
      instance.setPreviewBloomOptions({
        enabled: this.previewBloomEnabled,
        threshold: this.previewBloomThreshold,
        exposureStops: this.previewExposureStops,
      });
    }
    this.refreshStats();
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    for (const instance of [...this.instances])
      this.removeEffect(instance, true);
    // A cache that the host brought may serve other renderers.
    if (!this.options.programCache) this.programCache.dispose();
    this.unmount();
  }

  private refreshStats(): void {
    const { stats, missing } = this;
    stats.activeParticles = 0;
    stats.visibleParticles = 0;
    stats.capacity = 0;
    stats.emittedLastFrame = 0;
    stats.bloomSourceParticles = 0;
    stats.drawCalls = 0;
    stats.instancedDrawCalls = 0;
    stats.legacyParticleDrawCalls = 0;
    missing.meshes.begin();
    missing.materials.begin();
    missing.features.begin();
    for (const instance of this.instances) {
      stats.activeParticles += instance.stats.activeParticles;
      stats.visibleParticles += instance.stats.visibleParticles;
      stats.capacity += instance.stats.capacity;
      stats.emittedLastFrame += instance.stats.emittedLastFrame;
      stats.bloomSourceParticles += instance.stats.bloomSourceParticles;
      stats.drawCalls += instance.stats.drawCalls;
      stats.instancedDrawCalls += instance.stats.instancedDrawCalls;
      stats.legacyParticleDrawCalls += instance.stats.legacyParticleDrawCalls;
      missing.meshes.addAll(instance.stats.missingMeshRefs);
      missing.materials.addAll(instance.stats.missingMaterialRefs);
      missing.features.addAll(instance.stats.unsupportedFeatures);
    }
    stats.missingMeshRefs = missing.meshes.end();
    stats.missingMaterialRefs = missing.materials.end();
    stats.unsupportedFeatures = missing.features.end();
    stats.effectCount = this.instances.size;
  }
}
