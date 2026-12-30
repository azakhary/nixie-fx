# Working on effect prefabs with a local agent

Start the installed CLI with one project directory. The local MCP server uses
[stdio](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)
and has no HTTP listener. Select the folder in the command you give your MCP
client. A browser folder selection does not grant the server access.

```sh
nixie-fx mcp ./vfx
```

Use the same operations in a terminal. Each takes a project directory and one
optional JSON argument. Effect paths are relative to the project's effect data
directory. The CLI writes a JSON result on stdout and uses a nonzero exit code
for errors or a failed validation.

| MCP tool | CLI operation | Arguments and result |
| --- | --- | --- |
| `nixie_inspect` | `inspect` | Omit arguments to list effect files, project version and `packRevision`. Give `file` for the effect revision, slots, parameters and components. |
| `nixie_validate` | `validate` | Give `file` for static effect diagnostics, script syntax and digests. Omit it to check the installed preview manifest and all declared file sizes and digests. |
| `nixie_diagnostics` | `diagnostics` | Give `file` and `time` in seconds. Returns sampled local slot channels before scripts or game overrides and the static diagnostics above. |
| `nixie_edit_track` | `edit-track` | Stage a replacement `curve` on one existing `slot` and `channel`, with `file` and `expectedRevision`. |
| `nixie_attach_component` | `attach-component` | Give `file`, `expectedRevision` and a complete `component` object. The component ID determines which attachment to add or replace. |
| `nixie_stage_pack` | `stage-pack` | Verify a self-contained preview directory at `.nixie/incoming/`. Set `expectedRevision` to the installed `packRevision`, or `"none"` for the first pack. |

## Review one change

Use a project copy upgraded to version 2 for new animation or behavior. The
server accepts project-relative paths without symlinks. The examples assume
a Three World 3D effect named `demo.json` and a slot with ID `body`.

```sh
nixie-fx prefab inspect ./vfx '{"file":"demo.json"}'
nixie-fx prefab diagnostics ./vfx '{"file":"demo.json","time":0.7}'
```

Copy the returned `revision` into the following proposal. Use absolute local
values and seconds. Rotations are degrees. Visibility uses step keys of 0 or 1.

```sh
nixie-fx prefab edit-track ./vfx '{
  "file": "demo.json",
  "expectedRevision": "<revision>",
  "slot": "body",
  "channel": "position.y",
  "curve": {"mode":"linear","ease":{"direction":"in","power":1.6},"keys":[[0.33,5.2],[0.5,0]]}
}'
```

Each change returns a `stageId` and a diff. The only write so far is
`.nixie/staged/<stageId>.json`. Save and close the editor before applying.
A disconnected tool cannot see unsaved browser changes. Review the diff and
the referenced script or pack source locally. Apply explicitly from a shell.

```sh
nixie-fx prefab apply ./vfx "<stageId>"
```

Replace the final token, including its angle brackets, with the 64-character
stage ID. The CLI rechecks the stage, project revision, effect or pack revision
and proposed dependencies. A conflict requires a fresh inspection and proposal.
Apply one proposal at a time, then reopen the project. Effect writes use a
same-directory rename. Installing a pack moves the old directory to the
reported backup path first and restores it on a failed rename. If the process
is interrupted during the swap, check `.nixie/.previous-*/preview` before
retrying. After an interrupted apply, remove an orphaned empty
`.nixie/.applying` directory only after verifying no apply process is active.

## Attach a component or stage a renderer

Supply an existing asset-relative script under `components/`. Each component
must export a synchronous `sample(ctx, out)` function. Reinspect the effect to
get its current revision after any edit.

```sh
nixie-fx prefab attach-component ./vfx '{
  "file":"demo.json",
  "expectedRevision":"<revision>",
  "component":{
    "id":"sway","script":"components/sway.mjs","slot":"body",
    "props":{"amplitude":0.25},"reads":[],"writes":["slot:body"]
  }
}'
```

For a renderer, have your game build the pack under `.nixie/incoming/` with
a `manifest.json` and all declared files. The CLI checks the same manifest
schema as the editor. It neither runs the build nor loads the module.

```sh
nixie-fx prefab stage-pack ./vfx '{"expectedRevision":"none"}'
```

Recheck the installed pack with `nixie-fx prefab validate ./vfx` after applying.
MCP exposes no apply, execution or approval command. Neither validation nor
installation grants trust. Approve a reviewed revision separately in the editor.
Static diagnostics cannot report live GPU state or component output.

## Limit per-sample work

`component.reads` selects authored snapshots, with entries such as `slot:body` and `param:amount`. Omit the list for the full snapshot and use `[]` when no tracks or parameters are needed. Keep all dynamic references. Host values such as the live target remain in `inputs`. See [component playback](effect-components.md).
