import {
  ClampToEdgeWrapping,
  CustomBlending,
  LinearFilter,
  LinearMipmapLinearFilter,
  MeshStandardMaterial,
  NoColorSpace,
  NormalBlending,
  PerspectiveCamera,
  RepeatWrapping,
  ShaderLib,
  ShaderMaterial,
  SRGBColorSpace,
  Texture,
  Vector2,
  Vector4,
  type Material,
  type WebGLProgramParametersWithUniforms,
  type WebGLRenderer,
} from "three";
import { describe, expect, it, vi } from "vitest";
import { normalizeParticleEffect } from "../../engine/particles";
import {
  createMaterialInstance,
  normalizeShaderGraph,
} from "../schema/materials";
import {
  codeMaterialKey,
  createCodeMaterial,
  shaderTextureView,
  ThreeProgramCache,
  type ThreeCodeMaterialOptions,
} from "./codeMaterial";
import {
  createThreeEmitterMaterial,
  createThreeTrailMaterial,
} from "./materialAdapter";

function graph(code: Record<string, unknown>, params: unknown[] = []) {
  return normalizeShaderGraph({
    id: "m",
    name: "M",
    params,
    code: { version: 1, base: "raw", state: {}, ...code },
  });
}
function create(
  code: Record<string, unknown>,
  params: unknown[] = [],
  options: ThreeCodeMaterialOptions = {},
) {
  const made = graph(code, params);
  return createCodeMaterial(made, createMaterialInstance(made, "i"), options);
}
/** What Three hands to onBeforeCompile of a standard material. */
function compile(material: Material) {
  const shader = {
    uniforms: {},
    vertexShader: ShaderLib.standard.vertexShader,
    fragmentShader: ShaderLib.standard.fragmentShader,
  } as unknown as WebGLProgramParametersWithUniforms;
  material.onBeforeCompile(shader, null as unknown as WebGLRenderer);
  return shader;
}

describe("createCodeMaterial", () => {
  it("binds host and effect uniforms by reference and own values in place", () => {
    const sun = { value: 3 };
    const age = { value: 0.5 };
    const code = create(
      { fragment: "sun age size grid nfxTime" },
      [
        { name: "sun", scope: "global" },
        { name: "age", scope: "effect" },
        { name: "size", type: "vec2", default: [1, 2] },
        { name: "grid", type: "float", count: 3, default: [1, 2, 3] },
        { name: "lost", scope: "global", default: 7 },
      ],
      { globalUniforms: { sun }, effectUniforms: { age } },
    );
    const { uniforms } = code.material as ShaderMaterial;
    expect(uniforms.sun).toBe(sun);
    expect(uniforms.age).toBe(age);
    expect(uniforms.lost!.value).toBe(7);
    const size = uniforms.size!.value as Vector2;
    expect(code.setParameter("size", [5, 6])).toBe(true);
    expect(uniforms.size!.value).toBe(size);
    expect(size.toArray()).toEqual([5, 6]);
    code.setParameter("grid", [NaN, 9]);
    expect([...(uniforms.grid!.value as Float32Array)]).toEqual([0, 9, 3]);
    expect(code.setParameter("sun", 1)).toBe(false);
    expect(sun.value).toBe(3);
    code.updateTime(2);
    expect(uniforms.nfxTime!.value).toBe(2);
  });

  it("applies the state", () => {
    const { material } = create({
      state: {
        blending: "premultiplied",
        transparent: true,
        depthTest: false,
        depthWrite: true,
        side: "back",
        polygonOffset: [-2, -8],
      },
    });
    expect(material).toMatchObject({
      blending: NormalBlending,
      premultipliedAlpha: true,
      depthTest: false,
      depthWrite: true,
      side: 1,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -8,
      forceSinglePass: true,
    });
    expect(material.blending).not.toBe(CustomBlending);
  });

  it("gives every particle its own values and shares the rest", () => {
    const code = create({ fragment: "nfxParticleColor nfxDynamic tint" }, [
      { name: "tint", type: "color" },
    ]);
    const second = code.clone() as ShaderMaterial;
    const first = code.material as ShaderMaterial;
    code.applySample(
      second,
      { r: 0.1, g: 0.2, b: 0.3, a: 0.4 },
      0.5,
      new Vector4(1, 2, 3, 4),
    );
    expect(
      (second.uniforms.nfxParticleColor!.value as Vector4).toArray(),
    ).toEqual([0.1, 0.2, 0.3, 0.4]);
    expect(
      (first.uniforms.nfxParticleColor!.value as Vector4).toArray(),
    ).toEqual([1, 1, 1, 1]);
    expect(second.uniforms.tint).toBe(first.uniforms.tint);
    expect(second.fragmentShader).toBe(first.fragmentShader);
    expect(second.customProgramCacheKey()).toBe(first.customProgramCacheKey());
  });

  it("keeps its chunks under a host hook, with or without a call to the old one", () => {
    const make = () =>
      create(
        {
          base: "standard",
          vertexChunks: { begin_vertex: "#include <begin_vertex>\nMOVED;" },
        },
        [],
      );
    const polite = make();
    const before = polite.material.onBeforeCompile;
    const key = polite.material.customProgramCacheKey();
    polite.material.onBeforeCompile = function (shader, renderer) {
      before.call(this, shader, renderer);
      shader.fragmentShader = `PAINT ${shader.fragmentShader}`;
    };
    polite.material.customProgramCacheKey = () => `${key}/paint`;
    polite.prepared(polite.material);
    const rude = make();
    rude.material.onBeforeCompile = (shader) => {
      shader.fragmentShader = `PAINT ${shader.fragmentShader}`;
    };
    rude.prepared(rude.material);
    for (const { material } of [polite, rude]) {
      const shader = compile(material);
      expect(shader.vertexShader.match(/MOVED/g)).toHaveLength(1);
      expect(shader.vertexShader).toContain("#include <begin_vertex>");
      expect(shader.fragmentShader).toMatch(/^PAINT /);
    }
    expect(polite.material.customProgramCacheKey()).toBe(`${key}/paint`);
    expect(rude.material.customProgramCacheKey()).not.toBe(key);
  });

  it("moves the shadow with the vertices and shares the uniforms", () => {
    const code = create(
      {
        base: "standard",
        vertex: "// way",
        vertexChunks: { begin_vertex: "vec3 transformed = position + way;" },
        fragmentChunks: { color_fragment: "if (way.x > 1.) discard;" },
      },
      [{ name: "way", type: "vec3" }],
    );
    const depth = code.createDepthMaterial();
    expect(code.createDistanceMaterial()).toBe(depth);
    const shader = {
      uniforms: {} as Record<string, unknown>,
      vertexShader: ShaderLib.depth.vertexShader,
      fragmentShader: ShaderLib.depth.fragmentShader,
    } as unknown as WebGLProgramParametersWithUniforms;
    depth.onBeforeCompile(shader, null as unknown as WebGLRenderer);
    expect(shader.vertexShader).toContain("position + way");
    expect(shader.vertexShader).toContain("vHighPrecisionZW = gl_Position.zw");
    expect(shader.fragmentShader).toContain("discard");
    expect(shader.uniforms.way).toBe(code.uniforms.way);
  });

  it("names chunks and params that do not fit Three's material", () => {
    const code = create(
      { base: "standard", fragmentChunks: { begin_vertex: "" } },
      [{ name: "roughness" }],
    );
    expect(code.diagnostics.map((d) => d.section)).toEqual([
      "program",
      "fragmentChunk:begin_vertex",
    ]);
    expect(code.uniforms.roughness).toBeUndefined();
    expect(code.material).toBeInstanceOf(MeshStandardMaterial);
  });

  it("changes its key with the text of an include", () => {
    const made = graph({ common: '#include "a.glsl"' });
    let text = "float a;";
    const host = { shaderIncludeProvider: () => text };
    const first = codeMaterialKey(made, host);
    expect(codeMaterialKey(made, host)).toBe(first);
    text = "float b;";
    expect(codeMaterialKey(made, host)).not.toBe(first);
    expect(codeMaterialKey(normalizeShaderGraph({}), host)).toBe("");
  });
});

describe("ThreeProgramCache", () => {
  it("retires materials instead of disposing them, a few per key", () => {
    const programCache = new ThreeProgramCache(1);
    const gone = vi.fn();
    const make = () => {
      const { material } = create({}, [], { programCache });
      material.addEventListener("dispose", gone);
      return material;
    };
    const [first, second] = [make(), make()];
    first.dispose();
    first.dispose();
    expect(gone).not.toHaveBeenCalled();
    second.dispose();
    expect(gone).toHaveBeenCalledTimes(1);
    programCache.dispose();
    expect(gone).toHaveBeenCalledTimes(2);
    make().dispose();
    expect(gone).toHaveBeenCalledTimes(3);
  });
});

describe("shaderTextureView", () => {
  it("makes one raw view per setting and leaves fitting textures alone", () => {
    const source = new Texture();
    source.colorSpace = SRGBColorSpace;
    const view = shaderTextureView(source, {
      textureWrap: "repeat",
      mipmaps: false,
    });
    expect(view).toMatchObject({
      colorSpace: NoColorSpace,
      wrapS: RepeatWrapping,
      minFilter: LinearFilter,
      generateMipmaps: false,
    });
    expect(view.source).toBe(source.source);
    expect(source.wrapS).toBe(ClampToEdgeWrapping);
    expect(
      shaderTextureView(source, { textureWrap: "repeat-u" }),
    ).toMatchObject({ wrapS: RepeatWrapping, wrapT: ClampToEdgeWrapping });
    expect(
      shaderTextureView(source, { textureWrap: "repeat-v" }),
    ).toMatchObject({ wrapS: ClampToEdgeWrapping, wrapT: RepeatWrapping });
    expect(
      shaderTextureView(source, { textureWrap: "repeat", mipmaps: false }),
    ).toBe(view);
    expect(shaderTextureView(source, { srgb: true })).toBe(source);
    expect(shaderTextureView(source, { srgb: true, flipY: true })).toBe(source);
    const upright = shaderTextureView(source, { srgb: true, flipY: false });
    expect(upright.flipY).toBe(false);
    expect(source.flipY).toBe(true);
    expect(source.minFilter).toBe(LinearMipmapLinearFilter);
    const gone = vi.fn();
    view.addEventListener("dispose", gone);
    source.dispose();
    expect(gone).toHaveBeenCalledOnce();
  });
});

describe("code materials on emitters", () => {
  const made = graph(
    {
      vertex: "void main() {}",
      fragment: "void main() {}",
      state: { blending: "additive" },
    },
    [],
  );
  const material = { id: "i", shaderId: "m" };
  const effect = normalizeParticleEffect({
    emitters: [
      {
        id: "a",
        modules: { trails: true },
        render: { material, blend: "alpha", depthTest: false },
        advanced: { trails: { material } },
      },
    ],
  });
  const options = {
    effect,
    camera: new PerspectiveCamera(),
    materialGraphProvider: () => made,
  };

  it("draws particles and ribbons with the material untouched", () => {
    const surface = createThreeEmitterMaterial(effect.emitters[0]!, options);
    const trail = createThreeTrailMaterial(effect.emitters[0]!, options)!;
    for (const resolution of [surface, trail]) {
      expect(resolution.code).toBeTruthy();
      expect(resolution.materialBlend).toBe("add");
      expect(resolution.material.depthTest).toBe(true);
      expect(resolution.material.vertexColors).toBe(false);
      expect(resolution.unsupportedFeatures).toEqual([]);
    }
  });
});
