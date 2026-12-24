/**
 * Floats and texels of one particle in the instance texture: three rows of its
 * world matrix, three of its view matrix, then the inputs below.
 */
export const INSTANCE_TEXELS = 10;
export const INSTANCE_STRIDE = INSTANCE_TEXELS * 4;

/** Uniforms that differ from particle to particle, and where they are stored. */
const PARTICLE_INPUTS = [
  { name: "uParticleColor", type: "vec4", texel: 6, channels: "" },
  { name: "nfxParticleColor", type: "vec4", texel: 6, channels: "" },
  { name: "uDynamicParams", type: "vec4", texel: 7, channels: "" },
  { name: "nfxDynamic", type: "vec4", texel: 7, channels: "" },
  { name: "uSubUv", type: "vec4", texel: 8, channels: "" },
  { name: "nfxParticleLife", type: "float", texel: 9, channels: ".x" },
] as const;

const MAIN = /\bvoid\s+main\s*\(\s*(?:void\s*)?\)\s*\{/g;
const uses = (source: string, name: string) =>
  new RegExp(`\\b${name}\\b`).test(source);

export interface InstancedShaderSource {
  vertexShader: string;
  fragmentShader: string;
}

/**
 * Turns the two stages of a particle ShaderMaterial into ones that draw many
 * particles at once. The source stays as its author wrote it: Three's object
 * matrices become those of the particle, and the per-particle uniforms are read
 * from a texture row. No vertex attribute is taken. The matrices arrive ready:
 * multiplied here, in single precision, they would differ from those of a
 * single mesh in the last digit, enough to flip a depth test where a particle
 * cuts through something.
 *
 * What is added stands before the source or within its lines, so that compile
 * errors still name the line of the author.
 *
 * `backThenFront` draws every particle twice, back faces first, which is what
 * Three does for a transparent double sided mesh.
 *
 * Returns null for a source that already counts instances or has no `main`.
 */
export function instancedShaderSource(
  vertex: string,
  fragment: string,
  backThenFront: boolean,
): InstancedShaderSource | null {
  if (uses(vertex, "gl_InstanceID")) return null;
  if (vertex.search(MAIN) < 0 || fragment.search(MAIN) < 0) return null;
  // Three resolves its chunks later, out of reach of the face rewrite below.
  if (backThenFront && fragment.includes("<normal_fragment_begin>"))
    return null;

  let vertexHead = "";
  let fragmentHead = "";
  let load = "";
  for (const { name, type, texel, channels } of PARTICLE_INPUTS) {
    const declaration = new RegExp(
      `uniform\\s+(?:(?:lowp|mediump|highp)\\s+)?${type}\\s+${name}\\s*;`,
      "g",
    );
    vertex = vertex.replace(declaration, "");
    fragment = fragment.replace(declaration, "");
    const inFragment = uses(fragment, name);
    if (inFragment) {
      const varying = `flat varying highp ${type} ${name};\n`;
      vertexHead += varying;
      fragmentHead += varying;
    } else if (uses(vertex, name)) {
      vertexHead += `highp ${type} ${name};\n`;
    } else continue;
    load += `  ${name} = nfxInstanceTexel(at, ${texel})${channels};\n`;
  }

  if (backThenFront) {
    const varying = "flat varying highp float nfxInstanceFace;\n";
    vertexHead += varying;
    fragmentHead += varying;
    load += "  nfxInstanceFace = passes < 2 ? 0.0 : pass == 0 ? -1.0 : 1.0;\n";
    // Three turns the winding around for its pass of back faces, so a shader
    // sees every face of a two pass mesh as a front face.
    fragment = fragment
      .replace(
        /\bgl_FrontFacing\b/g,
        "(nfxInstanceFace != 0.0 || gl_FrontFacing)",
      )
      .replace(
        MAIN,
        "$& if (nfxInstanceFace != 0.0 && (nfxInstanceFace > 0.0) != gl_FrontFacing) discard;",
      );
  }

  return {
    vertexShader: `${vertexHead}uniform highp sampler2D nfxInstances;
uniform highp vec3 nfxInstanceWindow;
highp mat4 nfxInstanceModel;
highp mat4 nfxInstanceModelView;
highp mat3 nfxInstanceNormal;
highp vec4 nfxInstanceTexel(ivec2 at, int texel) {
  return texelFetch(nfxInstances, ivec2(at.x + texel, at.y), 0);
}
highp mat4 nfxInstanceMatrix(ivec2 at, int texel) {
  return transpose(mat4(nfxInstanceTexel(at, texel), nfxInstanceTexel(at, texel + 1), nfxInstanceTexel(at, texel + 2), vec4(0.0, 0.0, 0.0, 1.0)));
}
void nfxLoadInstance() {
  int passes = int(nfxInstanceWindow.y);
  int columns = int(nfxInstanceWindow.z);
  int pass = gl_InstanceID % passes;
  int row = int(nfxInstanceWindow.x) + gl_InstanceID / passes;
  ivec2 at = ivec2((row % columns) * ${INSTANCE_TEXELS}, row / columns);
  nfxInstanceModel = nfxInstanceMatrix(at, 0);
  nfxInstanceModelView = nfxInstanceMatrix(at, 3);
  highp mat3 axes = mat3(nfxInstanceModelView);
  highp mat3 sides = mat3(cross(axes[1], axes[2]), cross(axes[2], axes[0]), cross(axes[0], axes[1]));
  highp float volume = dot(axes[0], sides[0]);
  nfxInstanceNormal = volume == 0.0 ? sides : sides / volume;
${load}}
#define modelMatrix nfxInstanceModel
#define modelViewMatrix nfxInstanceModelView
#define normalMatrix nfxInstanceNormal
${vertex.replace(MAIN, "$& nfxLoadInstance();")}`,
    fragmentShader: fragmentHead + fragment,
  };
}
