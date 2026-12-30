# Project format

A NixieFX authoring project is a folder containing `vfx-editor.prj`. Read that manifest before deciding where effects or assets belong.

```json
{
  "app": "vfx-editor",
  "kind": "project",
  "version": 1,
  "id": "vfx-unique-project-id",
  "name": "My VFX Project",
  "settings": {
    "effectDataPath": "effects",
    "outputPath": "out/vfx",
    "assetRootPath": "assets",
    "materialsFolder": "materials",
    "allowExternalOutput": false,
    "lastEffectFile": "starter-effect.json"
  },
  "createdAt": "2026-01-01T00:00:00.000Z",
  "updatedAt": "2026-01-01T00:00:00.000Z"
}
```

This example is a version 1 project. Three effects with slot hierarchy, tracks or components use effect version 3 and require project version 2 for safe editing. Preserve v1/v2 effects. Use the matching editor to upgrade a **copy** and close older writable sessions. See [prefab authoring](prefabs.md).

## Path semantics

- Resolve `effectDataPath`, `assetRootPath`, and `outputPath` from the project folder.
- Resolve `materialsFolder` from `assetRootPath`.
- Use forward slashes in persisted paths.
- Keep paths relative and free of `.` or `..` segments. The literal `.` is allowed as a complete root value.
- Keep `allowExternalOutput` false unless the user explicitly authorizes an external destination.
- Never place a source root inside the output root or the output root inside a source root.

## Shader materials

A `.material` file with a `code` block holds hand-written GLSL instead of nodes. Only Three with `WebGLRenderer` draws it, so use it in effects with the `three-world-3d` profile. Prefer a node material when it can make the look.

- `base: "raw"` needs a `main()` in `vertex` and in `fragment`. `base: "standard"` replaces chunks of Three's `MeshStandardMaterial` through `vertexChunks` and `fragmentChunks`.
- List every uniform in `params` and do not declare it in the source. `scope: "effect"` binds the effect parameter of the same name, `scope: "global"` a uniform of the host.
- Set blending, depth and side in `code.state`. The render settings of the emitter do not change them.
- Put shared functions into `.glsl` files under the asset root and write `#include "lib/noise.glsl"` with the path from that root.
- Change the look with params and textures. Each different source or `defines` value compiles another program.

The full format is in `docs/shader-materials.md` of the nixie-fx repository.

## Initialize a missing manifest

Copy `assets/starter-project/vfx-editor.prj.template.json` to the chosen project folder as `vfx-editor.prj`. Replace every `REPLACE-*` string with a unique project ID, human name, and current ISO timestamps. Create the configured effects, assets, materials, and output parent folders. Then use `npx nixie-fx effect create`; do not author a full effect schema from memory.

If a manifest already exists, normalize neither its folder layout nor its settings without a user request. Honor it as the project contract.
