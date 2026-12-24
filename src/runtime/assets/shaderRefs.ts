import type { ParticleEffectDefinition } from "../../engine/particles";
import {
  collectShaderCodeIncludes,
  type ShaderIncludeProvider,
} from "../materials/shaderCode";
import type { ShaderGraph } from "../schema/materials";
import type { VfxShaderIncludeAssetRef } from "./types";

export interface CollectParticleShaderIncludeRefsOptions {
  materialGraphProvider?: (shaderId: string) => ShaderGraph | undefined;
  /** Text of a `.glsl` file. Without it only the includes of the material itself are found. */
  shaderIncludeProvider?: ShaderIncludeProvider;
}

/** The `.glsl` files that the code materials of an effect pull in, recursively. */
export function collectParticleShaderIncludeRefs(
  effect: ParticleEffectDefinition,
  options: CollectParticleShaderIncludeRefsOptions = {},
): VfxShaderIncludeAssetRef[] {
  const paths = new Set<string>();
  for (const emitter of effect.emitters) {
    if (!emitter.enabled) continue;
    for (const material of [
      emitter.render.material,
      ...(emitter.modules.trails ? [emitter.advanced.trails.material] : []),
    ]) {
      const code = material
        ? options.materialGraphProvider?.(material.shaderId)?.code
        : undefined;
      if (!code) continue;
      for (const path of collectShaderCodeIncludes(
        code,
        options.shaderIncludeProvider,
      ))
        paths.add(path);
    }
  }
  return [...paths].map(createShaderIncludeAssetRef);
}

export function createShaderIncludeAssetRef(
  path: string,
): VfxShaderIncludeAssetRef {
  return { type: "shaderInclude", id: path, path };
}
