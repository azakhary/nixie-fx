# Shader materials

A material can hold hand-written GLSL instead of nodes. Its params are the uniforms. It draws with `nixie-fx/three` and Three's `WebGLRenderer`. Pixi and the WebGPU adapter report it as unsupported.

```json
{
  "id": "heat-ribbon",
  "name": "Heat ribbon",
  "blend": "add",
  "nodes": [],
  "edges": [],
  "outputs": {},
  "params": [
    {
      "name": "age",
      "type": "float",
      "group": "Cast",
      "default": 0,
      "scope": "effect"
    },
    {
      "name": "tint",
      "type": "color",
      "group": "Look",
      "default": [1, 0.4, 0.1, 1]
    },
    {
      "name": "noise",
      "type": "texture",
      "group": "Look",
      "default": "noise.png",
      "textureWrap": "repeat"
    }
  ],
  "code": {
    "version": 1,
    "base": "raw",
    "common": "varying vec2 vUv;\n",
    "vertex": "void main() {\n  vUv = uv;\n  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);\n}\n",
    "fragment": "#include \"lib/shape.glsl\"\nvoid main() {\n  gl_FragColor = tint * shape(texture2D(noise, vUv).r, age);\n}\n",
    "state": {
      "blending": "additive",
      "transparent": true,
      "depthTest": true,
      "depthWrite": false,
      "side": "double"
    }
  }
}
```

A material with `code` ignores its nodes and `blend`. The state decides how it is drawn, and the Blend and Depth settings of the emitter do not change it. Source text is saved exactly as written. Materials without `code` are not affected.

## Bases

`raw` becomes a `ShaderMaterial`. `vertex` and `fragment` each hold a `main()`. Three adds its usual declarations: `position`, `normal`, `uv`, the matrices and `cameraPosition`. Write `#include <tonemapping_fragment>` and `#include <colorspace_fragment>` at the end of the fragment if the result needs them.

`standard` becomes a `MeshStandardMaterial`, with lights, shadows and fog. `common`, `vertex` and `fragment` are declarations in front of Three's shader. `vertexChunks` and `fragmentChunks` replace an `#include <name>` line of it. Write the same include inside the chunk to keep the original:

```json
"vertexChunks": {
  "begin_vertex": "#include <begin_vertex>\ntransformed.y += sin(age);"
}
```

`code.standard` sets `color` (the fourth number is the opacity), `roughness`, `metalness`, `emissive`, `emissiveIntensity`, `vertexColors` and `flatShading`. Colors are linear numbers.

## State

| Field             | Meaning                                                                              |
| ----------------- | ------------------------------------------------------------------------------------ |
| `blending`        | `none`, `normal`, `additive` or `premultiplied` (One, OneMinusSrcAlpha)              |
| `transparent`     | Draw after the opaque objects                                                        |
| `depthTest`       | Hide behind what is in front                                                         |
| `depthWrite`      | Hide what is behind                                                                  |
| `side`            | `double`, `front` or `back`                                                          |
| `polygonOffset`   | Optional `[factor, units]`, for decals                                               |
| `forceSinglePass` | Optional. Left out, raw draws both sides in one pass and transparent standard in two |

`code.defines` adds `#define` lines. Every other set of defines is another program, so prefer a param.

## Params

A param is declared in each stage that names it. Do not declare it again. Shaders that already do still work.

- Types are `float`, `vec2`, `vec3`, `vec4`, `color` (a `vec4`), `texture` and `bool`.
- `count` makes an array: `"type": "vec4", "count": 24` is `uniform vec4 name[24]`. Its value is one flat list of numbers.
- `scope: "global"` takes the uniform object of the same name from the `globalUniforms` of the host. `scope: "effect"` takes the effect parameter of the same name. Both are shared, never copied. The default applies when there is none.
- Numbers and colors reach the shader unchanged. Texture pixels are raw, unless the param sets `srgb: true`.
- Textures can set `textureWrap`, `filter`, `mipmaps`, `anisotropy` and `flipY`. Settings left out follow the texture of the provider. `textureWrap` is `clamp`, `repeat`, `repeat-u` or `repeat-v`; the last two repeat along one axis and clamp the other. `flipY: false` puts v = 0 at the top row of the image. It costs a second upload when the texture is also used the other way up, and browsers ignore it for an `ImageBitmap`.

Names must be plain GLSL identifiers. In a `standard` material they must differ from Three's uniforms, such as `roughness`.

These exist when the source names them:

| Uniform                 | Value                         |
| ----------------------- | ----------------------------- |
| `float nfxTime`         | Seconds of the effect         |
| `vec4 nfxParticleColor` | Color of the particle, linear |
| `float nfxParticleLife` | Age of the particle, 0 to 1   |
| `vec4 nfxDynamic`       | Custom Data of the particle   |

`code.attributes` lists the mesh attributes the shader reads, so that tools can name missing ones. Declare them in the source as well. Mark per-instance ones with `instanced: true`.

## Includes

`#include "lib/shape.glsl"` pastes a file. The path starts at the asset root and cannot leave it. Files can include files. A file that appears twice in a stage is pasted once. Includes with `<angle brackets>` are Three's own.

The export finds the files, copies them and lists them in the manifest as `{ "type": "shaderInclude", "id": "lib/shape.glsl", "path": "lib/shape.glsl" }`. A missing file or an include cycle blocks the export. A game loads the texts and hands them to the renderer:

```ts
const vfx = new ThreeVfxRenderer({
  scene,
  camera,
  materialGraphProvider: (id) => graphs.get(id),
  shaderIncludeProvider: (path) => shaderTexts.get(path),
  globalUniforms: { sun: skyUniforms.sun },
  textureProvider,
});
```

## Errors

`onShaderDiagnostics` receives `{ shaderId, diagnostics }` after the first compile of each program. The list is empty when the shader is fine. Each diagnostic has a `section`, a `line` in that section, a `message` and a `severity`. Sections are `common`, `vertex`, `fragment`, `vertexChunk:<name>`, `fragmentChunk:<name>`, `include:<path>` and `program`. The last one, with line 0, is for link errors and errors outside the author's text.

The callback makes the runtime wait for the compile. Set it in tools, not in a finished game.

## Shadows

The shadow pass uses the same vertex code, so moved vertices cast a moved shadow. A `raw` fragment or a `color_fragment` chunk that contains `discard` cuts holes into the shadow too.

## Programs

Materials with the same source share a program. An emitter that draws many particles in one call uses a second program of the same `raw` source. Changing a param, a texture or the effect does not compile anything. `ThreeVfxRenderer` keeps the materials of ended effects for a while, so that a second cast finds its programs. Draw each effect once behind the loading screen, because the driver finishes a program with its first draw.

`prepareMaterial` can add a hook in `onBeforeCompile`, with or without calling the previous one. The chunks stay in place either way. If the text a hook inserts can vary, give the material a `customProgramCacheKey` that varies with it.

## Without an effect

`createCodeMaterial(graph, instance, options)` from `nixie-fx/three` makes the material alone. It returns the material with `setParameter`, `updateTime`, `clone` and `createDepthMaterial`.
