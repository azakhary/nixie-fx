import { applyThreeSoftParticleMaterial } from "./softParticles";
import {
  Euler,
  Matrix4,
  Mesh,
  Quaternion,
  ShaderMaterial,
  Vector3,
  Vector4,
  type BufferGeometry,
  type Material,
} from "three";
import type { Vec3 } from "../../engine/math";
import {
  resolveParticleDepthWrite,
  type ParticleEmitterDefinition,
} from "../../engine/particles";
import {
  materialBlendOverridesEmitter,
  resolveEffectiveParticleBlend,
} from "../schema/materials";
import { geometryDebugBounds, isMeshAssetEmitter } from "./emitterView";
import type { ThreeVfxInstancedView } from "./renderAdapter";
import {
  isThreeParticleMaterial,
  threeBlendingForEffectiveBlend,
} from "./materialAdapter";
import { applyThreeTextureFrame } from "./textureFrames";
import { cloneShaderMaterialSharingTextures } from "./textureViews";

import {
  applyThreeShaderSample,
  materialSamplesTextureAlpha,
  passState,
  writeEmitterDynamicParams,
} from "./particleMaterialSample";
import type { ThreeVfxParticleDebugTransform } from "./types";
import type {
  ParticleSample,
  ThreeEmitterView,
  ThreeParticleFrameContext,
} from "./rendererState";
import {
  DEFAULT_NORMAL,
  DEFAULT_UP,
  exactRenderOrder,
  normalizeOr,
  perpendicularUnitVector,
  renderOrderForParticleSortMode,
} from "./rendererUtils";
export class ThreeParticlePresentation {
  private readonly scratchWorld = new Vector3();
  private readonly scratchAlignmentAxis = new Vector3();
  private readonly scratchRight = new Vector3();
  private readonly scratchForward = new Vector3();
  private readonly scratchQuaternion = new Quaternion();
  private readonly scratchRollQuaternion = new Quaternion();
  private readonly scratchEuler = new Euler();
  private readonly scratchMatrix = new Matrix4();
  private readonly scratchBasisMatrix = new Matrix4();
  private readonly scratchPivotMatrix = new Matrix4();
  private readonly scratchScale = new Vector3();
  private readonly straightColor = { r: 1, g: 1, b: 1, a: 1 };
  private readonly dynamicParams = new Vector4();
  /** Turns the view of the camera into the space of a slot. */
  private readonly slotTurn = new Quaternion();
  private inSlot = false;
  constructor(private readonly context: ThreeParticleFrameContext) {}

  /** Before the particles of an emitter are placed. */
  beginEmitter(view: ThreeEmitterView): void {
    this.inSlot = view.anchor?.slot !== undefined;
    if (!this.inSlot) return;
    view.anchor!.updateWorldMatrix(true, false);
    view.anchor!.matrixWorld.decompose(
      this.scratchWorld,
      this.slotTurn,
      this.scratchScale,
    );
    this.slotTurn.invert();
  }
  private applySampleOrientation(
    sample: ParticleSample,
    emitter: ParticleEmitterDefinition,
  ): void {
    if (
      emitter.render.alignAxis === "screen" &&
      emitter.render.facing === "cameraPlane"
    ) {
      this.scratchQuaternion.copy(this.context.camera.quaternion);
      this.context.camera.getWorldDirection(this.scratchForward);
      this.scratchForward.multiplyScalar(-1);
      sample.normal.copy(normalizeOr(this.scratchForward, DEFAULT_NORMAL));
      if (this.inSlot) this.scratchQuaternion.premultiply(this.slotTurn);
      return;
    }

    const up = normalizeOr(
      this.scratchAlignmentAxis.copy(sample.alignmentAxis),
      DEFAULT_UP,
    );
    if (emitter.render.facing === "off") {
      this.scratchQuaternion.setFromUnitVectors(DEFAULT_NORMAL, up);
      sample.normal.copy(up);
      return;
    }

    if (emitter.render.facing === "cameraPosition") {
      this.scratchForward.set(
        this.context.camera.position.x - sample.position[0],
        this.context.camera.position.y - sample.position[1],
        this.context.camera.position.z - sample.position[2],
      );
    } else {
      this.context.camera.getWorldDirection(this.scratchForward);
      this.scratchForward.multiplyScalar(-1);
    }
    const forward = normalizeOr(this.scratchForward, DEFAULT_NORMAL);
    const right = this.scratchRight.crossVectors(up, forward);
    if (right.lengthSq() <= 0.000001) {
      perpendicularUnitVector(up, right);
      forward.crossVectors(right, up);
    } else {
      right.normalize();
      forward.crossVectors(right, up);
    }
    normalizeOr(forward, DEFAULT_NORMAL);
    this.scratchBasisMatrix.makeBasis(right, up, forward);
    this.scratchQuaternion.setFromRotationMatrix(this.scratchBasisMatrix);
    sample.normal.copy(forward);
  }

  applySampleToMesh(
    mesh: Mesh,
    sample: ParticleSample,
    view: ThreeEmitterView,
    emitter: ParticleEmitterDefinition,
    emitterIndex: number,
    particleIndex: number,
    timeSeconds: number,
  ): void {
    this.applySampleToMaterial(mesh, sample, view, emitter, timeSeconds);
    this.scratchWorld.set(
      sample.position[0],
      sample.position[1],
      sample.position[2],
    );
    mesh.renderOrder = exactRenderOrder(
      emitter,
      renderOrderForParticleSortMode(
        this.context.renderOrder +
          (this.context.emitterLayerRanks[emitterIndex] ?? emitterIndex),
        emitter.render.sortMode,
        this.scratchWorld.distanceToSquared(this.context.camera.position),
        sample.start,
      ),
    );
    const matrix = this.writeSampleMatrix(
      sample,
      view,
      emitter,
      emitterIndex,
      particleIndex,
    );

    mesh.matrixAutoUpdate = false;
    mesh.matrix.copy(matrix);
    mesh.matrixWorldNeedsUpdate = true;
    mesh.visible = true;
  }

  /** Colour, age and pass state. Materials of the host stay as they are. */
  applySampleToMaterial(
    mesh: Mesh,
    sample: ParticleSample,
    view: ThreeEmitterView,
    emitter: ParticleEmitterDefinition,
    timeSeconds: number,
  ): void {
    if (view.hostMaterial) return;
    const material = Array.isArray(mesh.material)
      ? mesh.material[0]
      : mesh.material;
    if (!material) return;
    if (view.code) {
      this.straightColor.r = sample.shaderColor[0];
      this.straightColor.g = sample.shaderColor[1];
      this.straightColor.b = sample.shaderColor[2];
      this.straightColor.a = sample.alpha;
      writeEmitterDynamicParams(emitter, sample, this.dynamicParams);
      view.code.applySample(
        material,
        this.straightColor,
        sample.normalizedAge,
        this.dynamicParams,
      );
      return;
    }
    if (!isThreeParticleMaterial(material)) return;
    if (material instanceof ShaderMaterial) {
      applyThreeShaderSample(
        material,
        emitter,
        view.textureFrames,
        sample,
        sample.textureFrameIndex,
        view.materialFixed,
        view.materialBlend,
        view.materialOpacityIsConstantOne,
        timeSeconds,
      );
    } else {
      applyThreeTextureFrame(
        material,
        view.textureFrames,
        sample.textureFrameIndex,
        view.materialFixed,
        timeSeconds,
      );
      const effectiveBlend = resolveEffectiveParticleBlend(
        emitter.render.blend,
        view.materialBlend,
      );
      const passes = passState(material);
      material.depthTest = emitter.render.depthTest;
      material.color.copy(sample.color);
      if (materialBlendOverridesEmitter(effectiveBlend)) {
        // Material-authoritative opaque/cutout pass: depth-written and never
        // routed to the transparent pass, regardless of sample.alpha (I12-G).
        material.depthWrite = true;
        material.blending = threeBlendingForEffectiveBlend(effectiveBlend);
        material.opacity = effectiveBlend === "opaque" ? 1 : sample.alpha;
        material.transparent = false;
      } else {
        material.depthWrite = resolveParticleDepthWrite(
          {
            ...emitter.render,
            blend:
              effectiveBlend === "additive"
                ? "additive"
                : effectiveBlend === "premultiplied"
                  ? "premultiplied"
                  : "alpha",
          },
          sample.alpha,
        );
        material.blending = threeBlendingForEffectiveBlend(effectiveBlend);
        material.premultipliedAlpha = effectiveBlend === "premultiplied";
        material.opacity = sample.alpha;
        // A sampled texture alpha is live per-pixel opacity: flipping to the
        // opaque pass at sample.alpha 1 would disable blending and draw the
        // sprite's full quad. Untextured (or constant-opacity) particles keep
        // the sample.alpha gate, so opaque mesh assets stay opaque (I12-A).
        material.transparent =
          sample.alpha < 1 ||
          effectiveBlend === "additive" ||
          effectiveBlend === "premultiplied" ||
          materialSamplesTextureAlpha(material, emitter);
      }
      if ("emissive" in material) {
        // Only lit (MeshStandard) materials carry emissive: the HDR part of
        // the particle color glows on top of the scene lighting.
        material.emissive.copy(sample.color);
        material.emissiveIntensity = Math.max(0, sample.emissiveStrength - 1);
      }
      if (passState(material) !== passes) material.needsUpdate = true;
    }

    if (view.softParticleBinding) {
      material.transparent = true;
      material.depthWrite = false;
    }
  }

  /** Returns the particle's squared world distance to the camera. */
  applySampleToInstanced(
    instanced: ThreeVfxInstancedView,
    sample: ParticleSample,
    view: ThreeEmitterView,
    emitter: ParticleEmitterDefinition,
    emitterIndex: number,
    particleIndex: number,
    visibleIndex: number,
  ): number {
    const matrix = this.writeSampleMatrix(
      sample,
      view,
      emitter,
      emitterIndex,
      particleIndex,
    );
    const dx = sample.position[0] - this.context.camera.position.x;
    const dy = sample.position[1] - this.context.camera.position.y;
    const dz = sample.position[2] - this.context.camera.position.z;
    const distanceSquared = dx * dx + dy * dy + dz * dz;
    instanced.write(
      visibleIndex,
      matrix,
      sample.color,
      sample.alpha,
      distanceSquared,
      sample,
      emitter,
    );
    return distanceSquared;
  }

  private writeSampleMatrix(
    sample: ParticleSample,
    view: ThreeEmitterView,
    emitter: ParticleEmitterDefinition,
    emitterIndex: number,
    particleIndex: number,
  ): Matrix4 {
    this.applySampleOrientation(sample, emitter);
    this.scratchEuler.set(
      sample.rotation[0],
      sample.rotation[1],
      sample.rotation[2],
    );
    this.scratchRollQuaternion.setFromEuler(this.scratchEuler);
    this.scratchQuaternion.multiply(this.scratchRollQuaternion);
    this.scratchScale.set(
      sample.width,
      sample.height,
      emitter.mode === "mesh" && emitter.mesh.renderMode === "meshAsset"
        ? sample.depthScale
        : 1,
    );
    this.scratchWorld.set(
      sample.position[0] - this.context.position[0],
      sample.position[1] - this.context.position[1],
      sample.position[2] - this.context.position[2],
    );
    this.scratchMatrix.compose(
      this.scratchWorld,
      this.scratchQuaternion,
      this.scratchScale,
    );

    const pivotX =
      emitter.mode === "mesh"
        ? emitter.mesh.pivot[0] * view.pivotBoundsSize[0]
        : emitter.billboard.pivot[0] * view.pivotBoundsSize[0];
    const pivotY =
      emitter.mode === "mesh"
        ? emitter.mesh.pivot[1] * view.pivotBoundsSize[1]
        : emitter.billboard.pivot[1] * view.pivotBoundsSize[1];
    const pivotZ =
      emitter.mode === "mesh"
        ? emitter.mesh.pivot[2] * view.pivotBoundsSize[2]
        : 0; // billboard is a unit quad; pivotBoundsSize[2]=0 → Z inert (Vec2)
    if (pivotX !== 0 || pivotY !== 0 || pivotZ !== 0) {
      this.scratchPivotMatrix.makeTranslation(-pivotX, -pivotY, -pivotZ);
      this.scratchMatrix.multiply(this.scratchPivotMatrix);
    }

    if (this.context.captureDebugTransforms) {
      this.context.debugTransforms.push({
        emitterId: emitter.id,
        emitterIndex,
        particleIndex,
        mode:
          emitter.mode === "billboard"
            ? "billboard"
            : emitter.mesh.renderMode === "meshAsset"
              ? "meshAsset"
              : "pixiShard",
        position: [...sample.position] as Vec3,
        normal: [sample.normal.x, sample.normal.y, sample.normal.z],
        width: sample.width,
        height: sample.height,
        depth: sample.depth,
        localBounds: view.debugBounds,
        matrix: this.scratchMatrix.toArray(),
      });
    }
    return this.scratchMatrix;
  }

  /** Where an object stands, seen from the effect like all particles. */
  objectDebugTransform(
    mesh: Mesh,
    view: ThreeEmitterView,
    emitter: ParticleEmitterDefinition,
    emitterIndex: number,
  ): ThreeVfxParticleDebugTransform {
    const out = (view.debugTransform ??= createObjectDebugTransform(
      mesh.geometry,
      emitter,
    ));
    out.emitterIndex = emitterIndex;
    if (!view.anchor) return out;
    const { root } = this.context;
    view.anchor.updateWorldMatrix(true, false);
    root.updateWorldMatrix(true, false);
    this.scratchMatrix
      .copy(root.matrixWorld)
      .invert()
      .multiply(view.anchor.matrixWorld)
      .toArray(out.matrix);
    for (let axis = 0; axis < 3; axis++) {
      out.position[axis] =
        out.matrix[12 + axis]! + this.context.position[axis]!;
      out.normal[axis] = out.matrix[8 + axis]!;
    }
    out.width = Math.hypot(out.matrix[0]!, out.matrix[1]!, out.matrix[2]!);
    out.height = Math.hypot(out.matrix[4]!, out.matrix[5]!, out.matrix[6]!);
    out.depth = out.position[2];
    return out;
  }

  acquireMesh(
    view: ThreeEmitterView,
    emitter: ParticleEmitterDefinition,
    index: number,
  ): Mesh {
    let mesh = view.meshes[index];
    if (mesh) return mesh;
    const material = this.acquireMaterial(view, emitter);
    mesh = new Mesh(view.geometry, material);
    view.softParticleBinding?.depth.track(mesh);
    mesh.frustumCulled = false;
    mesh.castShadow = emitter.render.castShadow === true;
    mesh.receiveShadow = emitter.render.receiveShadow === true;
    if (mesh.castShadow && view.code) {
      // A shader that moves its vertices moves them in the shadow too, with the
      // `nfxParticle*` uniforms of this mesh and not those of the base material.
      const depth = view.code.createDepthMaterial?.(material);
      const distance = view.code.createDistanceMaterial?.(material);
      if (depth) mesh.customDepthMaterial = depth;
      if (distance) mesh.customDistanceMaterial = distance;
    }
    view.meshes[index] = mesh;
    view.parent.add(mesh);
    return mesh;
  }

  private acquireMaterial(
    view: ThreeEmitterView,
    emitter: ParticleEmitterDefinition,
  ): Material {
    if (view.hostMaterial) return view.material;
    // Share textures with the view material: a plain ShaderMaterial.clone()
    // deep-clones them and every new particle re-uploaded its textures.
    const material = emitter.object
      ? view.material
      : view.code
        ? view.code.clone(view.material)
        : view.material instanceof ShaderMaterial
          ? cloneShaderMaterialSharingTextures(view.material)
          : view.material.clone();
    if (view.softParticleBinding)
      applyThreeSoftParticleMaterial(
        material,
        view.softParticleBinding.depth,
        view.softParticleBinding.settings,
      );
    view.prepareMaterial(material);
    return material;
  }
}

function createObjectDebugTransform(
  geometry: BufferGeometry,
  emitter: ParticleEmitterDefinition,
): ThreeVfxParticleDebugTransform {
  return {
    emitterId: emitter.id,
    emitterIndex: 0,
    particleIndex: 0,
    mode:
      emitter.mode === "billboard"
        ? "billboard"
        : isMeshAssetEmitter(emitter)
          ? "meshAsset"
          : "pixiShard",
    position: [0, 0, 0],
    normal: [0, 0, 1],
    width: 1,
    height: 1,
    depth: 0,
    localBounds: geometryDebugBounds(geometry),
    matrix: new Matrix4().toArray(),
  };
}
