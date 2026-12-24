import {
  AdditiveBlending,
  BackSide,
  ClampToEdgeWrapping,
  DoubleSide,
  FrontSide,
  LinearFilter,
  LinearMipmapLinearFilter,
  MeshDepthMaterial,
  MeshStandardMaterial,
  NearestFilter,
  NearestMipmapLinearFilter,
  NoBlending,
  NoColorSpace,
  NormalBlending,
  RepeatWrapping,
  ShaderLib,
  ShaderMaterial,
  SRGBColorSpace,
  Vector2,
  Vector3,
  Vector4,
  type Blending,
  type IUniform,
  type Material,
  type Side,
  type Texture,
  type WebGLProgramParametersWithUniforms,
  type WebGLRenderer,
} from "three";
import type { MaterialInstance } from "../../engine/materialInstance";
import { createTextureAssetRef } from "../assets/textureRefs";
import {
  assembleShaderCode,
  isShaderIdentifier,
  parseShaderLog,
  replaceShaderChunks,
  SHADER_CODE_BUILTINS,
  type AssembledShaderCode,
  type ShaderCodeDiagnostic,
  type ShaderIncludeProvider,
} from "../materials/shaderCode";
import {
  materialParamChannels,
  resolveMaterialParamValue,
  type MaterialParam,
  type MaterialParamDefault,
  type MaterialShaderCode,
  type ShaderGraph,
} from "../schema/materials";
import type { ThreeProgramCache } from "./programCache";
import { cloneTextureView } from "./textureViews";

export { ThreeProgramCache } from "./programCache";

export type ThreeUniform = { value: unknown };

/** What came out of compiling one shader. No diagnostics: it is fine. */
export interface ThreeShaderReport {
  shaderId: string;
  diagnostics: ShaderCodeDiagnostic[];
}

/** The parts of the host that code materials use. */
export interface ThreeCodeMaterialHost {
  /** Text of a `.glsl` file by its path from the asset root. */
  shaderIncludeProvider?: ShaderIncludeProvider;
  /** Uniform objects for params with scope "global". Used as they are, never cloned. */
  globalUniforms?: Readonly<Record<string, ThreeUniform>>;
  /** Uniform objects of one effect instance: its parameters by name, and `nfxTime`. */
  effectUniforms?: Readonly<Record<string, ThreeUniform>>;
  /**
   * Called for every program of a code material, right after its first compile.
   * Setting it makes the runtime wait for that compile; leave it out in a game.
   */
  onShaderDiagnostics?: (report: ThreeShaderReport) => void;
  /** Keeps programs between two casts. */
  programCache?: ThreeProgramCache;
}

export interface ThreeCodeMaterialOptions extends ThreeCodeMaterialHost {
  textureProvider?: {
    getTexture(
      ref: ReturnType<typeof createTextureAssetRef>,
    ): Texture | null | undefined;
  };
  /** Separates materials that are drawn differently in the program cache. */
  cacheKey?: string;
}

export interface ThreeCodeMaterialBinding {
  readonly base: MaterialShaderCode["base"];
  /** The material as it was made. */
  readonly material: ShaderMaterial | MeshStandardMaterial;
  /** Uniform objects by name, shared by every clone and by the depth material. */
  readonly uniforms: Readonly<Record<string, ThreeUniform>>;
  readonly usesTime: boolean;
  readonly usesParticle: boolean;
  /** Problems found before any compile: missing includes, bad names. */
  readonly diagnostics: readonly ShaderCodeDiagnostic[];
  /** Overwrites the value of a param in place. False when there is no such param. */
  setParameter(
    name: string,
    value: number | boolean | ArrayLike<number>,
  ): boolean;
  /** Writes `nfxTime`, unless the instance feeds it through `effectUniforms`. */
  updateTime(timeSeconds: number): void;
  /** Writes the `nfxParticle*` uniforms of one material. */
  applySample(
    material: Material,
    color: { r: number; g: number; b: number; a: number },
    life: number,
    dynamic: Vector4,
  ): void;
  /** One more particle: same program, same uniform objects, its own `nfxParticle*`. */
  clone(material?: Material): ShaderMaterial | MeshStandardMaterial;
  /** Call after a host hook has changed the material. Keeps the chunks in place. */
  prepared(material: Material): void;
  /**
   * Shadow pass with the vertices of the author, for `target` or the material of
   * the binding. Made once, shares its uniforms and goes with it.
   */
  createDepthMaterial(target?: Material): Material;
  createDistanceMaterial(target?: Material): Material;
  /** Reports compile results of a material that was derived from this one. */
  watch(material: Material): void;
}

interface BuiltCode {
  assembled: AssembledShaderCode;
  /** Same key, same program source. */
  key: string;
  /** Another one for every build. */
  viewKey: string;
  files: [path: string, text: string | undefined][];
}

type CodeGraph = ShaderGraph & { code: MaterialShaderCode };

const builtCode = new WeakMap<ShaderGraph, BuiltCode>();

/** Graphs are immutable snapshots. Includes are compared, for an editor that changes them. */
function buildCode(
  graph: CodeGraph,
  provider: ShaderIncludeProvider | undefined,
): BuiltCode {
  const known = builtCode.get(graph);
  if (known && sameFiles(known, provider)) return known;
  const files = new Map<string, string | undefined>();
  const assembled = assembleShaderCode(graph, (path) => {
    const text = provider?.(path);
    files.set(path, text);
    return text;
  });
  const built: BuiltCode = {
    assembled,
    key: textKey(
      JSON.stringify([
        graph.code.base,
        assembled.vertex,
        assembled.fragment,
        assembled.vertexChunks,
        assembled.fragmentChunks,
        graph.code.defines,
      ]),
    ),
    viewKey: `code:${nextBuildId++}`,
    files: [...files],
  };
  builtCode.set(graph, built);
  return built;
}

function sameFiles(
  built: BuiltCode,
  provider: ShaderIncludeProvider | undefined,
): boolean {
  for (const file of built.files)
    if (provider?.(file[0]) !== file[1]) return false;
  return true;
}

/** Two independent 32 bit hashes and the length. */
function textKey(text: string): string {
  let a = 0xdeadbeef,
    b = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 2654435761);
    b = Math.imul(b ^ c, 1597334677);
  }
  return `${(a >>> 0).toString(36)}${(b >>> 0).toString(36)}${text.length.toString(36)}`;
}

let nextBuildId = 1;

/**
 * Identity of a code material for a view key: changes with the graph object and
 * with the text of its includes. "" for a graph without code. Cheap per frame.
 */
export function codeMaterialKey(
  graph: ShaderGraph | undefined,
  host: Pick<ThreeCodeMaterialHost, "shaderIncludeProvider">,
): string {
  if (!graph?.code) return "";
  return buildCode(graph as CodeGraph, host.shaderIncludeProvider).viewKey;
}

const BLENDING: Record<MaterialShaderCode["state"]["blending"], Blending> = {
  none: NoBlending,
  normal: NormalBlending,
  additive: AdditiveBlending,
  // With premultipliedAlpha this is One, OneMinusSrcAlpha.
  premultiplied: NormalBlending,
};
const SIDE: Record<MaterialShaderCode["state"]["side"], Side> = {
  double: DoubleSide,
  front: FrontSide,
  back: BackSide,
};

/** Creates the material of a graph with `code`. One per emitter; `clone` for more particles. */
export function createCodeMaterial(
  graph: ShaderGraph,
  instance: MaterialInstance,
  options: ThreeCodeMaterialOptions = {},
): ThreeCodeMaterialBinding {
  if (!graph.code) throw new Error(`Material "${graph.id}" has no code.`);
  const { code } = graph;
  const { assembled, key } = buildCode(
    graph as CodeGraph,
    options.shaderIncludeProvider,
  );
  const standard = code.base === "standard";
  const diagnostics = [...assembled.diagnostics];
  const complain = (section: string, message: string): void => {
    diagnostics.push({
      shaderId: graph.id,
      section,
      line: 0,
      message,
      severity: "error",
    });
  };

  const uniforms: Record<string, ThreeUniform> = {};
  /** Values that belong to this material and may be written. */
  const own = new Set<string>();
  for (const param of graph.params) {
    const { name } = param;
    if (!isShaderIdentifier(name) || name in SHADER_CODE_BUILTINS) continue;
    if (standard && name in ShaderLib.standard.uniforms) {
      complain(
        "program",
        `Param "${name}" has the name of a uniform of Three's standard material.`,
      );
      continue;
    }
    const shared =
      param.scope === "global"
        ? options.globalUniforms?.[name]
        : param.scope === "effect"
          ? options.effectUniforms?.[name]
          : undefined;
    if (shared) {
      uniforms[name] = shared;
      continue;
    }
    own.add(name);
    const value = resolveMaterialParamValue(graph, instance, name)!;
    if (param.type === "texture") {
      const path = typeof value === "string" ? value : "";
      const texture = path
        ? options.textureProvider?.getTexture(createTextureAssetRef(path))
        : null;
      uniforms[name] = {
        value: texture ? shaderTextureView(texture, param) : null,
      };
    } else uniforms[name] = { value: uniformValue(param, value) };
  }
  const time = options.effectUniforms?.nfxTime ?? { value: 0 };
  const usesTime = assembled.builtins.has("nfxTime");
  if (usesTime) uniforms.nfxTime = time;
  const usesParticle =
    assembled.builtins.has("nfxParticleColor") ||
    assembled.builtins.has("nfxParticleLife") ||
    assembled.builtins.has("nfxDynamic");

  if (standard) {
    for (const [stage, chunks] of [
      ["vertex", assembled.vertexChunks],
      ["fragment", assembled.fragmentChunks],
    ] as const)
      replaceShaderChunks(
        ShaderLib.standard[`${stage}Shader`],
        chunks,
        (name) =>
          complain(
            `${stage}Chunk:${name}`,
            `Three's standard material has no "#include <${name}>" in its ${stage} shader.`,
          ),
      );
  }

  const watched = new WeakSet<Material>();
  const particles = new WeakMap<Material, Record<string, ThreeUniform>>();
  const stateKey = `${options.cacheKey ?? ""}|${key}|${JSON.stringify(code.state)}`;

  const install = (
    material: Material,
    compose: ((shader: WebGLProgramParametersWithUniforms) => void) | null,
    ownKey: string,
  ): void => {
    const done = new WeakSet<object>();
    material.customProgramCacheKey = () => ownKey;
    if (!compose && !options.onShaderDiagnostics) return;
    const hook = (
      shader: WebGLProgramParametersWithUniforms,
      renderer: WebGLRenderer,
    ): void => {
      // The host may run it, and `prepared` runs it as well.
      if (done.has(shader)) return;
      done.add(shader);
      compose?.(shader);
      if (options.onShaderDiagnostics) inspect(material, renderer);
    };
    material.onBeforeCompile = hook;
    hooks.set(material, { hook, key: material.customProgramCacheKey });
  };
  const hooks = new WeakMap<
    Material,
    { hook: Material["onBeforeCompile"]; key: () => string }
  >();

  const inspect = (material: Material, renderer: WebGLRenderer): void => {
    queueMicrotask(() => {
      const program = (
        renderer.properties.get(material) as {
          currentProgram?: {
            getUniforms(): unknown;
            diagnostics?: {
              runnable: boolean;
              programLog: string;
              vertexShader: { log: string };
              fragmentShader: { log: string };
            };
          };
        }
      ).currentProgram;
      if (!program || !options.onShaderDiagnostics) return;
      // Three reads the log at the first use of a program.
      program.getUniforms();
      const found = [...diagnostics];
      const log = program.diagnostics;
      if (log) {
        const lines = parseShaderLog(
          graph.id,
          `${log.vertexShader.log}\n${log.fragmentShader.log}`,
          assembled.sources,
        );
        found.push(...lines);
        if (!log.runnable && !lines.some((d) => d.severity === "error"))
          found.push({
            shaderId: graph.id,
            section: "program",
            line: 0,
            message: log.programLog || "The program could not be linked.",
            severity: "error",
          });
      }
      options.onShaderDiagnostics({ shaderId: graph.id, diagnostics: found });
    });
  };

  const create = (): ShaderMaterial | MeshStandardMaterial => {
    const particle: Record<string, ThreeUniform> = {};
    if (assembled.builtins.has("nfxParticleColor"))
      particle.nfxParticleColor = { value: new Vector4(1, 1, 1, 1) };
    if (assembled.builtins.has("nfxParticleLife"))
      particle.nfxParticleLife = { value: 0 };
    if (assembled.builtins.has("nfxDynamic"))
      particle.nfxDynamic = { value: new Vector4(0, 0, 0, 0) };
    const all = { ...uniforms, ...particle } as Record<string, IUniform>;
    let material: ShaderMaterial | MeshStandardMaterial;
    if (standard) {
      material = createStandard(code);
      install(
        material,
        (shader) => {
          Object.assign(shader.uniforms, all);
          shader.vertexShader =
            assembled.vertex +
            replaceShaderChunks(shader.vertexShader, assembled.vertexChunks);
          shader.fragmentShader =
            assembled.fragment +
            replaceShaderChunks(
              shader.fragmentShader,
              assembled.fragmentChunks,
            );
        },
        `nfx-standard:${key}`,
      );
    } else {
      material = new ShaderMaterial({
        vertexShader: assembled.vertex,
        fragmentShader: assembled.fragment,
        uniforms: all,
      });
      install(material, null, "nfx-raw");
    }
    applyState(material, graph as CodeGraph);
    material.userData.nixieCode = code.base;
    if (
      assembled.usesInstanceId ||
      code.attributes?.some((attribute) => attribute.instanced)
    )
      material.userData.nixieInstancedAttributes = true;
    particles.set(material, particle);
    options.programCache?.adopt(material, stateKey);
    const release = material.dispose;
    material.dispose = () => {
      release.call(material);
      depths.get(material)?.dispose();
      depths.delete(material);
    };
    return material;
  };

  const depths = new WeakMap<Material, Material>();
  const material = create();

  const createDepthMaterial = (target: Material = material): Material => {
    const made = depths.get(target);
    if (made) return made;
    const all = { ...uniforms, ...particles.get(target) } as Record<
      string,
      IUniform
    >;
    let depth: MeshDepthMaterial | ShaderMaterial;
    if (standard) {
      depth = new MeshDepthMaterial();
      depth.vertexColors = code.standard?.vertexColors === true;
      if (code.defines) depth.defines = { ...code.defines };
      install(
        depth,
        (shader) => {
          Object.assign(shader.uniforms, all);
          composeDepth(shader, assembled);
        },
        `nfx-depth:${key}`,
      );
    } else {
      // A fragment that discards leaves holes in the shadow too.
      depth = new ShaderMaterial({
        vertexShader: assembled.vertex,
        fragmentShader: discards(assembled.fragment)
          ? assembled.fragment
          : "void main() { gl_FragColor = vec4(1.0); }",
        uniforms: all,
        blending: NoBlending,
      });
      if (code.defines) depth.defines = { ...code.defines };
      install(depth, null, "nfx-raw");
    }
    depth.name = `${graph.name} shadow`;
    options.programCache?.adopt(depth, `${stateKey}|depth`);
    depths.set(target, depth);
    return depth;
  };

  if (diagnostics.length > 0)
    options.onShaderDiagnostics?.({ shaderId: graph.id, diagnostics });

  return {
    base: code.base,
    material,
    uniforms,
    usesTime,
    usesParticle,
    diagnostics,
    setParameter(name, value) {
      const uniform = uniforms[name];
      if (!uniform || !own.has(name)) return false;
      uniform.value = writeUniformValue(uniform.value, value);
      return true;
    },
    updateTime(seconds) {
      if (!options.effectUniforms?.nfxTime) time.value = seconds;
    },
    applySample(target, color, life, dynamic) {
      if (!usesParticle) return;
      const particle = particles.get(target);
      if (!particle) return;
      if (particle.nfxParticleColor)
        (particle.nfxParticleColor.value as Vector4).set(
          color.r,
          color.g,
          color.b,
          color.a,
        );
      if (particle.nfxParticleLife) particle.nfxParticleLife.value = life;
      if (particle.nfxDynamic)
        (particle.nfxDynamic.value as Vector4).copy(dynamic);
    },
    clone: () => create(),
    prepared(target) {
      const ours = hooks.get(target);
      const theirs = target.onBeforeCompile;
      const theirKey = target.customProgramCacheKey;
      if (!ours) {
        // A raw material has no hook of its own; keep the one of the host apart.
        if (Object.prototype.hasOwnProperty.call(target, "onBeforeCompile"))
          keyHostHook(target, theirs, theirKey, "nfx-raw");
        return;
      }
      if (theirs === ours.hook) return;
      target.onBeforeCompile = function (shader, renderer) {
        ours.hook.call(target, shader, renderer);
        theirs.call(target, shader, renderer);
      };
      keyHostHook(target, theirs, theirKey, ours.key());
    },
    createDepthMaterial,
    createDistanceMaterial: createDepthMaterial,
    watch(target) {
      if (!options.onShaderDiagnostics || watched.has(target)) return;
      watched.add(target);
      const before = target.onBeforeCompile;
      const cacheKey = target.customProgramCacheKey();
      target.onBeforeCompile = function (shader, renderer) {
        before.call(target, shader, renderer);
        inspect(target, renderer);
      };
      target.customProgramCacheKey = () => cacheKey;
    },
  };
}

/** Two hosts hooks never share a program unless their key or their source says so. */
function keyHostHook(
  material: Material,
  hook: Material["onBeforeCompile"],
  hostKey: () => string,
  ownKey: string,
): void {
  const source = hook.toString();
  material.customProgramCacheKey = () => {
    const given = hostKey.call(material);
    return given === ownKey
      ? `${ownKey}|${source}`
      : given.includes(ownKey)
        ? given
        : `${ownKey}|${given}`;
  };
}

function discards(source: string): boolean {
  return /\bdiscard\b/.test(source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, ""));
}

function applyState(
  material: ShaderMaterial | MeshStandardMaterial,
  { name, code }: CodeGraph,
): void {
  const { state } = code;
  material.name = name;
  material.blending = BLENDING[state.blending];
  material.premultipliedAlpha = state.blending === "premultiplied";
  material.transparent = state.transparent;
  material.depthTest = state.depthTest;
  material.depthWrite = state.depthWrite;
  material.side = SIDE[state.side];
  if (state.polygonOffset) {
    material.polygonOffset = true;
    [material.polygonOffsetFactor, material.polygonOffsetUnits] =
      state.polygonOffset;
  }
  if (state.forceSinglePass !== undefined)
    material.forceSinglePass = state.forceSinglePass;
  // The standard material marks itself with defines of its own.
  if (code.defines) material.defines = { ...material.defines, ...code.defines };
}

function createStandard(code: MaterialShaderCode): MeshStandardMaterial {
  const material = new MeshStandardMaterial();
  const settings = code.standard;
  if (!settings) return material;
  if (settings.color) {
    const [r, g, b, a] = settings.color;
    material.color.setRGB(r, g, b);
    material.opacity = a;
  }
  if (settings.roughness !== undefined) material.roughness = settings.roughness;
  if (settings.metalness !== undefined) material.metalness = settings.metalness;
  if (settings.emissive) {
    const [r, g, b] = settings.emissive;
    material.emissive.setRGB(r, g, b);
  }
  if (settings.emissiveIntensity !== undefined)
    material.emissiveIntensity = settings.emissiveIntensity;
  if (settings.vertexColors) material.vertexColors = true;
  if (settings.flatShading) material.flatShading = true;
  return material;
}

/**
 * The shadow pass of a standard material runs the whole vertex stage of the lit
 * one, because authors may move the vertex in any chunk of it.
 */
function composeDepth(
  shader: { vertexShader: string; fragmentShader: string },
  assembled: AssembledShaderCode,
): void {
  const lit = ShaderLib.standard.vertexShader;
  const end = lit.lastIndexOf("}");
  const template = `varying vec2 vHighPrecisionZW;\n${lit.slice(0, end)}\n\tvHighPrecisionZW = gl_Position.zw;\n}`;
  shader.vertexShader =
    assembled.vertex +
    replaceShaderChunks(template, {
      shadowmap_pars_vertex: "",
      shadowmap_vertex: "",
      ...assembled.vertexChunks,
    });
  const color = assembled.fragmentChunks.color_fragment;
  if (!color || !discards(color)) return;
  shader.fragmentShader =
    assembled.fragment +
    replaceShaderChunks(shader.fragmentShader, {
      common: "#include <common>\n#include <color_pars_fragment>",
      map_fragment: `${color}\n#include <map_fragment>`,
    });
}

/** Vectors as Three's own classes, arrays as one flat Float32Array. */
function uniformValue(
  param: MaterialParam,
  value: MaterialParamDefault,
): unknown {
  if (param.count) {
    const out = new Float32Array(
      param.count * materialParamChannels(param.type),
    );
    if (Array.isArray(value)) writeUniformValue(out, value);
    return out;
  }
  if (!Array.isArray(value)) return value;
  const [x = 0, y = 0, z = 0, w = 0] = value;
  if (param.type === "vec2") return new Vector2(x, y);
  if (param.type === "vec3") return new Vector3(x, y, z);
  return new Vector4(x, y, z, w);
}

/** Writes in place where the value is an object. Returns what the uniform holds then. */
function writeUniformValue(
  target: unknown,
  value: number | boolean | ArrayLike<number>,
): unknown {
  if (typeof value !== "object") {
    if (typeof target === "boolean") return Boolean(value);
    return typeof target === "number" && Number.isFinite(Number(value))
      ? Number(value)
      : target;
  }
  if (target instanceof Float32Array) {
    const length = Math.min(target.length, value.length);
    // Three takes an array whose first entry is no number for one of objects.
    for (let i = 0; i < length; i++) target[i] = value[i]! || 0;
  } else if (target instanceof Vector2) target.set(value[0]!, value[1]!);
  else if (target instanceof Vector3)
    target.set(value[0]!, value[1]!, value[2]!);
  else if (target instanceof Vector4)
    target.set(value[0]!, value[1]!, value[2]!, value[3] ?? 1);
  else if (typeof target === "number") return value[0] ?? target;
  return target;
}

const textureViews = new WeakMap<Texture, Map<string, Texture>>();

/**
 * The texture as a param asks for it. A view shares the image with the texture
 * of the provider, lives as long as that one and is made once.
 */
export function shaderTextureView(
  source: Texture,
  param: Pick<
    MaterialParam,
    "textureWrap" | "filter" | "mipmaps" | "anisotropy" | "flipY" | "srgb"
  >,
): Texture {
  // The pixels of a render target belong to that one texture object.
  if (source.isRenderTargetTexture) return source;
  const colorSpace = param.srgb ? SRGBColorSpace : NoColorSpace;
  const wrap = param.textureWrap;
  const along = (axis: "repeat-u" | "repeat-v") =>
    wrap === "repeat" || wrap === axis ? RepeatWrapping : ClampToEdgeWrapping;
  const wrapS = wrap ? along("repeat-u") : source.wrapS;
  const wrapT = wrap ? along("repeat-v") : source.wrapT;
  let { magFilter, minFilter, generateMipmaps } = source;
  if (param.filter !== undefined || param.mipmaps !== undefined) {
    const nearest = param.filter
      ? param.filter === "nearest"
      : source.magFilter === NearestFilter;
    generateMipmaps = param.mipmaps ?? source.generateMipmaps;
    const mipmapped = param.mipmaps ?? mipmapFilter(source.minFilter);
    magFilter = nearest ? NearestFilter : LinearFilter;
    minFilter = mipmapped
      ? nearest
        ? NearestMipmapLinearFilter
        : LinearMipmapLinearFilter
      : magFilter;
  }
  const anisotropy = param.anisotropy ?? source.anisotropy;
  const flipY = param.flipY ?? source.flipY;
  if (
    source.colorSpace === colorSpace &&
    source.wrapS === wrapS &&
    source.wrapT === wrapT &&
    source.magFilter === magFilter &&
    source.minFilter === minFilter &&
    source.generateMipmaps === generateMipmaps &&
    source.anisotropy === anisotropy &&
    source.flipY === flipY
  )
    return source;
  const key = [
    colorSpace,
    wrapS,
    wrapT,
    magFilter,
    minFilter,
    generateMipmaps,
    anisotropy,
    flipY,
  ].join();
  let views = textureViews.get(source);
  if (!views) {
    const made = new Map<string, Texture>();
    views = made;
    textureViews.set(source, made);
    source.addEventListener("dispose", () => {
      textureViews.delete(source);
      for (const view of made.values()) view.dispose();
    });
  }
  let view = views.get(key);
  if (!view) {
    view = cloneTextureView(source);
    Object.assign(view, {
      colorSpace,
      wrapS,
      wrapT,
      magFilter,
      minFilter,
      generateMipmaps,
      anisotropy,
      flipY,
    });
    views.set(key, view);
  }
  return view;
}

function mipmapFilter(filter: Texture["minFilter"]): boolean {
  return filter !== NearestFilter && filter !== LinearFilter;
}
