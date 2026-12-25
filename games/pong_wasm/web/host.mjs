import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const wasmPath = process.argv[2] ?? path.resolve(import.meta.dirname, "pong.wasm");
const bytes = fs.readFileSync(wasmPath);
const mod = new WebAssembly.Module(bytes);

const imports = WebAssembly.Module.imports(mod);
assert.equal(imports.length, 0, `expected 0 Wasm imports, got ${JSON.stringify(imports)}`);

const instance = new WebAssembly.Instance(mod, {});
const exp = instance.exports;
if (typeof exp.__wasm_call_ctors === "function") exp.__wasm_call_ctors();

assert.equal(exp.init() >>> 0, 1, "init() must return 1");

const OP_CLEAR = 1, OP_WRITE_BUF = 2, OP_DRAW = 3, OP_DRAW_INDEXED = 4, OP_SUBMIT = 5;
const OP_SET_BLEND = 6, OP_SET_SCISSOR = 8, OP_DEFINE_TEX = 9, OP_WRITE_TEX = 10, OP_BEGIN_RT = 11, OP_END_RT = 12, OP_SET_TEX_SAMPLER = 50;

function decodeFrameCommands() {
  const ptr = exp.cmd_ptr() >>> 0;
  const len = exp.cmd_len() >>> 0;
  assert.ok(ptr > 0 && len > 0, `expected non-empty command buffer, got ptr=${ptr} len=${len}`);
  const dv = new DataView(exp.memory.buffer, ptr, len);
  const ops = [];
  let off = 0;
  while (off < len) {
    const op = dv.getUint32(off, true);
    const plen = dv.getUint32(off + 4, true);
    off += 8;
    if (op === OP_CLEAR) {
      ops.push({ op: "CLEAR", rgba: [dv.getFloat32(off, true), dv.getFloat32(off + 4, true), dv.getFloat32(off + 8, true), dv.getFloat32(off + 12, true)] });
    } else if (op === OP_WRITE_BUF) {
      ops.push({ op: "WRITE_BUF", buf: dv.getUint32(off, true), byteLen: dv.getUint32(off + 8, true) });
    } else if (op === OP_DRAW) {
      ops.push({ op: "DRAW", vertices: dv.getUint32(off, true), instances: dv.getUint32(off + 4, true) });
    } else if (op === OP_DRAW_INDEXED) {
      ops.push({ op: "DRAW_INDEXED", indices: dv.getUint32(off, true) });
    } else if (op === OP_SUBMIT) {
      ops.push({ op: "SUBMIT" });
    } else if (op === OP_SET_BLEND) {
      ops.push({ op: "SET_BLEND", mode: dv.getUint32(off, true) });
    } else if (op === OP_SET_TEX_SAMPLER) {
      assert.equal(plen, 8, `SET_TEX_SAMPLER payload must be 8 bytes, got ${plen}`);
      ops.push({ op: "SET_TEX_SAMPLER", tex: dv.getUint32(off, true), sampler: dv.getUint32(off + 4, true) });
    } else if (op === OP_SET_SCISSOR) {
      ops.push({ op: "SET_SCISSOR" });
    } else if (op === OP_DEFINE_TEX) {
      ops.push({ op: "DEFINE_TEX", tex: dv.getUint32(off, true), width: dv.getUint32(off + 4, true), height: dv.getUint32(off + 8, true) });
    } else if (op === OP_WRITE_TEX) {
      ops.push({ op: "WRITE_TEX", tex: dv.getUint32(off, true), byteLen: plen >= 20 ? plen - 20 : 0 });
    } else if (op === OP_BEGIN_RT) {
      ops.push({ op: "BEGIN_RT" });
    } else if (op === OP_END_RT) {
      ops.push({ op: "END_RT" });
    } else {
      throw new Error(`unknown opcode ${op}`);
    }
    off += plen;
  }
  assert.equal(off, len, "command framing mismatch");
  return { ptr, len, ops };
}

let firstX = exp.ball_x_milli() | 0;
let lastCmds = null;
for (let f = 1; f <= 60; f++) {
  assert.equal(exp.step_frame() >>> 0, f);
  lastCmds = decodeFrameCommands();
}
let afterX = exp.ball_x_milli() | 0;
assert.notEqual(firstX, afterX, "ball must move during 60 Wasm Pong frames");
assert.ok(lastCmds.ops.some((o) => o.op === "CLEAR"));
assert.ok(lastCmds.ops.some((o) => o.op === "WRITE_BUF" && o.byteLen > 0));
assert.ok(lastCmds.ops.some((o) => o.op === "DRAW" && o.vertices >= 72));
assert.ok(lastCmds.ops.some((o) => o.op === "SUBMIT"));

console.log(JSON.stringify({
  wasmPath,
  wasmBytes: bytes.length,
  imports: imports.length,
  framesStepped: 60,
  ballStartX: firstX / 1000,
  ballAfter60FramesX: afterX / 1000,
  lastFrameCommandBytes: lastCmds.len,
  lastFrameOps: lastCmds.ops,
}, null, 2));
