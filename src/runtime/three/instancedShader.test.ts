import {
  BoxGeometry,
  type DataTexture,
  Matrix4,
  Mesh,
  PerspectiveCamera,
  Scene,
  ShaderMaterial,
  Texture,
  Vector3,
  type BufferGeometry,
  type InstancedBufferGeometry,
} from "three";
import { describe, expect, it, vi } from "vitest";
import { normalizeShaderGraph } from "../schema/materials";
import { shaderBatchSource } from "./billboardBatchSources";
import { instancedShaderSource } from "./instancedShaderSource";
import { ThreeVfxRenderer } from "./renderer";
import { ThreeSurfaceBatcher } from "./surfaceBatcher";

type CountedMesh = Mesh<InstancedBufferGeometry, ShaderMaterial> & {
  count: number;
};

const graph = normalizeShaderGraph({
  id: "glow",
  name: "Glow",
  colorVersion: 1,
  blend: "normal",
  nodes: [
    { id: "p", type: "particleColor", position: { x: 0, y: 0 }, params: {} },
    {
      id: "one",
      type: "constant",
      position: { x: 0, y: 0 },
      params: { value: 1, kind: "float" },
    },
  ],
  edges: [
    {
      id: "e",
      source: "p",
      sourceHandle: "RGB",
      target: "out",
      targetHandle: "baseColor",
    },
    {
      id: "o",
      source: "one",
      sourceHandle: "out",
      target: "out",
      targetHandle: "opacity",
    },
  ],
  outputs: { baseColor: "e", opacity: "o" },
});

const texture = new Texture();

function show(
  emitter: Record<string, unknown> = {},
  render: Record<string, unknown> = {},
  geometry: BufferGeometry = new BoxGeometry(),
) {
  const camera = new PerspectiveCamera(45, 1, 0.1, 100);
  camera.position.set(0, 0, 10);
  camera.updateMatrixWorld(true);
  const scene = new Scene();
  const renderer = new ThreeVfxRenderer({
    scene,
    camera,
    materialGraphProvider: () => graph,
    textureProvider: { getTexture: () => texture },
    meshProvider: { getMeshGeometry: () => geometry },
  });
  const effect = renderer.createEffect({
    id: "many",
    targetProfile: "three-world-3d",
    emitters: [
      {
        id: "m",
        maxParticles: 20,
        duration: 1,
        loop: false,
        spawn: {
          rate: 0,
          rateValue: { mode: "constant", value: 0 },
          bursts: [
            { time: 0, count: 20, cycles: 1, interval: 0, probability: 1 },
          ],
          shape: "box",
          box: [4, 4, 4],
        },
        initializeParticle: {
          lifetime: { mode: "random", value: 1, min: 1, max: 2 },
          size: { mode: "constant", value: 1 },
        },
        modules: { color: false, size: false },
        ...emitter,
        render: {
          material: { id: "i", shaderId: "glow", paramOverrides: {} },
          texture: "dot.png",
          sortMode: "distanceFarFirst",
          ...render,
        },
      },
    ],
  });
  effect.seek(0.1);
  scene.updateMatrixWorld(true);
  const meshes = effect.root.children.filter(
    (child) => child instanceof Mesh && child.visible,
  ) as CountedMesh[];
  return { camera, scene, renderer, effect, meshes, mesh: meshes[0]! };
}

function depths(mesh: CountedMesh): number[] {
  const matrix = new Matrix4();
  return Array.from({ length: mesh.count }, (_, i) => {
    shaderBatchSource(mesh)!.load(i, matrix);
    return new Vector3()
      .setFromMatrixPosition(matrix.premultiply(mesh.matrixWorld))
      .toArray()[2]!;
  });
}

describe("instanced shader emitters", () => {
  it("draw all particles with one mesh", () => {
    const { effect, meshes, mesh } = show();
    expect(meshes).toHaveLength(1);
    expect(mesh.count).toBe(20);
    expect(mesh.geometry.instanceCount).toBe(20);
    expect(effect.stats.drawCalls).toBe(1);
    expect(effect.stats.legacyParticleDrawCalls).toBe(0);
  });

  it("follow the camera that draws them", () => {
    const { camera, scene, renderer, mesh } = show(
      {
        initializeParticle: {
          lifetime: { mode: "constant", value: 1 },
          color: { mode: "constant", color: [1, 1, 1, 0.5] },
        },
      },
      { depthTest: true },
    );
    expect(mesh.material.transparent).toBe(true);
    const draw = () =>
      mesh.onBeforeRender(
        null as never,
        scene,
        camera,
        mesh.geometry,
        mesh.material,
        null as never,
      );
    draw();
    const front = depths(mesh);
    expect(front).toEqual([...front].sort((a, b) => a - b));
    camera.position.z = -10;
    camera.rotation.y = Math.PI;
    camera.updateMatrixWorld(true);
    draw();
    expect(depths(mesh)).toEqual([...front].reverse());
    const { version } = (
      mesh.material.uniforms.nfxInstances as { value: { version: number } }
    ).value;
    draw();
    expect(mesh.material.uniforms.nfxInstances!.value.version).toBe(version);
    renderer.destroy();
  });

  it("hand the shader the matrices of single meshes, to the last digit", () => {
    const { camera, scene, effect, mesh } = show();
    camera.position.set(3.1, 2.3, 7.7);
    camera.lookAt(0.3, 0.2, 0.1);
    camera.updateMatrixWorld(true);
    effect.root.position.set(107.3, 0.7, -53.9);
    effect.root.rotation.set(0.3, 1.1, 0.2);
    scene.updateMatrixWorld(true);
    mesh.onBeforeRender(
      null as never,
      scene,
      camera,
      mesh.geometry,
      mesh.material,
      null as never,
    );
    const texture = mesh.material.uniforms.nfxInstances!.value as DataTexture;
    const drawn = texture.image.data as Float32Array;
    const stride = 40;
    for (let i = 0; i < mesh.count; i++) {
      const world = new Matrix4();
      shaderBatchSource(mesh)!.load(i, world);
      world.premultiply(mesh.matrixWorld);
      const view = world.clone().premultiply(camera.matrixWorldInverse);
      for (const [at, matrix] of [
        [0, world],
        [12, view],
      ] as const)
        expect([
          ...drawn.subarray(i * stride + at, i * stride + at + 12),
        ]).toEqual([
          ...new Float32Array(matrix.transpose().elements.slice(0, 12)),
        ]);
    }
  });

  it("keep a lone particle and a caster of shadows as single meshes", () => {
    const lone = show({ maxParticles: 1 }).mesh;
    expect(shaderBatchSource(lone)).toBeUndefined();
    const { meshes } = show({}, { castShadow: true });
    expect(meshes).toHaveLength(20);
  });

  it("use the buffers of the mesh asset and leave them to it", () => {
    const box = new BoxGeometry();
    const { renderer, mesh } = show(
      {
        mode: "mesh",
        mesh: {
          renderMode: "meshAsset",
          asset: { id: "box", type: "mesh", path: "box" },
        },
      },
      {},
      box,
    );
    const { geometry } = mesh;
    expect(geometry.getAttribute("position")).toBe(
      box.getAttribute("position"),
    );
    expect(geometry.index).toBe(box.index);
    expect(geometry.drawRange).toBe(box.drawRange);
    let left: string[] | undefined;
    geometry.addEventListener("dispose", () => {
      left = Object.keys(geometry.attributes);
    });
    const kept = vi.fn();
    box.addEventListener("dispose", kept);
    renderer.destroy();
    expect(left).toEqual([]);
    expect(kept).not.toHaveBeenCalled();
  });

  it("go through the surface batcher like single meshes", () => {
    const { camera, scene, mesh } = show();
    const batcher = new ThreeSurfaceBatcher({ parent: scene });
    batcher.beginFrame();
    const [batch] = batcher.prepare([mesh], camera);
    expect(batcher.stats.fallbacks).toBe(0);
    expect(batch!.mesh.geometry.drawRange.count).toBe(20 * 6);
    expect(mesh.visible).toBe(false);
    batcher.dispose();
    expect(mesh.visible).toBe(true);
  });
});

describe("instancedShaderSource", () => {
  const vertex =
    "uniform vec4 nfxParticleColor;\nvoid main() { gl_Position = projectionMatrix * modelViewMatrix * vec4(position, nfxParticleColor.a); }";

  it("keeps the lines of the author", () => {
    const fragment =
      "uniform float nfxParticleLife;\n#line 1 2\nvoid main() {\n  gl_FragColor = vec4(gl_FrontFacing, nfxParticleLife, 0., 1.);\n}\n";
    const made = instancedShaderSource(vertex, fragment, true)!;
    const own = made.fragmentShader.split("#line 1 2\n")[1]!.split("\n");
    expect(own).toHaveLength(4);
    expect(own[1]).toContain("(nfxInstanceFace != 0.0 || gl_FrontFacing)");
    expect(made.fragmentShader).toContain(
      "flat varying highp float nfxParticleLife;",
    );
    expect(made.fragmentShader).not.toMatch(/uniform\s+float/);
    expect(made.vertexShader).toContain("highp vec4 nfxParticleColor;");
  });

  it("refuses a shader that counts instances itself", () => {
    expect(
      instancedShaderSource(
        "void main() { gl_Position = vec4(gl_InstanceID); }",
        "void main() {}",
        false,
      ),
    ).toBeNull();
  });
});
