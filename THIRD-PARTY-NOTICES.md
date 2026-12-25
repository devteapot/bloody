# Third-party notices

This repository incorporates adapted code from the following third-party project.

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
- Destination in this repository: `pkg/path2d/`, `pkg/image_verify/`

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
