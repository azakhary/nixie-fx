import {
  AdditiveBlending,
  BackSide,
  CanvasTexture,
  DoubleSide,
  FrontSide,
  MeshBasicMaterial,
  MeshStandardMaterial,
  ShaderMaterial,
  NoBlending,
  UniformsLib,
  UniformsUtils,
  NormalBlending,
  RepeatWrapping,
  Vector2,
  Vector4,
  type Blending,
  type Material,
  type Side,
  type Texture,
} from "three";
import {
  resolveParticleDepthWrite,
  type ParticleEmitterDefinition,
} from "../../engine/particles";
import { createTextureAssetRef } from "../assets/textureRefs";
import { bakeGraphInPlace } from "../materials/bake";
import { compileMaterial } from "../materials/compileMaterial";
import type { MaterialFixedDescriptor } from "../materials/artifact";
import {
  DEFAULT_OPACITY_MASK_CLIP_VALUE,
  SPRITE_MASTER_SHADER_ID,
  materialBlendOverridesEmitter,
  resolveEffectiveMainTexPath,
  resolveEffectiveParticleBlend,
  type EffectiveParticleBlend,
  type MaterialBlend,
  type ShaderGraph,
} from "../schema/materials";
import {
  canRenderTier2ParticleContainerShader,
  createMaterialPreviewFragment,
} from "../materials/materialShaderCompiler";
import { threeAlphaMapFromOpacitySource } from "./alphaTexture";
import {
  getProceduralBillboardTexture,
  proceduralBillboardTextureKey,
} from "./proceduralBillboardTexture";
import {
  createCodeMaterial,
  type ThreeCodeMaterialBinding,
} from "./codeMaterial";
import { cloneTextureView, rawColorSpaceTextureView } from "./textureViews";
import type { ThreeVfxEffectInstanceOptions } from "./types";

export interface ThreeEmitterMaterialResolution {
  material: ThreeParticleMaterial;
  ownedTextures: Texture[];
  fixed: MaterialFixedDescriptor | null;
  particleColorUsage: { rgb: boolean; alpha: boolean };
  opacityIsConstantOne: boolean;
  /** The graph's authoritative blend, null for texture-only emitters. */
  materialBlend: MaterialBlend | null;
  missingMaterialRef: string | null;
  unsupportedFeatures: string[];
  key: string;
  /** Node materials receive the same explicit playback clock as GLSL. */
  updateTime?: (timeSeconds: number) => void;
  /**
   * Set for hand-written GLSL. The material owns blending, depth and faces then,
   * and particle values go through this binding.
   */
  code?: ThreeCodeMaterialBinding | null;
}

/** The Three blending constant for a resolved effective blend (I12-G). */
export function threeBlendingForEffectiveBlend(
  blend: EffectiveParticleBlend,
): Blending {
  if (blend === "opaque") return NoBlending;
  if (blend === "additive") return AdditiveBlending;
  return NormalBlending;
}

export type ThreeParticleMaterial =
  | MeshBasicMaterial
  | MeshStandardMaterial
  | ShaderMaterial
  | import("three/webgpu").MeshBasicNodeMaterial
  | import("three/webgpu").MeshStandardNodeMaterial;

/** Reuse the particle compiler with an isolated trail surface and ribbon inputs. */
export function createThreeTrailMaterial(
  emitter: ParticleEmitterDefinition,
  options: ThreeVfxEffectInstanceOptions,
): ThreeEmitterMaterialResolution | null {
  const trails = emitter.advanced.trails;
  if (!trails.material) return null;
  const resolution = createThreeEmitterMaterial(
    {
      ...emitter,
      modules: { ...emitter.modules, textureSheetAnimation: false },
      render: {
        ...emitter.render,
        material: trails.material,
        texture: trails.texture,
        blend: "alpha",
        shading: "unlit",
        depthTest: trails.depthTest,
        depthWrite: trails.depthWrite,
        opacitySource: "textureAlpha",
        opacityInvert: false,
      },
    },
    options,
  );
  const material = resolution.material;
  // The author reads the attributes of the ribbon himself.
  if (resolution.code) return resolution;
  material.vertexColors = true;
  if (
    !(material instanceof ShaderMaterial) &&
    material.map &&
    (trails.textureMode === "tile" ||
      resolution.fixed?.uvPan ||
      resolution.fixed?.uvRotate)
  ) {
    const map = cloneTextureView(material.map);
    map.wrapS = RepeatWrapping;
    map.wrapT = RepeatWrapping;
    material.map = map;
    resolution.ownedTextures.push(map);
  }
  if (material instanceof ShaderMaterial) {
    material.vertexShader = material.vertexShader
      .replace(
        "uniform vec4 uDynamicParams;",
        "attribute vec4 trailDynamicParams;\nvarying vec4 uDynamicParams;",
      )
      .replace(
        "void main() {",
        "void main() {\n  uDynamicParams = trailDynamicParams;",
      )
      .replace("vColor = uParticleColor;", "vColor = color;")
      .replace(
        "vColor = vec4(uParticleColor.rgb * uParticleColor.a, uParticleColor.a);",
        "vColor = vec4(color.rgb * color.a, color.a);",
      );
    material.fragmentShader = material.fragmentShader.replace(
      "uniform vec4 uDynamicParams;",
      "varying vec4 uDynamicParams;",
    );
  }
  resolution.unsupportedFeatures = resolution.unsupportedFeatures.map(
    (message) =>
      message.replace(".render.material", ".advanced.trails.material"),
  );
  return resolution;
}

export function createThreeEmitterMaterial(
  emitter: ParticleEmitterDefinition,
  options: ThreeVfxEffectInstanceOptions,
): ThreeEmitterMaterialResolution {
  const materialInstance = emitter.render.material;
  const materialGraph = materialInstance
    ? options.materialGraphProvider?.(materialInstance.shaderId)
    : undefined;
  if (materialInstance && materialGraph?.code)
    return createThreeCodeEmitterMaterial(
      emitter,
      materialGraph,
      materialInstance,
      options,
    );
  const litShading = isLitParticleShading(emitter, materialGraph);
  const source = resolveEmitterTexture(emitter, options, materialGraph);
  const sourceTexture = source.texture;
  const unsupportedFeatures: string[] = [];
  let missingMaterialRef: string | null = null;
  let fixed: MaterialFixedDescriptor | null = null;
  let particleColorUsage = { rgb: true, alpha: true };
  let opacityIsConstantOne = true;
  let materialBlend: MaterialBlend | null = null;
  let bakedTextureApplied = false;
  let texture = sourceTexture;
  const ownedTextures: Texture[] = [...source.ownedTextures];
  let key = [
    emitterTexturePath(emitter) ?? emitterProceduralBillboardKey(emitter) ?? "",
    emitter.render.opacitySource,
    Number(emitter.render.opacityInvert),
    litShading ? "lit" : "unlit",
  ].join(":");

  if (materialInstance) {
    key = `${key}:${materialInstance.shaderId}`;
    if (!materialGraph) {
      missingMaterialRef = materialInstance.shaderId;
    } else {
      const artifact = compileMaterial(materialGraph, materialInstance, {
        mainTexUid: sourceTexture ? sourceTexture.id : null,
      });
      opacityIsConstantOne = artifact.opacityIsConstantOne;
      materialBlend =
        materialInstance.shaderId !== SPRITE_MASTER_SHADER_ID ||
        materialBlendOverridesEmitter(artifact.blend)
          ? artifact.blend
          : null;
      if (
        materialInstance.shaderId !== SPRITE_MASTER_SHADER_ID &&
        materialGraph.colorVersion !== 1
      ) {
        particleColorUsage = {
          rgb: artifact.usesParticleColorRGB,
          alpha: artifact.usesParticleColorAlpha,
        };
      }
      key = `${key}:${materialGraph.side ?? "double"}:${artifact.blend}:${artifact.tier}:${artifact.bakeHash ?? artifact.shaderId}`;
      if (artifact.tier === "tier0-bake" && sourceTexture) {
        const baked = createBakedTexture(
          sourceTexture,
          materialGraph,
          materialInstance,
          options,
        );
        if (baked) {
          texture = baked;
          ownedTextures.push(baked);
          fixed = null;
          bakedTextureApplied = true;
        } else {
          fixed = artifact.fixed ?? null;
          unsupportedFeatures.push(
            `${emitter.id}.render.material: Three could not bake the material texture yet.`,
          );
        }
      } else {
        fixed = artifact.fixed ?? null;
      }
      if (artifact.tier === "tier2-shader") {
        // Shader graphs light only through their own Shading Model; the
        // emitter Shading toggle keeps meaning "fixed-function lit" so
        // effects authored before scene lighting render unchanged.
        const shaderMaterial = createThreeShaderMaterial(
          emitter,
          sourceTexture,
          materialGraph,
          materialInstance,
          artifact,
          options,
        );
        if (shaderMaterial) {
          texture = null;
          fixed = null;
          ownedTextures.push(...shaderMaterial.ownedTextures);
          return {
            material: shaderMaterial.material,
            ownedTextures,
            fixed,
            particleColorUsage,
            opacityIsConstantOne,
            materialBlend,
            missingMaterialRef,
            unsupportedFeatures,
            key,
          };
        } else {
          unsupportedFeatures.push(
            `${emitter.id}.render.material: Three preview uses fixed-function material fallback for unsupported Tier-2 shader graphs.`,
          );
        }
      }
      if (artifact.tier === "tier3-defer") {
        unsupportedFeatures.push(...artifact.diagnostics);
      }
    }
  }

  const alphaMap =
    materialInstance || !texture
      ? { texture: null, owned: false }
      : threeAlphaMapFromOpacitySource(
          texture,
          emitter.render.opacitySource,
          emitter.render.opacityInvert,
        );
  if (alphaMap.owned && alphaMap.texture) ownedTextures.push(alphaMap.texture);

  const effectiveBlend = resolveEffectiveParticleBlend(
    emitter.render.blend,
    materialBlend,
  );
  const materialOwnsBlend = materialBlendOverridesEmitter(effectiveBlend);
  // Masked cutout on the fixed-function path: a baked texture already carries
  // the binary alpha threshold (any non-zero alpha survives); an un-baked
  // Tier-1 masked material clips against the graph's clip value instead.
  const maskedAlphaTest = bakedTextureApplied
    ? 0.001
    : Math.max(
        0.001,
        materialGraph?.opacityMaskClipValue ?? DEFAULT_OPACITY_MASK_CLIP_VALUE,
      );
  const materialParams = {
    color: 0xffffff,
    map: texture ?? null,
    alphaMap: alphaMap.texture,
    opacity: 1,
    transparent: !materialOwnsBlend,
    alphaTest:
      effectiveBlend === "masked"
        ? maskedAlphaTest
        : alphaMap.texture
          ? 0.001
          : 0,
    depthTest: emitter.render.depthTest,
    depthWrite: materialOwnsBlend
      ? true
      : resolveParticleDepthWrite({
          ...emitter.render,
          blend:
            effectiveBlend === "additive"
              ? "additive"
              : effectiveBlend === "premultiplied"
                ? "premultiplied"
                : "alpha",
        }),
    blending: threeBlendingForEffectiveBlend(effectiveBlend),
    premultipliedAlpha: effectiveBlend === "premultiplied",
    side: threeSideForGraph(materialGraph),
  };
  const material = litShading
    ? new MeshStandardMaterial({
        ...materialParams,
        metalness: 0,
        roughness: 0.62,
      })
    : new MeshBasicMaterial(materialParams);

  return {
    material,
    ownedTextures,
    fixed,
    particleColorUsage,
    opacityIsConstantOne,
    materialBlend,
    missingMaterialRef,
    unsupportedFeatures,
    key,
  };
}

function createThreeCodeEmitterMaterial(
  emitter: ParticleEmitterDefinition,
  graph: ShaderGraph,
  instance: NonNullable<ParticleEmitterDefinition["render"]["material"]>,
  options: ThreeVfxEffectInstanceOptions,
): ThreeEmitterMaterialResolution {
  const code = createCodeMaterial(graph, instance, {
    textureProvider: options.textureProvider,
    shaderIncludeProvider: options.shaderIncludeProvider,
    globalUniforms: options.globalUniforms,
    effectUniforms: options.effectUniforms,
    onShaderDiagnostics: options.onShaderDiagnostics,
    programCache: options.programCache,
    cacheKey: `${emitter.id}:${emitter.mode}`,
  });
  const { blending } = graph.code!.state;
  return {
    material: code.material,
    ownedTextures: [],
    fixed: null,
    particleColorUsage: { rgb: true, alpha: true },
    opacityIsConstantOne: false,
    materialBlend:
      blending === "none"
        ? "opaque"
        : blending === "additive"
          ? "add"
          : "normal",
    missingMaterialRef: null,
    unsupportedFeatures: code.diagnostics.map(
      ({ section, line, message }) =>
        `${emitter.id}.render.material: ${section}${line ? `:${line}` : ""}: ${message}`,
    ),
    key: `code:${graph.id}:${JSON.stringify(instance.paramOverrides)}`,
    updateTime: code.usesTime ? code.updateTime : undefined,
    code,
  };
}

/**
 * Whether a fixed-function (Tier 0/1 or texture-only) emitter renders lit on
 * Three: the emitter's own Shading toggle or a material whose Shading Model
 * is Lit (Unreal "Default Lit"). Tier-2 shader graphs follow only their
 * Shading Model.
 */
export function isLitParticleShading(
  emitter: ParticleEmitterDefinition,
  materialGraph: ShaderGraph | undefined,
): boolean {
  return (
    emitter.render.shading === "lit" ||
    (!!emitter.render.material && materialGraph?.shadingModel === "lit")
  );
}

export function isThreeParticleMaterial(
  material: Material,
): material is ThreeParticleMaterial {
  return (
    material instanceof MeshBasicMaterial ||
    material instanceof MeshStandardMaterial ||
    material instanceof ShaderMaterial ||
    "isMeshBasicNodeMaterial" in material ||
    "isMeshStandardNodeMaterial" in material
  );
}

export function emitterTexturePath(
  emitter: ParticleEmitterDefinition,
  materialGraph?: ShaderGraph,
): string | null {
  const material = emitter.render.material;
  return material
    ? resolveEffectiveMainTexPath(materialGraph, material) ||
        emitter.render.texture
    : emitter.render.texture;
}

/**
 * The procedural-texture cache key for an assetless billboard emitter, or
 * null when the emitter resolves a real texture (or renders via a material).
 * Shared by the material key and the renderer's static view key so a
 * `billboard.shape`/`softness` edit rebuilds the view.
 */
export function emitterProceduralBillboardKey(
  emitter: ParticleEmitterDefinition,
  materialGraph?: ShaderGraph,
): string | null {
  if (emitter.mode !== "billboard") return null;
  if (emitter.render.material) return null;
  if (emitterTexturePath(emitter, materialGraph)) return null;
  return proceduralBillboardTextureKey(
    emitter.billboard.shape,
    emitter.billboard.softness,
  );
}

function resolveEmitterTexture(
  emitter: ParticleEmitterDefinition,
  options: ThreeVfxEffectInstanceOptions,
  materialGraph?: ShaderGraph,
): { texture: Texture | null; ownedTextures: Texture[] } {
  const path = emitterTexturePath(emitter, materialGraph);
  if (!path) {
    if (emitter.render.material) {
      const fallback = createFallbackMaterialTexture();
      return {
        texture: fallback,
        ownedTextures: fallback ? [fallback] : [],
      };
    }
    if (emitter.mode === "billboard") {
      // Engine contract: a null texture falls back to the procedural
      // billboard shape (see ParticleRenderSettings.texture). The texture is
      // cached/shared — never owned by the resolution.
      return {
        texture: getProceduralBillboardTexture(
          emitter.billboard.shape,
          emitter.billboard.softness,
        ),
        ownedTextures: [],
      };
    }
    return { texture: null, ownedTextures: [] };
  }
  return {
    texture:
      options.textureProvider?.getTexture(createTextureAssetRef(path)) ?? null,
    ownedTextures: [],
  };
}

function createBakedTexture(
  sourceTexture: Texture,
  graph: Parameters<typeof compileMaterial>[0],
  instance: Parameters<typeof compileMaterial>[1],
  options: ThreeVfxEffectInstanceOptions,
): Texture | null {
  const canvas = textureImageToCanvas(sourceTexture);
  if (!canvas) return null;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) return null;
  const image = context.getImageData(0, 0, canvas.width, canvas.height);
  bakeGraphInPlace(image.data, canvas.width, canvas.height, graph, instance, {
    samplerForPath: (path, uv) => sampleTexturePath(path, uv, options) ?? null,
  });
  context.putImageData(image, 0, 0);
  const texture = new CanvasTexture(canvas);
  texture.colorSpace = sourceTexture.colorSpace;
  texture.flipY = sourceTexture.flipY;
  texture.wrapS = sourceTexture.wrapS;
  texture.wrapT = sourceTexture.wrapT;
  texture.minFilter = sourceTexture.minFilter;
  texture.magFilter = sourceTexture.magFilter;
  texture.generateMipmaps = sourceTexture.generateMipmaps;
  texture.needsUpdate = true;
  return texture;
}

function createThreeShaderMaterial(
  emitter: ParticleEmitterDefinition,
  mainTexture: Texture | null,
  graph: Parameters<typeof compileMaterial>[0],
  instance: Parameters<typeof compileMaterial>[1],
  artifact: ReturnType<typeof compileMaterial>,
  options: ThreeVfxEffectInstanceOptions,
): { material: ShaderMaterial; ownedTextures: Texture[] } | null {
  if (!canRenderTier2ParticleContainerShader(artifact)) return null;
  const compiled = createMaterialPreviewFragment({
    artifact,
    graph,
    instance,
  });
  if (!compiled) return null;
  const fixed = artifact.fixed ?? {
    tint: [1, 1, 1, 1] as [number, number, number, number],
    emissive: 0,
    opacity: 1,
    blend: graph.blend,
  };
  // Graph math uses raw texel channels, just like the material preview. An
  // sRGB upload would decode RGB before nodes such as Smoothstep see it.
  // Keep provider textures unchanged: fixed-function materials still need
  // their color-space annotation. The raw view is shared per source texture
  // across views and effect instances, so respawns never re-upload it.
  const graphTexture = (source: Texture | null): Texture | null =>
    source ? rawColorSpaceTextureView(source) : null;
  // A texture that repeats by itself needs no fract(), whose jump picks the
  // smallest mipmap along a thin line.
  const repeats = (texture: Texture | null | undefined): boolean =>
    texture?.wrapS === RepeatWrapping && texture.wrapT === RepeatWrapping;
  let fragment = compiled.fragment;
  if (repeats(mainTexture))
    fragment = fragment
      .split("uSubUv.xy + fract(uv) * uSubUv.zw")
      .join(
        "uSubUv.xy + (uSubUv.zw == vec2(1.0) ? uv : fract(uv)) * uSubUv.zw",
      );
  const samplerUniforms: Record<string, { value: Texture | null }> = {};
  for (const sampler of compiled.samplers) {
    const source =
      options.textureProvider?.getTexture(
        createTextureAssetRef(sampler.path),
      ) ?? mainTexture;
    if (repeats(source))
      fragment = fragment
        .split(`texture2D(${sampler.uniform}, fract(`)
        .join(`texture2D(${sampler.uniform}, (`);
    samplerUniforms[sampler.uniform] = { value: graphTexture(source) };
  }
  const effectiveBlend = resolveEffectiveParticleBlend(
    emitter.render.blend,
    artifact.blend,
  );
  const materialOwnsBlend = materialBlendOverridesEmitter(effectiveBlend);
  // Lit graphs and graphs reading lighting nodes bind Three's scene lights.
  const sceneLit = graph.shadingModel === "lit" || !!artifact.usesSceneLighting;
  const vertex = sceneLit
    ? THREE_LIT_PARTICLE_MATERIAL_VERTEX_SHADER
    : THREE_PARTICLE_MATERIAL_VERTEX_SHADER;
  const outputPrefix =
    graph.colorVersion === 1 ? "#define NFX_THREE_OUTPUT\n" : "";
  const material = new ShaderMaterial({
    vertexShader:
      graph.colorVersion === 1
        ? vertex.replace(
            "vec4(uParticleColor.rgb * uParticleColor.a, uParticleColor.a)",
            "uParticleColor",
          )
        : sceneLit
          ? THREE_LIT_PARTICLE_MATERIAL_VERTEX_SHADER
          : THREE_PARTICLE_MATERIAL_VERTEX_SHADER,
    fragmentShader: sceneLit
      ? `${outputPrefix}${THREE_SCENE_LIGHTS_FRAGMENT_PREFIX}${fragment}`
      : `${outputPrefix}${fragment}`,
    lights: sceneLit,
    uniforms: {
      ...(sceneLit ? UniformsUtils.clone(UniformsLib.lights) : {}),
      uTexture: { value: graphTexture(mainTexture) },
      uTime: { value: 0 },
      uFixedTint: { value: new Vector4(...fixed.tint) },
      uFixedEmissive: { value: Math.max(0, fixed.emissive) },
      uFixedOpacity: { value: fixed.opacity },
      uClipValue: { value: graph.opacityMaskClipValue ?? 0.333 },
      uSheetTiles: { value: new Vector2(...textureSheetTiles(emitter)) },
      uSubUv: { value: new Vector4(0, 0, 1, 1) },
      uSubUvFromAttr: { value: 0 },
      uParticleColor: { value: new Vector4(1, 1, 1, 1) },
      uDynamicParams: { value: new Vector4(0, 0, 0, 0) },
      ...samplerUniforms,
    },
    // Masked/opaque are material-authoritative cutout/opaque passes; they
    // legitimately bypass the I12-A opacity-constness gate (an explicit
    // Opaque material ignores alpha by definition, Masked discards instead).
    transparent: !materialOwnsBlend,
    depthTest: emitter.render.depthTest,
    // A live graph-driven opacity means no alpha value can prove the pixel
    // opaque — keep translucent depth semantics (I12-A).
    depthWrite: materialOwnsBlend
      ? true
      : artifact.opacityIsConstantOne
        ? resolveParticleDepthWrite({
            ...emitter.render,
            blend:
              effectiveBlend === "additive"
                ? "additive"
                : effectiveBlend === "premultiplied"
                  ? "premultiplied"
                  : "alpha",
          })
        : false,
    blending: threeBlendingForEffectiveBlend(effectiveBlend),
    premultipliedAlpha: effectiveBlend === "premultiplied",
    side: threeSideForGraph(graph),
    // Alpha-blended 3D meshes need backs before fronts, like Three's built-in
    // materials. ShaderMaterial defaults to one pass, which lets triangle
    // index order put rear surfaces over the front. Flat particles and additive
    // materials gain nothing from the extra draw, so retain their single pass.
    forceSinglePass: !(
      emitter.mode === "mesh" &&
      emitter.mesh.renderMode === "meshAsset" &&
      !materialOwnsBlend &&
      effectiveBlend !== "additive" &&
      threeSideForGraph(graph) === DoubleSide
    ),
  });
  material.userData.nixieSurfaceGraph = !sceneLit;
  return { material, ownedTextures: [] };
}

function threeSideForGraph(graph: ShaderGraph | undefined): Side {
  if (graph?.side === "front") return FrontSide;
  if (graph?.side === "back") return BackSide;
  return DoubleSide;
}

const THREE_PARTICLE_MATERIAL_VERTEX_SHADER = `
varying vec2 vUV;
varying vec4 vColor;
uniform vec4 uParticleColor;
uniform vec4 uDynamicParams;

void main() {
  vUV = uv;
  vColor = vec4(uParticleColor.rgb * uParticleColor.a, uParticleColor.a);
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

const THREE_LIT_PARTICLE_MATERIAL_VERTEX_SHADER = `
varying vec2 vUV;
varying vec4 vColor;
varying vec3 vNfxViewPosition;
varying vec3 vNfxViewNormal;
varying vec3 vNfxWorldPosition;
uniform vec4 uParticleColor;
uniform vec4 uDynamicParams;

void main() {
  vUV = uv;
  vColor = vec4(uParticleColor.rgb * uParticleColor.a, uParticleColor.a);
  vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
  vNfxViewPosition = -mvPosition.xyz;
  vNfxViewNormal = normalize(normalMatrix * normal);
  vNfxWorldPosition = (modelMatrix * vec4(position, 1.0)).xyz;
  gl_Position = projectionMatrix * mvPosition;
}
`;

/** Pulls Three's light uniforms/helpers in ahead of the material fragment. */
const THREE_SCENE_LIGHTS_FRAGMENT_PREFIX = `#define NFX_SCENE_LIGHTS
#include <common>
#include <lights_pars_begin>
`;

function textureSheetTiles(
  emitter: ParticleEmitterDefinition,
): [number, number] {
  if (!emitter.modules.textureSheetAnimation) return [1, 1];
  const settings = emitter.advanced.textureSheetAnimation;
  return [
    Math.max(1, Math.round(settings.tiles[0])),
    Math.max(1, Math.round(settings.tiles[1])),
  ];
}

function createFallbackMaterialTexture(): Texture | null {
  if (typeof document === "undefined") return null;
  const canvas = document.createElement("canvas");
  canvas.width = 1;
  canvas.height = 1;
  const context = canvas.getContext("2d");
  if (!context) return null;
  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, 1, 1);
  const texture = new CanvasTexture(canvas);
  texture.needsUpdate = true;
  return texture;
}

function sampleTexturePath(
  path: string,
  uv: [number, number],
  options: ThreeVfxEffectInstanceOptions,
) {
  const texture = options.textureProvider?.getTexture(
    createTextureAssetRef(path),
  );
  const canvas = texture ? textureImageToCanvas(texture) : null;
  if (!canvas) return null;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) return null;
  const x = Math.min(
    canvas.width - 1,
    Math.max(0, Math.round(uv[0] * (canvas.width - 1))),
  );
  const y = Math.min(
    canvas.height - 1,
    Math.max(0, Math.round(uv[1] * (canvas.height - 1))),
  );
  const data = context.getImageData(x, y, 1, 1).data;
  return [
    (data[0] ?? 0) / 255,
    (data[1] ?? 0) / 255,
    (data[2] ?? 0) / 255,
    (data[3] ?? 0) / 255,
  ] as [number, number, number, number];
}

function textureImageToCanvas(texture: Texture): HTMLCanvasElement | null {
  if (typeof document === "undefined") return null;
  const image = texture.image as CanvasImageSource | undefined;
  const width = textureImageWidth(image);
  const height = textureImageHeight(image);
  if (!image || width <= 0 || height <= 0) return null;
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) return null;
  context.drawImage(image, 0, 0, width, height);
  return canvas;
}

function textureImageWidth(image: CanvasImageSource | undefined): number {
  if (!image) return 0;
  if ("naturalWidth" in image) return image.naturalWidth;
  if ("videoWidth" in image) return image.videoWidth;
  if ("displayWidth" in image) return image.displayWidth;
  return "width" in image ? numericImageDimension(image.width) : 0;
}

function textureImageHeight(image: CanvasImageSource | undefined): number {
  if (!image) return 0;
  if ("naturalHeight" in image) return image.naturalHeight;
  if ("videoHeight" in image) return image.videoHeight;
  if ("displayHeight" in image) return image.displayHeight;
  return "height" in image ? numericImageDimension(image.height) : 0;
}

function numericImageDimension(value: unknown): number {
  if (typeof value === "number") return value;
  if (
    value &&
    typeof value === "object" &&
    "baseVal" in value &&
    typeof (value as { baseVal?: { value?: unknown } }).baseVal?.value ===
      "number"
  ) {
    return (value as { baseVal: { value: number } }).baseVal.value;
  }
  return 0;
}
