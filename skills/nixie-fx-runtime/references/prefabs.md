# Three effect components

The v3 effect format supports hierarchical slots, keyed local transforms and optional JavaScript components. A component asset is an inert UTF-8 ES module under `assets/components/` with one synchronous export. Its functions receive a fresh snapshot on every sample. Bind the module in the effect and declare the inputs, writable slots and parameters, and allowed cosmetic requests.

```js
export function sample(ctx, out) {
  const t = Math.max(0, ctx.time - ctx.props.impact)
  out.local(ctx.slot, { "rotation.x": 18 * Math.sin(9.4 * t) * Math.exp(-1.6 * t) })
}
```

For a slot named `clapper`, set `slot` to `"clapper"`, `writes` to `["slot:clapper"]` and `props` to `{ "impact": 0.5 }`. Set `reads: []` for this example. If a component samples `ctx.pose.body` or `ctx.params.glow`, include `slot:body` or `param:glow` in `reads`. Omit the list for the legacy full snapshot. This narrows only the script input. All scene tracks and materials continue to update. Give the attachment a unique ID and set `script` to the asset-root-relative path. Angles are in degrees. Use the Animator for ordinary translation, pivot, rotation, scale, stepped visibility and easing. Reserve a single writer for each component output. Explicit host holds take priority.

1. Validate the exported manifest, fetch the declared script assets, verify their exact bytes with `verifyVfxComponentSources` from `nixie-fx/export`, and enforce the application's independent approval policy. A digest from the project alone does not constitute approval.
2. During loading call `await prepareComponents(sources)` from `nixie-fx/components` with an object mapping logical paths to approved source text. Share the returned library. Call `library.create(definition, instance)` once per pooled Three effect.
3. Call `driver.sample(seconds, seed, inputs)` before advancing the instance to the same absolute time. The component reads `ctx.pose`, `ctx.params`, `ctx.props`, `ctx.inputs`, `ctx.slot`, `ctx.time` and `ctx.seed`. Use `out.local(id, patch)`, `out.param(name, value)` and `out.request(kind, numbers)`. Validate the returned requests against the host’s own allowed operations and limits before applying them. Only pass plain visual data.
4. Preserve committed input samples for scrubbing across decisions, using `createInputHistory`. Sample from the original time and inputs on replay. Reset the driver and history on reuse. Check `driver.diagnostics` for disabled optional components and handle required failures explicitly. Dispose each driver and release the shared library at shutdown.

QuickJS enforces a memory cap, stack cap and interrupt budget. Scripts have no file or network bindings. The host owns rendering, clock, world and authority. The separate project preview renderer is never part of a game bundle.

## Game preview renderer

Keep the adapter editor-only. A reviewed, self-contained ES module exports `prepare({canvas,effect,assets,scripts})`. It returns `render(frame)` and `dispose()`, with optional `setEffect(next)` for track changes. Draw into the supplied OffscreenCanvas using the supplied asset bytes and approved component library. Respect absolute time, seed, dimensions, scenario, camera and overrides. Return counts, warnings, view-projection and slot-world matrices. Validate the versioned manifest with `parsePreviewManifest` from `nixie-fx/project`. Compare identical shots, then recheck characters and dynamic inputs in the real game.

Rehearse real draws before measuring. Profile component sampling separately from the renderer. Test two pooled casts, reset and seek. Keep the same time, lighting, dimensions and inputs, watch shader counts and report both timing and visual differences.
