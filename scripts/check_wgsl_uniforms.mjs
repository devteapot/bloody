#!/usr/bin/env node
// Standalone WGSL uniform layout and Blood CPU packer verifier for pkg/render and pkg/render_sky.
// Usage:
//   node scripts/check_wgsl_uniforms.mjs
//   node scripts/check_wgsl_uniforms.mjs --self-test

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const SCAN_DIRS = ["pkg/render", "pkg/render_sky"];

function roundUp(align, value) {
  return Math.ceil(value / align) * align;
}

// ---------------------------------------------------------------------------
// WGSL parser and uniform address-space layout engine
// ---------------------------------------------------------------------------

function stripComments(src) {
  let out = "";
  let i = 0;
  while (i < src.length) {
    if (src[i] === "/" && src[i + 1] === "/") {
      while (i < src.length && src[i] !== "\n") i++;
    } else if (src[i] === "/" && src[i + 1] === "*") {
      i += 2;
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) i++;
      i += 2;
    } else {
      out += src[i++];
    }
  }
  return out;
}

function splitTopLevel(str, sep) {
  const parts = [];
  let depthAngle = 0;
  let depthParen = 0;
  let depthBrace = 0;
  let cur = "";
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === "<") depthAngle++;
    else if (ch === ">") depthAngle--;
    else if (ch === "(") depthParen++;
    else if (ch === ")") depthParen--;
    else if (ch === "{") depthBrace++;
    else if (ch === "}") depthBrace--;
    if (ch === sep && depthAngle === 0 && depthParen === 0 && depthBrace === 0) {
      parts.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur.trim().length > 0) parts.push(cur);
  return parts;
}

export function extractWgslShadersFromBlood(source, relPath) {
  const shaders = [];
  const re = /(?:pub|priv)\s+const\s+([A-Za-z0-9_.]+)\s*:\s*str\s*=\s*r#"([\s\S]*?)"#/g;
  let m;
  while ((m = re.exec(source)) !== null) {
    const line = source.slice(0, m.index).split("\n").length;
    shaders.push({
      file: relPath,
      constName: m[1],
      line,
      wgsl: m[2],
    });
  }
  return shaders;
}

export function parseWgslStructs(wgsl) {
  const clean = stripComments(wgsl);
  const structs = new Map();
  const structRe = /\bstruct\s+([A-Za-z_]\w*)\s*\{/g;
  let m;
  while ((m = structRe.exec(clean)) !== null) {
    const name = m[1];
    let idx = m.index + m[0].length;
    let depth = 1;
    while (idx < clean.length && depth > 0) {
      if (clean[idx] === "{") depth++;
      else if (clean[idx] === "}") depth--;
      idx++;
    }
    const body = clean.slice(m.index + m[0].length, idx - 1);
    const fields = [];
    for (const rawItem of splitTopLevel(body, ",")) {
      const item = rawItem.trim();
      if (!item) continue;
      let alignAttr = null;
      let sizeAttr = null;
      let rest = item;
      while (rest.startsWith("@")) {
        const attrMatch = rest.match(/^@([A-Za-z_]\w*)(?:\s*\(([^)]*)\))?\s*/);
        if (!attrMatch) break;
        if (attrMatch[1] === "align") alignAttr = Number(attrMatch[2].trim());
        else if (attrMatch[1] === "size") sizeAttr = Number(attrMatch[2].trim());
        rest = rest.slice(attrMatch[0].length);
      }
      const colonIdx = rest.indexOf(":");
      if (colonIdx < 0) continue;
      const fieldName = rest.slice(0, colonIdx).trim();
      const fieldType = rest.slice(colonIdx + 1).trim();
      fields.push({ name: fieldName, type: fieldType, alignAttr, sizeAttr });
    }
    structs.set(name, { name, fields });
  }
  return structs;
}

export function parseWgslUniformVars(wgsl) {
  const clean = stripComments(wgsl);
  const vars = [];
  const re = /(?:@(?:group|binding)\s*\(\s*\d+\s*\)\s*)*var\s*<\s*uniform\s*>\s+([A-Za-z_]\w*)\s*:\s*([^;]+);/g;
  let m;
  while ((m = re.exec(clean)) !== null) {
    vars.push({ varName: m[1], typeName: m[2].trim() });
  }
  return vars;
}

const SHORTHAND_TYPES = {
  vec2f: "vec2<f32>",
  vec3f: "vec3<f32>",
  vec4f: "vec4<f32>",
  vec2u: "vec2<u32>",
  vec3u: "vec3<u32>",
  vec4u: "vec4<u32>",
  vec2i: "vec2<i32>",
  vec3i: "vec3<i32>",
  vec4i: "vec4<i32>",
  vec2h: "vec2<f16>",
  vec3h: "vec3<f16>",
  vec4h: "vec4<f16>",
  mat2x2f: "mat2x2<f32>",
  mat2x3f: "mat2x3<f32>",
  mat2x4f: "mat2x4<f32>",
  mat3x2f: "mat3x2<f32>",
  mat3x3f: "mat3x3<f32>",
  mat3x4f: "mat3x4<f32>",
  mat4x2f: "mat4x2<f32>",
  mat4x3f: "mat4x3<f32>",
  mat4x4f: "mat4x4<f32>",
};

export function computeWgslTypeLayout(rawType, structs, inUniform = true, visiting = new Set()) {
  const compact = rawType.replace(/\s+/g, "");
  const type = SHORTHAND_TYPES[compact] ?? compact;

  if (type === "f32" || type === "u32" || type === "i32") {
    return { type, align: 4, size: 4, scalarKind: type, scalarCount: 1, category: "scalar" };
  }
  if (type === "f16") {
    return { type, align: 2, size: 2, scalarKind: "f16", scalarCount: 1, category: "scalar" };
  }

  const vecMatch = type.match(/^vec([234])<(f32|u32|i32|f16)>$/);
  if (vecMatch) {
    const n = Number(vecMatch[1]);
    const elem = computeWgslTypeLayout(vecMatch[2], structs, inUniform, visiting);
    const align = (n === 3 ? 4 : n) * elem.align;
    const size = n * elem.size;
    return { type, align, size, scalarKind: vecMatch[2], scalarCount: n, category: "vec" };
  }

  const matMatch = type.match(/^mat([234])x([234])<(f32|f16)>$/);
  if (matMatch) {
    const cols = Number(matMatch[1]);
    const rows = Number(matMatch[2]);
    const colVec = computeWgslTypeLayout(`vec${rows}<${matMatch[3]}>`, structs, inUniform, visiting);
    const colStride = roundUp(colVec.align, colVec.size);
    return {
      type,
      align: colVec.align,
      size: cols * colStride,
      cols,
      rows,
      colStride,
      scalarKind: matMatch[3],
      category: "mat",
    };
  }

  if (type.startsWith("array<") && type.endsWith(">")) {
    const inner = type.slice(6, -1);
    const parts = splitTopLevel(inner, ",");
    if (parts.length !== 2) {
      throw new Error(`WGSL uniform array requires a constant element count: ${rawType}`);
    }
    const elemLayout = computeWgslTypeLayout(parts[0], structs, inUniform, visiting);
    const countStr = parts[1].replace(/[ui]$/i, "");
    const count = Number(countStr);
    if (!Number.isInteger(count) || count <= 0) {
      throw new Error(`WGSL array count must be a positive integer: ${rawType}`);
    }
    const stride = roundUp(elemLayout.align, elemLayout.size);
    if (inUniform && stride % 16 !== 0) {
      throw new Error(
        `WGSL uniform address-space violation in ${rawType}: array element stride is ${stride} bytes, must be a multiple of 16`,
      );
    }
    return {
      type,
      align: elemLayout.align,
      size: count * stride,
      stride,
      count,
      elemLayout,
      category: "array",
    };
  }

  if (structs.has(type)) {
    return computeWgslStructLayout(type, structs, inUniform, visiting);
  }

  throw new Error(`Unsupported WGSL type: ${rawType}`);
}

export function computeWgslStructLayout(structName, structs, inUniform = true, visiting = new Set()) {
  if (visiting.has(structName)) {
    throw new Error(`Cyclic WGSL struct definition involving ${structName}`);
  }
  const def = structs.get(structName);
  if (!def) {
    throw new Error(`Unknown WGSL struct: ${structName}`);
  }
  visiting.add(structName);
  let offset = 0;
  let maxAlign = 1;
  const fields = [];
  let prevWasStruct = false;
  let prevStructSize = 0;

  for (const field of def.fields) {
    const layout = computeWgslTypeLayout(field.type, structs, inUniform, visiting);
    let align = layout.align;
    if (inUniform && layout.category === "struct") {
      align = roundUp(16, align);
    }
    if (field.alignAttr !== null) {
      if (field.alignAttr < align || (field.alignAttr & (field.alignAttr - 1)) !== 0) {
        throw new Error(`Invalid @align(${field.alignAttr}) on ${structName}.${field.name} (min align ${align})`);
      }
      align = field.alignAttr;
    }
    if (inUniform && prevWasStruct) {
      const minNext = roundUp(16, prevStructSize);
      const prevStart = fields[fields.length - 1].offset;
      if (offset < prevStart + minNext) {
        offset = prevStart + minNext;
      }
    }
    offset = roundUp(align, offset);
    let size = layout.size;
    if (field.sizeAttr !== null) {
      if (field.sizeAttr < size) {
        throw new Error(`Invalid @size(${field.sizeAttr}) on ${structName}.${field.name} (min size ${size})`);
      }
      size = field.sizeAttr;
    }
    fields.push({
      name: field.name,
      type: layout.type,
      offset,
      size,
      align,
      layout,
    });
    offset += size;
    if (align > maxAlign) maxAlign = align;
    prevWasStruct = layout.category === "struct";
    prevStructSize = size;
  }

  visiting.delete(structName);
  const totalSize = roundUp(maxAlign, offset);
  return {
    type: structName,
    name: structName,
    align: maxAlign,
    size: totalSize,
    fields,
    category: "struct",
  };
}

// ---------------------------------------------------------------------------
// Blood CPU packer parser
// ---------------------------------------------------------------------------

function findMatchingBrace(src, openIdx) {
  let depth = 0;
  let i = openIdx;
  while (i < src.length) {
    if (src[i] === "/" && src[i + 1] === "/") {
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    if (src[i] === "r" && src[i + 1] === "#" && src[i + 2] === '"') {
      const end = src.indexOf('"#', i + 3);
      i = end >= 0 ? end + 2 : src.length;
      continue;
    }
    if (src[i] === '"') {
      i++;
      while (i < src.length && src[i] !== '"') {
        if (src[i] === "\\") i++;
        i++;
      }
      i++;
      continue;
    }
    if (src[i] === "{") depth++;
    else if (src[i] === "}") {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  throw new Error("Unmatched brace while parsing Blood source");
}

export function extractBloodFunctionBody(src, fnName) {
  const escaped = fnName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`(?:pub|priv)\\s+fn\\s+${escaped}\\s*\\(`, "g");
  const m = re.exec(src);
  if (!m) {
    throw new Error(`Blood function not found: ${fnName}`);
  }
  // Find parameter closing paren, skip optional return type and needs/fails effect blocks,
  // then locate the opening brace of the function body.
  let idx = m.index + m[0].length - 1;
  let parenDepth = 0;
  while (idx < src.length) {
    if (src[idx] === "(") parenDepth++;
    else if (src[idx] === ")") {
      parenDepth--;
      if (parenDepth === 0) {
        idx++;
        break;
      }
    }
    idx++;
  }
  while (idx < src.length) {
    const braceIdx = src.indexOf("{", idx);
    if (braceIdx < 0) throw new Error(`Opening brace not found for function ${fnName}`);
    const prefix = src.slice(idx, braceIdx).trim();
    if (/(?:^|\s)(?:needs|fails)$/.test(prefix)) {
      idx = findMatchingBrace(src, braceIdx) + 1;
      continue;
    }
    const closeIdx = findMatchingBrace(src, braceIdx);
    return src.slice(braceIdx + 1, closeIdx);
  }
  throw new Error(`Function body not found for ${fnName}`);
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function splitTopLevelStatements(block) {
  const stmts = [];
  let i = 0;
  let cur = "";
  let parenDepth = 0;
  while (i < block.length) {
    const ch = block[i];
    if (ch === "/" && block[i + 1] === "/") {
      while (i < block.length && block[i] !== "\n") i++;
      continue;
    }
    if (ch === "{") {
      const end = findMatchingBrace(block, i);
      cur += block.slice(i, end + 1);
      i = end + 1;
      continue;
    }
    if (ch === "(") parenDepth++;
    else if (ch === ")") parenDepth--;
    if ((ch === ";" || ch === "\n") && parenDepth === 0) {
      if (cur.trim().length > 0) stmts.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
    i++;
  }
  if (cur.trim().length > 0) stmts.push(cur.trim());
  return stmts;
}

function substituteVar(expr, varName, replacement) {
  return expr.replace(new RegExp(`\\b${escapeRe(varName)}\\b`, "g"), replacement);
}

function resolveSimpleAlias(expr, aliases) {
  let out = expr.trim();
  for (const [k, v] of aliases) {
    out = out.replace(new RegExp(`\\b${escapeRe(k)}\\.`, "g"), `${v}.`);
  }
  return out;
}

export function parseBloodPackerBlock(body, bufVar, helpers = new Map()) {
  let declaredCapacity = null;
  const localAliases = new Map();
  const helperBindings = new Map();

  const bufRe = escapeRe(bufVar);
  const capRe = new RegExp(`^let\\s+${bufRe}\\s*=\\s*std\\.bytes\\.Bytes\\.with_capacity\\(\\s*(\\d+)(?:u64)?\\s*\\)$`);
  const matPushRe = new RegExp(`^([A-Za-z0-9_.]+)\\.push_bytes_le\\(\\s*mut\\s+${bufRe}\\s*\\)$`);
  const f32PushRe = new RegExp(`^[A-Za-z0-9_.]*push_f32_le\\(\\s*mut\\s+${bufRe}\\s*,\\s*([\\s\\S]+)\\)$`);
  const u32PushRe = new RegExp(`^${bufRe}\\.push_u32_le\\(\\s*([\\s\\S]+)\\)$`);
  const i32PushRe = new RegExp(`^${bufRe}\\.push_i32_le\\(\\s*([\\s\\S]+)\\)$`);
  const bytesPushRe = new RegExp(`^${bufRe}\\.push_bytes\\(\\s*([A-Za-z_]\\w*)\\.view_of\\(\\)\\s*\\)$`);

  function parseBlock(text, aliases) {
    const writes = [];
    const stmts = splitTopLevelStatements(text);
    for (let sIdx = 0; sIdx < stmts.length; sIdx++) {
      const stmt = stmts[sIdx];

      const capM = stmt.match(capRe);
      if (capM) {
        declaredCapacity = Number(capM[1]);
        continue;
      }

      // Track helper calls whose returned byte vec is spliced via push_bytes.
      const helperCallM = stmt.match(/^let\s+([A-Za-z_]\w*)\s*=\s*([A-Za-z0-9_.]+)\s*\(/);
      if (helperCallM && helpers.has(helperCallM[2])) {
        helperBindings.set(helperCallM[1], helperCallM[2]);
        continue;
      }

      // Track simple struct/element aliases like `let c = sh.coeffs[k]`.
      const aliasM = stmt.match(/^let\s+([A-Za-z_]\w*)\s*=\s*([A-Za-z0-9_.]+\[[^\]]+\])$/);
      if (aliasM) {
        aliases.set(aliasM[1], aliasM[2]);
        continue;
      }

      // Constant-bound for loop: `for k in 0..9u64 { ... }`
      const forM = stmt.match(/^for\s+([A-Za-z_]\w*)\s+in\s+(\d+)(?:u64|u32|i32)?\.\.(\d+)(?:u64|u32|i32)?\s*\{([\s\S]*)\}$/);
      if (forM) {
        const iterVar = forM[1];
        const start = Number(forM[2]);
        const end = Number(forM[3]);
        const loopBody = forM[4];
        if (loopBody.includes(bufVar)) {
          for (let v = start; v < end; v++) {
            const instBody = substituteVar(loopBody, iterVar, String(v));
            const subAliases = new Map(aliases);
            writes.push(...parseBlock(instBody, subAliases));
          }
        }
        continue;
      }

      // If / else block that writes to bufVar
      if (stmt.startsWith("if ") && stmt.includes(bufVar)) {
        // Reassemble if (...) { ... } else { ... } which may be in one statement.
        const ifStart = stmt.indexOf("{");
        if (ifStart >= 0) {
          const ifEnd = findMatchingBrace(stmt, ifStart);
          const thenBody = stmt.slice(ifStart + 1, ifEnd);
          const afterThen = stmt.slice(ifEnd + 1).trim();
          let elseBody = null;
          if (afterThen.startsWith("else")) {
            const elseBrace = afterThen.indexOf("{");
            if (elseBrace >= 0) {
              const elseEnd = findMatchingBrace(afterThen, elseBrace);
              elseBody = afterThen.slice(elseBrace + 1, elseEnd);
            }
          }
          const thenWrites = parseBlock(thenBody, new Map(aliases));
          if (elseBody !== null) {
            const elseWrites = parseBlock(elseBody, new Map(aliases));
            const thenBytes = thenWrites.reduce((a, w) => a + w.size, 0);
            const elseBytes = elseWrites.reduce((a, w) => a + w.size, 0);
            if (thenBytes !== elseBytes || thenWrites.length !== elseWrites.length) {
              throw new Error(
                `Branch write mismatch in ${bufVar}: if-branch writes ${thenBytes} bytes (${thenWrites.length} ops), else-branch writes ${elseBytes} bytes (${elseWrites.length} ops)`,
              );
            }
            for (let k = 0; k < thenWrites.length; k++) {
              if (thenWrites[k].kind !== elseWrites[k].kind || thenWrites[k].size !== elseWrites[k].size) {
                throw new Error(
                  `Branch write type mismatch in ${bufVar} at slot ${k}: ${thenWrites[k].kind} vs ${elseWrites[k].kind}`,
                );
              }
              writes.push({
                kind: thenWrites[k].kind,
                size: thenWrites[k].size,
                expr: `${thenWrites[k].expr} | ${elseWrites[k].expr}`,
              });
            }
          } else {
            writes.push(...thenWrites);
          }
          continue;
        }
      }

      const matM = stmt.match(matPushRe);
      if (matM) {
        writes.push({ kind: "mat4x4<f32>", size: 64, expr: resolveSimpleAlias(matM[1], aliases) });
        continue;
      }

      const f32M = stmt.match(f32PushRe);
      if (f32M) {
        writes.push({ kind: "f32", size: 4, expr: resolveSimpleAlias(f32M[1], aliases) });
        continue;
      }

      const u32M = stmt.match(u32PushRe);
      if (u32M) {
        writes.push({ kind: "u32", size: 4, expr: resolveSimpleAlias(u32M[1], aliases) });
        continue;
      }

      const i32M = stmt.match(i32PushRe);
      if (i32M) {
        writes.push({ kind: "i32", size: 4, expr: resolveSimpleAlias(i32M[1], aliases) });
        continue;
      }

      const bytesM = stmt.match(bytesPushRe);
      if (bytesM) {
        const helperFn = helperBindings.get(bytesM[1]);
        if (!helperFn) {
          throw new Error(`Unresolved push_bytes source "${bytesM[1]}" for buffer ${bufVar}`);
        }
        const helperInfo = helpers.get(helperFn);
        const sub = parseBloodPackerBlock(helperInfo.body, helperInfo.bufVar, helpers);
        writes.push(...sub.writes);
        continue;
      }
    }
    return writes;
  }

  const rawWrites = parseBlock(body, localAliases);
  let offset = 0;
  const writes = rawWrites.map((w) => {
    const rec = { ...w, offset };
    offset += w.size;
    return rec;
  });

  return {
    bufVar,
    declaredCapacity,
    totalBytes: offset,
    writes,
  };
}

// ---------------------------------------------------------------------------
// Verifier: WGSL struct layout vs Blood CPU packer + buffer bindings
// ---------------------------------------------------------------------------

function expectedWriteSignature(fieldLayout) {
  if (fieldLayout.category === "scalar") {
    return [{ kind: fieldLayout.scalarKind, size: fieldLayout.size }];
  }
  if (fieldLayout.category === "vec") {
    return Array.from({ length: fieldLayout.scalarCount }, () => ({
      kind: fieldLayout.scalarKind,
      size: fieldLayout.size / fieldLayout.scalarCount,
    }));
  }
  if (fieldLayout.category === "mat" && fieldLayout.type === "mat4x4<f32>") {
    return [{ kind: "mat4x4<f32>", size: 64 }];
  }
  if (fieldLayout.category === "array") {
    const out = [];
    for (let i = 0; i < fieldLayout.count; i++) {
      out.push(...expectedWriteSignature(fieldLayout.elemLayout));
    }
    return out;
  }
  if (fieldLayout.category === "struct") {
    const out = [];
    for (const f of fieldLayout.fields) {
      out.push(...expectedWriteSignature(f.layout));
    }
    return out;
  }
  throw new Error(`Unsupported field layout category: ${fieldLayout.category}`);
}

export function verifyUniformStruct({ structLayout, packer, fieldExpectations, label }) {
  const errors = [];

  if (packer.totalBytes !== structLayout.size) {
    errors.push(
      `${label}: total byte size mismatch (WGSL ${structLayout.name} = ${structLayout.size} bytes, Blood packer "${packer.bufVar}" writes ${packer.totalBytes} bytes)`,
    );
  }

  if (packer.declaredCapacity !== null && packer.declaredCapacity !== structLayout.size) {
    errors.push(
      `${label}: Bytes.with_capacity(${packer.declaredCapacity}) does not match WGSL ${structLayout.name} size (${structLayout.size} bytes)`,
    );
  }

  // Check field name set parity between WGSL struct and named-offset expectations.
  if (fieldExpectations) {
    const wgslNames = new Set(structLayout.fields.map((f) => f.name));
    const expNames = new Set(Object.keys(fieldExpectations));
    for (const name of wgslNames) {
      if (!expNames.has(name)) {
        errors.push(`${label}: WGSL field "${name}" is missing from the named-offset verifier contract`);
      }
    }
    for (const name of expNames) {
      if (!wgslNames.has(name)) {
        errors.push(`${label}: expected field "${name}" is missing from WGSL struct ${structLayout.name}`);
      }
    }
  }

  for (const field of structLayout.fields) {
    const start = field.offset;
    const end = field.offset + field.size;
    const overlapping = packer.writes.filter((w) => w.offset + w.size > start && w.offset < end);

    if (overlapping.length === 0) {
      errors.push(
        `${label}.${field.name} (offset ${start}, ${field.size}B ${field.type}): no Blood writes cover byte range [${start}, ${end})`,
      );
      continue;
    }

    const firstStart = overlapping[0].offset;
    const lastEnd = overlapping[overlapping.length - 1].offset + overlapping[overlapping.length - 1].size;
    if (firstStart !== start || lastEnd !== end) {
      errors.push(
        `${label}.${field.name} (offset ${start}, ${field.size}B ${field.type}): misaligned Blood writes cover [${firstStart}, ${lastEnd}) instead of [${start}, ${end})`,
      );
      continue;
    }

    // Check scalar/matrix type alignment at this exact offset.
    const expectedSig = expectedWriteSignature(field.layout);
    const isMatAs16F32 =
      field.type === "mat4x4<f32>" &&
      overlapping.length === 16 &&
      overlapping.every((w) => w.kind === "f32" && w.size === 4);

    if (!isMatAs16F32) {
      if (overlapping.length !== expectedSig.length) {
        errors.push(
          `${label}.${field.name} (offset ${start}, ${field.type}): expected ${expectedSig.length} write(s), got ${overlapping.length} (${overlapping.map((w) => w.kind).join(", ")})`,
        );
        continue;
      }
      let typeMismatch = false;
      for (let i = 0; i < expectedSig.length; i++) {
        if (overlapping[i].kind !== expectedSig[i].kind || overlapping[i].size !== expectedSig[i].size) {
          errors.push(
            `${label}.${field.name} (offset ${start + i * expectedSig[i].size}, ${field.type}): expected ${expectedSig[i].kind} (${expectedSig[i].size}B), Blood wrote ${overlapping[i].kind} (${overlapping[i].size}B, expr="${overlapping[i].expr}")`,
          );
          typeMismatch = true;
        }
      }
      if (typeMismatch) continue;
    }

    // Verify named-field semantic expressions written at this exact offset.
    if (fieldExpectations && Object.hasOwn(fieldExpectations, field.name)) {
      const rule = fieldExpectations[field.name];
      const exprs = overlapping.map((w) => w.expr);
      if (Array.isArray(rule)) {
        if (rule.length !== exprs.length) {
          errors.push(
            `${label}.${field.name} (offset ${start}): expectation count ${rule.length} != write count ${exprs.length}`,
          );
        } else {
          for (let i = 0; i < rule.length; i++) {
            if (!rule[i].test(exprs[i])) {
              errors.push(
                `${label}.${field.name}[${i}] (offset ${start + i * 4}): Blood expression "${exprs[i]}" does not match ${rule[i]} (possible swapped or shifted field)`,
              );
            }
          }
        }
      } else if (rule instanceof RegExp) {
        const joined = exprs.join(", ");
        if (!rule.test(joined)) {
          errors.push(
            `${label}.${field.name} (offset ${start}): Blood expression "${joined}" does not match ${rule} (possible swapped or shifted field)`,
          );
        }
      }
    }
  }

  return errors;
}

function verifyBufferBindings(sourceMap, structName, expectedSize, checks) {
  const errors = [];
  for (const check of checks) {
    const src = sourceMap.get(check.file);
    if (!src) {
      errors.push(`${structName}: file not loaded for buffer check: ${check.file}`);
      continue;
    }
    const targetSrc = check.fnName ? extractBloodFunctionBody(src, check.fnName) : src;
    const varRe = escapeRe(check.varName);

    if (check.kind === "create") {
      const re = new RegExp(
        `let\\s+${varRe}\\s*=\\s*gpu_api\\.Gpu\\.create_buffer\\(gpu_api\\.BufferDesc\\s*\\{[\\s\\S]*?size:\\s*(\\d+)u64`,
        "g",
      );
      const matches = [...targetSrc.matchAll(re)];
      if (matches.length === 0) {
        errors.push(`${structName}: create_buffer for "${check.varName}" not found in ${check.file}`);
      }
      for (const m of matches) {
        const actual = Number(m[1]);
        const expected = check.expectedBytes ?? expectedSize;
        if (actual !== expected) {
          errors.push(
            `${structName}: create_buffer("${check.varName}") in ${check.file} has size ${actual}, expected ${expected}`,
          );
        }
      }
    } else if (check.kind === "bind") {
      const re = new RegExp(
        `gpu_api\\.Gpu\\.bind_buffer\\(\\s*mut\\s+[^,]+,\\s*0u32,\\s*(?:cache\\.)?${varRe},\\s*([^,]+),\\s*(\\d+)u64\\s*\\)`,
        "g",
      );
      const matches = [...targetSrc.matchAll(re)];
      if (matches.length === 0) {
        errors.push(`${structName}: bind_buffer(binding 0) for "${check.varName}" not found in ${check.file}`);
      }
      for (const m of matches) {
        const bindSize = Number(m[2]);
        if (bindSize !== expectedSize) {
          errors.push(
            `${structName}: bind_buffer("${check.varName}") in ${check.file} binds ${bindSize} bytes, expected ${expectedSize}`,
          );
        }
      }
    }
  }
  return errors;
}

// ---------------------------------------------------------------------------
// Contracts for every WGSL var<uniform> struct in pkg/render and pkg/render_sky
// ---------------------------------------------------------------------------

function shFieldExpectations() {
  const out = {};
  for (let k = 0; k < 9; k++) {
    out[`sh_${k}`] = [
      new RegExp(`sh\\.coeffs\\[${k}\\]\\.x`),
      new RegExp(`sh\\.coeffs\\[${k}\\]\\.y`),
      new RegExp(`sh\\.coeffs\\[${k}\\]\\.z`),
      /^0\.0f32$/,
    ];
  }
  return out;
}

const UNIFORM_SPECS = {
  "pkg/render/pbr_cache.blood::ShadowUniforms": {
    packers: [
      {
        label: "ShadowUniforms (near cascade)",
        file: "pkg/render/pbr_cache.blood",
        fnName: "pbr_execute_3pass_cached",
        bufVar: "u_sh_near_bytes",
        fieldExpectations: { light_vp: /^csm\.near_vp$/ },
      },
      {
        label: "ShadowUniforms (far cascade)",
        file: "pkg/render/pbr_cache.blood",
        fnName: "pbr_execute_3pass_cached",
        bufVar: "u_sh_far_bytes",
        fieldExpectations: { light_vp: /^csm\.far_vp$/ },
      },
      {
        label: "ShadowUniforms (depth prepass)",
        file: "pkg/render/pbr_cache.blood",
        fnName: "pbr_execute_3pass_cached",
        bufVar: "u_prepass_bytes",
        fieldExpectations: { light_vp: /^cam_vp$/ },
      },
      {
        label: "ShadowUniforms (spot atlas)",
        file: "pkg/render/pbr_advanced.blood",
        fnName: "render.render_spot_point_shadow_atlas",
        bufVar: "ub_bytes",
        sliceStart: "let ub_bytes = std.bytes.Bytes.with_capacity(64u64)",
        sliceEnd: "let ub = gpu_api.Gpu.create_buffer",
        fieldExpectations: { light_vp: /^sc\.view_proj$/ },
      },
    ],
    bufferChecks: [
      { file: "pkg/render/pbr_cache.blood", varName: "u_shadow_near_buf", kind: "create" },
      { file: "pkg/render/pbr_cache.blood", varName: "u_shadow_far_buf", kind: "create" },
      { file: "pkg/render/pbr_cache.blood", varName: "u_prepass_buf", kind: "create" },
      { file: "pkg/render/pbr_cache.blood", fnName: "pbr_depth_pass", varName: "uniform", kind: "bind" },
      { file: "pkg/render/pbr_cache.blood", fnName: "pbr_masked_shadow_pass", varName: "uniform", kind: "bind" },
    ],
  },

  "pkg/render/pbr_cache.blood::AoUniforms": {
    packers: [
      {
        label: "AoUniforms (render.pack_ao_uniforms)",
        file: "pkg/render/pbr_cache.blood",
        fnName: "render.pack_ao_uniforms",
        bufVar: "u",
        fieldExpectations: {
          inv_view_proj: /^inv_vp$/,
          view_proj: /^vp$/,
          dims: [/^wf$/, /^hf$/, /^proj_scale$/, /^radius_world$/],
          params: [/^intensity$/, /^0\.1f32$/, /^blur_dx$/, /^blur_dy$/],
          cam_info: [
            /ortho_dir\.x \| cam\.eye\.x/,
            /ortho_dir\.y \| cam\.eye\.y/,
            /ortho_dir\.z \| cam\.eye\.z/,
            /1\.0f32 \| 0\.0f32/,
          ],
        },
      },
    ],
    bufferChecks: [
      { file: "pkg/render/pbr_cache.blood", varName: "u_ao_buf", kind: "create", expectedBytes: 512 },
      { file: "pkg/render/pbr_cache.blood", fnName: "pbr_execute_3pass_cached", varName: "u_ao_buf", kind: "bind" },
      { file: "pkg/render/pbr_advanced.blood", varName: "u_ssao", kind: "create", expectedBytes: 512 },
      { file: "pkg/render/pbr_advanced.blood", fnName: "render.execute_gbuffer_ssao_ssr_offscreen", varName: "u_ssao", kind: "bind" },
    ],
  },

  "pkg/render/pbr_cache.blood::BloomUniforms": {
    packers: [
      {
        label: "BloomUniforms (pbr_pack_bloom_uniforms)",
        file: "pkg/render/pbr_cache.blood",
        fnName: "pbr_pack_bloom_uniforms",
        bufVar: "u",
        fieldExpectations: {
          params: [/src_w/, /src_h/, /^exposure$/, /first_pass/],
          grade: [/^threshold$/, /^knee$/, /^1\.0f32$/, /^brightest$/],
        },
      },
    ],
    bufferChecks: [
      { file: "pkg/render/pbr_cache.blood", varName: "u_bloom_buf", kind: "create", expectedBytes: 2304 },
      { file: "pkg/render/pbr_cache.blood", fnName: "pbr_execute_3pass_cached", varName: "u_bloom_buf", kind: "bind" },
    ],
  },

  "pkg/render/pbr_cache.blood::PbrFrameUniforms": {
    packers: [
      {
        label: "PbrFrameUniforms (pbr_pack_frame_uniforms)",
        file: "pkg/render/pbr_cache.blood",
        fnName: "pbr_pack_frame_uniforms",
        bufVar: "u",
        fieldExpectations: {
          view_proj: /^vp$/,
          light_vp_near: /^csm\.near_vp$/,
          light_vp_far: /^csm\.far_vp$/,
          cam_eye_exposure: [/^scene\.camera\.eye\.x$/, /^scene\.camera\.eye\.y$/, /^scene\.camera\.eye\.z$/, /^scene\.exposure$/],
          sun_dir_intensity: [/^sun\.x$/, /^sun\.y$/, /^sun\.z$/, /^scene\.sun_intensity$/],
          sun_color_count: [/^scene\.sun_color\.r$/, /^scene\.sun_color\.g$/, /^scene\.sun_color\.b$/, /^lcount\.to_f32\(\)$/],
          ambient_csm_split: [/^scene\.ambient\.r$/, /^scene\.ambient\.g$/, /^scene\.ambient\.b$/, /^csm\.split_dist$/],
          ...shFieldExpectations(),
          ibl_params: [/^env_intensity$/, /^has_sh$/, /^has_prefilter$/, /^0\.0f32$/],
          cam_ortho_dir: [/^ortho_dir\.x$/, /^ortho_dir\.y$/, /^ortho_dir\.z$/, /^is_ortho$/],
          shadow_params: [/^near_normal_bias$/, /^is_fitted_shadow$/, /^far_normal_bias$/, /^0\.0f32$/],
          shadow_pcss: [/^tan_a$/, /^0\.03f32$/, /^0\.0f32$/, /^0\.0f32$/],
          shadow_extent: [/^near_w$/, /^near_depth_range$/, /^far_w$/, /^far_depth_range$/],
        },
      },
    ],
    bufferChecks: [
      { file: "pkg/render/pbr_cache.blood", varName: "u_pbr_buf", kind: "create" },
      { file: "pkg/render/pbr_cache.blood", fnName: "pbr_execute_3pass_cached", varName: "u_pbr_buf", kind: "bind" },
    ],
  },

  "pkg/render/pbr_cache.blood::PostUniforms": {
    packers: [
      {
        label: "PostUniforms (pbr_pack_post_uniforms)",
        file: "pkg/render/pbr_cache.blood",
        fnName: "pbr_pack_post_uniforms",
        bufVar: "u",
        fieldExpectations: {
          params: [/^scene\.exposure$/, /^scene\.bloom_strength$/, /width/, /height/],
          options: [/^scene\.tonemap\.to_f32\(\)$/, /scene\.fxaa/, /^scene\.vignette$/, /^0\.0f32$/],
          grade: [/^scene\.agx_power$/, /^scene\.agx_saturation$/, /^scene\.bloom_threshold$/, /^scene\.bloom_knee$/],
        },
      },
    ],
    bufferChecks: [
      { file: "pkg/render/pbr_cache.blood", varName: "u_post_buf", kind: "create" },
      { file: "pkg/render/pbr_cache.blood", fnName: "pbr_execute_3pass_cached", varName: "u_post_buf", kind: "bind" },
    ],
  },

  "pkg/render/pbr_advanced.blood::ClusteredFrameUniforms": {
    packers: [
      {
        label: "ClusteredFrameUniforms (execute_clustered_pbr_offscreen)",
        file: "pkg/render/pbr_advanced.blood",
        fnName: "render.execute_clustered_pbr_offscreen",
        bufVar: "u_frame",
        helpers: [{ name: "render.sh_pack_uniform_bytes", file: "pkg/render/pbr_advanced.blood", bufVar: "out" }],
        fieldExpectations: {
          view_proj: /^vp$/,
          view_mat: /^view_mat$/,
          cam_eye_exposure: [/^scene\.camera\.eye\.x$/, /^scene\.camera\.eye\.y$/, /^scene\.camera\.eye\.z$/, /^scene\.exposure$/],
          sun_dir_intensity: [/^sun\.x$/, /^sun\.y$/, /^sun\.z$/, /^scene\.sun_intensity$/],
          sun_color_pad: [/^scene\.sun_color\.r$/, /^scene\.sun_color\.g$/, /^scene\.sun_color\.b$/, /^0\.0f32$/],
          ambient_pad: [/^scene\.ambient\.r$/, /^scene\.ambient\.g$/, /^scene\.ambient\.b$/, /^0\.0f32$/],
          screen_z_params: [/^w\.to_f32\(\)$/, /^h\.to_f32\(\)$/, /^grid\.z_near$/, /^grid\.z_far$/],
          grid_dims: [/^grid\.clusters_x$/, /^grid\.clusters_y$/, /^grid\.clusters_z$/, /^grid\.lights\.len\(\)\.to_u32\(\)$/],
          ...shFieldExpectations(),
          ibl_params: [/^env_intensity$/, /enabled/, /^0\.0f32$/, /^0\.0f32$/],
          cam_ortho_dir: [/^ortho_dir\.x$/, /^ortho_dir\.y$/, /^ortho_dir\.z$/, /^is_ortho$/],
        },
      },
    ],
    bufferChecks: [],
  },

  "pkg/render/pbr_advanced.blood::PointShadowUniforms": {
    packers: [
      {
        label: "PointShadowUniforms (render_spot_point_shadow_atlas)",
        file: "pkg/render/pbr_advanced.blood",
        fnName: "render.render_spot_point_shadow_atlas",
        bufVar: "ub_bytes",
        sliceStart: "let ub_bytes = std.bytes.Bytes.with_capacity(32u64)",
        sliceEnd: "let ub = gpu_api.Gpu.create_buffer",
        fieldExpectations: {
          pos_range: [/^pc\.position\.x$/, /^pc\.position\.y$/, /^pc\.position\.z$/, /^pc\.range$/],
          params: [/^sign$/, /^0\.0f32$/, /^0\.0f32$/, /^0\.0f32$/],
        },
      },
    ],
    bufferChecks: [],
  },

  "pkg/render/pbr_advanced.blood::GBufferFrame": {
    packers: [
      {
        label: "GBufferFrame (execute_gbuffer_ssao_ssr_offscreen)",
        file: "pkg/render/pbr_advanced.blood",
        fnName: "render.execute_gbuffer_ssao_ssr_offscreen",
        bufVar: "u_gb_bytes",
        fieldExpectations: {
          view_proj: /^vp$/,
          view_mat: /^view_mat$/,
        },
      },
    ],
    bufferChecks: [
      { file: "pkg/render/pbr_advanced.blood", fnName: "render.execute_gbuffer_ssao_ssr_offscreen", varName: "u_gb", kind: "create" },
      { file: "pkg/render/pbr_advanced.blood", fnName: "render.execute_gbuffer_ssao_ssr_offscreen", varName: "u_gb", kind: "bind" },
    ],
  },

  "pkg/render/pbr_advanced.blood::SsrUniforms": {
    packers: [
      {
        label: "SsrUniforms (execute_gbuffer_ssao_ssr_offscreen)",
        file: "pkg/render/pbr_advanced.blood",
        fnName: "render.execute_gbuffer_ssao_ssr_offscreen",
        bufVar: "u_ssr_bytes",
        fieldExpectations: {
          params: [/^w\.to_f32\(\)$/, /^h\.to_f32\(\)$/, /^tan_half_fov$/, /^aspect$/],
          cfg: [/^12\.0f32$/, /^0\.35f32$/, /^0\.35f32$/, /^scene\.camera\.z_far$/],
          ortho: [/^ortho_half_w$/, /^ortho_half_h$/, /^is_ortho_ssr$/, /^scene\.camera\.z_near$/],
        },
      },
    ],
    bufferChecks: [
      { file: "pkg/render/pbr_advanced.blood", fnName: "render.execute_gbuffer_ssao_ssr_offscreen", varName: "u_ssr", kind: "create" },
      { file: "pkg/render/pbr_advanced.blood", fnName: "render.execute_gbuffer_ssao_ssr_offscreen", varName: "u_ssr", kind: "bind" },
    ],
  },

  "pkg/render/pbr_advanced.blood::MorphUniforms": {
    packers: [
      {
        label: "MorphUniforms (render_morph_draws_offscreen)",
        file: "pkg/render/pbr_advanced.blood",
        fnName: "render.render_morph_draws_offscreen",
        bufVar: "u",
        sliceStart: "let u = std.bytes.Bytes.with_capacity(288u64)",
        sliceEnd: "let vb = gpu_api.Gpu.create_buffer",
        fieldExpectations: {
          view_proj: /^vp$/,
          model: /^d\.model$/,
          cam_eye_exposure: [/^camera\.eye\.x$/, /^camera\.eye\.y$/, /^camera\.eye\.z$/, /^1\.15f32$/],
          sun_dir_intensity: [/^-0\.4f32$/, /^0\.8f32$/, /^0\.5f32$/, /^3\.0f32$/],
          sun_color_vcount: [/^1\.0f32$/, /^0\.96f32$/, /^0\.9f32$/, /^d\.mesh\.base_mesh\.vertices\.len\(\)\.to_f32\(\)$/],
          ambient_tcount: [/^0\.22f32$/, /^0\.25f32$/, /^0\.30f32$/, /^tcount\.to_f32\(\)$/],
          albedo: [/^d\.material\.albedo\.r$/, /^d\.material\.albedo\.g$/, /^d\.material\.albedo\.b$/, /^d\.material\.albedo\.a$/],
          emissive: [/^d\.material\.emissive\.r$/, /^d\.material\.emissive\.g$/, /^d\.material\.emissive\.b$/, /^0\.0f32$/],
          mat_params: [/^d\.material\.metallic$/, /^d\.material\.roughness$/, /^0\.0f32$/, /^0\.0f32$/],
          weights_0_3: [/^d\.weights\[0\]$/, /^d\.weights\[1\]$/, /^d\.weights\[2\]$/, /^d\.weights\[3\]$/],
          weights_4_7: [/^d\.weights\[4\]$/, /^d\.weights\[5\]$/, /^d\.weights\[6\]$/, /^d\.weights\[7\]$/],
          cam_ortho_dir: [/^ortho_dir\.x$/, /^ortho_dir\.y$/, /^ortho_dir\.z$/, /^is_ortho$/],
        },
      },
    ],
    bufferChecks: [],
  },

  "pkg/render/lut_grade.blood::LutGradeUniforms": {
    packers: [
      {
        label: "LutGradeUniforms (render.pack_lut_grade_uniforms)",
        file: "pkg/render/lut_grade.blood",
        fnName: "render.pack_lut_grade_uniforms",
        bufVar: "u",
        fieldExpectations: {
          domain_min: [/^params\.domain_min\.r$/, /^params\.domain_min\.g$/, /^params\.domain_min\.b$/, /^params\.lut_size\.to_f32\(\)$/],
          domain_max: [/^params\.domain_max\.r$/, /^params\.domain_max\.g$/, /^params\.domain_max\.b$/, /^params\.intensity$/],
        },
      },
    ],
    bufferChecks: [
      { file: "pkg/render/lut_grade.blood", fnName: "render.execute_lut_grade_to_target", varName: "u_lut", kind: "create" },
      { file: "pkg/render/lut_grade.blood", fnName: "render.execute_lut_grade_to_target", varName: "u_lut", kind: "bind" },
    ],
  },

  "pkg/render/pixel_art.blood::PixelBlitUniforms": {
    packers: [
      {
        label: "PixelBlitUniforms (render.pack_pixel_blit_uniforms)",
        file: "pkg/render/pixel_art.blood",
        fnName: "render.pack_pixel_blit_uniforms",
        bufVar: "u",
        fieldExpectations: {
          uv_rect: [/^u_scale$/, /^v_scale$/, /^u_off$/, /^v_off$/],
        },
      },
    ],
    bufferChecks: [
      { file: "pkg/render/pixel_art.blood", fnName: "render.PixelArtUpscaler.init", varName: "u_blit_buf", kind: "create" },
      { file: "pkg/render/pixel_art.blood", fnName: "pixel_submit_blit_pass", varName: "u_blit_buf", kind: "bind" },
    ],
  },

  "pkg/render/dof.blood::DofUniforms": {
    packers: [
      {
        label: "DofUniforms (render.pack_dof_uniforms)",
        file: "pkg/render/dof.blood",
        fnName: "render.pack_dof_uniforms",
        bufVar: "u",
        fieldExpectations: {
          params: [/^inv_w$/, /^inv_h$/, /^cam\.z_near$/, /^cam\.z_far$/],
          focus: [/^config\.focus_dist$/, /^config\.focus_range$/, /^config\.max_blur_px$/, /^is_ortho$/],
          tilt: [/^config\.tilt_shift_band$/, /^config\.tilt_shift_center$/, /^0\.0f32$/, /^0\.0f32$/],
        },
      },
    ],
    bufferChecks: [
      { file: "pkg/render/dof.blood", fnName: "render.DofGpuCache.init", varName: "u_dof_buf", kind: "create" },
      { file: "pkg/render/dof.blood", fnName: "dof_submit_pass", varName: "u_dof_buf", kind: "bind" },
    ],
  },

  "pkg/render_sky/sky_composite.blood::SkyUniforms": {
    packers: [
      {
        label: "SkyUniforms (render_sky.sky_pack_dome_uniforms)",
        file: "pkg/render_sky/sky_composite.blood",
        fnName: "render_sky.sky_pack_dome_uniforms",
        bufVar: "u",
        fieldExpectations: {
          cam_right_tanx: [/^right\.x$/, /^right\.y$/, /^right\.z$/, /^tan_x$/],
          cam_up_tany: [/^up\.x$/, /^up\.y$/, /^up\.z$/, /^tan_y$/],
          cam_fwd_night: [/^fwd\.x$/, /^fwd\.y$/, /^fwd\.z$/, /^sky\.night_factor$/],
          zenith_clock: [/^sky\.zenith_r$/, /^sky\.zenith_g$/, /^sky\.zenith_b$/, /^sky\.clock$/],
          mid_density: [/^sky\.mid_r$/, /^sky\.mid_g$/, /^sky\.mid_b$/, /^sky\.cloud_density$/],
          horizon_sun_sz: [/^sky\.horizon_r$/, /^sky\.horizon_g$/, /^sky\.horizon_b$/, /^sky\.sun_size$/],
          sun_dir_pad: [/^sun_d\.x$/, /^sun_d\.y$/, /^sun_d\.z$/, /^0\.0f32$/],
          sun_color_pad: [/^sky\.sun_r$/, /^sky\.sun_g$/, /^sky\.sun_b$/, /^0\.0f32$/],
          cloud_color_pad: [/^sky\.cloud_r$/, /^sky\.cloud_g$/, /^sky\.cloud_b$/, /^0\.0f32$/],
          cloud_glow_pad: [/^sky\.cloud_glow_r$/, /^sky\.cloud_glow_g$/, /^sky\.cloud_glow_b$/, /^0\.0f32$/],
          aurora_color_pad: [/^sky\.aurora_r$/, /^sky\.aurora_g$/, /^sky\.aurora_b$/, /^0\.0f32$/],
          fog_color_pad: [/^sky\.fog_r$/, /^sky\.fog_g$/, /^sky\.fog_b$/, /^0\.0f32$/],
        },
      },
    ],
    bufferChecks: [
      { file: "pkg/render_sky/sky_cache.blood", varName: "u_sky_buf", kind: "create" },
      { file: "pkg/render_sky/sky_cache.blood", varName: "u_sky_buf", kind: "bind" },
    ],
  },

  "pkg/render_sky/sky_composite.blood::Scene3DUniforms": {
    packers: [
      {
        label: "Scene3DUniforms (render_sky.sky_pack_3d_uniforms)",
        file: "pkg/render_sky/sky_composite.blood",
        fnName: "render_sky.sky_pack_3d_uniforms",
        bufVar: "u",
        fieldExpectations: {
          view_proj: /^vp$/,
          cam_eye_fog_start: [/^cam\.eye\.x$/, /^cam\.eye\.y$/, /^cam\.eye\.z$/, /^sky\.fog_start$/],
          sun_dir_fog_end: [/^sun_d\.x$/, /^sun_d\.y$/, /^sun_d\.z$/, /^sky\.fog_end$/],
          sun_light_pad: [/^sky\.sun_light_r$/, /^sky\.sun_light_g$/, /^sky\.sun_light_b$/, /^ortho_dir\.x$/],
          amb_sky_pad: [/^sky\.ambient_sky_r$/, /^sky\.ambient_sky_g$/, /^sky\.ambient_sky_b$/, /^ortho_dir\.y$/],
          amb_gnd_pad: [/^sky\.ambient_ground_r$/, /^sky\.ambient_ground_g$/, /^sky\.ambient_ground_b$/, /^ortho_dir\.z$/],
          fog_color_pad: [/^sky\.fog_r$/, /^sky\.fog_g$/, /^sky\.fog_b$/, /^is_ortho$/],
          horizon_clock: [/^sky\.horizon_r$/, /^sky\.horizon_g$/, /^sky\.horizon_b$/, /^sky\.clock$/],
        },
      },
    ],
    bufferChecks: [
      { file: "pkg/render_sky/sky_cache.blood", varName: "u_3d_buf", kind: "create" },
      { file: "pkg/render_sky/sky_cache.blood", varName: "u_3d_buf", kind: "bind" },
    ],
  },
};

function loadRepoSources() {
  const sourceMap = new Map();
  for (const dir of SCAN_DIRS) {
    const absDir = path.join(REPO_ROOT, dir);
    const files = fs.readdirSync(absDir).filter((f) => f.endsWith(".blood")).sort();
    for (const f of files) {
      const rel = `${dir}/${f}`;
      sourceMap.set(rel, fs.readFileSync(path.join(absDir, f), "utf8"));
    }
  }
  return sourceMap;
}

function discoverUniformStructs(sourceMap) {
  const discovered = [];
  for (const [relPath, src] of sourceMap) {
    const shaders = extractWgslShadersFromBlood(src, relPath);
    for (const shader of shaders) {
      const structs = parseWgslStructs(shader.wgsl);
      const uniformVars = parseWgslUniformVars(shader.wgsl);
      for (const uv of uniformVars) {
        const layout = computeWgslStructLayout(uv.typeName, structs, true);
        discovered.push({
          key: `${relPath}::${uv.typeName}`,
          file: relPath,
          shaderConst: shader.constName,
          varName: uv.varName,
          structName: uv.typeName,
          layout,
        });
      }
    }
  }
  return discovered;
}

function runRepoCheck() {
  const sourceMap = loadRepoSources();
  const discovered = discoverUniformStructs(sourceMap);
  const errors = [];
  const verified = [];

  const discoveredKeys = new Set(discovered.map((d) => d.key));
  for (const specKey of Object.keys(UNIFORM_SPECS)) {
    if (!discoveredKeys.has(specKey)) {
      errors.push(`Stale uniform spec "${specKey}": no matching var<uniform> struct found in ${SCAN_DIRS.join(", ")}`);
    }
  }

  for (const item of discovered) {
    const spec = UNIFORM_SPECS[item.key];
    if (!spec) {
      errors.push(
        `Unverified WGSL uniform struct "${item.structName}" in ${item.file} (${item.shaderConst}, var<uniform> ${item.varName}): add a Blood packer verification spec`,
      );
      continue;
    }

    for (const pSpec of spec.packers) {
      const src = sourceMap.get(pSpec.file);
      if (!src) {
        errors.push(`${pSpec.label}: source file ${pSpec.file} not found`);
        continue;
      }
      let fnBody = extractBloodFunctionBody(src, pSpec.fnName);
      if (pSpec.sliceStart) {
        const s = fnBody.indexOf(pSpec.sliceStart);
        if (s < 0) {
          errors.push(`${pSpec.label}: sliceStart "${pSpec.sliceStart}" not found in ${pSpec.fnName}`);
          continue;
        }
        const e = pSpec.sliceEnd ? fnBody.indexOf(pSpec.sliceEnd, s) : fnBody.length;
        if (e < 0) {
          errors.push(`${pSpec.label}: sliceEnd "${pSpec.sliceEnd}" not found in ${pSpec.fnName}`);
          continue;
        }
        fnBody = fnBody.slice(s, e);
      }

      const helpers = new Map();
      for (const h of pSpec.helpers ?? []) {
        const hSrc = sourceMap.get(h.file);
        helpers.set(h.name, { body: extractBloodFunctionBody(hSrc, h.name), bufVar: h.bufVar });
      }

      const packer = parseBloodPackerBlock(fnBody, pSpec.bufVar, helpers);
      errors.push(
        ...verifyUniformStruct({
          structLayout: item.layout,
          packer,
          fieldExpectations: pSpec.fieldExpectations,
          label: pSpec.label,
        }),
      );
    }

    errors.push(...verifyBufferBindings(sourceMap, item.structName, item.layout.size, spec.bufferChecks ?? []));

    verified.push({
      file: item.file,
      shader: item.shaderConst,
      struct: item.structName,
      size: item.layout.size,
      align: item.layout.align,
      fields: item.layout.fields.length,
    });
  }

  return { discovered, verified, errors };
}

// ---------------------------------------------------------------------------
// Self-test mode: verify WGSL layout rules and failure diagnostics
// ---------------------------------------------------------------------------

function assert(cond, msg) {
  if (!cond) throw new Error(`self-test assertion failed: ${msg}`);
}

function runSelfTest() {
  const results = [];

  // 1. WGSL std140 / uniform layout calculation rules: scalars, vec2/3/4, mat4x4/mat3x3, arrays, nested structs.
  {
    const wgsl = `
      struct Inner {
        a: f32,
        b: vec3<f32>,
      }
      struct Outer {
        tag: u32,
        pair: vec2<i32>,
        mat3: mat3x3<f32>,
        nested: Inner,
        tail: f32,
        arr: array<vec4<f32>, 3>,
        mat4: mat4x4<f32>,
      }
    `;
    const structs = parseWgslStructs(wgsl);
    const inner = computeWgslStructLayout("Inner", structs, true);
    assert(inner.align === 16 && inner.size === 32, `Inner expected align 16 size 32, got ${inner.align}/${inner.size}`);
    assert(inner.fields[0].offset === 0 && inner.fields[1].offset === 16, "Inner vec3 must align to 16");

    const outer = computeWgslStructLayout("Outer", structs, true);
    const byName = Object.fromEntries(outer.fields.map((f) => [f.name, f]));
    assert(byName.tag.offset === 0 && byName.tag.size === 4, "tag offset 0");
    assert(byName.pair.offset === 8 && byName.pair.size === 8, "vec2<i32> aligns to 8");
    assert(byName.mat3.offset === 16 && byName.mat3.size === 48, "mat3x3<f32> size 48 at offset 16");
    assert(byName.nested.offset === 64 && byName.nested.size === 32, "nested struct at offset 64");
    assert(byName.tail.offset === 96 && byName.tail.size === 4, "tail after 32B nested struct at offset 96");
    assert(byName.arr.offset === 112 && byName.arr.size === 48, "array<vec4<f32>, 3> at offset 112");
    assert(byName.mat4.offset === 160 && byName.mat4.size === 64, "mat4x4<f32> at offset 160");
    assert(outer.size === 224 && outer.align === 16, `Outer expected size 224 align 16, got ${outer.size}/${outer.align}`);
    results.push("layout-rules: PASS (scalars, vec2/3/4, mat3x3/mat4x4, array stride, nested struct)");
  }

  // 2. Illegal uniform array stride (<16 bytes) must throw.
  {
    const badArrayWgsl = `struct BadArr { vals: array<f32, 4>, }`;
    const structs = parseWgslStructs(badArrayWgsl);
    let threw = false;
    try {
      computeWgslStructLayout("BadArr", structs, true);
    } catch (err) {
      threw = /multiple of 16/.test(err.message);
    }
    assert(threw, "array<f32, 4> in uniform address space must fail stride check");
    results.push("illegal-array-stride: PASS (rejected array<f32, 4> stride 4)");
  }

  // Load real PbrFrameUniforms WGSL and Blood packer for mutation tests.
  const pbrSrc = fs.readFileSync(path.join(REPO_ROOT, "pkg/render/pbr_cache.blood"), "utf8");
  const pbrShader = extractWgslShadersFromBlood(pbrSrc, "pkg/render/pbr_cache.blood")
    .find((s) => s.constName === "render.SHADER_PBR_WGSL");
  const pbrPackerBody = extractBloodFunctionBody(pbrSrc, "pbr_pack_frame_uniforms");
  const pbrSpec = UNIFORM_SPECS["pkg/render/pbr_cache.blood::PbrFrameUniforms"].packers[0];

  // 3. Missing field in WGSL struct must fail with clear diagnostic.
  {
    const mutatedWgsl = pbrShader.wgsl.replace(/\tshadow_extent: vec4<f32>,[^\n]*\n/, "");
    const layout = computeWgslStructLayout("PbrFrameUniforms", parseWgslStructs(mutatedWgsl), true);
    const packer = parseBloodPackerBlock(pbrPackerBody, "u");
    const errs = verifyUniformStruct({
      structLayout: layout,
      packer,
      fieldExpectations: pbrSpec.fieldExpectations,
      label: "self-test-missing-field",
    });
    assert(errs.length > 0, "missing field must produce errors");
    assert(errs.some((e) => e.includes("464") && e.includes("480")), `expected size mismatch diagnostic, got: ${errs.join("; ")}`);
    assert(errs.some((e) => e.includes("shadow_extent")), `expected missing field name diagnostic, got: ${errs.join("; ")}`);
    results.push(`missing-field: PASS (caught ${errs.length} errors: ${errs[0]})`);
  }

  // 4. Wrong alignment / size (vec3<f32> padding mismatch + wrong capacity) must fail.
  {
    const wgsl = `
      struct AlignTest {
        a: f32,
        b: vec3<f32>,
      }
    `;
    const bloodBody = `
      let u = std.bytes.Bytes.with_capacity(16u64)
      push_f32_le(mut u, val_a)
      push_f32_le(mut u, val_bx)
      push_f32_le(mut u, val_by)
      push_f32_le(mut u, val_bz)
    `;
    const layout = computeWgslStructLayout("AlignTest", parseWgslStructs(wgsl), true);
    const packer = parseBloodPackerBlock(bloodBody, "u");
    const errs = verifyUniformStruct({
      structLayout: layout,
      packer,
      fieldExpectations: { a: [/^val_a$/], b: [/^val_bx$/, /^val_by$/, /^val_bz$/] },
      label: "self-test-alignment",
    });
    assert(errs.length > 0, "wrong alignment/size must produce errors");
    assert(errs.some((e) => e.includes("32") && e.includes("16")), `expected 32 vs 16 size diagnostic, got: ${errs.join("; ")}`);
    assert(errs.some((e) => e.includes(".b") && e.includes("offset 16")), `expected offset 16 diagnostic, got: ${errs.join("; ")}`);
    results.push(`wrong-alignment-size: PASS (caught ${errs.length} errors: ${errs[0]})`);
  }

  // 5. Swapped vec4 fields in WGSL (same total size 480B, same types!) must fail.
  {
    const swappedWgsl = pbrShader.wgsl
      .replace("shadow_params: vec4<f32>,", "__TMP_SWAP__: vec4<f32>,")
      .replace("shadow_pcss: vec4<f32>,", "shadow_params: vec4<f32>,")
      .replace("__TMP_SWAP__: vec4<f32>,", "shadow_pcss: vec4<f32>,");
    const layout = computeWgslStructLayout("PbrFrameUniforms", parseWgslStructs(swappedWgsl), true);
    assert(layout.size === 480, "swapped struct must still be 480 bytes");
    const packer = parseBloodPackerBlock(pbrPackerBody, "u");
    const errs = verifyUniformStruct({
      structLayout: layout,
      packer,
      fieldExpectations: pbrSpec.fieldExpectations,
      label: "self-test-swapped-wgsl-vec4",
    });
    assert(errs.length >= 2, `swapped vec4 fields must fail both fields, got ${errs.length}`);
    assert(errs.some((e) => e.includes("shadow_pcss") && e.includes("offset 432")), `expected shadow_pcss offset 432 error, got: ${errs.join("; ")}`);
    assert(errs.some((e) => e.includes("shadow_params") && e.includes("offset 448")), `expected shadow_params offset 448 error, got: ${errs.join("; ")}`);
    results.push(`swapped-vec4-wgsl: PASS (caught ${errs.length} errors: ${errs[0]})`);
  }

  // 6. Swapped vec4 writes in Blood CPU packer (same total size 480B!) must fail.
  {
    const lineA = "pbr_push_f32_le(mut u, scene.camera.eye.x); pbr_push_f32_le(mut u, scene.camera.eye.y); pbr_push_f32_le(mut u, scene.camera.eye.z); pbr_push_f32_le(mut u, scene.exposure)";
    const lineB = "pbr_push_f32_le(mut u, sun.x); pbr_push_f32_le(mut u, sun.y); pbr_push_f32_le(mut u, sun.z); pbr_push_f32_le(mut u, scene.sun_intensity)";
    const swappedBlood = pbrPackerBody.replace(lineA, "__LINE_TMP__").replace(lineB, lineA).replace("__LINE_TMP__", lineB);
    const layout = computeWgslStructLayout("PbrFrameUniforms", parseWgslStructs(pbrShader.wgsl), true);
    const packer = parseBloodPackerBlock(swappedBlood, "u");
    assert(packer.totalBytes === 480, "swapped packer must still write 480 bytes");
    const errs = verifyUniformStruct({
      structLayout: layout,
      packer,
      fieldExpectations: pbrSpec.fieldExpectations,
      label: "self-test-swapped-blood-vec4",
    });
    assert(errs.length >= 2, `swapped Blood vec4 writes must fail, got ${errs.length}`);
    assert(errs.some((e) => e.includes("cam_eye_exposure") && e.includes("offset 192")), `expected cam_eye_exposure error, got: ${errs.join("; ")}`);
    assert(errs.some((e) => e.includes("sun_dir_intensity") && e.includes("offset 208")), `expected sun_dir_intensity error, got: ${errs.join("; ")}`);
    results.push(`swapped-vec4-blood: PASS (caught ${errs.length} errors: ${errs[0]})`);
  }

  // 7. Wrong scalar type (f32 written where WGSL expects vec4<u32>) must fail.
  {
    const advSrc = fs.readFileSync(path.join(REPO_ROOT, "pkg/render/pbr_advanced.blood"), "utf8");
    const clShader = extractWgslShadersFromBlood(advSrc, "pkg/render/pbr_advanced.blood")
      .find((s) => s.constName === "render.SHADER_PBR_CLUSTERED_WGSL");
    const clBody = extractBloodFunctionBody(advSrc, "render.execute_clustered_pbr_offscreen")
      .replace("u_frame.push_u32_le(grid.clusters_x)", "adv_push_f32_le(mut u_frame, grid.clusters_x)");
    const clSpec = UNIFORM_SPECS["pkg/render/pbr_advanced.blood::ClusteredFrameUniforms"].packers[0];
    const helpers = new Map([
      ["render.sh_pack_uniform_bytes", { body: extractBloodFunctionBody(advSrc, "render.sh_pack_uniform_bytes"), bufVar: "out" }],
    ]);
    const layout = computeWgslStructLayout("ClusteredFrameUniforms", parseWgslStructs(clShader.wgsl), true);
    const packer = parseBloodPackerBlock(clBody, "u_frame", helpers);
    const errs = verifyUniformStruct({
      structLayout: layout,
      packer,
      fieldExpectations: clSpec.fieldExpectations,
      label: "self-test-scalar-type",
    });
    assert(errs.length > 0 && errs.some((e) => e.includes("grid_dims") && e.includes("expected u32")), `expected u32 type error, got: ${errs.join("; ")}`);
    results.push(`wrong-scalar-type: PASS (caught ${errs.length} errors: ${errs[0]})`);
  }

  for (const line of results) console.log(`  [self-test] ${line}`);
  console.log(`WGSL uniform checker self-test PASSED (${results.length} cases).`);
}

// ---------------------------------------------------------------------------
// CLI entry point
// ---------------------------------------------------------------------------

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--self-test")) {
    runSelfTest();
    process.exit(0);
  }

  const { verified, errors } = runRepoCheck();
  if (errors.length > 0) {
    console.error(`WGSL uniform layout check FAILED with ${errors.length} error(s):`);
    for (const err of errors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }

  for (const v of verified) {
    console.log(
      `  PASS ${v.struct.padEnd(24)} ${String(v.size).padStart(4)}B (align ${String(v.align).padStart(2)}, ${String(v.fields).padStart(2)} fields) [${v.file} :: ${v.shader}]`,
    );
  }
  console.log(`Verified ${verified.length} WGSL uniform structs across ${SCAN_DIRS.join(" and ")}.`);
}
