import {
  BufferAttribute,
  BufferGeometry,
  DynamicDrawUsage,
  Matrix4,
  Vector3,
  type Camera,
  type Object3D,
} from "three";
import {
  sampleEffectParameterCurve,
  type VfxEffectParameterCurve,
} from "../../engine/effectParameters";
import type { ParticleRibbonSettings } from "../../engine/emitterRibbon";

const EPSILON = 1e-12;

/**
 * The strip of one ribbon emitter: a Catmull-Rom curve through its points with
 * `uv.x` along by length, `uv.y` across, the normal of the face and `across`,
 * the vector over the whole width. All buffers are written in place.
 */
export class ThreeRibbonGeometry {
  readonly geometry = new BufferGeometry();
  private settings: ParticleRibbonSettings | null = null;
  private segments = 0;
  private positions = attribute(0, 3);
  private normals = attribute(0, 3);
  private uvs = attribute(0, 2);
  private spans = attribute(0, 3);
  /** x, y, z of each authored point, or of each one from the host. */
  private authored = new Float64Array(0);
  private hosted: Float64Array | null = null;
  private hostedCount = 0;
  /** x, y, z and length so far, for each cross-section. */
  private line = new Float64Array(0);
  private readonly width: VfxEffectParameterCurve = {
    mode: "linear",
    keys: [],
  };
  private dirty = true;
  private readonly eye = new Vector3();
  private readonly lastEye = new Vector3(Infinity);
  private readonly inverse = new Matrix4();
  private readonly along = new Vector3();
  private readonly toEye = new Vector3();
  private readonly across = new Vector3();
  private readonly face = new Vector3();

  /** Points of the host in place of the authored path; null gives it back. */
  setPoints(points: ArrayLike<number> | null, count: number): void {
    this.dirty = true;
    if (!points) {
      this.hosted = null;
      return;
    }
    this.hostedCount = Math.max(
      0,
      Math.min(Math.floor(count), Math.floor(points.length / 3)),
    );
    const size = this.hostedCount * 3;
    if (!this.hosted || this.hosted.length < size)
      this.hosted = new Float64Array(Math.max(size, 48));
    for (let i = 0; i < size; i++) this.hosted[i] = points[i]!;
  }

  /** Rebuilds the strip if its path, its settings or the view changed. */
  update(
    settings: ParticleRibbonSettings,
    camera: Camera,
    place: Object3D,
  ): void {
    if (settings !== this.settings) this.configure(settings);
    if (settings.faceCamera) {
      place.updateWorldMatrix(true, false);
      this.eye
        .setFromMatrixPosition(camera.matrixWorld)
        .applyMatrix4(this.inverse.copy(place.matrixWorld).invert());
      if (!this.eye.equals(this.lastEye)) this.dirty = true;
    }
    if (!this.dirty) return;
    this.dirty = false;
    this.lastEye.copy(this.eye);
    this.build(settings);
  }

  dispose(): void {
    this.geometry.dispose();
  }

  private configure(settings: ParticleRibbonSettings): void {
    this.settings = settings;
    this.dirty = true;
    this.width.keys = settings.widthCurve ?? [];
    this.authored = Float64Array.from(settings.path.points.flat());
    if (settings.segments === this.segments) return;
    this.segments = settings.segments;
    const rows = this.segments + 1;
    // New sizes need new buffers on the GPU.
    this.geometry.dispose();
    this.line = new Float64Array(rows * 4);
    this.positions = attribute(rows * 2, 3);
    this.normals = attribute(rows * 2, 3);
    this.uvs = attribute(rows * 2, 2);
    this.spans = attribute(rows * 2, 3);
    this.geometry.setAttribute("position", this.positions);
    this.geometry.setAttribute("normal", this.normals);
    this.geometry.setAttribute("uv", this.uvs);
    this.geometry.setAttribute("across", this.spans);
    const index: number[] = [];
    for (let i = 0; i < this.segments; i++) {
      const at = i * 2;
      index.push(at, at + 2, at + 1, at + 1, at + 2, at + 3);
    }
    this.geometry.setIndex(index);
  }

  private build(settings: ParticleRibbonSettings): void {
    const points = this.hosted ?? this.authored;
    const count = this.hosted ? this.hostedCount : this.authored.length / 3;
    if (count < 2) {
      this.geometry.setDrawRange(0, 0);
      return;
    }
    this.geometry.setDrawRange(0, Infinity);
    const total = this.trace(points, count, settings.path.closed);
    const { line, segments, along, across, face, toEye } = this;
    across.set(0, 0, 0);
    for (let row = 0; row <= segments; row++) {
      const at = row * 4;
      // On a closed path the direction runs on over the seam.
      const before =
        row > 0 ? row - 1 : settings.path.closed ? segments - 1 : 0;
      const after =
        row < segments ? row + 1 : settings.path.closed ? 1 : segments;
      along.set(
        line[after * 4]! - line[before * 4]!,
        line[after * 4 + 1]! - line[before * 4 + 1]!,
        line[after * 4 + 2]! - line[before * 4 + 2]!,
      );
      if (along.lengthSq() > EPSILON) along.normalize();
      else along.set(1, 0, 0);
      if (settings.faceCamera) {
        toEye.set(
          this.eye.x - line[at]!,
          this.eye.y - line[at + 1]!,
          this.eye.z - line[at + 2]!,
        );
        face.crossVectors(toEye, along);
        // Seen along its own line it keeps the last direction.
        if (face.lengthSq() > EPSILON) across.copy(face);
      }
      // Without a camera the direction is carried on from row to row, which
      // bends the strip with the curve and adds no twist of its own.
      across.addScaledVector(along, -across.dot(along));
      if (across.lengthSq() <= EPSILON) perpendicular(along, across);
      across.normalize();
      face.crossVectors(along, across);
      const u = total > 0 ? line[at + 3]! / total : row / segments;
      const width =
        settings.width *
        (this.width.keys.length
          ? sampleEffectParameterCurve(this.width, u)
          : 1);
      for (let side = 0; side < 2; side++) {
        const vertex = row * 2 + side;
        const half = (side - 0.5) * width;
        this.positions.setXYZ(
          vertex,
          line[at]! + across.x * half,
          line[at + 1]! + across.y * half,
          line[at + 2]! + across.z * half,
        );
        this.normals.setXYZ(vertex, face.x, face.y, face.z);
        this.uvs.setXY(vertex, u, side);
        this.spans.setXYZ(
          vertex,
          across.x * width,
          across.y * width,
          across.z * width,
        );
      }
    }
    this.positions.needsUpdate = true;
    this.normals.needsUpdate = true;
    this.uvs.needsUpdate = true;
    this.spans.needsUpdate = true;
  }

  /** Writes the middle of each cross-section; returns the whole length. */
  private trace(points: Float64Array, count: number, closed: boolean): number {
    const { line, segments } = this;
    const spans = closed ? count : count - 1;
    let length = 0;
    for (let row = 0; row <= segments; row++) {
      const way = (row / segments) * spans;
      const span = Math.min(spans - 1, Math.floor(way));
      const t = way - span;
      const a = neighbour(span - 1, count, closed);
      const b = neighbour(span, count, closed);
      const c = neighbour(span + 1, count, closed);
      const d = neighbour(span + 2, count, closed);
      const at = row * 4;
      for (let axis = 0; axis < 3; axis++)
        line[at + axis] = catmullRom(
          points[a * 3 + axis]!,
          points[b * 3 + axis]!,
          points[c * 3 + axis]!,
          points[d * 3 + axis]!,
          t,
        );
      if (row > 0) {
        // Math.hypot allocates.
        const x = line[at]! - line[at - 4]!;
        const y = line[at + 1]! - line[at - 3]!;
        const z = line[at + 2]! - line[at - 2]!;
        length += Math.sqrt(x * x + y * y + z * z);
      }
      line[at + 3] = length;
    }
    return length;
  }
}

function attribute(count: number, size: number): BufferAttribute {
  const result = new BufferAttribute(new Float32Array(count * size), size);
  result.setUsage(DynamicDrawUsage);
  return result;
}

function neighbour(index: number, count: number, closed: boolean): number {
  return closed
    ? (index + count) % count
    : Math.min(count - 1, Math.max(0, index));
}

function catmullRom(
  a: number,
  b: number,
  c: number,
  d: number,
  t: number,
): number {
  return (
    b +
    0.5 *
      t *
      (c - a + t * (2 * a - 5 * b + 4 * c - d + t * (3 * (b - c) + d - a)))
  );
}

function perpendicular(along: Vector3, out: Vector3): void {
  if (Math.abs(along.y) < 0.9) out.set(0, 1, 0);
  else out.set(1, 0, 0);
  out.addScaledVector(along, -out.dot(along));
}
