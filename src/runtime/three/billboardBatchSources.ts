import type {
  BufferGeometry,
  Camera,
  InstancedMesh,
  Matrix4,
  Object3D,
  ShaderMaterial,
} from "three";

export type BillboardBatchSource = InstancedMesh<
  BufferGeometry,
  ShaderMaterial
>;
// Only runtime-owned, texture-only billboard views have this buffer contract.
// Hosts never need to inspect emitterViews or private simulation state.
const sources = new WeakSet<Object3D>();
export function registerBillboardBatchSource(mesh: BillboardBatchSource): void {
  sources.add(mesh);
}
export function isBillboardBatchSource(
  object: Object3D,
): object is BillboardBatchSource {
  return sources.has(object);
}

/** Many particles with a ShaderMaterial in one mesh, for the surface batcher. */
export interface ShaderBatchSource {
  /** The material as it is for a single particle, graph uniforms included. */
  readonly template: ShaderMaterial;
  /** 2 when every particle shows its back faces before its front faces. */
  passes(): number;
  /** Painter's order for this camera, or by distance without one. */
  arrange(camera: Camera | null): void;
  /** Local matrix and uniforms of the particle at this place in the order. */
  load(index: number, matrix: Matrix4): void;
}
const shaderSources = new WeakMap<Object3D, ShaderBatchSource>();
export function registerShaderBatchSource(
  mesh: Object3D,
  source: ShaderBatchSource,
): void {
  shaderSources.set(mesh, source);
}
export function shaderBatchSource(
  object: Object3D,
): ShaderBatchSource | undefined {
  return shaderSources.get(object);
}
/** How many particles one mesh draws. */
export function batchSourceCount(object: Object3D): number {
  return sources.has(object) || shaderSources.has(object)
    ? (object as BillboardBatchSource).count
    : 1;
}
