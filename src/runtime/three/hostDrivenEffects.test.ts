import {
  BatchedMesh,
  BufferAttribute,
  BufferGeometry,
  Group,
  InstancedBufferGeometry,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  Object3D,
  PerspectiveCamera,
  PlaneGeometry,
  Scene,
  Vector3,
  Vector4,
  type Material,
  type ShaderMaterial,
  type WebGLProgramParametersWithUniforms,
  type WebGLRenderer,
} from "three";
import { describe, expect, it, vi } from "vitest";
import { normalizeParticleEffect } from "../../engine/particles";
import { normalizeShaderGraph } from "../schema/materials";
import { ThreeVfxRenderer } from "./renderer";
import type { ThreeVfxRendererOptions } from "./types";

const graph = normalizeShaderGraph({
  id: "flow",
  name: "Flow",
  params: [
    { name: "age", type: "float", default: 0, scope: "effect" },
    { name: "tint", type: "color", default: [1, 1, 1, 1], scope: "effect" },
  ],
  code: {
    version: 1,
    base: "raw",
    common: "",
    vertex:
      "void main() { gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.); }",
    fragment:
      "void main() { gl_FragColor = tint * nfxParticleColor * (age + nfxTime); }",
    state: {
      blending: "premultiplied",
      transparent: true,
      depthTest: true,
      depthWrite: false,
      side: "double",
    },
  },
});

function objectEmitter(id: string, more: Record<string, unknown> = {}) {
  return {
    id,
    object: true,
    mode: "mesh",
    mesh: { renderMode: "meshAsset", asset: null },
    timeline: { start: 0.25 },
    duration: 0.5,
    ...more,
    render: {
      material: { id: "m", shaderId: "flow" },
      ...((more.render as object) ?? {}),
    },
  };
}

function setup(
  effect: Record<string, unknown>,
  options: Partial<ThreeVfxRendererOptions> = {},
) {
  const scene = new Scene();
  const camera = new PerspectiveCamera(50, 1, 0.1, 100);
  camera.position.set(0, 0, 10);
  camera.updateMatrixWorld();
  const renderer = new ThreeVfxRenderer({
    scene,
    camera,
    materialGraphProvider: (id) => (id === "flow" ? graph : undefined),
    ...options,
  });
  const definition = normalizeParticleEffect({ id: "show", ...effect });
  const instance = renderer.createEffect(definition, {
    position: [5, 0, 0],
    rotation: [0, 1, 0],
    scale: [2, 2, 2],
  });
  const meshes = () => {
    const found: Mesh[] = [];
    scene.traverse((node) => {
      if ((node as Mesh).isMesh) found.push(node as Mesh);
    });
    return found;
  };
  return { scene, camera, renderer, instance, definition, meshes };
}

const uniformsOf = (mesh: Mesh) => (mesh.material as ShaderMaterial).uniforms;

describe("object emitters", () => {
  it("live from their start to their end at any time of an outside clock", () => {
    const { instance, meshes } = setup({ emitters: [objectEmitter("bell")] });
    instance.setRenderGeometry("bell", new PlaneGeometry());
    const mesh = meshes()[0]!;
    const shown = (time: number) => {
      instance.seek(time);
      return mesh.visible;
    };
    expect([0, 0.24, 0.25, 0.5, 0.75, 0.76, 0.3].map(shown)).toEqual([
      false,
      false,
      true,
      true,
      true,
      false,
      true,
    ]);
    expect(uniformsOf(mesh).nfxTime!.value).toBe(0.3);
    instance.pause();
    instance.advanceTo(0.7);
    expect(mesh.visible).toBe(true);
    expect(uniformsOf(mesh).nfxTime!.value).toBe(0.7);
    instance.advanceTo(0.8);
    expect(mesh.visible).toBe(false);
    expect(instance.isActive).toBe(false);
    instance.advanceTo(0.4);
    expect(mesh.visible).toBe(true);
  });

  it("repeat with a loop and finish the cycle they are in", () => {
    const { instance, meshes } = setup({
      emitters: [objectEmitter("bell", { loop: true })],
    });
    instance.setRenderGeometry("bell", new PlaneGeometry());
    instance.seek(1.4);
    const mesh = meshes()[0]!;
    expect(mesh.visible).toBe(true);
    instance.allowCompletion();
    instance.update(0.3);
    expect(mesh.visible).toBe(true);
    instance.update(0.1);
    expect(mesh.visible).toBe(false);
    expect(instance.isActive).toBe(false);
  });

  it("leave the dice of the particles beside them alone", () => {
    const sparks = {
      id: "sparks",
      spawn: { rate: 200, rateValue: { mode: "constant", value: 200 } },
    };
    const alone = setup({ emitters: [sparks] });
    const beside = setup({ emitters: [objectEmitter("bell"), sparks] });
    alone.instance.seek(0.5);
    beside.instance.seek(0.5);
    const places = (all: typeof alone) =>
      all.instance
        .getParticleDebugTransforms()
        .filter((item) => item.emitterId === "sparks")
        .map((item) => item.position);
    expect(places(alone).length).toBeGreaterThan(20);
    expect(places(beside)).toEqual(places(alone));
  });
});

describe("effect parameters", () => {
  const parameters = [
    {
      name: "age",
      type: "float",
      default: 7,
      curves: [
        {
          mode: "linear",
          keys: [
            [0, 0],
            [1, 10],
          ],
        },
      ],
    },
    { name: "tint", type: "color", default: [1, 0.5, 0, 1] },
  ];

  it("take the host, then the curve, then the default, in all emitters", () => {
    const { instance, meshes } = setup({
      parameters,
      emitters: [objectEmitter("a"), objectEmitter("b")],
    });
    const geometry = new PlaneGeometry();
    instance.setRenderGeometry("a", geometry);
    instance.setRenderGeometry("b", geometry);
    instance.seek(0.5);
    const [a, b] = meshes().map(uniformsOf);
    expect(a!.age!.value).toBe(5);
    expect(a!.age).toBe(b!.age);
    expect(a!.tint!.value).toEqual(new Vector4(1, 0.5, 0, 1));
    const color = [0, 0, 1, 0.5];
    instance.setParameter("tint", color);
    instance.setParameter("age", 3);
    color[0] = 9;
    instance.update(0.1);
    expect(b!.age!.value).toBe(3);
    expect(b!.tint!.value).toEqual(new Vector4(0, 0, 1, 0.5));
    instance.clearParameter("age");
    expect(b!.age!.value).toBeCloseTo(6);
  });

  it("warn once about a name that the effect does not have", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { instance } = setup({ parameters, emitters: [] });
    instance.setParameter("agee", 1);
    instance.setParameter("agee", 2);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it("change in place while an editor drags a slider", () => {
    const { instance, meshes, definition } = setup({
      parameters,
      slots: [{ id: "place" }],
      emitters: [objectEmitter("a", { render: { slot: "place" } })],
    });
    instance.setRenderGeometry("a", new PlaneGeometry());
    instance.seek(0.5);
    instance.setParameter("age", 3);
    const mesh = meshes()[0]!;
    const material = mesh.material;
    const edited = structuredClone(definition);
    edited.parameters![1]!.default = [0, 1, 0, 1];
    edited.slots![0]!.preview = { position: [0, 3, 0] };
    instance.updateDefinition(edited, { preserveViews: true });
    instance.update(0);
    expect(meshes()[0]).toBe(mesh);
    expect(mesh.material).toBe(material);
    expect(uniformsOf(mesh).tint!.value).toEqual(new Vector4(0, 1, 0, 1));
    expect(uniformsOf(mesh).age!.value).toBe(3);
    mesh.parent!.updateWorldMatrix(true, true);
    expect(mesh.matrixWorld.elements[13]).toBeCloseTo(6);
  });
});

describe("slots and layers", () => {
  it("bring the matrix of the host to the mesh unchanged", () => {
    const { instance, meshes, scene } = setup({
      slots: [{ id: "bell" }],
      emitters: [objectEmitter("bell", { render: { slot: "bell" } })],
    });
    instance.setRenderGeometry("bell", new PlaneGeometry());
    const world = new Matrix4()
      .makeRotationAxis(new Vector3(1, 2, 3).normalize(), 0.7)
      .setPosition(1234.567891234, 1 / 3, -9876.54321987);
    instance.setSlot("bell", world);
    instance.seek(0.3);
    scene.updateMatrixWorld();
    const mesh = meshes()[0]!;
    expect(mesh.matrixWorld.elements).toEqual(world.elements);
    // A move after the update of the effect still shows in this frame.
    world.setPosition(1, 2, 3);
    instance.setSlot("bell", world);
    scene.updateMatrixWorld();
    expect(mesh.matrixWorld.elements).toEqual(world.elements);
    instance.setSlotVisible("bell", false);
    scene.updateMatrixWorld();
    expect(mesh.parent!.visible).toBe(false);
    instance.setSlotVisible("bell", true);
    instance.setVisible(false);
    scene.updateMatrixWorld();
    expect(mesh.parent!.visible).toBe(false);
    instance.setVisible(true);
    instance.setSlot("bell", null);
    scene.updateMatrixWorld();
    expect(mesh.matrixWorld.elements).toEqual(
      instance.root.matrixWorld.elements,
    );
  });

  it("hang an emitter in the layer of the host at the place of the effect", () => {
    const world = new Group();
    world.position.set(100, 0, 0);
    const effects = new Object3D();
    const { instance, meshes, scene, renderer } = setup(
      {
        emitters: [
          objectEmitter("iron", {
            render: { layer: "world", castShadow: true, receiveShadow: true },
          }),
          objectEmitter("light", { render: { renderOrder: 20.5 } }),
          objectEmitter("lost", { render: { layer: "nowhere" } }),
        ],
      },
      { layers: { world, effects } },
    );
    scene.add(world, effects);
    for (const id of ["iron", "light", "lost"])
      instance.setRenderGeometry(id, new PlaneGeometry());
    instance.setRenderOrder(4);
    instance.seek(0.3);
    scene.updateMatrixWorld();
    const under = (root: Object3D) =>
      meshes().filter((mesh) => {
        let found = false;
        mesh.traverseAncestors((node) => (found ||= node === root));
        return found;
      });
    const [iron] = under(world);
    const [light] = under(effects);
    const [lost] = under(instance.root);
    expect(iron!.matrixWorld.elements).toEqual(
      instance.root.matrixWorld.elements,
    );
    expect([iron!.castShadow, iron!.receiveShadow]).toEqual([true, true]);
    expect([light!.castShadow, light!.renderOrder]).toEqual([false, 20.5]);
    expect(lost!.renderOrder).toBe(4);
    renderer.removeEffect(instance);
    expect(world.children.length + effects.children.length).toBe(0);
  });

  it("let the host prepare each material once and leave its own alone", () => {
    const uses: string[] = [];
    const materials = new Set<Material>();
    const { instance } = setup(
      {
        emitters: [
          objectEmitter("iron", { render: { layer: "world" } }),
          { id: "sparks", spawn: { bursts: [{ time: 0, count: 3 }], rate: 0 } },
        ],
      },
      {
        prepareMaterial(material, use) {
          expect(materials.has(material)).toBe(false);
          materials.add(material);
          uses.push(`${use.effectId}/${use.emitterId}/${use.layer}`);
        },
      },
    );
    instance.update(0.1);
    instance.update(0.3);
    expect(uses).toContain("show/iron/world");
    expect(uses).toContain("show/sparks/effects");
    const count = uses.length;
    instance.update(0.01);
    expect(uses.length).toBe(count);
  });
});

describe("shadows of mesh particles", () => {
  const particles = {
    emitters: [
      {
        id: "splash",
        mode: "mesh",
        mesh: {
          renderMode: "meshAsset",
          asset: { id: "splash", type: "mesh", path: "splash" },
        },
        timeline: { start: 0 },
        duration: 1,
        maxParticles: 4,
        spawn: {
          rate: 0,
          bursts: [
            { time: 0, count: 1 },
            { time: 0.2, count: 1 },
          ],
        },
        initializeParticle: { lifetime: { mode: "constant", value: 1 } },
        render: {
          material: { id: "m", shaderId: "flow" },
          castShadow: true,
        },
      },
    ],
  };
  const aging = (base: "raw" | "standard") =>
    normalizeShaderGraph({
      ...graph,
      code: {
        ...graph.code,
        base,
        vertex:
          base === "raw"
            ? "void main() { gl_Position = projectionMatrix * modelViewMatrix * vec4(position * nfxParticleLife + nfxDynamic.xyz * nfxParticleColor.a, 1.); }"
            : "",
        vertexChunks:
          base === "standard"
            ? {
                begin_vertex:
                  "vec3 transformed = position * nfxParticleLife + nfxDynamic.xyz * nfxParticleColor.a;",
              }
            : {},
        fragment: base === "raw" ? "void main() { gl_FragColor = tint; }" : "",
      },
    });
  const names = ["nfxParticleLife", "nfxParticleColor", "nfxDynamic"];
  /** The uniforms that the program of a material reads. */
  const compiled = (material: Material) => {
    if ((material as ShaderMaterial).isShaderMaterial)
      return (material as ShaderMaterial).uniforms;
    const shader = {
      uniforms: {},
      vertexShader: "#include <begin_vertex>",
      fragmentShader: "",
    } as unknown as WebGLProgramParametersWithUniforms;
    material.onBeforeCompile(shader, null as unknown as WebGLRenderer);
    return shader.uniforms;
  };

  it.each(["raw", "standard"] as const)(
    "keep the age of their own particle with a %s material",
    (base) => {
      const shader = aging(base);
      const geometry = new PlaneGeometry();
      const { instance, meshes, renderer } = setup(particles, {
        materialGraphProvider: () => shader,
        meshProvider: { getMeshGeometry: () => geometry },
      });
      for (let step = 0; step < 5; step++) instance.update(0.1);
      const drawn = meshes().filter((mesh) => mesh.visible && mesh.castShadow);
      expect(drawn).toHaveLength(2);
      const seen = drawn.map((mesh) => compiled(mesh.material as Material));
      const depths = drawn.map((mesh) => mesh.customDepthMaterial!);
      const shadows = depths.map(compiled);
      const lives = () =>
        shadows.map((shadow) => shadow.nfxParticleLife!.value);
      const before = lives() as number[];
      expect(before[0]).toBeGreaterThan(0);
      expect(before[1]).toBeGreaterThan(0);
      expect(before[0]).not.toBeCloseTo(before[1]!);
      drawn.forEach((mesh, index) => {
        expect(mesh.customDistanceMaterial).toBe(depths[index]);
        for (const name of names)
          expect(shadows[index]![name]).toBe(seen[index]![name]);
        // What the effect shares stays shared.
        expect(shadows[index]!.tint).toBe(shadows[0]!.tint);
      });
      // Particles still draw their shadows with one program.
      expect(depths[0]!.customProgramCacheKey()).toBe(
        depths[1]!.customProgramCacheKey(),
      );
      instance.update(0.1);
      lives().forEach((life, index) =>
        expect(life).toBeGreaterThan(before[index]!),
      );

      const disposed = depths.map((depth) => vi.spyOn(depth, "dispose"));
      renderer.removeEffect(instance);
      for (const spy of disposed) expect(spy).toHaveBeenCalledTimes(1);
    },
  );

  it("keep the age of an object, which draws with the material of the view", () => {
    const shader = aging("raw");
    const { instance, meshes, renderer } = setup(
      { emitters: [objectEmitter("bell", { render: { castShadow: true } })] },
      { materialGraphProvider: () => shader },
    );
    instance.setRenderGeometry("bell", new PlaneGeometry());
    instance.seek(0.5);
    const mesh = meshes()[0]!;
    const depth = mesh.customDepthMaterial as ShaderMaterial;
    for (const name of names)
      expect(depth.uniforms[name]).toBe(uniformsOf(mesh)[name]);
    expect(depth.uniforms.nfxParticleLife!.value).toBeCloseTo(0.5);
    const disposed = vi.spyOn(depth, "dispose");
    renderer.removeEffect(instance);
    expect(disposed).toHaveBeenCalledTimes(1);
  });
});

describe("geometry of the host", () => {
  it("is drawn by reference and swapped without a new material", () => {
    const { instance, meshes } = setup({ emitters: [objectEmitter("wings")] });
    const instanced = new InstancedBufferGeometry();
    instanced.setAttribute(
      "position",
      new BufferAttribute(new Float32Array(9), 3),
    );
    instanced.instanceCount = 4;
    instance.setRenderGeometry("wings", instanced);
    instance.seek(0.3);
    const mesh = meshes()[0]!;
    const material = mesh.material;
    expect(mesh.geometry).toBe(instanced);
    expect(instance.stats.drawCalls).toBe(1);
    const other = new BufferGeometry();
    instance.setRenderGeometry("wings", other);
    expect(mesh.geometry).toBe(other);
    instance.update(0.1);
    expect(meshes()[0]).toBe(mesh);
    expect(mesh.material).toBe(material);
    instance.setRenderGeometry("wings", null);
    instance.update(0.01);
    expect(mesh.visible).toBe(false);
  });

  it("can come as a whole mesh, which is lent and given back", () => {
    const world = new Group();
    const effect = {
      slots: [{ id: "place" }],
      emitters: [
        objectEmitter("stones", {
          render: {
            slot: "place",
            layer: "world",
            castShadow: true,
            renderOrder: 7,
          },
        }),
      ],
    };
    const { instance, scene, definition, renderer } = setup(effect, {
      layers: { world },
    });
    scene.add(world);
    const authored = new PlaneGeometry();
    instance.setRenderGeometry("stones", authored);
    const material = new MeshBasicMaterial();
    const batch = new BatchedMesh(3, 30, 60, material);
    batch.addInstance(batch.addGeometry(new PlaneGeometry()));
    const { geometry } = batch;
    const disposed = vi.fn();
    for (const item of [batch, geometry, material])
      (item as Material).addEventListener("dispose", disposed);
    instance.setRenderMesh("stones", batch);
    const drawn = () => {
      const [anchor] = world.children;
      expect(anchor!.children).toHaveLength(1);
      return anchor!.children[0] as Mesh;
    };
    const slot = new Matrix4().makeRotationX(1).setPosition(1 / 3, 2, 3);
    instance.setSlot("place", slot);
    instance.seek(0.1);
    expect(batch.visible).toBe(false);
    instance.seek(0.3);
    scene.updateMatrixWorld();
    expect(drawn()).toBe(batch);
    expect(batch.visible).toBe(true);
    expect(batch.geometry).toBe(geometry);
    expect(batch.material).not.toBe(material);
    expect(batch.matrixWorld.elements).toEqual(slot.elements);
    expect([batch.castShadow, batch.renderOrder]).toEqual([true, 7]);
    expect(batch.customDepthMaterial).toBeDefined();
    expect(batch.frustumCulled).toBe(true);

    // A new view takes the same mesh over.
    const lent = batch.material;
    const edited = structuredClone(definition);
    delete edited.emitters[0]!.render.castShadow;
    instance.updateDefinition(edited, { preserveViews: true });
    instance.seek(0.3);
    expect(drawn()).toBe(batch);
    expect(batch.material).not.toBe(lent);
    expect(batch.castShadow).toBe(false);

    instance.setRenderMesh("stones", null);
    instance.update(0);
    expect(drawn().geometry).toBe(authored);
    expect(drawn().visible).toBe(true);
    expect(batch.parent).toBeNull();
    expect(batch.material).toBe(material);
    expect(batch.customDepthMaterial).toBeUndefined();
    expect([batch.visible, batch.renderOrder]).toEqual([true, 0]);

    instance.setRenderMesh("stones", batch);
    renderer.removeEffect(instance);
    expect(batch.parent).toBeNull();
    expect(batch.material).toBe(material);
    expect(disposed).not.toHaveBeenCalled();
  });
});

describe("ribbons", () => {
  const ribbon = {
    path: {
      points: [
        [0, 0, 0],
        [1, 0, 0],
        [3, 0, 0],
      ],
    },
    segments: 8,
    width: 0.5,
    widthCurve: [
      [0, 1],
      [1, 0],
    ],
    faceCamera: false,
  };

  it("lie along the path and take points of the host in place", () => {
    const { instance, meshes } = setup({
      emitters: [objectEmitter("cut", { timeline: { start: 0 }, ribbon })],
    });
    instance.update(0);
    const { geometry } = meshes()[0]!;
    const position = geometry.getAttribute("position") as BufferAttribute;
    const uv = geometry.getAttribute("uv") as BufferAttribute;
    const row = (index: number) => {
      const a = new Vector3().fromBufferAttribute(position, index * 2);
      const b = new Vector3().fromBufferAttribute(position, index * 2 + 1);
      return { width: a.distanceTo(b), middle: a.add(b).multiplyScalar(0.5) };
    };
    expect(row(0).width).toBeCloseTo(0.5);
    expect(row(8).width).toBeCloseTo(0);
    expect(row(4).middle.x).toBeCloseTo(1);
    expect(row(8).middle.x).toBeCloseTo(3);
    expect(uv.getX(4 * 2)).toBeCloseTo(1 / 3, 1);
    expect([uv.getY(0), uv.getY(1)]).toEqual([0, 1]);
    const { array, version } = position;
    instance.setRibbon("cut", [0, 0, 0, 0, 9, 0, 5, 5, 5], 2);
    instance.update(0.1);
    expect(position.array).toBe(array);
    expect(position.version).toBeGreaterThan(version);
    expect(row(8).middle.y).toBeCloseTo(9);
    instance.setRibbon("cut", [], 0);
    instance.update(0.1);
    expect(geometry.drawRange.count).toBe(0);
    instance.setRibbon("cut", null);
    instance.update(0.1);
    expect(row(8).middle.x).toBeCloseTo(3);
  });

  it("turn their face to the camera, also in a slot, and close without a gap", () => {
    const { instance, meshes, scene, camera } = setup({
      slots: [{ id: "place" }],
      emitters: [
        objectEmitter("ring", {
          timeline: { start: 0 },
          render: { slot: "place" },
          ribbon: {
            path: {
              points: [
                [1, 0, 0],
                [0, 0, 1],
                [-1, 0, 0],
                [0, 0, -1],
              ],
              closed: true,
            },
            segments: 32,
            width: 0.2,
          },
        }),
      ],
    });
    instance.setSlot(
      "place",
      new Matrix4().makeRotationZ(1).setPosition(1, 2, 3),
    );
    instance.update(0.1);
    scene.updateMatrixWorld();
    const mesh = meshes()[0]!;
    const position = mesh.geometry.getAttribute("position");
    const normal = mesh.geometry.getAttribute("normal");
    for (let i = 0; i < position.count; i++) {
      const place = new Vector3()
        .fromBufferAttribute(position, i)
        .applyMatrix4(mesh.matrixWorld);
      const face = new Vector3()
        .fromBufferAttribute(normal, i)
        .transformDirection(mesh.matrixWorld);
      expect(face.dot(camera.position.clone().sub(place))).toBeGreaterThan(0);
    }
    const first = new Vector3().fromBufferAttribute(position, 0);
    const last = new Vector3().fromBufferAttribute(position, 64);
    expect(first.distanceTo(last)).toBeLessThan(1e-6);
  });
});

describe("slot animator", () => {
  const slots = [
    {
      id: "child",
      parentId: "rock",
      preview: { position: [1, 2, 0], scale: [-1, 1, 1] },
    },
    {
      id: "rock",
      animation: {
        "position.y": {
          mode: "linear",
          keys: [
            [0, 5],
            [0.5, 0],
            [0.5, -0.05],
            [1, -0.05],
          ],
        },
        "rotation.z": {
          mode: "linear",
          keys: [
            [0, 0],
            [1, 180],
          ],
        },
        "pivot.x": {
          mode: "linear",
          keys: [
            [0, 0],
            [1, 2],
          ],
        },
        visible: {
          mode: "step",
          keys: [
            [0, 1],
            [0.6, 0],
            [0.8, 1],
          ],
        },
      },
    },
  ];
  const emitters = [
    objectEmitter("body", { render: { slot: "child", layer: "solid" } }),
  ];
  const child = new Matrix4().makeScale(-1, 1, 1).setPosition(1, 2, 0);

  it("samples the moving pivot, signed child and contact step independently of draw layer", () => {
    const layer = new Group();
    layer.position.set(40, 55, 2);
    const { instance, scene } = setup(
      { slots, emitters },
      { layers: { solid: layer } },
    );
    scene.add(layer);
    instance.setRenderGeometry("body", new PlaneGeometry());
    instance.pause();
    instance.advanceTo(0.5);
    scene.updateMatrixWorld();
    const expected = instance.root.matrixWorld
      .clone()
      .multiply(new Matrix4().makeTranslation(1, -0.05, 0))
      .multiply(new Matrix4().makeRotationZ(Math.PI / 2))
      .multiply(new Matrix4().makeTranslation(-1, 0, 0))
      .multiply(child);
    const out = new Matrix4();
    expect(instance.getSlotMatrixWorld("child", out)).toBe(true);
    expect(out.determinant()).toBeLessThan(0);
    out.elements.forEach((v, i) =>
      expect(v).toBeCloseTo(expected.elements[i], 10),
    );
    const anchor = layer.children[0]!;
    expect(anchor.matrixWorld.elements).toEqual(out.elements);
    instance.advanceTo(0.6);
    scene.updateMatrixWorld();
    expect(anchor.visible).toBe(false);
    expect(instance.isSlotVisible("child")).toBe(false);
    instance.setSlotVisible("child", true);
    expect(instance.isSlotVisible("child")).toBe(false);
    instance.seek(0.8);
    expect(instance.isSlotVisible("child")).toBe(true);
    instance.advanceTo(0.5);
    scene.updateMatrixWorld();
    expect(anchor.matrixWorld.elements).toEqual(out.elements);
    expect(anchor.visible).toBe(true);
  });

  it("applies late host changes through descendants, releases to the current curve and clears pooled holds", () => {
    const { instance, scene, meshes } = setup({ slots, emitters });
    instance.setRenderGeometry("body", new PlaneGeometry());
    instance.seek(0.5);
    const mesh = meshes()[0]!;
    const original = new Matrix4();
    instance.getSlotMatrixWorld("child", original);
    const hold = new Matrix4().makeTranslation(21, 34, 0);
    const patch = { "position.x": 10 };
    instance.setSlotLocal("child", patch);
    patch["position.x"] = 42;
    instance.setSlot("rock", hold);
    hold.identity();
    scene.updateMatrixWorld();
    expect(mesh.matrixWorld.elements).toEqual(
      new Matrix4().makeScale(-1, 1, 1).setPosition(31, 36, 0).elements,
    );
    instance.setSlotLocal("child", { "position.z": 7 });
    scene.updateMatrixWorld();
    expect(mesh.matrixWorld.elements).toEqual(
      new Matrix4().makeScale(-1, 1, 1).setPosition(22, 36, 7).elements,
    );
    instance.setSlot("child", hold);
    instance.setSlotVisible("rock", false);
    scene.updateMatrixWorld();
    expect(mesh.matrixWorld.elements).toEqual(hold.elements);
    expect(mesh.parent!.visible).toBe(false);
    instance.clearSlotOverrides();
    scene.updateMatrixWorld();
    expect(mesh.matrixWorld.elements).toEqual(original.elements);
    expect(mesh.parent!.visible).toBe(true);
    instance.setSlot("rock", hold);
    instance.update(0.1);
    instance.setSlot("rock", null);
    expect(instance.isSlotVisible("child")).toBe(false);
    instance.seek(0.5);
    scene.updateMatrixWorld();
    expect(mesh.matrixWorld.elements).toEqual(original.elements);
  });

  it("honors the effect start offset and reproduces the same absolute pose after looping", () => {
    const { renderer } = setup({ emitters: [] });
    const pose = new Matrix4();
    const instance = renderer.createEffect(
      { slots, emitters },
      { timeSeconds: 10 },
    );
    instance.update(0.5);
    instance.getSlotMatrixWorld("child", pose);
    const initial = pose.clone();
    for (const hz of [30, 60, 120]) {
      instance.restart();
      for (let tick = 0; tick < hz / 2; tick++)
        instance.advanceTo((tick + 1) / hz);
      instance.getSlotMatrixWorld("child", pose);
      expect(pose.elements).toEqual(initial.elements);
    }
  });

  it("keeps hold identity on hot reload and rejects malformed parent graphs", () => {
    const { instance, scene, meshes } = setup({ slots, emitters });
    instance.setRenderGeometry("body", new PlaneGeometry());
    instance.seek(0.5);
    const mesh = meshes()[0]!;
    instance.setSlot("rock", new Matrix4().makeTranslation(10, 0, 0));
    const updated = [
      { id: "child", parentId: "rock", preview: { position: [2, 0, 0] } },
      { id: "rock" },
    ];
    instance.updateDefinition(
      { slots: updated, emitters },
      { preserveViews: true },
    );
    instance.update(0);
    scene.updateMatrixWorld();
    expect(meshes()[0]).toBe(mesh);
    expect(mesh.matrixWorld.elements[12]).toBeCloseTo(12);
    expect(() =>
      instance.updateDefinition({
        slots: [
          { id: "a", parentId: "b" },
          { id: "b", parentId: "a" },
        ],
      }),
    ).toThrow(/cycle/i);
    expect(() =>
      instance.updateDefinition({ slots: [{ id: "a", parentId: "gone" }] }),
    ).toThrow(/unknown parent/i);
    instance.update(0);
    scene.updateMatrixWorld();
    expect(mesh.matrixWorld.elements[12]).toBeCloseTo(12);
    instance.updateDefinition(
      { slots: [{ id: "child" }], emitters },
      { preserveViews: true },
    );
    expect(instance.getSlotMatrixWorld("rock", new Matrix4())).toBe(false);
  });

  it("rebinds a removed then restored slot even before an intervening draw", () => {
    const { instance, scene, meshes } = setup({ slots, emitters });
    instance.setRenderGeometry("body", new PlaneGeometry());
    instance.seek(0.5);
    instance.setSlot("child", new Matrix4().makeTranslation(888, 0, 0));
    instance.updateDefinition({ emitters: [] }, { preserveViews: true });
    instance.updateDefinition({ slots, emitters }, { preserveViews: true });
    instance.update(0);
    scene.updateMatrixWorld();
    const out = new Matrix4();
    instance.getSlotMatrixWorld("child", out);
    expect(meshes()[0]!.matrixWorld.elements).toEqual(out.elements);
  });

  it("releases host uniform holds to component values, then to the current curve", () => {
    const { instance, meshes } = setup({
      parameters: [
        {
          name: "age",
          type: "float",
          default: 0,
          curves: [
            {
              mode: "linear",
              keys: [
                [0, 0],
                [1, 1],
              ],
            },
          ],
        },
        { name: "tint", type: "color", default: [1, 1, 1, 1] },
      ],
      emitters: [objectEmitter("body")],
    });
    instance.setRenderGeometry("body", new PlaneGeometry());
    const uniforms = uniformsOf(meshes()[0]!);
    instance.setComponentParameter("age", 3);
    instance.seek(0.35);
    expect(uniforms.age!.value).toBe(3);
    instance.setParameter("age", 5);
    instance.setComponentParameter("age", 4);
    instance.advanceTo(0.6);
    expect(uniforms.age!.value).toBe(5);
    instance.clearParameter("age");
    expect(uniforms.age!.value).toBe(4);
    instance.setComponentParameter("age", null);
    expect(uniforms.age!.value).toBeCloseTo(0.6);
    const tint = [1, 0.2, 0.3, 0.4];
    instance.setComponentParameter("tint", tint);
    tint[0] = 0;
    instance.setParameter("tint", [0, 0, 0, 1]);
    instance.clearParameter("tint");
    expect(uniforms.tint!.value).toEqual(new Vector4(1, 0.2, 0.3, 0.4));
    instance.setComponentParameter("tint", null);
    expect(uniforms.tint!.value).toEqual(new Vector4(1, 1, 1, 1));
  });
});
