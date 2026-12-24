import { ShaderMaterial, type BufferGeometry } from "three";
import {
  resolveParticleDepthWrite,
  type ParticleEmitterDefinition,
  type ParticleEmitterRuntimeState,
} from "../../engine/particles";
import {
  materialBlendOverridesEmitter,
  resolveEffectiveParticleBlend,
} from "../schema/materials";
import { threeBlendingForEffectiveBlend } from "./materialAdapter";
import { clearThreeTrailView, drawThreeTrailView } from "./trailGeometry";
import {
  beginThreeUnityTrails,
  drawThreeUnityTrailView,
  updateThreeUnityTrail,
} from "./unityTrailGeometry";

import {
  borrowObjectMesh,
  emitterAssetGeometry,
  hideViewMeshes,
  isMeshAssetEmitter,
} from "./emitterView";
import { ThreeParticlePresentation } from "./particlePresentation";
import { ThreeParticleSampler } from "./particleSampler";
import {
  applyThreeLocalSpaceTrailShift,
  updateThreeTrailHistory,
} from "./particleTrailHistory";
import type {
  ThreeEmitterDrawResult,
  ThreeEmitterView,
  ThreeParticleFrameContext,
} from "./rendererState";
import {
  emptyEmitterDrawResult,
  exactRenderOrder,
  renderOrderForParticleSortMode,
  updateInstancedParticleOrder,
} from "./rendererUtils";
export class ThreeEmitterDrawer {
  private readonly sampler: ThreeParticleSampler;
  private readonly presentation: ThreeParticlePresentation;
  private readonly objectResult = emptyEmitterDrawResult();
  constructor(private readonly context: ThreeParticleFrameContext) {
    this.sampler = new ThreeParticleSampler(context);
    this.presentation = new ThreeParticlePresentation(context);
  }
  drawEmitter(
    view: ThreeEmitterView,
    emitter: ParticleEmitterDefinition,
    state: ParticleEmitterRuntimeState,
    emitterIndex: number,
    timeSeconds: number,
  ): ThreeEmitterDrawResult {
    if (emitter.object)
      return this.drawObject(view, emitter, state, emitterIndex, timeSeconds);
    if (
      emitter.mode === "mesh" &&
      emitter.mesh.renderMode === "meshAsset" &&
      !this.context.renderGeometryOverrides.has(emitter.id) &&
      (!emitter.mesh.asset ||
        !this.context.options.meshProvider?.getMeshGeometry(emitter.mesh.asset))
    ) {
      hideViewMeshes(view, 0);
      view.instanced?.commit(0);
      clearThreeTrailView(view);
      view.trailMesh.removeFromParent();
      return emptyEmitterDrawResult();
    }
    const effectiveBlend = resolveEffectiveParticleBlend(
      emitter.render.blend,
      view.materialBlend,
    );
    const materialOwnsBlend = materialBlendOverridesEmitter(effectiveBlend);
    // Shader code and materials of the host own their state.
    const ownsState = view.hostMaterial || view.code !== null;
    const depthWrite = materialOwnsBlend
      ? true
      : resolveParticleDepthWrite({
          ...emitter.render,
          blend:
            effectiveBlend === "additive"
              ? "additive"
              : effectiveBlend === "premultiplied"
                ? "premultiplied"
                : "alpha",
        });
    const blending = threeBlendingForEffectiveBlend(effectiveBlend);
    const premultiplied = effectiveBlend === "premultiplied";
    if (!ownsState) {
      view.material.depthTest = emitter.render.depthTest;
      view.material.depthWrite = depthWrite;
      view.material.blending = blending;
      view.material.premultipliedAlpha = premultiplied;
      if (materialOwnsBlend) view.material.transparent = false;
    }
    view.instanced?.setRenderState(emitter);
    if (!view.trailResolution) {
      view.trailMaterial.depthTest = emitter.render.depthTest;
      view.trailMaterial.depthWrite = depthWrite;
      view.trailMaterial.blending = blending;
      view.trailMaterial.premultipliedAlpha = premultiplied;
      if (materialOwnsBlend) view.trailMaterial.transparent = false;
    }
    this.presentation.beginEmitter(view);
    view.instanced?.updateTime?.(timeSeconds);
    applyThreeLocalSpaceTrailShift(view, emitter, this.context.position);
    const unityTrails =
      emitter.modules.trails && emitter.advanced.trails.model === "unity";
    // Switching trail models mid-playback drops the other model's history.
    if (unityTrails) {
      if (view.trailHistories.size > 0) clearThreeTrailView(view);
      beginThreeUnityTrails(view, state.generation);
    } else if (view.unityTrails?.trails.size) view.unityTrails.clear();

    let visibleCount = 0;
    let bloomSourceCount = 0;
    let instancedDistanceSquaredSum = 0;
    let instancedStartSum = 0;
    if (view.instanced) {
      updateInstancedParticleOrder(
        state,
        emitter.render.sortMode,
        view.particleOrder,
      );
    }
    for (let drawIndex = 0; drawIndex < state.activeCount; drawIndex++) {
      const particleIndex = view.instanced
        ? (view.particleOrder[drawIndex] ?? drawIndex)
        : drawIndex;
      const sample = this.sampler.sampleParticle(
        emitter,
        state,
        particleIndex,
        timeSeconds,
        view.materialFixed,
        view.materialParticleColorUsage,
      );
      if (sample)
        this.context.lightCandidates.addParticle(
          emitter,
          state,
          particleIndex,
          sample,
          this.context.position,
          view.parent,
        );
      if (!sample?.visible) continue;
      // A carrier can be invisible while feeding an independently shaded trail.
      // Record history before culling its surface, not before simulation.
      if (unityTrails)
        updateThreeUnityTrail(view, emitter, sample, timeSeconds);
      else updateThreeTrailHistory(view, emitter, sample, timeSeconds);
      // Render Mode None: simulated (trails, lights, events) but not drawn.
      if (!emitter.render.drawParticles) continue;
      // Custom shader outputs may ignore or invert particle alpha. Only cull
      // provably transparent fixed-function surfaces; opaque materials own alpha.
      const surfaceVisible =
        sample.alpha > 0 ||
        ownsState ||
        view.material instanceof ShaderMaterial ||
        !!this.context.options.renderAdapter ||
        materialOwnsBlend;
      if (!surfaceVisible) continue;
      if (view.instanced) {
        const distanceSquared = this.presentation.applySampleToInstanced(
          view.instanced,
          sample,
          view,
          emitter,
          emitterIndex,
          particleIndex,
          visibleCount,
        );
        instancedDistanceSquaredSum += distanceSquared;
        instancedStartSum += sample.start;
      } else {
        const mesh = this.presentation.acquireMesh(view, emitter, visibleCount);
        this.presentation.applySampleToMesh(
          mesh,
          sample,
          view,
          emitter,
          emitterIndex,
          particleIndex,
          timeSeconds,
        );
      }
      visibleCount++;
      if (sample.emissiveStrength > this.context.previewBloomThreshold) {
        bloomSourceCount++;
      }
    }
    hideViewMeshes(view, visibleCount);
    if (view.instanced && visibleCount > 1) {
      // Distance sort modes re-order the written instances against the camera
      // so blending inside the single instanced draw resolves correctly (F13).
      if (emitter.render.sortMode === "distanceFarFirst") {
        view.instanced.sortByCameraDistance(visibleCount, true);
      } else if (emitter.render.sortMode === "distanceNearFirst") {
        view.instanced.sortByCameraDistance(visibleCount, false);
      }
    }
    view.instanced?.commit(visibleCount);
    // The instanced mesh is one object, so the legacy per-mesh render-order
    // banding applies at emitter granularity via representative (mean)
    // distance/age. Intra-emitter ordering is the instance write order above.
    view.instanced?.setRenderOrder(
      exactRenderOrder(
        emitter,
        renderOrderForParticleSortMode(
          this.context.renderOrder +
            (this.context.emitterLayerRanks[emitterIndex] ?? emitterIndex),
          emitter.render.sortMode,
          visibleCount > 0 ? instancedDistanceSquaredSum / visibleCount : 0,
          visibleCount > 0 ? instancedStartSum / visibleCount : 0,
        ),
      ),
    );
    let trailDrawCalls = 0;
    if (emitter.modules.trails) {
      if (!view.trailMesh.parent) view.parent.add(view.trailMesh);
      view.trailMesh.renderOrder = exactRenderOrder(
        emitter,
        this.context.renderOrder +
          (this.context.emitterLayerRanks[emitterIndex] ?? emitterIndex),
      );
      (unityTrails ? drawThreeUnityTrailView : drawThreeTrailView)(
        view,
        emitter,
        this.context.camera,
        timeSeconds,
        this.context.position,
      );
      trailDrawCalls = view.trailMesh.visible ? 1 : 0;
    } else {
      clearThreeTrailView(view);
      view.trailMesh.removeFromParent();
    }
    return {
      visibleParticles: visibleCount,
      bloomSourceParticles: bloomSourceCount,
      drawCalls:
        (visibleCount > 0 ? (view.instanced ? 1 : visibleCount) : 0) +
        trailDrawCalls,
      instancedDrawCalls: visibleCount > 0 && view.instanced ? 1 : 0,
      legacyParticleDrawCalls: view.instanced ? 0 : visibleCount,
    };
  }

  /**
   * Makes the mesh of an object emitter before the object is due, so that a
   * host can compile it behind its loading screen.
   */
  prepareObject(
    view: ThreeEmitterView,
    emitter: ParticleEmitterDefinition,
  ): void {
    const mesh = this.presentation.acquireMesh(view, emitter, 0);
    mesh.matrixAutoUpdate = false;
    mesh.visible = false;
    this.bindObjectMesh(view, emitter);
  }

  /**
   * Takes over the mesh or geometry that is current. False while there is
   * nothing to draw.
   */
  bindObjectMesh(
    view: ThreeEmitterView,
    emitter: ParticleEmitterDefinition,
  ): boolean {
    const hostMesh = this.context.renderMeshOverrides.get(emitter.id) ?? null;
    borrowObjectMesh(view, hostMesh);
    if (hostMesh) return true;
    const mesh = view.meshes[0]!;
    let geometry: BufferGeometry | null = view.geometry;
    if (view.ribbon && emitter.ribbon) geometry = view.ribbon.geometry;
    else if (!view.ownedGeometry && isMeshAssetEmitter(emitter))
      geometry =
        this.context.renderGeometryOverrides.get(emitter.id)?.geometry ??
        emitterAssetGeometry(emitter, this.context.options);
    if (!geometry) return false;
    if (mesh.geometry !== geometry) {
      mesh.geometry = geometry;
      view.debugTransform = undefined;
    }
    return true;
  }

  private drawObject(
    view: ThreeEmitterView,
    emitter: ParticleEmitterDefinition,
    state: ParticleEmitterRuntimeState,
    emitterIndex: number,
    timeSeconds: number,
  ): ThreeEmitterDrawResult {
    const { context, objectResult: result } = this;
    const shown =
      state.activeCount > 0 &&
      this.bindObjectMesh(view, emitter) &&
      emitter.render.drawParticles;
    const mesh = view.meshes[0]!;
    mesh.visible = shown;
    result.visibleParticles = 0;
    result.bloomSourceParticles = 0;
    result.drawCalls = 0;
    result.legacyParticleDrawCalls = 0;
    if (state.activeCount === 0) return result;
    const sample = this.sampler.sampleObject(
      emitter,
      state,
      view.materialFixed,
      view.materialParticleColorUsage,
    );
    context.lightCandidates.addParticle(
      emitter,
      state,
      0,
      sample,
      context.position,
      view.parent,
    );
    if (!shown) return result;
    if (view.ribbon && emitter.ribbon && !view.borrowed)
      view.ribbon.update(emitter.ribbon, context.camera, view.parent);
    this.presentation.applySampleToMaterial(
      mesh,
      sample,
      view,
      emitter,
      timeSeconds,
    );
    mesh.renderOrder = exactRenderOrder(
      emitter,
      context.renderOrder +
        (context.emitterLayerRanks[emitterIndex] ?? emitterIndex),
    );
    if (context.captureDebugTransforms)
      context.debugTransforms.push(
        this.presentation.objectDebugTransform(
          mesh,
          view,
          emitter,
          emitterIndex,
        ),
      );
    result.visibleParticles = 1;
    result.drawCalls = 1;
    result.legacyParticleDrawCalls = 1;
    if (sample.emissiveStrength > context.previewBloomThreshold)
      result.bloomSourceParticles = 1;
    return result;
  }
}
