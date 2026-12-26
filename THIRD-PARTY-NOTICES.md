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

## bbox3d

- Upstream repository: `https://github.com/Joseluk/bbox3d`
- Upstream commit: `12847bea0c299acd20e5c259411d2581d26154b4`
- Adapted algorithms and designs: collision, solver, character movement, and BVH algorithms adapted into `pkg/physics3d` and `pkg/spatial`
- Destination in this repository: `pkg/physics3d/`, `pkg/spatial/`

```text
MIT License

Copyright (c) 2026 José García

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

## Box3D

- Upstream repository: `https://github.com/erincatto/box3d`
- Adapted algorithms and designs: 3D physics collision, solver, and BVH algorithms adapted through `bbox3d` into `pkg/physics3d` and `pkg/spatial`
- Destination in this repository: `pkg/physics3d/`, `pkg/spatial/`

```text
MIT License

Copyright (c) 2026 Erin Catto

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

## Noto Sans

- Upstream source: Google Noto Fonts (`NotoSans[wght].ttf`)
- Destination in this repository: `pkg/render/default_font_data.blood` (pre-baked 256x256 R8 SDF atlas generated by `tools/bake_font/bake_font.c`)
- License: SIL Open Font License, Version 1.1

```text
Copyright 2022 The Noto Project Authors (https://github.com/notofonts/latin-greek-cyrillic)

This Font Software is licensed under the SIL Open Font License, Version 1.1.
This license is copied below, and is also available with a FAQ at:
https://openfontlicense.org

-----------------------------------------------------------
SIL OPEN FONT LICENSE Version 1.1 - 26 February 2007
-----------------------------------------------------------

PREAMBLE
The goals of the Open Font License (OFL) are to stimulate worldwide
development of collaborative font projects, to support the font creation
efforts of academic and linguistic communities, and to provide a free and
open framework in which fonts may be shared and improved in partnership
with others.

The OFL allows the licensed fonts to be used, studied, modified and
redistributed freely as long as they are not sold by themselves. The
fonts, including any derivative works, can be bundled, embedded,
redistributed and/or sold with any software provided that any reserved
names are not used by derivative works. The fonts and derivatives,
however, cannot be released under any other type of license. The
requirement for fonts to remain under this license does not apply
to any document created using the fonts or their derivatives.

DEFINITIONS
"Font Software" refers to the set of files released by the Copyright
Holder(s) under this license and clearly marked as such. This may
include source files, build scripts and documentation.

"Reserved Font Name" refers to any names specified as such after the
copyright statement(s).

"Original Version" refers to the collection of Font Software components as
distributed by the Copyright Holder(s).

"Modified Version" refers to any derivative made by adding to, deleting,
or substituting -- in part or in whole -- any of the components of the
Original Version, by changing formats or by porting the Font Software to a
new environment.

"Author" refers to any designer, engineer, programmer, technical
writer or other person who contributed to the Font Software.

PERMISSION & CONDITIONS
Permission is hereby granted, free of charge, to any person obtaining
a copy of the Font Software, to use, study, copy, modify, merge, embed,
publish, distribute, and/or sell copies of the Font Software, and to
permit persons to whom the Font Software is furnished to do so, subject
to the following conditions:

1) Neither the Font Software nor any of its individual components,
in Original or Modified Versions, may be sold by itself.

2) Original or Modified Versions of the Font Software may be bundled,
embedded, redistributed and/or sold with any software, provided that
each copy contains the above copyright notice and this license. These
can be included either as copied directly or within a standalone text
file.

3) No Modified Version of the Font Software may use the Reserved Font
Name(s) unless explicit written permission is granted by the Copyright
Holder(s). This restriction only applies to the primary font name as
represented in the names of files.

4) The name(s) of the Copyright Holder(s) or the Author(s) must not be
used to endorse or promote products derived from the Font Software
without prior written permission.

5) The Font Software, modified or unmodified, in part or in whole,
must be distributed using this license, and must not be distributed
under any other license. The requirement for fonts to remain under
this license does not apply to any document created using the fonts
or their derivatives.

TERMINATION
This license becomes null and void if any of the above conditions are
not met.

DISCLAIMER
THE FONT SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT.
IN NO EVENT SHALL THE COPYRIGHT HOLDERS OR AUTHORS BE LIABLE FOR ANY
CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT,
EXPRESS OR IMPLIED, OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION
WITH THE FONT SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```
