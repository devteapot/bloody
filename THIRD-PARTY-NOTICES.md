# Third-party notices

This repository incorporates adapted code and assets from the following third-party projects.

## Bloodshot

- Upstream commit: `fcfc2446f558688f4ff8ae17f29515c391dec8b8`
- Ported source paths:
  - `src/stage/sketch.blood` (cubic split and point lerp helpers)
  - `src/stage/shape/geometry.blood`
  - `src/stage/shape/path.blood`
  - `src/stage/shape/parametric.blood`
  - `src/stage/shape/sketch.blood` (circular cubic arc helper)
  - `src/stage/shape/trim.blood`
  - `src/stage/shape/round.blood`
  - `src/stage/shape/parallel.blood`
  - `src/stage/shape/offset.blood`
  - `src/stage/shape/merge_edges.blood`
  - `src/stage/shape/merge.blood`
  - `src/verify/picture/golden.blood` (tile-statistics fingerprint algorithm)
  - `src/verify/picture/flicker_qa.blood` (`check_pops_rgba8` 3-frame pop detector)
  - `src/sim/fracture/cleave3d.blood` (`Cleave3D.box`, `prism`, `clip` convex clipping)
  - `src/scene/camera/crane3d.blood` (camera framing and constant-magnification `ride` math)
  - `src/scene/ies.blood` (IES LM-63 photometric light profile parser and sampler)
  - `src/character/mesh/bvh.blood` (BVH motion-capture hierarchy and motion parser)
  - `src/geometry/mesh/surface_pin.blood` (nearest-triangle barycentric surface projection)
  - `src/geometry/io/obj3d.blood` (bounded geometry-only Wavefront OBJ parser)
- Destination in this repository: `pkg/path2d/`, `pkg/image_verify/`, `pkg/modeler/fracture.blood`, `pkg/camera/framing.blood`, `pkg/assets/ies.blood`, `pkg/assets/obj.blood`, `pkg/anim/bvh.blood`, `pkg/anim/surface_attach.blood`

```text
MIT License

Copyright (c) 2026 Anomaly

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Anime Pilot

- Upstream repository: `https://github.com/andrewtdiz/anime-pilot`
- Upstream commit: `acd77b1dc71295ae664a1c0c40779b85bf34cda2`
- Copied assets and adapted source:
  - Copied texture sheets: `assets/textures/coat.png`, `assets/textures/legs.png`
  - Adapted procedural character geometry, rig, gaits, springs, and toon and face shaders from `models/*.ts` and `src/player/**/*.ts`
- Destination in this repository: `games/anime_pilot/`

```text
MIT License

Copyright (c) 2026 Andrew DiZenzo

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
