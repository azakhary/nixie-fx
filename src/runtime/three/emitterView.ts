import { applyThreeSoftParticleMaterial } from "./softParticles";
import {
  materialBlendOverridesEmitter,
  resolveEffectiveParticleBlend,
} from "../schema/materials";
import {
  AdditiveBlending,
  BufferGeometry,
  DoubleSide,
  Mesh,
  MeshBasicMaterial,
  NormalBlending,
  PlaneGeometry,
  ShaderMaterial,
  Texture,
  type Material,
} from "three";
import type { Vec3 } from "../../engine/math";
import {
  DEFAULT_EFFECT_LAYER,
  resolveParticleDepthWrite,
  type ParticleEffectDefinition,
  type ParticleEmitterDefinition,
} from "../../engine/particles";
import { reverseGeometryWinding } from "./geometryWinding";
import {
  ThreeInstancedBillboardView,
  canUseInstancedBillboard,
} from "./instancedBillboard";
import { createThreeInstancedShaderView } from "./instancedShader";
import {
  createThreeEmitterMaterial,
  createThreeTrailMaterial,
  emitterProceduralBillboardKey,
  emitterTexturePath,
  isThreeParticleMaterial,
} from "./materialAdapter";
import { createThreeTextureFrameSet } from "./textureFrames";
import { codeMaterialKey } from "./codeMaterial";
import { ThreeEffectAnchor } from "./effectSlots";
import { ThreeRibbonGeometry } from "./ribbonGeometry";
import type { ThreeVfxEffectInstanceOptions } from "./types";

import type {
  ThreeEmitterView,
  ThreeViewBuildContext,
  ThreeViewSources,
} from "./rendererState";
const BASE_QUAD_GEOMETRY = new PlaneGeometry(1, 1);
export function createEmitterView(
  emitter: ParticleEmitterDefinition,
  options: ThreeVfxEffectInstanceOptions,
  context: ThreeViewBuildContext,
): ThreeEmitterView {
  const cleanup: Array<() => void> = [];
  try {
    const meshAssetRender =
      emitter.mode === "mesh" && emitter.mesh.renderMode === "meshAsset";
    const meshAsset = meshAssetRender ? emitter.mesh.asset : null;
    // A host-injected render geometry overrides the authored asset — and also
    // works with no authored asset at all (host-only geometry).
    const meshGeometry = meshAssetRender
      ? (context.renderGeometryOverride?.geometry ??
        (meshAsset ? options.meshProvider?.getMeshGeometry(meshAsset) : null))
      : null;
    const geometry = meshGeometry ?? BASE_QUAD_GEOMETRY;
    const ownedGeometry =
      meshAssetRender &&
      (emitter.mesh.flipWinding || emitter.mesh.recomputeNormals)
        ? geometry.clone()
        : null;
    if (ownedGeometry) cleanup.push(() => ownedGeometry.dispose());
    const viewGeometry = ownedGeometry ?? geometry;
    if (ownedGeometry && emitter.mesh.flipWinding) {
      reverseGeometryWinding(ownedGeometry);
    }
    if (ownedGeometry && emitter.mesh.recomputeNormals) {
      ownedGeometry.computeVertexNormals();
    }
    // An object keeps the origin of its mesh, and a buffer that the host
    // rewrites has no bounds worth reading.
    const pivotBoundsSize: Vec3 = emitter.object
      ? [0, 0, 0]
      : geometryBoundsSize(viewGeometry);
    const debugBounds = emitter.object
      ? { min: [0, 0, 0] as Vec3, max: [0, 0, 0] as Vec3 }
      : geometryDebugBounds(viewGeometry);
    const layer = emitter.render.layer ?? DEFAULT_EFFECT_LAYER;
    const layerObject = options.layers?.[layer];
    const slot = emitter.render.slot
      ? context.slots.get(emitter.render.slot)
      : undefined;
    const anchor =
      layerObject || slot ? new ThreeEffectAnchor(context.root, slot) : null;
    if (anchor) {
      (layerObject ?? context.root).add(anchor);
      options.softParticles?.exclude(anchor);
      cleanup.push(() => releaseAnchor(anchor, options));
    }
    const parent = anchor ?? context.root;
    // A host material (ThreeVfxMaterialProvider.getParticleMaterial) replaces
    // the whole built-in surface pipeline for this emitter: no texture frames,
    // no material graph, no instanced fast path — the host owns the look.
    const providedMaterial =
      options.materialProvider?.getParticleMaterial?.(
        context.effect,
        emitter.id,
      ) ?? null;
    if (options.renderAdapter && providedMaterial instanceof ShaderMaterial) {
      throw new Error(
        `Emitter "${emitter.id}": host ShaderMaterial uses GLSL. Supply a compatible node material or select legacy WebGL.`,
      );
    }
    const hostMaterial =
      providedMaterial && isThreeParticleMaterial(providedMaterial)
        ? providedMaterial
        : null;
    const material = options.renderAdapter
      ? options.renderAdapter.createMaterial(emitter, options, false)
      : createThreeEmitterMaterial(emitter, options);
    cleanup.push(() => {
      material.material.dispose();
      for (const texture of material.ownedTextures) texture.dispose();
    });
    if (hostMaterial) material.material.dispose();
    const code = hostMaterial ? null : (material.code ?? null);
    const prepareMaterial = (target: Material, shaderId?: string): void => {
      options.prepareMaterial?.(target, {
        effectId: context.effect.id,
        emitterId: emitter.id,
        layer,
        ...(shaderId ? { shaderId } : {}),
      });
    };
    const sourceMap = hostMaterial
      ? null
      : material.material instanceof ShaderMaterial
        ? textureUniformValue(material.material, "uTexture")
        : material.material.map;
    const sourceAlphaMap =
      hostMaterial || material.material instanceof ShaderMaterial
        ? null
        : material.material.alphaMap;
    const textureFrames = createThreeTextureFrameSet(
      sourceMap,
      sourceAlphaMap,
      emitter,
      hostMaterial ? null : material.fixed,
    );
    cleanup.push(() => {
      for (const texture of textureFrames.ownedTextures) texture.dispose();
    });
    const instanced = emitter.object
      ? null
      : options.renderAdapter && !hostMaterial
        ? options.renderAdapter.createInstances(viewGeometry, material, emitter)
        : !hostMaterial && canUseInstancedBillboard(emitter, sourceMap)
          ? new ThreeInstancedBillboardView(
              viewGeometry,
              sourceMap!,
              emitter.maxParticles,
              emitter,
            )
          : !hostMaterial
            ? createThreeInstancedShaderView(
                viewGeometry,
                material,
                emitter,
                textureFrames,
                options.programCache,
              )
            : null;
    const softParticleBinding =
      !hostMaterial &&
      !code &&
      options.softParticles &&
      emitter.render.softParticles.enabled &&
      !materialBlendOverridesEmitter(
        resolveEffectiveParticleBlend(
          emitter.render.blend,
          material.materialBlend,
        ),
      )
        ? {
            depth: options.softParticles,
            settings: emitter.render.softParticles,
          }
        : undefined;
    if (instanced && softParticleBinding) {
      if (!options.renderAdapter)
        applyThreeSoftParticleMaterial(
          instanced.mesh.material as import("three").Material,
          softParticleBinding.depth,
          softParticleBinding.settings,
        );
      softParticleBinding.depth.track(instanced.mesh);
    }
    if (instanced) {
      cleanup.push(() => instanced.dispose());
      instanced.mesh.castShadow = emitter.render.castShadow === true;
      instanced.mesh.receiveShadow = emitter.render.receiveShadow === true;
      const surface = instanced.mesh.material;
      for (const item of Array.isArray(surface) ? surface : [surface]) {
        prepareMaterial(item, emitter.render.material?.shaderId);
        code?.prepared?.(item);
      }
      parent.add(instanced.mesh);
    }
    const trailGeometry = new BufferGeometry();
    cleanup.push(() => trailGeometry.dispose());
    const trailResolution = options.renderAdapter
      ? options.renderAdapter.createMaterial(emitter, options, true)
      : createThreeTrailMaterial(emitter, options);
    if (trailResolution)
      cleanup.push(() => {
        trailResolution.material.dispose();
        for (const texture of trailResolution.ownedTextures) texture.dispose();
      });
    const trailMaterial =
      trailResolution?.material ??
      new MeshBasicMaterial({
        transparent: true,
        vertexColors: true,
        depthTest: emitter.render.depthTest,
        depthWrite: resolveParticleDepthWrite(emitter.render),
        blending:
          emitter.render.blend === "additive"
            ? AdditiveBlending
            : NormalBlending,
        premultipliedAlpha: emitter.render.blend === "premultiplied",
        side: DoubleSide,
      });
    const trailTextureFrames =
      trailResolution && !(trailMaterial instanceof ShaderMaterial)
        ? createThreeTextureFrameSet(
            trailMaterial.map,
            trailMaterial.alphaMap,
            {
              ...emitter,
              modules: { ...emitter.modules, textureSheetAnimation: false },
            },
            trailResolution.fixed,
          )
        : null;
    if (!trailResolution) cleanup.push(() => trailMaterial.dispose());
    if (trailTextureFrames)
      cleanup.push(() => {
        for (const texture of trailTextureFrames.ownedTextures)
          texture.dispose();
      });
    if (emitter.modules.trails && !emitter.object)
      prepareMaterial(
        trailMaterial,
        emitter.advanced.trails.material?.shaderId,
      );
    const trailMesh = new Mesh(trailGeometry, trailMaterial);
    trailMesh.frustumCulled = false;
    trailMesh.visible = false;
    return {
      key: emitterViewKey(emitter, hostMaterial ? "host" : material.key),
      staticKey: emitterStaticViewKey(emitter, options, context),
      parent,
      anchor,
      ribbon: emitter.ribbon ? new ThreeRibbonGeometry() : null,
      borrowed: null,
      code,
      prepareMaterial(target) {
        prepareMaterial(target, emitter.render.material?.shaderId);
        code?.prepared?.(target);
      },
      checked: createViewSources(),
      softParticleBinding,
      meshes: [],
      instanced,
      particleOrder: new Uint32Array(Math.max(1, emitter.maxParticles)),
      geometry: viewGeometry,
      ownedGeometry,
      pivotBoundsSize,
      debugBounds,
      trailMesh,
      trailGeometry,
      trailMaterial,
      trailResolution,
      trailTextureFrames,
      trailHistories: new Map(),
      trailEmitterPosition: [0, 0, 0],
      material: hostMaterial ?? material.material,
      ownedTextures: [
        ...material.ownedTextures,
        ...textureFrames.ownedTextures,
        ...(trailResolution?.ownedTextures ?? []),
        ...(trailTextureFrames?.ownedTextures ?? []),
      ],
      textureFrames,
      materialFixed: hostMaterial ? null : material.fixed,
      materialParticleColorUsage: hostMaterial
        ? { rgb: true, alpha: true }
        : material.particleColorUsage,
      materialOpacityIsConstantOne: hostMaterial
        ? false
        : material.opacityIsConstantOne,
      materialBlend: hostMaterial ? null : material.materialBlend,
      missingMaterialRef: hostMaterial ? null : material.missingMaterialRef,
      unsupportedFeatures: [
        ...material.unsupportedFeatures,
        ...(emitter.render.softParticles.enabled && !options.softParticles
          ? [
              "render.softParticles: supply ThreeSoftParticleDepth and call prepare before the host render to enable scene-depth fading.",
            ]
          : []),
        ...(emitter.render.softParticles.enabled && code
          ? [
              `${emitter.id}.render.softParticles: shader code fades against the scene by itself; the setting has no effect.`,
            ]
          : []),
        ...(trailResolution?.unsupportedFeatures ?? []),
      ],
      hostMaterial: hostMaterial !== null,
    };
  } catch (error) {
    for (const release of cleanup.reverse()) release();
    throw error;
  }
}

export function textureUniformValue(
  material: ShaderMaterial,
  uniformName: string,
): Texture | null {
  const value = material.uniforms[uniformName]?.value;
  return value && value instanceof Texture ? value : null;
}

export function geometryBoundsSize(geometry: BufferGeometry): Vec3 {
  if (!geometry.boundingBox) geometry.computeBoundingBox();
  const box = geometry.boundingBox;
  if (!box) return [1, 1, 0];
  return [
    Math.max(0, box.max.x - box.min.x),
    Math.max(0, box.max.y - box.min.y),
    Math.max(0, box.max.z - box.min.z),
  ];
}

export function geometryDebugBounds(geometry: BufferGeometry): {
  min: Vec3;
  max: Vec3;
} {
  if (!geometry.boundingBox) geometry.computeBoundingBox();
  const box = geometry.boundingBox;
  if (!box) return { min: [-0.5, -0.5, 0], max: [0.5, 0.5, 0] };
  return {
    min: [box.min.x, box.min.y, box.min.z],
    max: [box.max.x, box.max.y, box.max.z],
  };
}

// Definitions and provider graphs are immutable snapshots. Cache their keys so
// ensureViews does not serialize a whole graph in every animation frame.
const materialViewKeys = new WeakMap<object, string>();
export function cachedMaterialKey(value: object | null | undefined): string {
  if (!value) return "";
  let key = materialViewKeys.get(value);
  if (key === undefined) {
    key = JSON.stringify(value);
    materialViewKeys.set(value, key);
  }
  return key;
}

const materialGraphViewIds = new WeakMap<object, number>();
let nextMaterialGraphViewId = 1;
export function materialGraphViewKey(graph: object | undefined): number {
  if (!graph) return 0;
  let id = materialGraphViewIds.get(graph);
  if (id === undefined) {
    id = nextMaterialGraphViewId++;
    materialGraphViewIds.set(graph, id);
  }
  return id;
}

export function createViewSources(): ThreeViewSources {
  return {
    emitter: null,
    graph: undefined,
    graphBlend: undefined,
    graphSide: undefined,
    trailGraph: undefined,
    hostMaterial: null,
    hostGeometry: 0,
    assetGeometry: null,
    codeKey: "",
    parameters: 0,
  };
}

/**
 * Notes what a view depends on. True if anything differs from the last time,
 * so that the key, a long text, is not built in every frame.
 */
export function updateViewSources(
  sources: ThreeViewSources,
  emitter: ParticleEmitterDefinition,
  options: ThreeVfxEffectInstanceOptions,
  effect: ParticleEffectDefinition,
  hostGeometry: number,
  parameters: number,
): boolean {
  const { material } = emitter.render;
  const trailMaterial = emitter.advanced.trails.material;
  const graph = material
    ? options.materialGraphProvider?.(material.shaderId)
    : undefined;
  const trailGraph = trailMaterial
    ? options.materialGraphProvider?.(trailMaterial.shaderId)
    : undefined;
  const hostMaterial =
    options.materialProvider?.getParticleMaterial?.(effect, emitter.id) ?? null;
  const assetGeometry = emitterAssetGeometry(emitter, options);
  const codeKey = codeMaterialKey(graph, options);
  if (
    sources.emitter === emitter &&
    sources.graph === graph &&
    // An editor changes these two in place.
    sources.graphBlend === graph?.blend &&
    sources.graphSide === graph?.side &&
    sources.trailGraph === trailGraph &&
    sources.hostMaterial === hostMaterial &&
    sources.hostGeometry === hostGeometry &&
    sources.assetGeometry === assetGeometry &&
    sources.codeKey === codeKey &&
    sources.parameters === parameters
  )
    return false;
  sources.emitter = emitter;
  sources.graph = graph;
  sources.graphBlend = graph?.blend;
  sources.graphSide = graph?.side;
  sources.trailGraph = trailGraph;
  sources.hostMaterial = hostMaterial;
  sources.hostGeometry = hostGeometry;
  sources.assetGeometry = assetGeometry;
  sources.codeKey = codeKey;
  sources.parameters = parameters;
  return true;
}

export function isMeshAssetEmitter(
  emitter: ParticleEmitterDefinition,
): boolean {
  return emitter.mode === "mesh" && emitter.mesh.renderMode === "meshAsset";
}

/** The authored mesh of the emitter, null while the provider has none. */
export function emitterAssetGeometry(
  emitter: ParticleEmitterDefinition,
  options: ThreeVfxEffectInstanceOptions,
): BufferGeometry | null {
  return isMeshAssetEmitter(emitter) && emitter.mesh.asset
    ? (options.meshProvider?.getMeshGeometry(emitter.mesh.asset) ?? null)
    : null;
}

/** An object draws whatever geometry is current; others are built for one. */
function swapsGeometry(emitter: ParticleEmitterDefinition): boolean {
  return (
    emitter.object === true &&
    !emitter.mesh.flipWinding &&
    !emitter.mesh.recomputeNormals
  );
}

export function emitterStaticViewKey(
  emitter: ParticleEmitterDefinition,
  options: ThreeVfxEffectInstanceOptions,
  context: ThreeViewBuildContext,
): string {
  const materialGraph = emitter.render.material
    ? options.materialGraphProvider?.(emitter.render.material.shaderId)
    : undefined;
  const hostMaterial = options.materialProvider?.getParticleMaterial?.(
    context.effect,
    emitter.id,
  );
  return [
    emitter.mode,
    emitter.maxParticles,
    emitter.mesh.renderMode,
    emitter.mesh.asset?.path ?? "",
    // Host injections are part of the view identity: a swapped render
    // geometry bumps its generation, and a (re)provided host material keys by
    // uuid, so stale views can never survive an injection change.
    context.renderGeometryOverride && !swapsGeometry(emitter)
      ? `hostgeo:${context.renderGeometryOverride.generation}`
      : "",
    // A mesh that loads later replaces the placeholder.
    swapsGeometry(emitter)
      ? "object"
      : (emitterAssetGeometry(emitter, options)?.uuid ?? ""),
    Number(emitter.ribbon !== undefined),
    emitter.render.slot ?? "",
    emitter.render.layer ?? "",
    Number(emitter.render.castShadow === true),
    Number(emitter.render.receiveShadow === true),
    context.parameterRevision,
    codeMaterialKey(materialGraph, options),
    materialGraph?.code ? cachedMaterialKey(emitter.render.material) : "",
    hostMaterial ? `hostmat:${hostMaterial.uuid}` : "",
    Number(emitter.mesh.flipWinding),
    Number(emitter.mesh.recomputeNormals),
    emitterTexturePath(emitter) ?? emitterProceduralBillboardKey(emitter) ?? "",
    emitter.render.material?.shaderId ?? "",
    cachedMaterialKey(emitter.advanced.trails.material),
    emitter.advanced.trails.material
      ? JSON.stringify([
          emitter.advanced.trails.texture,
          emitter.advanced.trails.textureMode,
          emitter.advanced.trails.depthTest,
          emitter.advanced.trails.depthWrite,
          materialGraphViewKey(
            options.materialGraphProvider?.(
              emitter.advanced.trails.material.shaderId,
            ),
          ),
        ])
      : "",
    materialGraph?.side ?? "double",
    materialGraph?.blend ?? "normal",
    JSON.stringify(emitter.render.softParticles),
    emitter.render.shading,
    emitter.render.blend,
    Number(emitter.render.depthTest),
    Number(resolveParticleDepthWrite(emitter.render)),
  ].join("|");
}

export function emitterViewKey(
  emitter: ParticleEmitterDefinition,
  materialKey: string,
): string {
  return [
    emitter.mode,
    emitter.maxParticles,
    emitter.mesh.renderMode,
    emitter.mesh.asset?.path ?? "",
    Number(emitter.mesh.flipWinding),
    Number(emitter.mesh.recomputeNormals),
    materialKey,
    JSON.stringify(emitter.render.softParticles),
    emitter.render.shading,
    emitter.render.blend,
    Number(emitter.render.depthTest),
    Number(resolveParticleDepthWrite(emitter.render)),
  ].join("|");
}

export function hideViewMeshes(
  view: ThreeEmitterView,
  visibleCount: number,
): void {
  for (let i = visibleCount; i < view.meshes.length; i++) {
    const mesh = view.meshes[i];
    if (mesh) mesh.visible = false;
  }
}

function releaseAnchor(
  anchor: ThreeEffectAnchor,
  options: ThreeVfxEffectInstanceOptions,
): void {
  anchor.removeFromParent();
  options.softParticles?.include(anchor);
}

/**
 * Puts a mesh of the host where the mesh of an object emitter was, with the
 * same material and shadows; null brings the own mesh back. The mesh keeps its
 * geometry, transform and culling.
 */
export function borrowObjectMesh(
  view: ThreeEmitterView,
  mesh: Mesh | null,
): void {
  const { borrowed } = view;
  if ((borrowed?.mesh ?? null) === mesh) return;
  view.debugTransform = undefined;
  const own = borrowed?.own ?? view.meshes[0]!;
  if (borrowed) {
    const { mesh: before } = borrowed;
    if (before.parent === view.parent) before.removeFromParent();
    before.material = borrowed.material;
    before.customDepthMaterial = borrowed.customDepthMaterial;
    before.customDistanceMaterial = borrowed.customDistanceMaterial;
    before.castShadow = borrowed.castShadow;
    before.receiveShadow = borrowed.receiveShadow;
    before.renderOrder = borrowed.renderOrder;
    before.visible = borrowed.visible;
    view.borrowed = null;
    view.meshes[0] = own;
  }
  if (!mesh) {
    view.parent.add(own);
    return;
  }
  view.borrowed = {
    mesh,
    own,
    material: mesh.material,
    customDepthMaterial: mesh.customDepthMaterial,
    customDistanceMaterial: mesh.customDistanceMaterial,
    castShadow: mesh.castShadow,
    receiveShadow: mesh.receiveShadow,
    renderOrder: mesh.renderOrder,
    visible: mesh.visible,
  };
  mesh.material = own.material;
  mesh.customDepthMaterial = own.customDepthMaterial;
  mesh.customDistanceMaterial = own.customDistanceMaterial;
  mesh.castShadow = own.castShadow;
  mesh.receiveShadow = own.receiveShadow;
  mesh.renderOrder = own.renderOrder;
  mesh.visible = own.visible;
  view.softParticleBinding?.depth.track(mesh);
  own.removeFromParent();
  view.parent.add(mesh);
  view.meshes[0] = mesh;
}

export function destroyEmitterView(
  view: ThreeEmitterView,
  options: ThreeVfxEffectInstanceOptions,
): void {
  if (view.borrowed) borrowObjectMesh(view, null);
  for (const mesh of view.meshes) {
    mesh.removeFromParent();
    if (view.hostMaterial) continue;
    if (Array.isArray(mesh.material)) {
      for (const material of mesh.material) material.dispose();
    } else {
      mesh.material.dispose();
    }
  }
  view.meshes.length = 0;
  view.instanced?.dispose();
  view.ribbon?.dispose();
  if (view.anchor) releaseAnchor(view.anchor, options);
  view.trailMesh.removeFromParent();
  view.trailGeometry.dispose();
  view.trailMaterial.dispose();
  view.trailHistories.clear();
  if (!view.hostMaterial) view.material.dispose();
  view.ownedGeometry?.dispose();
  for (const texture of view.ownedTextures) texture.dispose();
  view.ownedTextures.length = 0;
}
