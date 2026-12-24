# Effects that a host drives

Some effects are more than particles that run by themselves: a bell that hangs
from the hand of a caster, a blade whose heat follows a hit, a strip that is
laid anew in each frame. For these an effect can declare what a host may drive,
and the host drives it while the effect plays.

This is part of `nixie-fx/three` with `WebGLRenderer`. Pixi reports objects,
ribbons, slots, layers and shadows as unsupported. All fields are optional, and
an effect without them is stored, exported and drawn as before.

```ts
const vfx = new ThreeVfxRenderer({
  scene,
  camera,
  layers: { world: solids, effects: flares },
  prepareMaterial(material, { layer }) {
    if (layer === "world") addWorldLook(material);
  },
});
const bell = vfx.createEffect(definition, { autoStart: false });
bell.pause(); // vfx.update() leaves it alone

function frame(seconds: number) {
  bell.setSlot("body", body.matrixWorld);
  bell.setParameter("heat", heat);
  bell.advanceTo(seconds);
  renderer.render(scene, camera);
}
```

In a running effect these calls write into buffers and uniforms that are already
there; no view, material or geometry is made anew. An effect of objects alone can
also go back in time at no extra cost. Set `captureDebugTransforms: false` in a
game: it is on by default and collects a list in each frame.

## Parameters

```json
"parameters": [
  {
    "name": "heat",
    "type": "float",
    "default": 0,
    "min": 0,
    "max": 2,
    "curves": [{ "mode": "smooth", "keys": [[0, 0], [0.4, 2], [1, 0]] }]
  },
  { "name": "bones", "type": "vec3", "count": 9, "default": 0 }
]
```

- Types are `float`, `vec2`, `vec3`, `vec4`, `color` and `bool`. `count` makes an
  array, whose numbers lie flat, also in `default` and `setParameter`.
- The value is what the host has set, else the curve at the time of the effect,
  else the default. There is one curve for each number. `linear`, `smooth` and
  `step` say how it gets from one key to the next.
- `setParameter(name, value)` copies the value and holds it until
  `clearParameter(name)`. An unknown name warns once.
- A param of a [code material](shader-materials.md) with `scope: "effect"` reads the
  parameter of the same name, in all emitters. The numbers reach the shader as
  they are. `min` and `max` are the range of a slider and limit nothing.

## Slots

```json
"slots": [{ "id": "body", "name": "Body", "preview": { "position": [0, 1, 0] } }]
```

An emitter with `render.slot` stands in that slot. `setSlot(id, matrixWorld)`
places it in the world, whatever the transform of the effect; the shader gets
exactly this matrix as `modelMatrix`. The matrix is copied. A slot that the host
has not placed, or gave back with `null`, stands at its preview within the effect.
The rotation of a preview is in degrees. `setSlotVisible(id, false)` hides it.

Particles of an emitter in a slot live in the space of the slot, so they move
with it. Ids of slots and names of layers are kept exactly as written.

## Layers, shadows and order

- `render.layer` names one of the `layers` of the renderer, `"effects"` if it is
  left out. The emitter then hangs in that object, at the same place in the world
  as before: the transform of the layer object is not applied. Without such a
  layer it stays under the root of the effect.
- `render.castShadow` and `render.receiveShadow` are off by default. A code
  material casts the shadow of the vertices as its shader moves them.
- `render.renderOrder` is the exact `renderOrder` in Three and replaces the one
  computed from `orderInLayer` and the order of the effect.

`prepareMaterial(material, use)` lets the host add its own look through
`onBeforeCompile`. It runs once for each material, before its first draw, with
the effect, emitter, layer and shader it is for. Two materials share a program
only if the hook gives both the same source and `customProgramCacheKey`. It is
not called for depth materials, nor for materials of a `materialProvider`, which
belong to the host: they are neither copied nor changed.

## Objects

`"object": true` turns an emitter into one thing instead of many particles. It
is there from `timeline.start` for `duration` seconds, with `loop` again and
again, and stands at the origin of its slot or effect. It is not simulated: its
time follows from the clock alone, so any time can be shown at once.

Spawning, size, rotation and motion have no meaning for it. Color (initial and
over lifetime) and Custom Data still reach the material.

Its mesh is made with the effect and is only hidden before its start, so
`renderer.compileAsync(scene, camera)` behind a loading screen covers its
material. To draw it there too, `seek` to a time at which it lives.

### Geometry of the host

`setRenderGeometry(emitterId, geometry)` draws any `BufferGeometry` once, by
reference: instanced, interleaved, with attributes of any name. Changes to its
buffers, `drawRange` or `instanceCount` show in the next draw. Another geometry
replaces it without a new material. The host keeps it and disposes it.

`setRenderMesh(emitterId, mesh)` lends the emitter a whole mesh object, for
example a `BatchedMesh` with its own matrix for each stone. It is drawn with the
material, shadows, layer, slot and `renderOrder` of the emitter, and only while
the emitter lives. Its geometry, transform and `frustumCulled` stay with the
host: leave the transform alone if the matrix of the slot has to arrive
unchanged. Set it before the loading screen draws the effect, because Three
builds other programs for a `BatchedMesh` than for a plain one. `null` returns
to the mesh before, and the mesh gets back the material and flags it had. The
runtime never disposes it.

A mesh asset works in the same way: the geometry that the `meshProvider` returns
is drawn as it is, with all its attributes.

## Ribbons

```json
{
  "id": "cut",
  "object": true,
  "ribbon": {
    "path": {
      "points": [
        [-1, 0, 0],
        [0, 0.5, 0],
        [1, 0, 0]
      ],
      "closed": false
    },
    "segments": 32,
    "width": 0.2,
    "widthCurve": [
      [0, 0],
      [0.5, 1],
      [1, 0]
    ],
    "faceCamera": true
  }
}
```

A strip along a Catmull-Rom curve through the points. `uv.x` runs from 0 to 1 by
length, `uv.y` from 0 to 1 across. `normal` is the normal of the face, and the
attribute `across` (`vec3`) goes from one edge to the other over the whole width.
`widthCurve` multiplies the width along the strip. With `faceCamera: false` the
strip follows the bends of its path and does not turn to the camera.

`setRibbon(emitterId, points, count)` lays it through `count` points of the host,
x, y, z each, in the space of its slot or effect. The numbers are copied. Fewer
than two points draw nothing, `null` returns to the authored path.

## Time

- `update(dt)` and `ThreeVfxRenderer.update(dt)` go on by `dt`.
- `seek(seconds)` starts over and shows the effect at that time.
- `advanceTo(seconds)` is for an outside clock: it goes on from the last time and
  seeks if the clock went back. It also works while the effect is paused.

`nfxTime` in a code material is this time, in seconds of the effect.

## Editing

`updateDefinition(effect, { preserveViews: true })` takes changed defaults,
curves, slot previews and ribbons in place: nothing restarts, no material is
built, and what the host has set stays.
