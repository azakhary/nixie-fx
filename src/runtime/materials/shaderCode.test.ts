import { describe, expect, it } from "vitest";
import { normalizeParticleEffect } from "../../engine/particles";
import { collectParticleShaderIncludeRefs } from "../assets/shaderRefs";
import { collectParticleTextureRefs } from "../assets/textureRefs";
import { validateVfxAuthoringEffect } from "../schema/validation";
import {
  createMaterialInstance,
  normalizeShaderGraph,
  resolveMaterialParamValue,
  serializeShaderGraph,
  type MaterialShaderCode,
  type ShaderGraph,
} from "../schema/materials";
import { compileMaterial } from "./compileMaterial";
import {
  assembleShaderCode,
  parseShaderLog,
  replaceShaderChunks,
  shaderIncludePaths,
} from "./shaderCode";

const state = {
  blending: "premultiplied",
  transparent: true,
  depthTest: true,
  depthWrite: false,
  side: "double",
};
function codeGraph(
  code: Record<string, unknown>,
  params: unknown[] = [],
): ShaderGraph & { code: MaterialShaderCode } {
  return normalizeShaderGraph({
    id: "glow",
    name: "Glow",
    params,
    code: { version: 1, base: "raw", state, ...code },
  }) as ShaderGraph & { code: MaterialShaderCode };
}

describe("code materials: schema", () => {
  it("round-trips the source exactly, whitespace included", () => {
    const file = {
      id: "m",
      name: "M",
      blend: "normal",
      nodes: [],
      edges: [],
      params: [
        {
          name: "bones",
          type: "vec4",
          group: "Shape",
          default: [1, 2, 3, 4, 5, 6, 7, 8],
          scope: "effect",
          count: 2,
        },
        {
          name: "sheet",
          type: "texture",
          group: "Shape",
          default: "a/b.png",
          textureWrap: "repeat-u",
          filter: "linear",
          mipmaps: false,
          anisotropy: 4,
          flipY: false,
          srgb: true,
        },
      ],
      outputs: {},
      code: {
        version: 1,
        base: "standard",
        common: "\n  // tail \n\n",
        vertex: "\tattribute float a;\r\n",
        fragment: "",
        vertexChunks: { begin_vertex: " x\n" },
        attributes: [{ name: "a", type: "float", instanced: true }],
        defines: { COUNT: "7" },
        state: { ...state, polygonOffset: [-2, -8], forceSinglePass: true },
        standard: { roughness: 0.85, emissive: [0.1, 0.2, 0.3, 1] },
      },
    };
    expect(serializeShaderGraph(normalizeShaderGraph(file))).toEqual(file);
  });

  it("leaves a graph without code as it was", () => {
    const out = serializeShaderGraph(
      normalizeShaderGraph({ id: "g", name: "G", params: [{ name: "a" }] }),
    );
    expect(Object.keys(out)).toEqual([
      "id",
      "name",
      "blend",
      "nodes",
      "edges",
      "params",
      "outputs",
    ]);
    expect(out.params).toEqual([
      { name: "a", type: "float", group: "Parameters", default: 0 },
    ]);
  });

  it("resolves array params with their count", () => {
    const graph = codeGraph({}, [
      { name: "h", type: "float", count: 6, default: [1, 2] },
    ]);
    const instance = createMaterialInstance(graph, "i");
    expect(resolveMaterialParamValue(graph, instance, "h")).toEqual([
      1, 2, 0, 0, 0, 0,
    ]);
    instance.paramOverrides.h = [9, 8, 7, 6, 5, 4];
    expect(resolveMaterialParamValue(graph, instance, "h")).toEqual([
      9, 8, 7, 6, 5, 4,
    ]);
  });
});

describe("code materials: assembly", () => {
  it("declares params and built-ins where they are named, unless the author did", () => {
    const graph = codeGraph(
      {
        vertex: "uniform float age;\nvoid main() { age; heights[0]; }",
        fragment:
          "varying vec3 eye; // tint\nvoid main() { age; nfxTime; sheet; }",
      },
      [
        { name: "age", type: "float" },
        { name: "heights", type: "float", count: 121 },
        { name: "eye", type: "vec3" },
        { name: "tint", type: "color" },
        { name: "sheet", type: "texture" },
      ],
    );
    const { vertex, fragment, builtins } = assembleShaderCode(graph);
    expect(vertex.match(/uniform [^;]+;/g)).toEqual([
      "uniform float heights[121];",
      "uniform float age;",
    ]);
    expect(fragment.match(/uniform [^;]+;/g)).toEqual([
      "uniform float nfxTime;",
      "uniform float age;",
      "uniform sampler2D sheet;",
    ]);
    expect([...builtins]).toEqual(["nfxTime"]);
  });

  it("includes a file once per stage and names cycles and missing files at their line", () => {
    const files: Record<string, string> = {
      "lib/a.glsl": '#include "lib/b.glsl"\nfloat a;',
      "lib/b.glsl": 'float b;\n#include "lib/a.glsl"',
    };
    const graph = codeGraph({
      common: '#include "lib/a.glsl"\n#include "./lib/b.glsl"',
      fragment:
        '/*\n#include "no.glsl"\n*/\n// #include "no.glsl"\n#include "gone.glsl"',
    });
    const { vertex, includes, diagnostics } = assembleShaderCode(
      graph,
      (path) => files[path],
    );
    expect(vertex.match(/float b;/g)).toHaveLength(1);
    expect(includes).toEqual(["lib/a.glsl", "lib/b.glsl"]);
    expect(diagnostics.map((d) => [d.section, d.line, d.message])).toEqual([
      [
        "include:lib/b.glsl",
        2,
        "Include cycle: lib/a.glsl -> lib/b.glsl -> lib/a.glsl.",
      ],
      ["fragment", 5, 'Include "gone.glsl" was not found.'],
    ]);
    expect(
      shaderIncludePaths('#include "../out.glsl"\n#include <common>'),
    ).toEqual([]);
  });

  it("maps a compiler log to the section and line of the author", () => {
    const { sources } = assembleShaderCode(
      codeGraph({ common: '#include "n.glsl"' }),
      () => "float n;",
    );
    expect(
      parseShaderLog(
        "glow",
        `ERROR: ${sources.indexOf("include:n.glsl")}:4: 'x' : undeclared identifier\nERROR: 0:90: '' : syntax error\n\0`,
        sources,
      ).map((d) => [d.section, d.line, d.message]),
    ).toEqual([
      ["include:n.glsl", 4, "'x' : undeclared identifier"],
      ["program", 0, "'' : syntax error"],
    ]);
  });

  it("replaces chunks in one pass and reports unknown ones", () => {
    const missing: string[] = [];
    const out = replaceShaderChunks(
      "#include <a>\n#include <b>",
      { a: "#include <a>\n#include <b>", b: "$& own", c: "" },
      (name) => missing.push(name),
    );
    expect(out).toBe("\n#include <a>\n#include <b>\n\n$& own");
    expect(missing).toEqual(["c"]);
  });

  it("reports params that cannot be uniforms", () => {
    const graph = codeGraph({}, [
      { name: "My Tint" },
      { name: "gl_x" },
      { name: "a" },
      { name: "a" },
    ]);
    expect(assembleShaderCode(graph).diagnostics.map((d) => d.message)).toEqual(
      [
        'Param "My Tint" is not usable as a uniform name.',
        'Param "gl_x" is not usable as a uniform name.',
        'Param "a" exists twice.',
      ],
    );
  });
});

describe("code materials: dependencies and support", () => {
  const graph = codeGraph({ common: '#include "lib/a.glsl"' }, [
    { name: "sheet", type: "texture", default: "sheet.png" },
    { name: "marks", type: "texture", default: "marks.png" },
  ]);
  const effect = normalizeParticleEffect({
    id: "e",
    name: "E",
    emitters: [
      {
        id: "a",
        render: {
          material: {
            id: "i",
            shaderId: "glow",
            paramOverrides: { marks: "other.png" },
          },
        },
      },
    ],
  });
  const materialGraphProvider = () => graph;

  it("finds textures of params and includes of includes", () => {
    expect(
      collectParticleTextureRefs(effect, { materialGraphProvider }).map(
        (ref) => ref.path,
      ),
    ).toEqual(["sheet.png", "other.png"]);
    expect(
      collectParticleShaderIncludeRefs(effect, {
        materialGraphProvider,
        shaderIncludeProvider: (path) =>
          path === "lib/a.glsl" ? '#include "lib/b.glsl"' : undefined,
      }),
    ).toEqual([
      { type: "shaderInclude", id: "lib/a.glsl", path: "lib/a.glsl" },
      { type: "shaderInclude", id: "lib/b.glsl", path: "lib/b.glsl" },
    ]);
  });

  it("is unsupported outside Three WebGL and blocks on broken source", () => {
    const artifact = compileMaterial(graph, createMaterialInstance(graph, "i"));
    expect(artifact.tier).toBe("tier3-defer");
    expect(artifact.diagnostics[0]).toContain("WebGLRenderer");
    const result = validateVfxAuthoringEffect(effect, {
      materialGraphs: { glow: graph },
      shaderIncludes: {},
    });
    expect(result.blockers.map((b) => b.code)).toContain(
      "material-shader-code",
    );
    expect(
      [...result.warnings, ...result.infos].find(
        (issue) => issue.code === "material-shader-backend",
      )?.backend,
    ).toBe("pixi2d");
    const fine = validateVfxAuthoringEffect(effect, {
      materialGraphs: { glow: graph },
      shaderIncludes: { "lib/a.glsl": "" },
    });
    expect(fine.blockers.filter((b) => b.code.startsWith("material"))).toEqual(
      [],
    );
  });
});
