import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { WASM_OP } from "../../../pkg/platform_wasm/web/bloody_webgpu.js";
import { REQUIRED_WASM_EXPORTS, validateWasmExports } from "../../../pkg/platform_wasm/web/bloody_webhost.js";

const wasmPath = process.argv[2] ?? path.resolve(import.meta.dirname, "pong.wasm");
const bytes = fs.readFileSync(wasmPath);
const mod = new WebAssembly.Module(bytes);

const imports = WebAssembly.Module.imports(mod);
assert.equal(imports.length, 0, `expected 0 Wasm imports, got ${JSON.stringify(imports)}`);

const exportNames = new Set(WebAssembly.Module.exports(mod).map((e) => e.name));
for (const name of REQUIRED_WASM_EXPORTS) {
  assert.ok(exportNames.has(name), `pong.wasm must export ${name}`);
}

const instance = new WebAssembly.Instance(mod, {});
const exp = instance.exports;
if (typeof exp.__wasm_call_ctors === "function") exp.__wasm_call_ctors();
validateWasmExports(exp);

assert.equal(exp.init() >>> 0, 1, "init() must return 1");

const OP_NAME_BY_CODE = new Map(Object.entries(WASM_OP).map(([k, v]) => [v, k]));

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
    const name = OP_NAME_BY_CODE.get(op);
    assert.ok(name, `unknown or legacy opcode ${op}`);
    if (op === WASM_OP.WRITE_BUF) {
      ops.push({ op: name, buf: dv.getUint32(off, true), byteLen: dv.getUint32(off + 8, true) });
    } else if (op === WASM_OP.DRAW) {
      ops.push({ op: name, vertices: dv.getUint32(off, true), instances: dv.getUint32(off + 4, true) });
    } else if (op === WASM_OP.DRAW_INDEXED) {
      ops.push({ op: name, indices: dv.getUint32(off, true) });
    } else if (op === WASM_OP.BEGIN_RENDER_PASS_FULL) {
      ops.push({
        op: name,
        colorTex: dv.getUint32(off, true),
        loadOp: dv.getUint32(off + 4, true),
      });
    } else {
      ops.push({ op: name, plen });
    }
    off += plen;
  }
  assert.equal(off, len, "command framing mismatch");
  return { ptr, len, ops };
}

const firstX = exp.ball_x_milli() | 0;
let lastCmds = null;
for (let f = 1; f <= 60; f++) {
  assert.equal(exp.step_frame() >>> 0, f);
  lastCmds = decodeFrameCommands();
}
const afterX = exp.ball_x_milli() | 0;
assert.notEqual(firstX, afterX, "ball must move during 60 Wasm Pong frames");
assert.ok(lastCmds.ops.some((o) => o.op === "COMPILE_SHADER"), "expected unified COMPILE_SHADER");
assert.ok(lastCmds.ops.some((o) => o.op === "CREATE_RENDER_PIPELINE"), "expected unified CREATE_RENDER_PIPELINE");
assert.ok(lastCmds.ops.some((o) => o.op === "CREATE_BIND_GROUP"), "expected unified CREATE_BIND_GROUP");
assert.ok(lastCmds.ops.some((o) => o.op === "BEGIN_RENDER_PASS_FULL"), "expected unified BEGIN_RENDER_PASS_FULL");
assert.ok(lastCmds.ops.some((o) => o.op === "SET_RENDER_PIPELINE"), "expected unified SET_RENDER_PIPELINE");
assert.ok(lastCmds.ops.some((o) => o.op === "SET_RENDER_BIND_GROUP"), "expected unified SET_RENDER_BIND_GROUP");
assert.ok(lastCmds.ops.some((o) => o.op === "SET_VERTEX_BUFFER"), "expected unified SET_VERTEX_BUFFER");
assert.ok(lastCmds.ops.some((o) => o.op === "WRITE_BUF" && o.byteLen > 0), "expected non-empty WRITE_BUF");
assert.ok(lastCmds.ops.some((o) => o.op === "DRAW" && o.vertices >= 72), "expected DRAW >= 72 vertices");
assert.ok(lastCmds.ops.some((o) => o.op === "END_RENDER_PASS"), "expected unified END_RENDER_PASS");
assert.ok(lastCmds.ops.some((o) => o.op === "SUBMIT"), "expected SUBMIT");

console.log(JSON.stringify({
  wasmPath,
  wasmBytes: bytes.length,
  imports: imports.length,
  requiredPlatformExportsVerified: REQUIRED_WASM_EXPORTS.length,
  framesStepped: 60,
  ballStartX: firstX / 1000,
  ballAfter60FramesX: afterX / 1000,
  lastFrameCommandBytes: lastCmds.len,
  lastFrameOpCount: lastCmds.ops.length,
}, null, 2));
