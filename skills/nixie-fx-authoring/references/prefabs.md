# Author a Three prefab

Use the matching prefab build. Check `nixie-fx --help` for `prefab` and `mcp` before use. Keep the source project separate from an old editor session. New tracks and components require effect v3 and project v2.

## Pick the right owner

- Use **Animator** for authored movement. Choose a parent, local pivot and channel, then key or use Auto-key. Position and scale are local, rotation is XYZ degrees. Visibility uses step keys with values 0 and 1. Keys are seconds. Keep both keys of a hard cut and preserve fractional times and segment easing. Never introduce a hierarchy cycle.
- Use **Components** for target, camera or terrain dependent behavior. Store self-contained UTF-8 source under the asset root in `components/`. Use a synchronous `export function sample(ctx, out)`. Read the declared host inputs, time, seed, props, authored pose and numeric parameter arrays. No imports, network, ambient time or mutable history. A value is computed anew on every sample.
- Use the **project renderer** for lighting, compositing and fixtures. Do not move combat, damage or networking into the effect. Check the real game with the same time, seed, camera and target.

## Local agent workflow

Start `nixie-fx mcp ./vfx` as a stdio process, substituting the actual project directory. In an MCP client the executable is `nixie-fx` with arguments `["mcp","/absolute/project/folder"]`. It does not acquire browser folder permissions. All six operations also have CLI equivalents, for example `nixie-fx prefab inspect ./vfx '{"file":"demo.json"}'`.

1. Run `nixie_inspect` with no arguments for files and pack revision, then with `file` for an effect revision. Paths are relative to the configured effects folder.
2. Use `nixie_validate` with `file` to check scripts and references, or without it to check the pack. `nixie_diagnostics` accepts `file` and `time`. Its samples are local Animator values before component and host overrides.
3. Stage one change with the current `expectedRevision`. Example input for `nixie_edit_track` on an existing slot follows.

```json
{"file":"demo.json","expectedRevision":"<revision>","slot":"body","channel":"position.y","curve":{"mode":"linear","keys":[[0,2],[0.5,0]],"ease":{"power":1.6,"direction":"in"}}}
```

Use `nixie_attach_component` with `file`, `expectedRevision` and a complete `component` object. Example for a script which already exists under the asset root follows.

```json
{"id":"aim","script":"components/aim.mjs","slot":"body","inputs":["target"],"reads":["slot:body"],"writes":["slot:body"],"requests":[],"required":true}
```

```js
export function sample(ctx, out) {
  const x = ctx.inputs.target?.x ?? ctx.pose[ctx.slot]["position.x"]
  out.local(ctx.slot, {"position.x": x})
}
```

The script may write the body’s X position while the Animator keys Y. Never drive an animated channel from a script. Only one component may write a given slot or parameter. Declare `reads` with all `slot:<id>` and `param:<name>` dependencies used in the script, including dynamic branches. Omit it for full access or use `[]` for no authored values. Do not remove an input to improve performance unless the script never needs it.

4. For `nixie_stage_pack` supply the installed pack revision or `"none"` for a first installation. Place the game-built manifest and its bytes in `.nixie/incoming/` first. The active renderer lives in `.nixie/preview/` and stays out of exports.
5. Show the diff. Save and close the editor before an explicit `nixie-fx prefab apply ./vfx STAGE_ID`. Reinspect after each change. Never apply over an unexpected revision. MCP has no apply, approval or execution tool.
6. Reopen, review code and enable each trusted revision separately. Inspect mesh counts and buffer fingerprints under Preview diagnostics. Compare stock and game renderer captures without overlays. Exercise a hit, miss, interruption and backward seek. Validate, export and check `export-status`. Report blockers, warnings and any skipped checks.
