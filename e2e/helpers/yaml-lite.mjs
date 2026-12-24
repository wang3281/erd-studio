import { readFileSync } from "node:fs";

// ============================================================================
// Layer 1 — Quote-, Escape-, & Comment-Aware YAML 1.2 Primitives
// ============================================================================

function indentOf(line) {
  const m = line.match(/^(\s*)/);
  return m ? m[1].length : 0;
}

function isQuoteBoundary(str, idx) {
  return idx === 0 || !/[A-Za-z0-9_]/.test(str[idx - 1]);
}

function scanDoubleQuoted(str, startIdx) {
  if (str[startIdx] !== '"') return null;
  let value = "";
  for (let i = startIdx + 1; i < str.length; i++) {
    const ch = str[i];
    if (ch === "\\") {
      if (i + 1 >= str.length) return null;
      const next = str[++i];
      if (next === "n") value += "\n";
      else if (next === "r") value += "\r";
      else if (next === "t") value += "\t";
      else if (next === "0") value += "\0";
      else value += next;
    } else if (ch === '"') {
      return { endIdx: i, value };
    } else {
      value += ch;
    }
  }
  return null;
}

function scanSingleQuoted(str, startIdx) {
  if (str[startIdx] !== "'") return null;
  let value = "";
  for (let i = startIdx + 1; i < str.length; i++) {
    const ch = str[i];
    if (ch === "'") {
      if (str[i + 1] === "'") {
        value += "'";
        i++;
      } else {
        return { endIdx: i, value };
      }
    } else {
      value += ch;
    }
  }
  return null;
}

function stripInlineComment(raw) {
  const s = String(raw ?? "").trim();
  if (!s || s.startsWith("#")) return "";

  if (s[0] === '"') {
    const q = scanDoubleQuoted(s, 0);
    if (q && /^\s*(?:#.*)?$/.test(s.slice(q.endIdx + 1))) {
      return s.slice(0, q.endIdx + 1);
    }
  } else if (s[0] === "'") {
    const q = scanSingleQuoted(s, 0);
    if (q && /^\s*(?:#.*)?$/.test(s.slice(q.endIdx + 1))) {
      return s.slice(0, q.endIdx + 1);
    }
  } else if (s[0] === "{" || s[0] === "[") {
    let inSingle = false;
    let inDouble = false;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (inDouble) {
        if (ch === "\\") i++;
        else if (ch === '"') inDouble = false;
      } else if (inSingle) {
        if (ch === "'") {
          if (s[i + 1] === "'") i++;
          else inSingle = false;
        }
      } else {
        if (ch === "#" && (i === 0 || /\s/.test(s[i - 1]))) {
          return s.slice(0, i).trim();
        }
        if (ch === '"' && isQuoteBoundary(s, i)) inDouble = true;
        else if (ch === "'" && isQuoteBoundary(s, i)) inSingle = true;
      }
    }
    return s;
  }

  // YAML 1.2 §6.8 plain scalar: `#` preceded by whitespace always opens a comment
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "#" && (i === 0 || /\s/.test(s[i - 1]))) {
      return s.slice(0, i).trim();
    }
  }
  return s;
}

function unquote(raw) {
  const v = stripInlineComment(raw);
  if (v.length >= 2 && v[0] === '"') {
    const q = scanDoubleQuoted(v, 0);
    if (q && q.endIdx === v.length - 1) return q.value;
  }
  if (v.length >= 2 && v[0] === "'") {
    const q = scanSingleQuoted(v, 0);
    if (q && q.endIdx === v.length - 1) return q.value;
  }
  return v;
}

function isBlankOrComment(line) {
  const t = line.trim();
  return t === "" || t.startsWith("#");
}

function isSequenceItemLine(trimmed) {
  return trimmed === "-" || /^-\s/.test(trimmed);
}

function isBlockScalarIndicator(rawValue) {
  const cleaned = stripInlineComment(rawValue ?? "");
  return /^[|>](?:[+-]?[1-9]?|[1-9]?[+-]?)$/.test(cleaned);
}

function parseMappingEntry(str) {
  const trimmed = String(str ?? "").trim();
  if (!trimmed || trimmed.startsWith("#") || isSequenceItemLine(trimmed)) return null;

  if (trimmed[0] === '"') {
    const q = scanDoubleQuoted(trimmed, 0);
    if (!q) return null;
    const after = trimmed.slice(q.endIdx + 1);
    const m = after.match(/^(\s*:)(.*)$/);
    if (!m) return null;
    return {
      key: q.value,
      keyPrefix: trimmed.slice(0, q.endIdx + 1) + m[1],
      rawValue: m[2],
      value: stripInlineComment(m[2]),
    };
  }

  if (trimmed[0] === "'") {
    const q = scanSingleQuoted(trimmed, 0);
    if (!q) return null;
    const after = trimmed.slice(q.endIdx + 1);
    const m = after.match(/^(\s*:)(.*)$/);
    if (!m) return null;
    return {
      key: q.value,
      keyPrefix: trimmed.slice(0, q.endIdx + 1) + m[1],
      rawValue: m[2],
      value: stripInlineComment(m[2]),
    };
  }

  // Bare key: require whitespace or EOL after `:`, reject merge keys `<<:`
  const m = trimmed.match(/^([A-Za-z0-9_.-]+)(\s*:)(?:\s+(.*)|\s*)$/);
  if (!m) return null;
  const rawValue = m[3] ?? "";
  return {
    key: m[1],
    keyPrefix: m[1] + m[2],
    rawValue,
    value: stripInlineComment(rawValue),
  };
}

// ============================================================================
// Layer 2 — Flow Collections (`{ ... }`, `[ ... ]`, Single-Line & Multi-Line)
// ============================================================================

function scanFlowLine(rawLine, state) {
  let end = rawLine.length;
  for (let i = 0; i < rawLine.length; i++) {
    const ch = rawLine[i];
    if (state.inDouble) {
      if (ch === "\\") {
        i++;
      } else if (ch === '"') {
        state.inDouble = false;
      }
    } else if (state.inSingle) {
      if (ch === "'") {
        if (rawLine[i + 1] === "'") i++;
        else state.inSingle = false;
      }
    } else {
      if (ch === "#" && (i === 0 || /\s/.test(rawLine[i - 1]))) {
        end = i;
        break;
      }
      if (ch === '"' && isQuoteBoundary(rawLine, i)) {
        state.inDouble = true;
      } else if (ch === "'" && isQuoteBoundary(rawLine, i)) {
        state.inSingle = true;
      } else if (ch === "{") {
        state.curly++;
      } else if (ch === "}") {
        state.curly--;
      } else if (ch === "[") {
        state.square++;
      } else if (ch === "]") {
        state.square--;
      }
    }
  }
  return rawLine.slice(0, end).trim();
}

function collectFlowText(firstCleaned, lines, startIdx) {
  const state = { curly: 0, square: 0, inSingle: false, inDouble: false };
  const parts = [];
  const firstPart = scanFlowLine(firstCleaned, state);
  if (firstPart) parts.push(firstPart);

  let endIdx = startIdx;
  while (
    (state.curly > 0 || state.square > 0 || state.inSingle || state.inDouble) &&
    endIdx + 1 < lines.length
  ) {
    endIdx++;
    const seg = scanFlowLine(lines[endIdx], state);
    if (seg) parts.push(seg);
  }

  const balanced =
    state.curly === 0 && state.square === 0 && !state.inSingle && !state.inDouble;
  return { text: parts.join(" "), endIdx, balanced };
}

function isBalancedWrapping(cleaned, openCh, closeCh) {
  if (cleaned.length < 2 || cleaned[0] !== openCh || cleaned[cleaned.length - 1] !== closeCh) {
    return false;
  }
  let curly = 0;
  let square = 0;
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (inDouble) {
      if (ch === "\\") i++;
      else if (ch === '"') inDouble = false;
    } else if (inSingle) {
      if (ch === "'") {
        if (cleaned[i + 1] === "'") i++;
        else inSingle = false;
      }
    } else {
      if (ch === '"' && isQuoteBoundary(cleaned, i)) inDouble = true;
      else if (ch === "'" && isQuoteBoundary(cleaned, i)) inSingle = true;
      else if (ch === "{") curly++;
      else if (ch === "}") curly--;
      else if (ch === "[") square++;
      else if (ch === "]") square--;

      if (curly < 0 || square < 0) return false;
      if (curly === 0 && square === 0 && i < cleaned.length - 1) return false;
    }
  }
  return curly === 0 && square === 0 && !inSingle && !inDouble;
}

function splitTopLevelFlow(inner, delimiter = ",") {
  const parts = [];
  let start = 0;
  let curly = 0;
  let square = 0;
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (inDouble) {
      if (ch === "\\") i++;
      else if (ch === '"') inDouble = false;
    } else if (inSingle) {
      if (ch === "'") {
        if (inner[i + 1] === "'") i++;
        else inSingle = false;
      }
    } else {
      if (ch === '"' && isQuoteBoundary(inner, i)) inDouble = true;
      else if (ch === "'" && isQuoteBoundary(inner, i)) inSingle = true;
      else if (ch === "{") curly++;
      else if (ch === "}") curly--;
      else if (ch === "[") square++;
      else if (ch === "]") square--;
      else if (ch === delimiter && curly === 0 && square === 0) {
        parts.push(inner.slice(start, i).trim());
        start = i + 1;
      }
    }
  }
  const tail = inner.slice(start).trim();
  if (tail.length > 0) parts.push(tail);
  return parts;
}

function parseFlowMap(flowText) {
  const cleaned = stripInlineComment(flowText);
  if (!isBalancedWrapping(cleaned, "{", "}")) {
    return { _scalar: unquote(cleaned) };
  }
  const inner = cleaned.slice(1, -1).trim();
  if (!inner) return {};

  const map = {};
  const seen = new Set();
  for (const part of splitTopLevelFlow(inner, ",")) {
    if (!part) continue;
    const entry = parseMappingEntry(part);
    if (!entry) {
      map._scalar = cleaned;
      continue;
    }
    const val =
      entry.value.startsWith("{") || entry.value.startsWith("[")
        ? entry.value
        : unquote(entry.value);
    if (seen.has(entry.key)) {
      map._scalar = `duplicate key: ${entry.key}`;
      if (map[entry.key] !== "write") {
        map[entry.key] = val;
      }
    } else {
      seen.add(entry.key);
      map[entry.key] = val;
    }
  }
  return map;
}

function parseFlowSequence(flowText) {
  const cleaned = stripInlineComment(flowText);
  if (!isBalancedWrapping(cleaned, "[", "]")) return null;
  const inner = cleaned.slice(1, -1).trim();
  if (!inner) return [];
  return splitTopLevelFlow(inner, ",").filter((p) => p.length > 0);
}

// ============================================================================
// Layer 3 — Block Scalars & Multi-Line Plain Scalars
// ============================================================================

function collectBlockScalar(lines, startIdx, keyIndent, indicator) {
  const style = indicator[0]; // "|" or ">"
  const chomp = indicator.includes("-") ? "-" : indicator.includes("+") ? "+" : "";
  const dm = indicator.match(/[1-9]/);
  const explicitIndent = dm ? Number(dm[0]) : null;

  const rawBody = [];
  let endIdx = startIdx;
  for (let j = startIdx + 1; j < lines.length; j++) {
    const line = lines[j];
    if (line.trim() !== "" && indentOf(line) <= keyIndent) break;
    rawBody.push(line);
    endIdx = j;
  }

  let contentIndent = explicitIndent !== null ? keyIndent + explicitIndent : null;
  if (contentIndent === null) {
    for (const l of rawBody) {
      if (l.trim() !== "") {
        const ind = indentOf(l);
        if (contentIndent === null || ind < contentIndent) contentIndent = ind;
      }
    }
  }
  if (contentIndent === null) contentIndent = 0;

  const stripped = rawBody.map((l) =>
    l.trim() === "" ? "" : l.slice(Math.min(contentIndent, indentOf(l))),
  );

  // Apply chomping to trailing empty lines
  let trimmed = stripped;
  if (chomp !== "+") {
    let lastNonEmpty = trimmed.length - 1;
    while (lastNonEmpty >= 0 && trimmed[lastNonEmpty] === "") lastNonEmpty--;
    trimmed = trimmed.slice(0, lastNonEmpty + 1);
  }

  let value;
  if (style === ">") {
    const paragraphs = [];
    let buf = [];
    for (const l of trimmed) {
      if (l === "") {
        if (buf.length > 0) {
          paragraphs.push(buf.join(" "));
          buf = [];
        } else {
          paragraphs.push("");
        }
      } else {
        buf.push(l);
      }
    }
    if (buf.length > 0) paragraphs.push(buf.join(" "));
    value = paragraphs.join("\n");
  } else {
    value = trimmed.join("\n");
  }

  if (chomp === "" && value.length > 0) {
    value += "\n";
  }

  return { value, endIdx };
}

function collectScalarValue(lines, idx, keyIndent, rawInlineValue) {
  const cleanedInline = stripInlineComment(rawInlineValue ?? "");

  if (isBlockScalarIndicator(cleanedInline)) {
    return collectBlockScalar(lines, idx, keyIndent, cleanedInline);
  }

  if (cleanedInline.length >= 2 && cleanedInline[0] === '"') {
    const q = scanDoubleQuoted(cleanedInline, 0);
    if (q && q.endIdx === cleanedInline.length - 1) {
      return { value: q.value, endIdx: idx };
    }
  }
  if (cleanedInline.length >= 2 && cleanedInline[0] === "'") {
    const q = scanSingleQuoted(cleanedInline, 0);
    if (q && q.endIdx === cleanedInline.length - 1) {
      return { value: q.value, endIdx: idx };
    }
  }

  const parts = [];
  if (cleanedInline !== "") parts.push(cleanedInline);

  let endIdx = idx;
  for (let j = idx + 1; j < lines.length; j++) {
    const line = lines[j];
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) {
      // Allow leading blank/comment lines before a next-line scalar (e.g. `uses:\n  # pinned\n  ref`),
      // but stop once scalar text has started.
      if (parts.length > 0) break;
      continue;
    }
    if (indentOf(line) <= keyIndent) break;
    if (parts.length === 0 && isSequenceItemLine(trimmed)) break;

    const cleaned = stripInlineComment(line);
    if (!cleaned) {
      if (parts.length > 0) break;
      continue;
    }

    if (parts.length === 0) {
      if (cleaned.length >= 2 && (cleaned[0] === '"' || cleaned[0] === "'")) {
        const uq = unquote(cleaned);
        if (uq !== cleaned) {
          return { value: uq, endIdx: j };
        }
      }
    }
    parts.push(cleaned);
    endIdx = j;
  }

  return { value: parts.join(" "), endIdx };
}

// ============================================================================
// Layer 4 — Unified Workflow Section Parsers & Exports
// ============================================================================

/**
 * Strips YAML comments across a document while preserving block-scalar bodies
 * (such as `run: |` scripts) verbatim and keeping `#` inside quoted strings.
 */
export function stripYamlComments(content) {
  const normalized = String(content ?? "").replace(/^\uFEFF/, "");
  const lines = normalized.split(/\r?\n/);
  const out = [];
  let blockScalarIndent = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (blockScalarIndent !== null) {
      if (line.trim() === "" || indentOf(line) > blockScalarIndent) {
        out.push(line);
        continue;
      }
      blockScalarIndent = null;
    }

    const trimmed = line.trim();
    if (trimmed === "") {
      out.push(line);
      continue;
    }
    if (trimmed.startsWith("#")) {
      out.push("");
      continue;
    }

    const seqMatch = line.match(/^(\s*-\s+)(.*)$/);
    if (seqMatch) {
      const [, prefix, rest] = seqMatch;
      const restEntry = parseMappingEntry(rest);
      if (restEntry) {
        out.push(prefix + restEntry.keyPrefix + (restEntry.value ? ` ${restEntry.value}` : ""));
        if (isBlockScalarIndicator(restEntry.value)) {
          blockScalarIndent = prefix.length;
        }
      } else {
        const cleaned = stripInlineComment(rest);
        out.push(cleaned ? `${prefix}${cleaned}` : prefix.trimEnd());
      }
      continue;
    }

    const indent = line.slice(0, indentOf(line));
    const entry = parseMappingEntry(line);
    if (entry) {
      out.push(indent + entry.keyPrefix + (entry.value ? ` ${entry.value}` : ""));
      if (isBlockScalarIndicator(entry.value)) {
        blockScalarIndent = indent.length;
      }
    } else {
      const cleaned = stripInlineComment(line);
      out.push(cleaned ? `${indent}${cleaned}` : "");
    }
  }

  return out.join("\n");
}

function extractAllTopLevelBlocks(content, key) {
  const normalized = String(content ?? "").replace(/^\uFEFF/, "");
  const lines = normalized.split(/\r?\n/);
  const blocks = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (isBlankOrComment(line)) continue;
    if (indentOf(line) !== 0) continue;

    const trimmed = line.trim();
    if (trimmed === "---" || trimmed === "...") continue;

    const entry = parseMappingEntry(line);
    if (!entry) continue;

    const startIdx = i;
    const inlineValue = entry.value;
    const blockLines = [];

    if (isBlockScalarIndicator(inlineValue)) {
      const bs = collectBlockScalar(lines, startIdx, 0, inlineValue);
      for (let j = startIdx + 1; j <= bs.endIdx; j++) blockLines.push(lines[j]);
      i = bs.endIdx;
    } else if (inlineValue.startsWith("{") || inlineValue.startsWith("[")) {
      const flow = collectFlowText(inlineValue, lines, startIdx);
      for (let j = startIdx + 1; j <= flow.endIdx; j++) blockLines.push(lines[j]);
      i = flow.endIdx;
    } else {
      let lastIdx = startIdx;
      for (let j = startIdx + 1; j < lines.length; j++) {
        const l = lines[j];
        const tr = l.trim();
        if (tr !== "" && !tr.startsWith("#") && indentOf(l) === 0) {
          if (tr === "---" || tr === "..." || !isSequenceItemLine(tr)) {
            break;
          }
        }
        blockLines.push(l);
        lastIdx = j;
      }
      i = lastIdx;
    }

    if (entry.key === key) {
      blocks.push({
        lineNumber: startIdx + 1,
        inlineValue,
        lines: blockLines,
        text: blockLines.join("\n"),
      });
    }
  }

  return blocks;
}

/**
 * Extracts a top-level YAML block (from `key:` at column 0 until the next column-0 key).
 * Strips inline comments from `inlineValue`, handles quoted keys, multi-line flow collections,
 * zero-indent column-0 sequences, and reports `duplicate: true` when repeated.
 */
export function extractTopLevelBlock(content, key) {
  const blocks = extractAllTopLevelBlocks(content, key);
  if (blocks.length === 0) return null;
  return {
    ...blocks[0],
    duplicate: blocks.length > 1,
  };
}

/**
 * Parses a flat key: value mapping inside an indented block (e.g. permissions, concurrency).
 * Records `_scalar` fail-closed on unparseable/merge lines or duplicate keys.
 */
export function parseFlatMap(blockLines) {
  const result = {};
  if (!blockLines || blockLines.length === 0) return result;

  const seen = new Set();
  let baseIndent = null;
  for (let i = 0; i < blockLines.length; i++) {
    const line = blockLines[i];
    if (isBlankOrComment(line)) continue;
    const ind = indentOf(line);
    if (baseIndent === null) baseIndent = ind;
    if (ind < baseIndent) {
      result._scalar = line.trim();
      continue;
    }
    if (ind > baseIndent) continue;

    const entry = parseMappingEntry(line);
    if (!entry) {
      result._scalar = line.trim();
      continue;
    }

    let val;
    if (entry.value.startsWith("{") || entry.value.startsWith("[")) {
      const flow = collectFlowText(entry.value, blockLines, i);
      val = flow.text;
      i = flow.endIdx;
    } else {
      const sc = collectScalarValue(blockLines, i, ind, entry.rawValue);
      val = sc.value;
      i = sc.endIdx;
    }

    if (seen.has(entry.key)) {
      result._scalar = `duplicate key: ${entry.key}`;
      if (result[entry.key] !== "write") {
        result[entry.key] = val;
      }
    } else {
      seen.add(entry.key);
      result[entry.key] = val;
    }
  }
  return result;
}

function parsePermissionsField(inlineValue, blockLines, isDuplicate = false) {
  if (isDuplicate) return { _scalar: "duplicate permissions block" };

  const cleaned = stripInlineComment(inlineValue ?? "");
  if (cleaned.startsWith("{")) {
    const flow = collectFlowText(cleaned, blockLines ?? [], -1);
    return flow.balanced ? parseFlowMap(flow.text) : { _scalar: flow.text };
  }
  if (cleaned !== "") {
    return { _scalar: unquote(cleaned) };
  }

  const lines = blockLines ?? [];
  const firstIdx = lines.findIndex((l) => !isBlankOrComment(l));
  if (firstIdx === -1) {
    // Explicit empty `permissions:` fails closed (distinct from omitted `null` and explicit `{}`)
    return { _scalar: "" };
  }

  const firstCleaned = stripInlineComment(lines[firstIdx]);
  if (firstCleaned.startsWith("{")) {
    const flow = collectFlowText(firstCleaned, lines, firstIdx);
    return flow.balanced ? parseFlowMap(flow.text) : { _scalar: flow.text };
  }
  return parseFlatMap(lines);
}

function parseConcurrencyField(inlineValue, blockLines, isDuplicate = false) {
  if (isDuplicate) return { _scalar: "duplicate concurrency block" };

  const cleaned = stripInlineComment(inlineValue ?? "");
  if (cleaned.startsWith("{")) {
    const flow = collectFlowText(cleaned, blockLines ?? [], -1);
    return flow.balanced ? parseFlowMap(flow.text) : { _scalar: flow.text };
  }
  if (cleaned !== "") {
    return { group: unquote(cleaned) };
  }

  const lines = blockLines ?? [];
  const firstIdx = lines.findIndex((l) => !isBlankOrComment(l));
  if (firstIdx === -1) return {};

  const firstCleaned = stripInlineComment(lines[firstIdx]);
  if (firstCleaned.startsWith("{")) {
    const flow = collectFlowText(firstCleaned, lines, firstIdx);
    return flow.balanced ? parseFlowMap(flow.text) : { _scalar: flow.text };
  }
  return parseFlatMap(lines);
}

function parseContinueOnError(raw) {
  const v = unquote(raw ?? "").trim();
  if (v === "") return false;
  if (/^(?:false|\$\{\{\s*false\s*\}\})$/i.test(v)) return false;
  return true;
}

function parseUsesRef(ref, lineNumber, raw) {
  const atIdx = ref.lastIndexOf("@");
  const action = atIdx !== -1 ? ref.slice(0, atIdx) : ref;
  const version = atIdx !== -1 ? ref.slice(atIdx + 1) : "";
  return {
    lineNumber,
    raw: raw ?? ref,
    ref,
    action,
    version,
  };
}

function parseOnBlocks(onBlocks) {
  const triggers = new Set();
  const crons = [];
  const raw = onBlocks.map((b) => b.text).join("\n");

  const extractCronsFromFlowSeq = (schedStr) => {
    const seq = parseFlowSequence(schedStr);
    if (!seq) return;
    for (const item of seq) {
      const m = parseFlowMap(item);
      if (typeof m.cron === "string" && m.cron) crons.push(m.cron);
    }
  };

  for (const onBlock of onBlocks) {
    const cleaned = stripInlineComment(onBlock.inlineValue);
    const lines = onBlock.lines;

    if (cleaned.startsWith("[")) {
      const flow = collectFlowText(cleaned, lines, -1);
      for (const item of parseFlowSequence(flow.text) ?? []) {
        const t = unquote(item);
        if (t) triggers.add(t);
      }
      continue;
    }

    if (cleaned.startsWith("{")) {
      const flow = collectFlowText(cleaned, lines, -1);
      const map = parseFlowMap(flow.text);
      for (const [k, v] of Object.entries(map)) {
        if (k === "_scalar") continue;
        triggers.add(k);
        if (k === "schedule" && typeof v === "string" && v.startsWith("[")) {
          extractCronsFromFlowSeq(v);
        }
      }
      continue;
    }

    if (cleaned !== "") {
      triggers.add(unquote(cleaned));
      continue;
    }

    const firstIdx = lines.findIndex((l) => !isBlankOrComment(l));
    if (firstIdx === -1) continue;

    const firstCleaned = stripInlineComment(lines[firstIdx]);
    if (firstCleaned.startsWith("[")) {
      const flow = collectFlowText(firstCleaned, lines, firstIdx);
      for (const item of parseFlowSequence(flow.text) ?? []) {
        const t = unquote(item);
        if (t) triggers.add(t);
      }
      continue;
    }
    if (firstCleaned.startsWith("{")) {
      const flow = collectFlowText(firstCleaned, lines, firstIdx);
      const map = parseFlowMap(flow.text);
      for (const [k, v] of Object.entries(map)) {
        if (k === "_scalar") continue;
        triggers.add(k);
        if (k === "schedule" && typeof v === "string" && v.startsWith("[")) {
          extractCronsFromFlowSeq(v);
        }
      }
      continue;
    }

    const baseIndent = indentOf(lines[firstIdx]);
    if (isSequenceItemLine(lines[firstIdx].trim())) {
      for (let i = firstIdx; i < lines.length; i++) {
        const l = lines[i];
        if (isBlankOrComment(l)) continue;
        if (indentOf(l) !== baseIndent) continue;
        const tr = l.trim();
        if (isSequenceItemLine(tr)) {
          const item = unquote(tr.slice(1));
          if (item) triggers.add(item);
        }
      }
      continue;
    }

    // Block mapping under `on:`
    for (let i = firstIdx; i < lines.length; i++) {
      const line = lines[i];
      if (isBlankOrComment(line)) continue;
      const ind = indentOf(line);
      if (ind !== baseIndent) continue;

      const entry = parseMappingEntry(line);
      if (!entry) continue;
      triggers.add(entry.key);

      if (isBlockScalarIndicator(entry.value)) {
        i = collectBlockScalar(lines, i, ind, entry.value).endIdx;
        continue;
      }

      if (entry.key === "schedule") {
        if (entry.value.startsWith("[")) {
          const flow = collectFlowText(entry.value, lines, i);
          extractCronsFromFlowSeq(flow.text);
          i = flow.endIdx;
          continue;
        }
        // Scan schedule sequence items (supporting indented & zero-indent `-`, flow `- { cron: ... }`, quoted `"cron":`)
        for (let j = i + 1; j < lines.length; j++) {
          const sl = lines[j];
          if (isBlankOrComment(sl)) {
            i = j;
            continue;
          }
          const sInd = indentOf(sl);
          const sTrim = sl.trim();
          if (sInd < baseIndent || (sInd === baseIndent && !isSequenceItemLine(sTrim))) {
            break;
          }
          i = j;
          if (isSequenceItemLine(sTrim)) {
            const afterDash = stripInlineComment(sTrim.slice(1));
            if (afterDash.startsWith("{")) {
              const flow = collectFlowText(afterDash, lines, j);
              const m = parseFlowMap(flow.text);
              if (typeof m.cron === "string" && m.cron) crons.push(m.cron);
              j = flow.endIdx;
              i = j;
              continue;
            }
            const me = parseMappingEntry(sTrim.slice(1));
            if (me && me.key === "cron") {
              const sc = collectScalarValue(lines, j, sInd + 1, me.rawValue);
              if (sc.value) crons.push(sc.value);
              j = sc.endIdx;
              i = j;
            }
          } else {
            const cleanedLine = stripInlineComment(sl);
            if (cleanedLine.startsWith("{")) {
              const flow = collectFlowText(cleanedLine, lines, j);
              const m = parseFlowMap(flow.text);
              if (typeof m.cron === "string" && m.cron) crons.push(m.cron);
              j = flow.endIdx;
              i = j;
              continue;
            }
            const me = parseMappingEntry(sl);
            if (me && me.key === "cron") {
              const sc = collectScalarValue(lines, j, sInd, me.rawValue);
              if (sc.value) crons.push(sc.value);
              j = sc.endIdx;
              i = j;
            }
          }
        }
      }
    }
  }

  return { raw, triggers, crons };
}

function parseFlowStep(flowText, lineNumber, originalText = null) {
  const map = parseFlowMap(flowText);
  const name = typeof map.name === "string" && map.name ? map.name : null;
  const uses = typeof map.uses === "string" && map.uses ? map.uses : null;
  const workingDirectory =
    typeof map["working-directory"] === "string" && map["working-directory"]
      ? map["working-directory"]
      : null;
  const continueOnError =
    "continue-on-error" in map ? parseContinueOnError(map["continue-on-error"]) : false;
  const run = typeof map.run === "string" ? map.run : "";
  return {
    name,
    uses,
    workingDirectory,
    continueOnError,
    run,
    text: originalText ?? flowText,
    _usesRef: uses ? parseUsesRef(uses, lineNumber, uses) : null,
  };
}

function parseStep(lineEntries) {
  const rawLines = lineEntries.map((e) => e.line);
  const text = rawLines.join("\n");

  const firstIdx = rawLines.findIndex((l) => !isBlankOrComment(l));
  if (firstIdx === -1) {
    return { name: null, uses: null, workingDirectory: null, continueOnError: false, run: "", text, _usesRef: null };
  }

  const firstLine = rawLines[firstIdx];
  const firstTrim = firstLine.trim();
  const afterDashRaw = isSequenceItemLine(firstTrim) ? firstTrim.slice(1) : firstTrim;
  const afterDash = stripInlineComment(afterDashRaw);

  // Flow-mapping step: `- { uses: ..., run: ... }` (single or multi-line)
  if (afterDash.startsWith("{")) {
    const flow = collectFlowText(afterDash, rawLines, firstIdx);
    return parseFlowStep(flow.text, lineEntries[firstIdx].lineNumber, text);
  }

  // Bare `-` or `- # comment` followed by mapping or flow map on subsequent lines
  let activeEntries = lineEntries;
  let normLines = rawLines;
  let startIdx = firstIdx;

  if (isSequenceItemLine(firstTrim) && afterDash === "") {
    activeEntries = lineEntries.slice(firstIdx + 1);
    normLines = activeEntries.map((e) => e.line);
    startIdx = normLines.findIndex((l) => !isBlankOrComment(l));
    if (startIdx === -1) {
      return { name: null, uses: null, workingDirectory: null, continueOnError: false, run: "", text, _usesRef: null };
    }
    const nextCleaned = stripInlineComment(normLines[startIdx]);
    if (nextCleaned.startsWith("{")) {
      const flow = collectFlowText(nextCleaned, normLines, startIdx);
      return parseFlowStep(flow.text, activeEntries[startIdx].lineNumber, text);
    }
  } else {
    // Replace ONLY `-` with a single space on the first non-blank line so column alignment
    // is preserved verbatim even for multi-space dashes like `-   name: Foo`
    normLines = rawLines.slice();
    normLines[firstIdx] = firstLine.replace(/^(\s*)-(\s+)/, "$1 $2");
  }

  const propIndent = indentOf(normLines[startIdx]);
  let name = null;
  let uses = null;
  let workingDirectory = null;
  let continueOnError = false;
  let run = "";
  let usesRef = null;

  for (let i = startIdx; i < normLines.length; i++) {
    const line = normLines[i];
    if (isBlankOrComment(line)) continue;
    const ind = indentOf(line);
    if (ind !== propIndent) continue;

    const entry = parseMappingEntry(line);
    if (!entry) continue;

    if (entry.key === "name") {
      const sc = collectScalarValue(normLines, i, propIndent, entry.rawValue);
      name = sc.value || null;
      i = sc.endIdx;
    } else if (entry.key === "uses") {
      const sc = collectScalarValue(normLines, i, propIndent, entry.rawValue);
      uses = sc.value || null;
      if (uses) {
        usesRef = parseUsesRef(uses, activeEntries[i].lineNumber, entry.rawValue.trim() || uses);
      }
      i = sc.endIdx;
    } else if (entry.key === "working-directory") {
      const sc = collectScalarValue(normLines, i, propIndent, entry.rawValue);
      workingDirectory = sc.value || null;
      i = sc.endIdx;
    } else if (entry.key === "continue-on-error") {
      const sc = collectScalarValue(normLines, i, propIndent, entry.rawValue);
      continueOnError = parseContinueOnError(sc.value);
      i = sc.endIdx;
    } else if (entry.key === "run") {
      const sc = collectScalarValue(normLines, i, propIndent, entry.rawValue);
      run = sc.value;
      i = sc.endIdx;
    } else if (isBlockScalarIndicator(entry.value)) {
      i = collectBlockScalar(normLines, i, propIndent, entry.value).endIdx;
    } else if (entry.value.startsWith("{") || entry.value.startsWith("[")) {
      i = collectFlowText(entry.value, normLines, i).endIdx;
    }
  }

  return { name, uses, workingDirectory, continueOnError, run, text, _usesRef: usesRef };
}

function parseFlowJob(id, flowText, lineNumber) {
  const map = parseFlowMap(flowText);
  const name = typeof map.name === "string" && map.name ? map.name : null;

  let timeoutMinutes = null;
  if (typeof map["timeout-minutes"] === "string" && map["timeout-minutes"].trim() !== "") {
    const num = Number(map["timeout-minutes"]);
    timeoutMinutes = Number.isFinite(num) ? num : map["timeout-minutes"];
  }

  const continueOnError =
    "continue-on-error" in map ? parseContinueOnError(map["continue-on-error"]) : false;
  const uses = typeof map.uses === "string" && map.uses ? map.uses : null;
  const permissions = "permissions" in map ? parsePermissionsField(map.permissions, []) : null;

  const usesRefs = [];
  if (uses) usesRefs.push(parseUsesRef(uses, lineNumber, uses));

  const steps = [];
  if (typeof map.steps === "string" && map.steps.startsWith("[")) {
    for (const item of parseFlowSequence(map.steps) ?? []) {
      const st = parseFlowStep(item, lineNumber);
      if (st._usesRef) usesRefs.push(st._usesRef);
      const { _usesRef: _, ...publicStep } = st;
      steps.push(publicStep);
    }
  }

  return {
    id,
    name,
    timeoutMinutes,
    continueOnError,
    uses,
    permissions,
    steps,
    text: flowText,
    _usesRefs: usesRefs,
  };
}

function parseJobSection(id, lineEntries) {
  const rawLines = lineEntries.map((e) => e.line);
  const text = rawLines.join("\n");

  const firstIdx = rawLines.findIndex((l) => !isBlankOrComment(l));
  if (firstIdx === -1) {
    return {
      id,
      name: null,
      timeoutMinutes: null,
      continueOnError: false,
      uses: null,
      permissions: null,
      steps: [],
      text,
      _usesRefs: [],
    };
  }

  const firstCleaned = stripInlineComment(rawLines[firstIdx]);
  if (firstCleaned.startsWith("{")) {
    const flow = collectFlowText(firstCleaned, rawLines, firstIdx);
    const parsed = parseFlowJob(id, flow.text, lineEntries[firstIdx].lineNumber);
    return { ...parsed, text };
  }

  const propIndent = indentOf(rawLines[firstIdx]);
  let name = null;
  let timeoutMinutes = null;
  let continueOnError = false;
  let uses = null;
  let permissions = null;
  let permissionsSeen = false;
  const steps = [];
  const usesRefs = [];

  const pushFlowSteps = (flowText, lineNumber) => {
    for (const item of parseFlowSequence(flowText) ?? []) {
      const st = parseFlowStep(item, lineNumber);
      if (st._usesRef) usesRefs.push(st._usesRef);
      const { _usesRef: _, ...publicStep } = st;
      steps.push(publicStep);
    }
  };

  for (let i = firstIdx; i < lineEntries.length; i++) {
    const line = rawLines[i];
    if (isBlankOrComment(line)) continue;
    const ind = indentOf(line);
    if (ind !== propIndent) continue;

    const entry = parseMappingEntry(line);
    if (!entry) continue;

    if (entry.key === "name") {
      const sc = collectScalarValue(rawLines, i, propIndent, entry.rawValue);
      name = sc.value || null;
      i = sc.endIdx;
    } else if (entry.key === "timeout-minutes") {
      const sc = collectScalarValue(rawLines, i, propIndent, entry.rawValue);
      const rawVal = sc.value.trim();
      if (rawVal === "") {
        timeoutMinutes = null;
      } else {
        const num = Number(rawVal);
        timeoutMinutes = Number.isFinite(num) ? num : rawVal;
      }
      i = sc.endIdx;
    } else if (entry.key === "continue-on-error") {
      const sc = collectScalarValue(rawLines, i, propIndent, entry.rawValue);
      continueOnError = parseContinueOnError(sc.value);
      i = sc.endIdx;
    } else if (entry.key === "uses") {
      const sc = collectScalarValue(rawLines, i, propIndent, entry.rawValue);
      uses = sc.value || null;
      if (uses) {
        usesRefs.push(parseUsesRef(uses, lineEntries[i].lineNumber, entry.rawValue.trim() || uses));
      }
      i = sc.endIdx;
    } else if (entry.key === "permissions") {
      const isDup = permissionsSeen;
      permissionsSeen = true;
      if (entry.value.startsWith("{")) {
        const flow = collectFlowText(entry.value, rawLines, i);
        permissions = isDup
          ? { _scalar: "duplicate permissions block" }
          : flow.balanced
            ? parseFlowMap(flow.text)
            : { _scalar: flow.text };
        i = flow.endIdx;
      } else if (entry.value !== "") {
        permissions = parsePermissionsField(entry.value, [], isDup);
      } else {
        // Peek for next-line flow map (consuming closing `}` even at `propIndent`)
        let nextIdx = -1;
        for (let k = i + 1; k < rawLines.length; k++) {
          if (!isBlankOrComment(rawLines[k])) {
            nextIdx = k;
            break;
          }
        }
        if (
          nextIdx !== -1 &&
          indentOf(rawLines[nextIdx]) > propIndent &&
          stripInlineComment(rawLines[nextIdx]).startsWith("{")
        ) {
          const flow = collectFlowText(stripInlineComment(rawLines[nextIdx]), rawLines, nextIdx);
          permissions = isDup
            ? { _scalar: "duplicate permissions block" }
            : flow.balanced
              ? parseFlowMap(flow.text)
              : { _scalar: flow.text };
          i = flow.endIdx;
        } else {
          const permLines = [];
          let lastIdx = i;
          for (let j = i + 1; j < rawLines.length; j++) {
            const l = rawLines[j];
            if (!isBlankOrComment(l) && indentOf(l) <= propIndent) break;
            permLines.push(l);
            lastIdx = j;
          }
          permissions = parsePermissionsField("", permLines, isDup);
          i = lastIdx;
        }
      }
    } else if (entry.key === "steps") {
      if (entry.value.startsWith("[")) {
        const flow = collectFlowText(entry.value, rawLines, i);
        pushFlowSteps(flow.text, lineEntries[i].lineNumber);
        i = flow.endIdx;
      } else if (entry.value === "") {
        let nextIdx = -1;
        for (let k = i + 1; k < rawLines.length; k++) {
          if (!isBlankOrComment(rawLines[k])) {
            nextIdx = k;
            break;
          }
        }
        if (
          nextIdx !== -1 &&
          indentOf(rawLines[nextIdx]) > propIndent &&
          stripInlineComment(rawLines[nextIdx]).startsWith("[")
        ) {
          const flow = collectFlowText(stripInlineComment(rawLines[nextIdx]), rawLines, nextIdx);
          pushFlowSteps(flow.text, lineEntries[nextIdx].lineNumber);
          i = flow.endIdx;
        } else {
          // Block sequence (supports both indented and YAML 1.2 zero-indent `-` at propIndent)
          const stepEntries = [];
          const flowState = { curly: 0, square: 0, inSingle: false, inDouble: false };
          let bsIndent = null;
          let lastIdx = i;

          for (let j = i + 1; j < lineEntries.length; j++) {
            const nextLine = rawLines[j];
            const nextTrim = nextLine.trim();
            if (bsIndent !== null) {
              if (nextTrim === "" || indentOf(nextLine) > bsIndent) {
                stepEntries.push(lineEntries[j]);
                lastIdx = j;
                continue;
              }
              bsIndent = null;
            }
            if (nextTrim === "" || nextTrim.startsWith("#")) {
              stepEntries.push(lineEntries[j]);
              lastIdx = j;
              continue;
            }
            const inFlow =
              flowState.curly > 0 || flowState.square > 0 || flowState.inSingle || flowState.inDouble;
            const nextInd = indentOf(nextLine);
            if (
              !inFlow &&
              (nextInd < propIndent || (nextInd === propIndent && !isSequenceItemLine(nextTrim)))
            ) {
              break;
            }
            stepEntries.push(lineEntries[j]);
            lastIdx = j;

            if (inFlow) {
              scanFlowLine(nextLine, flowState);
            } else {
              const afterDash = isSequenceItemLine(nextTrim) ? stripInlineComment(nextTrim.slice(1)) : nextTrim;
              if (afterDash.startsWith("{") || afterDash.startsWith("[")) {
                scanFlowLine(afterDash, flowState);
              } else {
                const norm = isSequenceItemLine(nextTrim)
                  ? nextLine.replace(/^(\s*)-(\s+)/, "$1 $2")
                  : nextLine;
                const me = parseMappingEntry(norm);
                if (me && isBlockScalarIndicator(me.value)) {
                  bsIndent = indentOf(norm);
                } else if (me && (me.value.startsWith("{") || me.value.startsWith("["))) {
                  scanFlowLine(me.value, flowState);
                }
              }
            }
          }
          i = lastIdx;

          // Split `stepEntries` into individual step items
          let stepIndent = null;
          let current = [];
          const splitFlow = { curly: 0, square: 0, inSingle: false, inDouble: false };
          let splitBsIndent = null;

          const flushStep = () => {
            if (current.length === 0) return;
            const st = parseStep(current);
            if (st._usesRef) usesRefs.push(st._usesRef);
            const { _usesRef: _, ...publicStep } = st;
            steps.push(publicStep);
          };

          for (const le of stepEntries) {
            const trimmed = le.line.trim();
            if (splitBsIndent !== null) {
              if (trimmed === "" || indentOf(le.line) > splitBsIndent) {
                if (current.length > 0) current.push(le);
                continue;
              }
              splitBsIndent = null;
            }
            if (trimmed === "" || trimmed.startsWith("#")) {
              if (current.length > 0) current.push(le);
              continue;
            }
            const inFlow =
              splitFlow.curly > 0 || splitFlow.square > 0 || splitFlow.inSingle || splitFlow.inDouble;
            const sInd = indentOf(le.line);
            if (!inFlow && isSequenceItemLine(trimmed) && (stepIndent === null || sInd === stepIndent)) {
              stepIndent = sInd;
              flushStep();
              current = [le];
            } else if (current.length > 0) {
              current.push(le);
            }

            if (inFlow) {
              scanFlowLine(le.line, splitFlow);
            } else {
              const afterDash = isSequenceItemLine(trimmed) ? stripInlineComment(trimmed.slice(1)) : trimmed;
              if (afterDash.startsWith("{") || afterDash.startsWith("[")) {
                scanFlowLine(afterDash, splitFlow);
              } else {
                const norm = isSequenceItemLine(trimmed)
                  ? le.line.replace(/^(\s*)-(\s+)/, "$1 $2")
                  : le.line;
                const me = parseMappingEntry(norm);
                if (me && isBlockScalarIndicator(me.value)) {
                  splitBsIndent = indentOf(norm);
                } else if (me && (me.value.startsWith("{") || me.value.startsWith("["))) {
                  scanFlowLine(me.value, splitFlow);
                }
              }
            }
          }
          flushStep();
        }
      }
    } else if (isBlockScalarIndicator(entry.value)) {
      i = collectBlockScalar(rawLines, i, propIndent, entry.value).endIdx;
    } else if (entry.value.startsWith("{") || entry.value.startsWith("[")) {
      i = collectFlowText(entry.value, rawLines, i).endIdx;
    }
  }

  return {
    id,
    name,
    timeoutMinutes,
    continueOnError,
    uses,
    permissions,
    steps,
    text,
    _usesRefs: usesRefs,
  };
}

function parseJobsBlocks(jobsBlocks) {
  const jobs = {};
  const usesRefs = [];

  const recordJob = (parsed) => {
    const { _usesRefs, ...publicJob } = parsed;
    usesRefs.push(..._usesRefs);
    let key = publicJob.id;
    if (Object.prototype.hasOwnProperty.call(jobs, key)) {
      let n = 2;
      while (Object.prototype.hasOwnProperty.call(jobs, `${key}#dup${n}`)) n++;
      key = `${key}#dup${n}`;
    }
    jobs[key] = publicJob;
  };

  for (const jobsBlock of jobsBlocks) {
    const rawLines = jobsBlock.lines;
    const lineEntries = rawLines.map((line, idx) => ({
      line,
      lineNumber: jobsBlock.lineNumber + 1 + idx,
    }));

    if (jobsBlock.inlineValue.startsWith("{")) {
      const flow = collectFlowText(jobsBlock.inlineValue, rawLines, -1);
      const jmap = parseFlowMap(flow.text);
      for (const [jobId, jobVal] of Object.entries(jmap)) {
        if (jobId === "_scalar") continue;
        recordJob(parseFlowJob(jobId, jobVal, jobsBlock.lineNumber));
      }
      continue;
    }

    const firstIdx = rawLines.findIndex((l) => !isBlankOrComment(l));
    if (firstIdx === -1) continue;

    const firstCleaned = stripInlineComment(rawLines[firstIdx]);
    if (firstCleaned.startsWith("{")) {
      const flow = collectFlowText(firstCleaned, rawLines, firstIdx);
      const jmap = parseFlowMap(flow.text);
      for (const [jobId, jobVal] of Object.entries(jmap)) {
        if (jobId === "_scalar") continue;
        recordJob(parseFlowJob(jobId, jobVal, lineEntries[firstIdx].lineNumber));
      }
      continue;
    }

    const jobIndent = indentOf(rawLines[firstIdx]);
    let currentJobId = null;
    let currentJobEntries = [];

    const flushJob = () => {
      if (!currentJobId) return;
      recordJob(parseJobSection(currentJobId, currentJobEntries));
      currentJobId = null;
      currentJobEntries = [];
    };

    for (let i = firstIdx; i < lineEntries.length; i++) {
      const le = lineEntries[i];
      const trimmed = le.line.trim();
      if (trimmed === "" || trimmed.startsWith("#")) {
        if (currentJobId) currentJobEntries.push(le);
        continue;
      }
      const ind = indentOf(le.line);
      if (ind === jobIndent) {
        const entry = parseMappingEntry(le.line);
        if (entry) {
          flushJob();
          if (entry.value.startsWith("{")) {
            const flow = collectFlowText(entry.value, rawLines, i);
            recordJob(parseFlowJob(entry.key, flow.text, le.lineNumber));
            i = flow.endIdx;
          } else {
            currentJobId = entry.key;
            currentJobEntries = [];
          }
          continue;
        }
      }
      if (currentJobId) {
        currentJobEntries.push(le);
      }
    }
    flushJob();
  }

  return { jobs, usesRefs };
}

function scanFallbackUses(content) {
  const normalized = String(content ?? "").replace(/^\uFEFF/, "");
  const lines = normalized.split(/\r?\n/);
  const uses = [];
  const IGNORED_CONTAINER_KEYS = new Set(["with", "env", "inputs", "outputs"]);
  let blockScalarIndent = null;
  let ignoredIndent = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (blockScalarIndent !== null) {
      if (line.trim() === "" || indentOf(line) > blockScalarIndent) continue;
      blockScalarIndent = null;
    }
    if (isBlankOrComment(line)) continue;

    const ind = indentOf(line);
    if (ignoredIndent !== null) {
      if (ind > ignoredIndent) continue;
      ignoredIndent = null;
    }

    const trimmed = line.trim();
    if (isSequenceItemLine(trimmed)) {
      const afterDash = stripInlineComment(trimmed.slice(1));
      if (afterDash.startsWith("{")) {
        const flow = collectFlowText(afterDash, lines, i);
        const m = parseFlowMap(flow.text);
        if (typeof m.uses === "string" && m.uses) {
          uses.push(parseUsesRef(m.uses, i + 1, m.uses));
        }
        i = flow.endIdx;
        continue;
      }
    }

    const norm = isSequenceItemLine(trimmed) ? line.replace(/^(\s*)-(\s+)/, "$1 $2") : line;
    const entry = parseMappingEntry(norm);
    if (!entry) continue;

    const keyIndent = indentOf(norm);
    if (isBlockScalarIndicator(entry.value)) {
      blockScalarIndent = keyIndent;
      continue;
    }
    if (IGNORED_CONTAINER_KEYS.has(entry.key)) {
      if (entry.value.startsWith("{") || entry.value.startsWith("[")) {
        i = collectFlowText(entry.value, lines, i).endIdx;
      } else {
        ignoredIndent = keyIndent;
      }
      continue;
    }
    if (entry.key === "uses") {
      const sc = collectScalarValue(lines, i, keyIndent, entry.rawValue);
      if (sc.value) {
        uses.push(parseUsesRef(sc.value, i + 1, entry.rawValue.trim() || sc.value));
      }
      i = sc.endIdx;
    }
  }
  return uses;
}

/**
 * Parses a GitHub Actions workflow file into structured top-level metadata,
 * per-job sections (name, timeout-minutes, continue-on-error, uses, permissions, steps),
 * and every structural non-comment `uses:` reference with 1-based line numbers.
 */
export function parseWorkflow(filePath) {
  const content = readFileSync(filePath, "utf8");

  const onBlocks = extractAllTopLevelBlocks(content, "on");
  const permissionsBlocks = extractAllTopLevelBlocks(content, "permissions");
  const concurrencyBlocks = extractAllTopLevelBlocks(content, "concurrency");
  const jobsBlocks = extractAllTopLevelBlocks(content, "jobs");

  const topPermissions =
    permissionsBlocks.length > 0
      ? parsePermissionsField(
          permissionsBlocks[0].inlineValue,
          permissionsBlocks[0].lines,
          permissionsBlocks.length > 1,
        )
      : null;

  const concurrency =
    concurrencyBlocks.length > 0
      ? parseConcurrencyField(
          concurrencyBlocks[0].inlineValue,
          concurrencyBlocks[0].lines,
          concurrencyBlocks.length > 1,
        )
      : null;

  const { jobs, usesRefs } = parseJobsBlocks(jobsBlocks);
  const uses = jobsBlocks.length > 0 ? usesRefs : scanFallbackUses(content);
  const on = parseOnBlocks(onBlocks);

  return {
    filePath,
    content,
    on,
    permissions: topPermissions,
    concurrency,
    jobs,
    uses,
  };
}
