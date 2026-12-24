import {
  materialCodeSections,
  type MaterialParam,
  type MaterialShaderCode,
  type ShaderGraph,
} from "../schema/materials";

/**
 * Turns the hand-written GLSL of a material into stage sources: pulls in
 * `.glsl` files, declares the uniforms and keeps track of whose line is whose.
 *
 * Every piece of author text stands between `#line` directives that carry the
 * number of its section, so the driver itself names section and line in its log.
 */

export type ShaderIncludeProvider = (path: string) => string | undefined;

export interface ShaderCodeDiagnostic {
  shaderId: string;
  /**
   * `common`, `vertex`, `fragment`, `vertexChunk:<name>`, `fragmentChunk:<name>`,
   * `include:<path>`, or `program` for what no line of the author stands for.
   */
  section: string;
  /** 1-based in the text of that section or file; 0 when there is none. */
  line: number;
  message: string;
  severity: "error" | "warning";
}

/** Uniforms that the runtime feeds. Declared only when the source names them. */
export const SHADER_CODE_BUILTINS = {
  nfxTime: "float",
  nfxParticleColor: "vec4",
  nfxParticleLife: "float",
  nfxDynamic: "vec4",
} as const;
export type ShaderCodeBuiltin = keyof typeof SHADER_CODE_BUILTINS;

export interface AssembledShaderCode {
  /** raw: the stage. standard: what goes before Three's stage. */
  vertex: string;
  fragment: string;
  vertexChunks: Record<string, string>;
  fragmentChunks: Record<string, string>;
  /** Section of each `#line` source number, 0 is generated or Three's own. */
  sources: string[];
  /** Resolved include paths, dependencies of dependencies included. */
  includes: string[];
  builtins: ReadonlySet<ShaderCodeBuiltin>;
  /** Params that were declared as uniforms. */
  uniforms: MaterialParam[];
  usesInstanceId: boolean;
  diagnostics: ShaderCodeDiagnostic[];
}

const INCLUDE = /^[ \t]*#[ \t]*include[ \t]+"([^"\n]*)"/;
const LIBRARY_INCLUDE = /^[ \t]*#[ \t]*include[ \t]+<[^>\n]+>/;
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
const CHUNK_NAME = /^[\w\d./]+$/;

/** Path from the asset root, with `.` and `..` resolved. "" when it leaves the root. */
export function normalizeShaderIncludePath(path: string): string {
  const out: string[] = [];
  for (const part of path.trim().replace(/\\/g, "/").split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (out.length === 0) return "";
      out.pop();
    } else out.push(part);
  }
  return out.join("/");
}

/** Lines of `text`, each with the project file it includes, if any. */
function scanLines(text: string): { line: string; include: string | null }[] {
  let inComment = false;
  return text.split(/\r\n|\r|\n/).map((line) => {
    const include = inComment ? null : INCLUDE.exec(line);
    let rest = line;
    for (;;) {
      if (inComment) {
        const end = rest.indexOf("*/");
        if (end < 0) break;
        inComment = false;
        rest = rest.slice(end + 2);
      } else {
        const block = rest.indexOf("/*");
        const single = rest.indexOf("//");
        if (block < 0 || (single >= 0 && single < block)) break;
        inComment = true;
        rest = rest.slice(block + 2);
      }
    }
    return {
      line,
      include: include ? normalizeShaderIncludePath(include[1]!) : null,
    };
  });
}

/** Files that `text` includes itself, in order, each once. */
export function shaderIncludePaths(text: string): string[] {
  const paths = new Set<string>();
  for (const { include } of scanLines(text)) if (include) paths.add(include);
  return [...paths];
}

/** Every `.glsl` file that a code material needs. Missing ones are listed too. */
export function collectShaderCodeIncludes(
  code: MaterialShaderCode,
  provider?: ShaderIncludeProvider,
): string[] {
  const seen = new Set<string>();
  const visit = (text: string): void => {
    for (const path of shaderIncludePaths(text)) {
      if (seen.has(path)) continue;
      seen.add(path);
      const file = provider?.(path);
      if (file !== undefined) visit(file);
    }
  };
  for (const { text } of materialCodeSections(code)) visit(text);
  return [...seen];
}

function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, " ");
}

/** Names that the author declares himself as an interface of the stage. */
function declaredNames(source: string): Set<string> {
  const names = new Set<string>();
  const declaration =
    /\b(?:uniform|attribute|varying)\s+(?:(?:lowp|mediump|highp)\s+)?\w+\s+([^;{}()]+);/g;
  for (const match of source.matchAll(declaration)) {
    for (const part of match[1]!.split(",")) {
      const name = /^\s*(\w+)/.exec(part)?.[1];
      if (name) names.add(name);
    }
  }
  return names;
}

function glslType(param: MaterialParam): string {
  if (param.type === "texture") return "sampler2D";
  return param.type === "color" ? "vec4" : param.type;
}

export function isShaderIdentifier(name: string): boolean {
  return (
    IDENTIFIER.test(name) && !name.startsWith("gl_") && !name.includes("__")
  );
}

export function assembleShaderCode(
  graph: ShaderGraph & { code: MaterialShaderCode },
  provider?: ShaderIncludeProvider,
): AssembledShaderCode {
  const { code } = graph;
  const sources = [""];
  const includes = new Set<string>();
  const diagnostics: ShaderCodeDiagnostic[] = [];
  const reported = new Set<string>();
  const report = (
    section: string,
    line: number,
    message: string,
    severity: ShaderCodeDiagnostic["severity"] = "error",
  ): void => {
    const key = `${section}:${line}:${message}`;
    if (reported.has(key)) return;
    reported.add(key);
    diagnostics.push({ shaderId: graph.id, section, line, message, severity });
  };
  const sourceIndex = (section: string): number => {
    const known = sources.indexOf(section);
    return known >= 0 ? known : sources.push(section) - 1;
  };

  const expand = (
    text: string,
    section: string,
    seen: Set<string>,
    stack: readonly string[],
  ): string => {
    const index = sourceIndex(section);
    const out = [`#line 1 ${index}`];
    scanLines(text).forEach(({ line, include }, i) => {
      if (include === null) {
        // Three expands its own chunk to many lines, so count anew after it.
        if (LIBRARY_INCLUDE.test(line))
          out.push("#line 1 0", line, `#line ${i + 2} ${index}`);
        else out.push(line);
        return;
      }
      if (stack.includes(include)) {
        report(
          section,
          i + 1,
          `Include cycle: ${[...stack.slice(stack.indexOf(include)), include].join(" -> ")}.`,
        );
      } else if (!seen.has(include)) {
        const file = include ? provider?.(include) : undefined;
        if (file === undefined) {
          report(
            section,
            i + 1,
            include
              ? `Include "${include}" was not found.`
              : "Include path is empty or leaves the asset root.",
          );
        } else {
          seen.add(include);
          includes.add(include);
          out.push(
            expand(file, `include:${include}`, seen, [...stack, include]),
            `#line ${i + 2} ${index}`,
          );
          return;
        }
      }
      out.push("");
    });
    return out.join("\n");
  };

  const builtins = new Set<ShaderCodeBuiltin>();
  const uniforms = new Set<MaterialParam>();
  for (const [index, param] of graph.params.entries()) {
    if (!isShaderIdentifier(param.name) || param.name in SHADER_CODE_BUILTINS)
      report(
        "program",
        0,
        `Param "${param.name}" is not usable as a uniform name.`,
      );
    else if (graph.params.findIndex((p) => p.name === param.name) !== index)
      report("program", 0, `Param "${param.name}" exists twice.`);
  }

  let usesInstanceId = false;
  const buildStage = (stage: "vertex" | "fragment") => {
    const seen = new Set<string>();
    const chunks: Record<string, string> = {};
    let body = "";
    for (const part of materialCodeSections(code)) {
      if (part.stage !== "both" && part.stage !== stage) continue;
      const text = expand(part.text, part.section, seen, []);
      const chunk = /^\w+Chunk:(.*)$/.exec(part.section)?.[1];
      if (chunk === undefined) body += `${text}\n`;
      else if (CHUNK_NAME.test(chunk)) chunks[chunk] = `${text}\n#line 1 0\n`;
      else report(part.section, 0, `"${chunk}" is no name of a shader chunk.`);
    }
    const plain = stripComments(
      [body, ...Object.values(chunks), ...Object.values(code.defines ?? {})]
        .join("\n")
        .replace(/^#line .*$/gm, ""),
    );
    const named = new Set(plain.match(/[A-Za-z_]\w*/g));
    const own = declaredNames(plain);
    usesInstanceId ||= named.has("gl_InstanceID");
    let declarations = "";
    for (const [name, type] of Object.entries(SHADER_CODE_BUILTINS)) {
      if (!named.has(name)) continue;
      builtins.add(name as ShaderCodeBuiltin);
      if (!own.has(name)) declarations += `uniform ${type} ${name};\n`;
    }
    const declared = new Set<string>();
    for (const param of graph.params) {
      const { name } = param;
      if (
        !named.has(name) ||
        declared.has(name) ||
        !isShaderIdentifier(name) ||
        name in SHADER_CODE_BUILTINS
      )
        continue;
      uniforms.add(param);
      declared.add(name);
      if (own.has(name)) continue;
      declarations += `uniform ${glslType(param)} ${name}${param.count ? `[${param.count}]` : ""};\n`;
    }
    return { text: `${declarations}${body}#line 1 0\n`, chunks };
  };
  const vertex = buildStage("vertex");
  const fragment = buildStage("fragment");
  return {
    vertex: vertex.text,
    fragment: fragment.text,
    vertexChunks: vertex.chunks,
    fragmentChunks: fragment.chunks,
    sources,
    includes: [...includes],
    builtins,
    uniforms: graph.params.filter((param) => uniforms.has(param)),
    usesInstanceId,
    diagnostics,
  };
}

/**
 * Replaces `#include <name>` of a library shader, all in one pass, so that a
 * chunk which keeps its own include is not replaced again.
 */
export function replaceShaderChunks(
  template: string,
  chunks: Readonly<Record<string, string>>,
  onMissing?: (name: string) => void,
): string {
  const left = new Set(Object.keys(chunks));
  if (left.size === 0) return template;
  const out = template.replace(
    /#include +<([\w\d./]+)>/g,
    (whole, name: string) => {
      if (!Object.prototype.hasOwnProperty.call(chunks, name)) return whole;
      left.delete(name);
      return `\n${chunks[name]}`;
    },
  );
  for (const name of left) onMissing?.(name);
  return out;
}

/** Reads the log of a WebGL compiler with the section numbers of the source. */
export function parseShaderLog(
  shaderId: string,
  log: string,
  sources: readonly string[],
): ShaderCodeDiagnostic[] {
  const out: ShaderCodeDiagnostic[] = [];
  for (const raw of log.replace(/\0/g, "").split("\n")) {
    const match = /^\s*(ERROR|WARNING):\s*(\d+):(\d+):\s*(.*)$/.exec(raw);
    if (match) {
      const section = sources[Number(match[2])] || "program";
      out.push({
        shaderId,
        section,
        line: section === "program" ? 0 : Number(match[3]),
        message: match[4]!.trim(),
        severity: match[1] === "ERROR" ? "error" : "warning",
      });
    }
  }
  return out;
}
