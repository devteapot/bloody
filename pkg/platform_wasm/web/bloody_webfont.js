const GLYPH_COUNT = 96;
const ATLAS_COLS = 16;
const ATLAS_ROWS = 6;
const DESC_BYTES = 800;

/**
 * Build a proportional font atlas using Canvas2D measureText().
 * Aligns each glyph to the cell origin so render.push_text_px kerns proportionally without clipping.
 */
export function buildWebFontAtlas({
  family = "system-ui, sans-serif",
  weight = "700",
  style = "normal",
  pixelSize = 64,
  outlinePx = 3,
  outlineColor = "rgba(9, 10, 21, 0.96)",
} = {}) {
  const fontStr = `${style} ${weight} ${pixelSize}px ${family}`;

  const measureCanvas = document.createElement("canvas");
  const mctx = measureCanvas.getContext("2d");
  mctx.font = fontStr;

  let maxRight = pixelSize * 0.6;
  let maxLeft = 0;
  let maxAscent = pixelSize * 0.82;
  let maxDescent = pixelSize * 0.24;
  const advances = new Float32Array(GLYPH_COUNT);
  const bearings = new Float32Array(GLYPH_COUNT);

  for (let slot = 0; slot < GLYPH_COUNT; slot++) {
    const ch = slot < 95 ? String.fromCharCode(32 + slot) : "\u00B7";
    const m = mctx.measureText(ch);
    const adv = m.width;
    const left = Math.max(0, m.actualBoundingBoxLeft || 0);
    const right = Math.max(adv, m.actualBoundingBoxRight || adv);
    const asc = m.actualBoundingBoxAscent || pixelSize * 0.80;
    const desc = m.actualBoundingBoxDescent || pixelSize * 0.22;

    advances[slot] = adv / pixelSize;
    // Canvas2D draws each glyph at its natural pen origin (originX), so left overhang is already
    // baked into the cell relative to originX and the renderer must not apply an extra bearing shift.
    bearings[slot] = 0;

    if (left > maxLeft) maxLeft = left;
    if (right > maxRight) maxRight = right;
    if (asc > maxAscent) maxAscent = asc;
    if (desc > maxDescent) maxDescent = desc;
  }

  const pad = Math.ceil(outlinePx) + 3;
  const originX = Math.ceil(maxLeft) + pad;
  const cellW = originX + Math.ceil(maxRight) + pad;
  const baselineY = Math.ceil(maxAscent) + pad;
  const cellH = baselineY + Math.ceil(maxDescent) + pad + 1;

  const canvas = document.createElement("canvas");
  canvas.width = cellW * ATLAS_COLS;
  canvas.height = cellH * ATLAS_ROWS;
  const ctx = canvas.getContext("2d");
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.font = fontStr;
  ctx.textAlign = "left";
  ctx.textBaseline = "alphabetic";
  ctx.lineJoin = "round";
  ctx.miterLimit = 2;

  for (let slot = 0; slot < GLYPH_COUNT; slot++) {
    const ch = slot < 95 ? String.fromCharCode(32 + slot) : "\u00B7";
    const col = slot % ATLAS_COLS;
    const row = Math.floor(slot / ATLAS_COLS);
    const gx = col * cellW + originX;
    const gy = row * cellH + baselineY;

    if (outlinePx > 0) {
      ctx.strokeStyle = outlineColor;
      ctx.lineWidth = outlinePx * 2;
      ctx.strokeText(ch, gx, gy + 1);
    }
    ctx.fillStyle = "#ffffff";
    ctx.fillText(ch, gx, gy);
  }

  const baselineRatio = baselineY / cellH;
  const originXRatio = originX / cellW;

  const desc = new ArrayBuffer(DESC_BYTES);
  const dv = new DataView(desc);
  dv.setUint32(0, 0, true);
  dv.setUint32(4, ATLAS_COLS, true);
  dv.setUint32(8, ATLAS_ROWS, true);
  dv.setFloat32(12, cellW, true);
  dv.setFloat32(16, cellH, true);
  dv.setFloat32(20, pixelSize, true);
  dv.setFloat32(24, baselineRatio, true);
  dv.setFloat32(28, originXRatio, true);
  for (let i = 0; i < GLYPH_COUNT; i++) {
    dv.setFloat32(32 + i * 4, advances[i], true);
  }
  for (let i = 0; i < GLYPH_COUNT; i++) {
    dv.setFloat32(416 + i * 4, bearings[i], true);
  }

  return {
    canvas,
    desc: new Uint8Array(desc),
    cellW,
    cellH,
    cols: ATLAS_COLS,
    rows: ATLAS_ROWS,
    pixelSize,
    advances,
    bearings,
  };
}

export function writeFontDescToWasm(memory, ptr, desc, texId) {
  const u8 = new Uint8Array(memory.buffer);
  u8.set(desc, ptr);
  const dv = new DataView(memory.buffer);
  dv.setUint32(ptr, texId >>> 0, true);
}
