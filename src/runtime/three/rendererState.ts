import {
  BufferGeometry,
  Color,
  Group,
  Mesh,
  Texture,
  Vector3,
  type Camera,
  type Material,
  type Object3D,
} from "three";
import type { Vec3 } from "../../engine/math";
import {
  ParticleEffectRunner,
  type CompiledParticleScalarValue,
  type ParticleColorGradientSettings,
  type ParticleEffectDefinition,
  type ParticleEmitterDefinition,
} from "../../engine/particles";
import type { MaterialFixedDescriptor } from "../materials/artifact";
import { type MaterialBlend } from "../schema/materials";
import type { ThreeVfxInstancedView } from "./renderAdapter";
import { type ThreeParticleMaterial } from "./materialAdapter";
import { type ThreeTextureFrameSet } from "./textureFrames";
import { type ThreeTrailView } from "./trailGeometry";
import type {
  ThreeVfxEffectInstanceOptions,
  ThreeVfxParticleDebugTransform,
} from "./types";

import type { ThreeCodeMaterialBinding } from "./codeMaterial";
import type { ThreeEffectAnchor, ThreeEffectSlots } from "./effectSlots";
import type { ThreeRibbonGeometry } from "./ribbonGeometry";
import type { ThreeEffectLightCandidates } from "./effectLightCandidates";

export interface ThreeEmitterDrawParameters {
  sizeMultiplier: number;
  colorTint: [number, number, number, number];
  /** Compiled on set so per-particle sampling is a LUT read (no allocation). */
  sizeMultiplierValue: CompiledParticleScalarValue | null;
  colorOverLifetimeGradient: ParticleColorGradientSettings | null;
}

export interface ThreeEmitterView extends ThreeTrailView {
  /** The effect root, or the anchor. All objects of the emitter hang here. */
  parent: Object3D;
  /** For emitters in a slot or in a layer of the host. */
  anchor: ThreeEffectAnchor | null;
  /** The strip of an object emitter with a ribbon. */
  ribbon: ThreeRibbonGeometry | null;
  /** While an object emitter draws a mesh of the host. */
  borrowed: ThreeBorrowedMesh | null;
  /** For materials written as shader code, which own all their state. */
  code: ThreeCodeMaterialBinding | null;
  /** Lets the host paint on a material that was made for this view. */
  prepareMaterial(material: Material): void;
  /** What the static key was last checked with. */
  checked: ThreeViewSources;
  softParticleBinding?: {
    depth: import("./softParticles").ThreeSoftParticleDepth;
    settings: import("../../engine/particles").ParticleSoftParticlesSettings;
  };
  meshes: Mesh[];
  instanced: ThreeVfxInstancedView | null;
  particleOrder: Uint32Array;
  material: ThreeParticleMaterial;
  geometry: BufferGeometry;
  ownedGeometry: BufferGeometry | null;
  pivotBoundsSize: Vec3;
  debugBounds: { min: Vec3; max: Vec3 };
  /** Written anew in each frame for an object emitter. */
  debugTransform?: ThreeVfxParticleDebugTransform;
  ownedTextures: Texture[];
  textureFrames: ThreeTextureFrameSet;
  materialFixed: MaterialFixedDescriptor | null;
  materialParticleColorUsage: { rgb: boolean; alpha: boolean };
  materialOpacityIsConstantOne: boolean;
  materialBlend: MaterialBlend | null;
  missingMaterialRef: string | null;
  unsupportedFeatures: string[];
  /** True when view.material is host-owned (materialProvider) — never disposed here. */
  hostMaterial: boolean;
  key: string;
  staticKey: string;
}

export interface ThreeBorrowedMesh {
  mesh: Mesh;
  /** The mesh of the view, out of the scene until the other one goes back. */
  own: Mesh;
  /** What the host had on its mesh, given back with it. */
  material: Mesh["material"];
  customDepthMaterial: Material | undefined;
  customDistanceMaterial: Material | undefined;
  castShadow: boolean;
  receiveShadow: boolean;
  renderOrder: number;
  visible: boolean;
}

/** Everything a static key follows from. The key is only built if one changed. */
export interface ThreeViewSources {
  emitter: ParticleEmitterDefinition | null;
  graph: object | undefined;
  graphBlend: string | undefined;
  graphSide: string | undefined;
  trailGraph: object | undefined;
  hostMaterial: Material | null;
  hostGeometry: number;
  assetGeometry: BufferGeometry | null;
  codeKey: string;
  parameters: number;
}

/** Per-view host state threaded into view construction and its cache key. */
export interface ThreeViewBuildContext {
  effect: ParticleEffectDefinition;
  root: Object3D;
  slots: ThreeEffectSlots;
  /** Changes when effect parameters got new uniforms. */
  parameterRevision: number;
  renderGeometryOverride: {
    geometry: BufferGeometry;
    generation: number;
  } | null;
}

export interface ParticleSample {
  /** Stable within this emitter generation, independent of swap-removal/sorting. */
  particleId: number;
  /** Unique state lifecycle; changes on restart/reset and for cloned states. */
  generation: number;
  /** Particle lifetime in seconds. */
  lifetime: number;
  visible: boolean;
  position: Vec3;
  velocity: Vec3;
  speed: number;
  normalizedAge: number;
  loopAge: number;
  start: number;
  seed: number;
  width: number;
  height: number;
  depthScale: number;
  depth: number;
  rotation: Vec3;
  color: Color;
  shaderColor: Vec3;
  lightColor: [number, number, number, number];
  trailColor: [number, number, number, number];
  alpha: number;
  alignmentAxis: Vector3;
  normal: Vector3;
  emissiveStrength: number;
  textureFrameIndex: number;
}

export interface ThreeEmitterDrawResult {
  visibleParticles: number;
  bloomSourceParticles: number;
  drawCalls: number;
  instancedDrawCalls: number;
  legacyParticleDrawCalls: number;
}

/** Shared frame inputs; getters keep host changes visible without per-frame allocation. */
export interface ThreeParticleFrameContext {
  readonly root: Group;
  readonly lightCandidates: ThreeEffectLightCandidates;
  readonly runner: ParticleEffectRunner;
  readonly position: Vec3;
  readonly camera: Camera;
  readonly emitterDrawParameters: Map<string, ThreeEmitterDrawParameters>;
  readonly renderOrder: number;
  readonly emitterLayerRanks: number[];
  readonly captureDebugTransforms: boolean;
  readonly debugTransforms: ThreeVfxParticleDebugTransform[];
  readonly previewBloomEnabled: boolean;
  readonly previewBloomThreshold: number;
  readonly previewExposureStops: number;
  readonly renderGeometryOverrides: Map<
    string,
    { geometry: BufferGeometry; generation: number }
  >;
  /** Meshes of the host that object emitters draw in place of their own. */
  readonly renderMeshOverrides: Map<string, Mesh>;
  readonly options: ThreeVfxEffectInstanceOptions;
}
