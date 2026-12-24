import {
  AdditiveBlending,
  DataTexture,
  DoubleSide,
  FloatType,
  InstancedBufferGeometry,
  Material,
  Matrix4,
  Mesh,
  NearestFilter,
  NoBlending,
  RGBAFormat,
  ShaderMaterial,
  Sphere,
  Vector3,
  Vector4,
  type BufferGeometry,
  type Camera,
  type Color,
  type IUniform,
} from "three";
import {
  resolveParticleDepthWrite,
  type ParticleEmitterDefinition,
} from "../../engine/particles";
import {
  materialBlendOverridesEmitter,
  resolveEffectiveParticleBlend,
  type EffectiveParticleBlend,
} from "../schema/materials";
import {
  registerShaderBatchSource,
  type ShaderBatchSource,
} from "./billboardBatchSources";
import { sortInstances } from "./instanceSort";
import {
  INSTANCE_STRIDE,
  INSTANCE_TEXELS,
  instancedShaderSource,
  type InstancedShaderSource,
} from "./instancedShaderSource";
import {
  threeBlendingForEffectiveBlend,
  type ThreeEmitterMaterialResolution,
} from "./materialAdapter";
import { writeEmitterDynamicParams } from "./particleMaterialSample";
import type { ThreeProgramCache } from "./programCache";
import type { ThreeVfxInstancedView } from "./renderAdapter";
import type { ParticleSample } from "./rendererState";
import { renderOrderForParticleSortMode } from "./rendererUtils";
import {
  applyThreeShaderTextureFrame,
  type ThreeTextureFrameSet,
} from "./textureFrames";

/** Particles per texture row, and the rows every WebGL2 device can bind. */
const COLUMNS = 128;
const MAX_ROWS = 2048;
/** Floats of a staged particle: matrix, colour, dynamic, texture frame, life. */
const STAGED = 25;
/** Where the matrices end and the inputs begin, staged and in the texture. */
const STAGED_INPUTS = 12;
const DRAWN_INPUTS = 24;

type ShaderResolution = Pick<
  ThreeEmitterMaterialResolution,
  "material" | "materialBlend" | "opacityIsConstantOne" | "code"
>;

/**
 * One draw per emitter for sprites and meshes with a ShaderMaterial, or null
 * when only single meshes can give the right picture: a lone particle has
 * nothing to share, shadows need a depth material per particle, and geometry or
 * shaders that count instances themselves are left alone.
 */
export function createThreeInstancedShaderView(
  geometry: BufferGeometry,
  resolution: ShaderResolution,
  emitter: ParticleEmitterDefinition,
  frames: ThreeTextureFrameSet,
  programCache?: ThreeProgramCache,
): ThreeInstancedShaderView | null {
  const { material } = resolution;
  if (!(material instanceof ShaderMaterial) || emitter.maxParticles < 2)
    return null;
  if (
    emitter.maxParticles > COLUMNS * MAX_ROWS ||
    emitter.render.castShadow ||
    (geometry as InstancedBufferGeometry).isInstancedBufferGeometry ||
    Object.keys(geometry.morphAttributes).length > 0 ||
    "isRawShaderMaterial" in material ||
    material.userData.nixieInstancedAttributes
  )
    return null;
  const source = instancedShaderSource(
    material.vertexShader,
    material.fragmentShader,
    material.side === DoubleSide && !material.forceSinglePass,
  );
  if (!source) return null;
  const view = new ThreeInstancedShaderView(
    geometry,
    material,
    source,
    resolution,
    emitter,
    frames,
  );
  if (resolution.code) {
    const { side, transparent, premultipliedAlpha } = material;
    programCache?.adopt(
      view.mesh.material,
      `instanced|${side}|${transparent}|${premultipliedAlpha}|${source.vertexShader}${source.fragmentShader}`,
    );
    resolution.code.watch(view.mesh.material);
  }
  return view;
}

/** A mesh whose `count` is its number of particles, as on an InstancedMesh. */
class InstancedShaderMesh extends Mesh<
  InstancedBufferGeometry,
  ShaderMaterial
> {
  count = 0;
  /** Its triangles are at the particles, not where the mesh stands. */
  override raycast(): void {}
}

/**
 * A second material over the same uniforms and values.
 * ShaderMaterial.copy would clone them, with every texture.
 */
function deriveMaterial(
  from: ShaderMaterial,
  uniforms: Record<string, IUniform>,
): ShaderMaterial {
  const material = new ShaderMaterial();
  Material.prototype.copy.call(material, from);
  material.vertexShader = from.vertexShader;
  material.fragmentShader = from.fragmentShader;
  material.uniforms = { ...from.uniforms, ...uniforms };
  material.uniformsGroups = from.uniformsGroups;
  material.defines = from.defines;
  material.extensions = from.extensions;
  material.lights = from.lights;
  material.fog = from.fog;
  material.clipping = from.clipping;
  material.defaultAttributeValues = from.defaultAttributeValues;
  material.index0AttributeName = from.index0AttributeName;
  material.glslVersion = from.glslVersion;
  return material;
}

/**
 * Shares geometry and uniforms with the emitter. What differs per particle lies
 * in a float texture that is written for the camera that is about to draw it,
 * as Three does with the matrices and the order of single meshes.
 */
export class ThreeInstancedShaderView implements ThreeVfxInstancedView {
  readonly mesh: InstancedShaderMesh;
  /** The opaque particles of an emitter that also has fading ones. */
  private solidMesh: InstancedShaderMesh | null = null;
  private readonly geometry: InstancedBufferGeometry;
  private solidGeometry: InstancedBufferGeometry | null = null;
  private readonly texture: DataTexture;
  private readonly drawn: Float32Array;
  /** In the space of the mesh, and as precise as the matrices of Three. */
  private readonly staged: Float64Array;
  private readonly ranks: Float64Array;
  private readonly depths: Float64Array;
  private readonly distances: Float64Array;
  private readonly order: Uint32Array;
  private readonly scratch: Uint32Array;
  private readonly rowRanges: { start: number; count: number }[] = [];
  private readonly uploadWidth: number;
  private readonly center = new Vector3();
  private readonly dynamic = new Vector4();
  /** The matrices that the texture was last written for. */
  private readonly world = new Matrix4();
  private readonly view = new Matrix4();
  private readonly nextView = new Matrix4();
  private readonly ownsState: boolean;
  private readonly backThenFront: boolean;
  private blend: EffectiveParticleBlend = "alpha";
  private emitter: ParticleEmitterDefinition;
  private timeSeconds = 0;
  private count = 0;
  /** Particles [0, solid) are opaque, the rest is in painter's order. */
  private solid = 0;
  private sorted = false;
  private stale = false;

  constructor(
    private readonly source: BufferGeometry,
    private readonly template: ShaderMaterial,
    shader: InstancedShaderSource,
    private readonly resolution: ShaderResolution,
    emitter: ParticleEmitterDefinition,
    private readonly frames: ThreeTextureFrameSet,
  ) {
    this.emitter = emitter;
    this.ownsState = !!resolution.code;
    this.backThenFront =
      template.side === DoubleSide && !template.forceSinglePass;
    const capacity = Math.max(1, Math.floor(emitter.maxParticles));
    const columns = Math.min(COLUMNS, capacity);
    const rows = Math.ceil(capacity / columns);
    this.uploadWidth = columns * INSTANCE_STRIDE;
    this.drawn = new Float32Array(this.uploadWidth * rows);
    this.staged = new Float64Array(capacity * STAGED);
    this.ranks = new Float64Array(capacity);
    this.depths = new Float64Array(capacity);
    this.distances = new Float64Array(capacity);
    this.order = new Uint32Array(capacity);
    this.scratch = new Uint32Array(capacity);
    this.texture = new DataTexture(
      this.drawn,
      columns * INSTANCE_TEXELS,
      rows,
      RGBAFormat,
      FloatType,
    );
    this.texture.minFilter = this.texture.magFilter = NearestFilter;
    if (!source.boundingSphere) source.computeBoundingSphere();
    this.geometry = this.shareGeometry();
    const material = deriveMaterial(template, {
      nfxInstances: { value: this.texture },
      nfxInstanceWindow: { value: new Vector3(0, 1, columns) },
    });
    Object.assign(material, shader);
    material.userData.nixieSurfaceGraph = false;
    material.forceSinglePass = true;
    this.mesh = this.createMesh(this.geometry, material);
    source.addEventListener("dispose", this.release);
    this.setRenderState(emitter);
  }

  setRenderState(emitter: ParticleEmitterDefinition): void {
    this.emitter = emitter;
    this.blend = resolveEffectiveParticleBlend(
      emitter.render.blend,
      this.resolution.materialBlend,
    );
  }

  updateTime(timeSeconds: number): void {
    this.timeSeconds = timeSeconds;
    // The effect itself writes `nfxTime` of shader code.
    const { uTime } = this.template.uniforms;
    if (uTime) uTime.value = timeSeconds;
  }

  write(
    index: number,
    matrix: Matrix4,
    color: Color,
    alpha: number,
    cameraDistanceSquared = 0,
    sample?: ParticleSample,
  ): void {
    const { staged } = this;
    const at = index * STAGED;
    const e = matrix.elements;
    for (let row = 0; row < 3; row++)
      for (let column = 0; column < 4; column++)
        staged[at + row * 4 + column] = e[column * 4 + row]!;
    staged[at + 12] = sample?.shaderColor[0] ?? color.r;
    staged[at + 13] = sample?.shaderColor[1] ?? color.g;
    staged[at + 14] = sample?.shaderColor[2] ?? color.b;
    staged[at + 15] = alpha;
    if (sample) writeEmitterDynamicParams(this.emitter, sample, this.dynamic);
    this.dynamic.toArray(staged, at + 16);
    const subUv = this.template.uniforms.uSubUv?.value as Vector4 | undefined;
    if (subUv) {
      applyThreeShaderTextureFrame(
        this.template,
        this.frames,
        sample?.textureFrameIndex ?? 0,
        null,
        this.timeSeconds,
      );
      staged[at + 20] = subUv.x;
      staged[at + 21] = subUv.y;
      staged[at + 22] = subUv.z;
      staged[at + 23] = subUv.w;
    }
    staged[at + 24] = sample?.normalizedAge ?? 0;
    this.distances[index] = cameraDistanceSquared;
    // An authored order holds for all particles, so only their depth is left.
    this.ranks[index] =
      this.emitter.render.renderOrder === undefined
        ? renderOrderForParticleSortMode(
            0,
            this.emitter.render.sortMode,
            cameraDistanceSquared,
            sample?.start ?? 0,
          )
        : 0;
  }

  /** The order depends on the camera that draws, see `arrange`. */
  sortByCameraDistance(): void {}

  commit(count: number): void {
    this.count = count;
    this.mesh.visible = count > 0;
    this.mesh.count = count;
    if (count === 0) {
      if (this.solidMesh) this.solidMesh.visible = false;
      return;
    }
    this.moveToMiddle(count);
    const soft = this.mesh.material.userData.nixieSoftParticles === true;
    const ownsBlend = materialBlendOverridesEmitter(this.blend);
    let solid = 0;
    if (!this.ownsState && !soft) {
      if (ownsBlend) solid = count;
      else if (this.blend === "alpha" && this.resolution.opacityIsConstantOne)
        for (let i = 0; i < count; i++) if (this.alpha(i) >= 1) solid++;
    }
    this.solid = solid;
    let first = 0;
    let last = solid;
    for (let i = 0; i < count; i++)
      this.order[
        solid === count || (solid > 0 && this.alpha(i) >= 1) ? first++ : last++
      ] = i;

    const mixed = solid > 0 && solid < count;
    const { material } = this.mesh;
    if (!this.ownsState) {
      material.depthTest = this.emitter.render.depthTest;
      if (solid === count) this.makeSolid(material, ownsBlend);
      else {
        material.transparent = true;
        material.depthWrite = false;
        material.blending = threeBlendingForEffectiveBlend(this.blend);
      }
      material.premultipliedAlpha = this.blend === "premultiplied";
    }
    const passes = this.backThenFront && material.transparent ? 2 : 1;
    const start = mixed ? solid : 0;
    this.setWindow(this.mesh, start, count - start, passes);
    if (mixed) this.drawSolid(solid);
    else if (this.solidMesh) this.solidMesh.visible = false;

    // Light that only adds gives the same sum in any order.
    this.sorted =
      material.transparent &&
      (material.depthWrite ||
        (this.ownsState
          ? this.template.blending !== AdditiveBlending
          : this.blend !== "additive"));
    // Written as soon as the camera is known.
    this.stale = true;
  }

  setRenderOrder(renderOrder: number): void {
    this.mesh.renderOrder = renderOrder;
    if (this.solidMesh) this.solidMesh.renderOrder = renderOrder;
  }

  dispose(): void {
    this.source.removeEventListener("dispose", this.release);
    this.mesh.removeFromParent();
    this.release();
    this.mesh.material.dispose();
    this.solidMesh?.material.dispose();
    this.texture.dispose();
  }

  /**
   * Writes the particles for the camera that is about to draw them, the
   * transparent ones in the order in which Three would draw single meshes.
   */
  private arrange(camera: Camera): void {
    const { count, solid, depths, staged, world, view, nextView } = this;
    if (count === 0) return;
    const { matrixWorld } = this.mesh;
    nextView.multiplyMatrices(camera.matrixWorldInverse, matrixWorld);
    if (!this.stale && view.equals(nextView) && world.equals(matrixWorld))
      return;
    view.copy(nextView);
    world.copy(matrixWorld);
    if (this.sorted) {
      const e = view.elements;
      const middle = this.source.boundingSphere!.center;
      for (let i = solid; i < count; i++) {
        const at = i * STAGED;
        depths[i] = -(
          e[2]! * along(staged, at, middle) +
          e[6]! * along(staged, at + 4, middle) +
          e[10]! * along(staged, at + 8, middle)
        );
      }
      this.sort();
    }
    for (let i = 0; i < count; i++) this.put(i);
    this.stale = false;
    this.upload();
  }

  /** The order without a camera: the distances of the effect decide. */
  private arrangeByDistance(): void {
    if (!this.sorted) return;
    this.depths.set(this.distances);
    this.sort();
    this.stale = true;
  }

  private sort(): void {
    const { order, scratch, solid, count, ranks, depths } = this;
    sortInstances(order, scratch, solid, count, ranks, depths);
  }

  private put(place: number): void {
    const { staged, drawn } = this;
    const from = this.order[place]! * STAGED;
    const to = place * INSTANCE_STRIDE;
    writeProduct(this.world.elements, staged, from, drawn, to);
    writeProduct(this.view.elements, staged, from, drawn, to + 12);
    for (let k = 0; k < STAGED - STAGED_INPUTS; k++)
      drawn[to + DRAWN_INPUTS + k] = staged[from + STAGED_INPUTS + k]!;
  }

  private alpha(index: number): number {
    return this.staged[index * STAGED + 15]!;
  }

  /** Three and hosts sort the mesh by its place, so it stands amid its particles. */
  private moveToMiddle(count: number): void {
    const { staged, center, mesh } = this;
    center.set(0, 0, 0);
    for (let i = 0; i < count; i++) {
      const at = i * STAGED;
      center.x += staged[at + 3]!;
      center.y += staged[at + 7]!;
      center.z += staged[at + 11]!;
    }
    center.divideScalar(count);
    for (let i = 0; i < count; i++) {
      const at = i * STAGED;
      staged[at + 3]! -= center.x;
      staged[at + 7]! -= center.y;
      staged[at + 11]! -= center.z;
    }
    mesh.matrix.makeTranslation(center);
    mesh.matrixWorldNeedsUpdate = true;
  }

  /** NoBlending draws like an opaque material but keeps the program. */
  private makeSolid(material: ShaderMaterial, ownsBlend: boolean): void {
    material.transparent = false;
    material.depthWrite =
      ownsBlend ||
      resolveParticleDepthWrite({ ...this.emitter.render, blend: "alpha" });
    material.blending = ownsBlend
      ? threeBlendingForEffectiveBlend(this.blend)
      : NoBlending;
  }

  private drawSolid(count: number): void {
    const { mesh } = this;
    if (!this.solidMesh) {
      const window = mesh.material.uniforms.nfxInstanceWindow!.value as Vector3;
      const material = deriveMaterial(mesh.material, {
        nfxInstanceWindow: { value: window.clone() },
      });
      // What the host painted on the first one belongs on this one too.
      if (mesh.material.onBeforeCompile !== material.onBeforeCompile) {
        material.onBeforeCompile = mesh.material.onBeforeCompile;
        material.customProgramCacheKey = mesh.material.customProgramCacheKey;
      }
      this.solidGeometry = this.shareGeometry();
      this.solidMesh = this.createMesh(this.solidGeometry, material);
      mesh.add(this.solidMesh);
    }
    const solid = this.solidMesh;
    solid.visible = true;
    solid.count = count;
    solid.renderOrder = mesh.renderOrder;
    solid.receiveShadow = mesh.receiveShadow;
    solid.layers.mask = mesh.layers.mask;
    solid.material.depthTest = this.emitter.render.depthTest;
    this.makeSolid(solid.material, false);
    this.setWindow(solid, 0, count, 1);
    mesh.count = this.count - count;
  }

  private setWindow(
    mesh: InstancedShaderMesh,
    first: number,
    count: number,
    passes: 1 | 2,
  ): void {
    const window = mesh.material.uniforms.nfxInstanceWindow!.value as Vector3;
    window.x = first;
    window.y = passes;
    mesh.geometry.instanceCount = count * passes;
    mesh.material.uniformsNeedUpdate = true;
  }

  private upload(): void {
    const { texture, uploadWidth, rowRanges } = this;
    const rows = Math.ceil((this.count * INSTANCE_STRIDE) / uploadWidth);
    // Whole rows, and only when it saves most of a large texture.
    texture.updateRanges.length = 0;
    if (rows * 2 < texture.image.height)
      for (let row = 0; row < rows; row++) {
        const range = (rowRanges[row] ??= { start: 0, count: 0 });
        range.start = row * uploadWidth;
        range.count = uploadWidth;
        texture.updateRanges.push(range);
      }
    texture.needsUpdate = true;
    this.mesh.material.uniformsNeedUpdate = true;
    if (this.solidMesh) this.solidMesh.material.uniformsNeedUpdate = true;
  }

  private createMesh(
    geometry: InstancedBufferGeometry,
    material: ShaderMaterial,
  ): InstancedShaderMesh {
    const mesh = new InstancedShaderMesh(geometry, material);
    mesh.matrixAutoUpdate = false;
    mesh.frustumCulled = false;
    mesh.visible = false;
    mesh.onBeforeRender = (_renderer, _scene, camera) => this.arrange(camera);
    registerShaderBatchSource(mesh, this.batchSource(mesh));
    return mesh;
  }

  private batchSource(mesh: InstancedShaderMesh): ShaderBatchSource {
    const { template } = this;
    return {
      template,
      passes: () => mesh.geometry.instanceCount / Math.max(1, mesh.count),
      arrange: (camera) => {
        if (mesh !== this.mesh) return;
        if (camera) this.arrange(camera);
        else this.arrangeByDistance();
      },
      load: (index, matrix) => {
        const first = (
          mesh.material.uniforms.nfxInstanceWindow!.value as Vector3
        ).x;
        const at = this.order[first + index]! * STAGED;
        const d = this.staged;
        // prettier-ignore
        matrix.set(
          d[at]!, d[at + 1]!, d[at + 2]!, d[at + 3]!,
          d[at + 4]!, d[at + 5]!, d[at + 6]!, d[at + 7]!,
          d[at + 8]!, d[at + 9]!, d[at + 10]!, d[at + 11]!,
          0, 0, 0, 1,
        );
        const { uParticleColor, uDynamicParams, uSubUv } = template.uniforms;
        (uParticleColor?.value as Vector4 | undefined)?.fromArray(d, at + 12);
        (uDynamicParams?.value as Vector4 | undefined)?.fromArray(d, at + 16);
        (uSubUv?.value as Vector4 | undefined)?.fromArray(d, at + 20);
      },
    };
  }

  /** The same buffers and draw range, so what a host changes in place shows. */
  private shareGeometry(): InstancedBufferGeometry {
    const { source } = this;
    const geometry = new InstancedBufferGeometry();
    for (const name in source.attributes)
      geometry.setAttribute(name, source.attributes[name]!);
    geometry.setIndex(source.index);
    geometry.drawRange = source.drawRange;
    geometry.boundingSphere = new Sphere(new Vector3(), Infinity);
    geometry.instanceCount = 0;
    return geometry;
  }

  /**
   * Three deletes the buffers of a geometry with it. These belong to the
   * source, so only what was made for this view may go.
   */
  private readonly release = (): void => {
    for (const geometry of [this.geometry, this.solidGeometry]) {
      if (!geometry) continue;
      const { attributes, index } = geometry;
      geometry.attributes = {};
      geometry.index = null;
      geometry.dispose();
      geometry.attributes = attributes;
      geometry.index = index;
    }
  };
}

/** One row of the matrix times a point. */
function along(row: Float64Array, at: number, { x, y, z }: Vector3): number {
  return row[at]! * x + row[at + 1]! * y + row[at + 2]! * z + row[at + 3]!;
}

/** A matrix times the rows of a staged one, as rows. */
function writeProduct(
  matrix: ArrayLike<number>,
  rows: Float64Array,
  from: number,
  out: Float32Array,
  to: number,
): void {
  for (let row = 0; row < 3; row++) {
    const x = matrix[row]!;
    const y = matrix[row + 4]!;
    const z = matrix[row + 8]!;
    for (let column = 0; column < 4; column++)
      out[to + row * 4 + column] =
        x * rows[from + column]! +
        y * rows[from + 4 + column]! +
        z * rows[from + 8 + column]! +
        (column === 3 ? matrix[row + 12]! : 0);
  }
}
