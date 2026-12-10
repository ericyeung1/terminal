// Declarative YAML & JSON Strategy / Pine-style + ApexSwing Lab Backtest Engine.
// Zero-dependency pure ES module: runs identically in the Web Worker, browser UI, and Node tests.

import {
  isApexSwingSpec,
  validateApexSwingSpec,
  buildSingleSymbolBacktestConfig,
  extractAutoPlots,
  specNeedsBenchmark,
  benchmarkSymbolFor,
} from './apexswing-rules.js';
import { runValidationSuite } from './apexswing-portfolio.js';
import { runBacktest } from './backtest.js';

export class SpecError extends Error {
  constructor(message, { line = null } = {}) {
    super(message);
    this.name = 'SpecError';
    this.line = line;
  }
}

// ---------------------------------------------------------------------------
// Format detection
// ---------------------------------------------------------------------------

const JS_LEAD_RE = /^(?:\s*(?:\/\/[^\n]*\n|\/\*[\s\S]*?\*\/\s*))*(?:strategy|indicator)\s*\(|\b(?:const|let|var|function|import|export)\s+/;
const YAML_KEY_RE = /^(?:---\s*$|[A-Za-z_][\w-]*\s*:(?:\s|$))/m;
const SPEC_TOP_KEYS = new Set([
  'name', 'title', 'type', 'overlay', 'precision', 'shortName', 'version',
  'strategy', 'indicator', 'settings', 'capital', 'commission', 'slippage',
  'inputs', 'params', 'indicators', 'series', 'plots', 'hlines', 'fills',
  'markers', 'entries', 'closes', 'exits', 'rules',
  // ApexSwing Lab 6-section YAML/JSON top-level keys
  'strategy_id', 'metadata', 'thesis', 'direction', 'universe', 'timeframe',
  'data_start', 'data_end', 'entry', 'entry_rules', 'long_entry', 'short_entry',
  'exit', 'exit_rules', 'long_exit', 'short_exit', 'risk', 'position_management',
  'risk_management', 'costs', 'validation', 'initial_capital',
]);

/** Detects whether script text is 'json', 'yaml', or 'js'. */
export function detectScriptFormat(source) {
  const s = String(source ?? '').trim();
  if (!s) return 'js';
  if (s.startsWith('{')) return 'json';
  if (JS_LEAD_RE.test(s)) return 'js';

  // Strip leading blank lines and YAML `#` comments to inspect the first meaningful line.
  const lines = s.split(/\r?\n/);
  let first = '';
  for (const raw of lines) {
    const t = raw.trim();
    if (!t || t.startsWith('#')) continue;
    first = t;
    break;
  }
  if (!first) return 'js';
  if (first === '---') return 'yaml';
  if (first.startsWith('{')) return 'json';

  const keyMatch = /^([A-Za-z_][\w-]*)\s*:(?:\s|$)/.exec(first);
  if (keyMatch && SPEC_TOP_KEYS.has(keyMatch[1])) return 'yaml';

  // Check if multiple top-level YAML spec keys appear without JS declarations.
  if (YAML_KEY_RE.test(s) && !/[;{}]\s*$/.test(first)) {
    let matches = 0;
    for (const raw of lines) {
      const m = /^([A-Za-z_][\w-]*)\s*:(?:\s|$)/.exec(raw);
      if (m && SPEC_TOP_KEYS.has(m[1])) matches++;
    }
    if (matches >= 2) return 'yaml';
  }
  return 'js';
}

/** True when code (JS, YAML, or JSON) defines a backtestable strategy rather than a plain indicator. */
export function isStrategyCode(source) {
  const s = String(source ?? '');
  if (/^\s*strategy\(/m.test(s)) return true;
  const fmt = detectScriptFormat(s);
  if (fmt === 'js') return false;
  try {
    const obj = parseSpecDocument(s, fmt);
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
    if (isApexSwingSpec(obj)) return true;
    if (String(obj.type || '').toLowerCase() === 'indicator' && !obj.entries && !obj.rules && !obj.strategy) {
      return false;
    }
    return Boolean(obj.strategy || obj.entries || obj.rules || obj.exits || String(obj.type || '').toLowerCase() === 'strategy');
  } catch {
    return /\b(?:strategy|strategy_id|entries|entry|exits|exit|rules|risk|costs|validation)\s*:|"(?:strategy|strategy_id|entries|entry|exits|exit|rules|risk|costs|validation)"\s*:/.test(s);
  }
}

/** True when YAML/JSON code uses ApexSwing benchmark primitives (`market_above_sma`, `market_ema_uptrend`, `min_rs_rating`). */
export function strategyNeedsBenchmark(source) {
  const fmt = detectScriptFormat(source);
  if (fmt === 'js') return false;
  try {
    const obj = parseSpecDocument(source, fmt);
    if (!isApexSwingSpec(obj)) return false;
    const validated = validateApexSwingSpec(obj);
    return specNeedsBenchmark(validated);
  } catch {
    return /\b(?:market_above_sma|market_ema_uptrend|min_rs_rating)\b/.test(String(source || ''));
  }
}

export { benchmarkSymbolFor };

// ---------------------------------------------------------------------------
// Zero-dependency YAML 1.2 subset parser (mappings, sequences, flow, comments, block scalars)
// ---------------------------------------------------------------------------

function stripInlineComment(str) {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (inDouble) {
      if (escaped) { escaped = false; continue; }
      if (ch === '\\') { escaped = true; continue; }
      if (ch === '"') inDouble = false;
    } else if (inSingle) {
      if (ch === "'") {
        if (str[i + 1] === "'") { i++; continue; }
        inSingle = false;
      }
    } else {
      if (ch === '"') inDouble = true;
      else if (ch === "'") inSingle = true;
      else if (ch === '#' && (i === 0 || /\s/.test(str[i - 1]))) {
        return str.slice(0, i).trimEnd();
      }
    }
  }
  return str.trimEnd();
}

function splitFlow(inner, lineNum) {
  const parts = [];
  let cur = '';
  let depthSq = 0;
  let depthCurly = 0;
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (inDouble) {
      cur += ch;
      if (escaped) { escaped = false; continue; }
      if (ch === '\\') { escaped = true; continue; }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      cur += ch;
      if (ch === "'") {
        if (inner[i + 1] === "'") { cur += "'"; i++; continue; }
        inSingle = false;
      }
      continue;
    }
    if (ch === '"') { inDouble = true; cur += ch; continue; }
    if (ch === "'") { inSingle = true; cur += ch; continue; }
    if (ch === '[') depthSq++;
    else if (ch === ']') depthSq--;
    else if (ch === '{') depthCurly++;
    else if (ch === '}') depthCurly--;
    if (ch === ',' && depthSq === 0 && depthCurly === 0) {
      parts.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (inSingle || inDouble || depthSq !== 0 || depthCurly !== 0) {
    throw new SpecError('Unclosed bracket or quote in YAML flow collection', { line: lineNum });
  }
  if (cur.trim() !== '') parts.push(cur.trim());
  return parts;
}

function findUnquotedColon(str) {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let depthSq = 0;
  let depthCurly = 0;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (inDouble) {
      if (escaped) { escaped = false; continue; }
      if (ch === '\\') { escaped = true; continue; }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") {
        if (str[i + 1] === "'") { i++; continue; }
        inSingle = false;
      }
      continue;
    }
    if (ch === '"') { inDouble = true; continue; }
    if (ch === "'") { inSingle = true; continue; }
    if (ch === '[') { depthSq++; continue; }
    if (ch === ']') { depthSq--; continue; }
    if (ch === '{') { depthCurly++; continue; }
    if (ch === '}') { depthCurly--; continue; }
    if (ch === ':' && depthSq === 0 && depthCurly === 0) {
      const next = str[i + 1];
      if (next === undefined || next === ' ' || next === '\t') return i;
    }
  }
  return -1;
}

function parseScalar(raw, lineNum) {
  const s = raw.trim();
  if (!s) return null;
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    try { return JSON.parse(s); } catch {
      throw new SpecError(`Invalid double-quoted string: ${s}`, { line: lineNum });
    }
  }
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  if (s.startsWith('[') && s.endsWith(']')) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    return splitFlow(inner, lineNum).map((item) => parseScalar(item, lineNum));
  }
  if (s.startsWith('{') && s.endsWith('}')) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return {};
    const out = {};
    for (const part of splitFlow(inner, lineNum)) {
      const idx = findUnquotedColon(part);
      if (idx < 0) throw new SpecError(`Expected key: value inside flow object: ${part}`, { line: lineNum });
      const key = String(parseScalar(part.slice(0, idx), lineNum));
      const val = parseScalar(part.slice(idx + 1), lineNum);
      out[key] = val;
    }
    return out;
  }
  const low = s.toLowerCase();
  if (low === 'null' || s === '~') return null;
  if (low === 'true') return true;
  if (low === 'false') return false;
  if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(s)) {
    const n = Number(s);
    if (Number.isFinite(n)) return n;
  }
  return s;
}

/** Parses a practical YAML 1.2 document into plain JS values with exact 1-based line numbers on error. */
export function parseYaml(text) {
  const rawLines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
  const lines = [];
  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i];
    if (/^\t+/.test(raw)) {
      throw new SpecError('YAML indentation cannot use tab characters; use spaces instead', { line: i + 1 });
    }
    const stripped = stripInlineComment(raw);
    const trimmed = stripped.trim();
    if (!trimmed || trimmed === '---' || trimmed === '...') continue;
    const indent = stripped.length - stripped.trimStart().length;
    lines.push({ line: i + 1, indent, content: trimmed, raw });
  }
  if (!lines.length) return {};

  let pos = 0;

  function parseBlockScalar(parentIndent, style, headerLine) {
    const folded = style.startsWith('>');
    const chomp = style.endsWith('-') ? 'strip' : style.endsWith('+') ? 'keep' : 'clip';
    const chunks = [];
    let baseIndent = null;
    for (let ln = headerLine; ln < rawLines.length; ln++) {
      const raw = rawLines[ln];
      if (raw.trim() === '') { chunks.push(''); continue; }
      const ind = raw.length - raw.trimStart().length;
      if (ind <= parentIndent) break;
      if (baseIndent === null) baseIndent = ind;
      chunks.push(raw.slice(Math.min(ind, baseIndent)));
    }
    // Advance `pos` past any lines consumed by the block scalar.
    const endLine = headerLine + chunks.length;
    while (pos < lines.length && lines[pos].line <= endLine) pos++;
    while (chunks.length && chunks[chunks.length - 1] === '' && chomp !== 'keep') chunks.pop();
    const joined = folded ? chunks.join(' ').replace(/\s+/g, ' ').trim() : chunks.join('\n');
    return chomp === 'strip' ? joined : joined;
  }

  function parseNode(minIndent) {
    const cur = lines[pos];
    if (!cur) return null;
    if (cur.content === '-' || cur.content.startsWith('- ')) {
      return parseSequence(cur.indent);
    }
    if (findUnquotedColon(cur.content) >= 0) {
      return parseMapping(cur.indent);
    }
    pos++;
    return parseScalar(cur.content, cur.line);
  }

  function parseSequence(seqIndent) {
    const arr = [];
    while (pos < lines.length) {
      const cur = lines[pos];
      if (cur.indent < seqIndent) break;
      if (cur.indent > seqIndent) {
        throw new SpecError('Unexpected indentation inside YAML list', { line: cur.line });
      }
      if (cur.content !== '-' && !cur.content.startsWith('- ')) break;
      pos++;
      const rest = cur.content.slice(1).trim();
      if (!rest) {
        if (pos < lines.length && lines[pos].indent > seqIndent) {
          arr.push(parseNode(lines[pos].indent));
        } else {
          arr.push(null);
        }
        continue;
      }
      const colonIdx = findUnquotedColon(rest);
      if (colonIdx >= 0 && !rest.startsWith('{') && !rest.startsWith('[')) {
        // Inline mapping starting on the `- key: val` line
        const itemIndent = seqIndent + 2;
        const obj = {};
        const key = String(parseScalar(rest.slice(0, colonIdx), cur.line));
        const valRaw = rest.slice(colonIdx + 1).trim();
        if (valRaw === '|' || valRaw === '|-' || valRaw === '>' || valRaw === '>-') {
          obj[key] = parseBlockScalar(itemIndent, valRaw, cur.line);
        } else if (valRaw !== '') {
          obj[key] = parseScalar(valRaw, cur.line);
        } else if (pos < lines.length && lines[pos].indent > seqIndent) {
          obj[key] = parseNode(lines[pos].indent);
        } else {
          obj[key] = null;
        }
        // Read any sibling keys indented under this sequence item
        if (pos < lines.length && lines[pos].indent > seqIndent) {
          const sibIndent = lines[pos].indent;
          if (findUnquotedColon(lines[pos].content) >= 0 && !lines[pos].content.startsWith('- ')) {
            Object.assign(obj, parseMapping(sibIndent));
          }
        }
        arr.push(obj);
      } else if (rest === '-' || rest.startsWith('- ')) {
        // Nested sequence on same line
        lines.splice(pos, 0, { line: cur.line, indent: seqIndent + 2, content: rest, raw: cur.raw });
        arr.push(parseSequence(seqIndent + 2));
      } else {
        arr.push(parseScalar(rest, cur.line));
      }
    }
    return arr;
  }

  function parseMapping(mapIndent) {
    const obj = {};
    while (pos < lines.length) {
      const cur = lines[pos];
      if (cur.indent < mapIndent) break;
      if (cur.indent > mapIndent) {
        throw new SpecError('Unexpected indentation inside YAML mapping', { line: cur.line });
      }
      if (cur.content === '-' || cur.content.startsWith('- ')) break;
      const colonIdx = findUnquotedColon(cur.content);
      if (colonIdx < 0) {
        throw new SpecError(`Expected "key: value" entry, got: ${cur.content}`, { line: cur.line });
      }
      const key = String(parseScalar(cur.content.slice(0, colonIdx), cur.line));
      const valRaw = cur.content.slice(colonIdx + 1).trim();
      pos++;
      if (valRaw === '|' || valRaw === '|-' || valRaw === '>' || valRaw === '>-') {
        obj[key] = parseBlockScalar(mapIndent, valRaw, cur.line);
      } else if (valRaw !== '') {
        obj[key] = parseScalar(valRaw, cur.line);
      } else if (pos < lines.length && (
        lines[pos].indent > mapIndent
        || (lines[pos].indent === mapIndent && (lines[pos].content === '-' || lines[pos].content.startsWith('- ')))
      )) {
        obj[key] = parseNode(lines[pos].indent);
      } else {
        obj[key] = null;
      }
    }
    return obj;
  }

  const root = parseNode(lines[0].indent);
  if (pos < lines.length) {
    throw new SpecError('Unexpected trailing content in YAML document', { line: lines[pos].line });
  }
  return root;
}

/** Parses JSON with a 1-based line number hint on syntax errors. */
export function parseJsonSpec(text) {
  try {
    return JSON.parse(String(text ?? ''));
  } catch (e) {
    const msg = String(e?.message || 'Invalid JSON');
    let line = null;
    const posMatch = /position\s+(\d+)/i.exec(msg);
    if (posMatch) {
      const idx = Number(posMatch[1]);
      line = String(text).slice(0, idx).split('\n').length;
    } else {
      const lineMatch = /line\s+(\d+)/i.exec(msg);
      if (lineMatch) line = Number(lineMatch[1]);
    }
    throw new SpecError(`JSON syntax error: ${msg}`, { line });
  }
}

/** Parses either YAML or JSON strategy spec into a plain object. */
export function parseSpecDocument(source, format = detectScriptFormat(source)) {
  const raw = format === 'json' ? parseJsonSpec(source) : parseYaml(source);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new SpecError(`Strategy ${format.toUpperCase()} root must be an object/mapping`);
  }
  return raw;
}

// ---------------------------------------------------------------------------
// Clean YAML Serializer (for JSON <-> YAML conversion & export)
// ---------------------------------------------------------------------------

function formatYamlScalar(v) {
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'boolean' || typeof v === 'number') return String(v);
  const s = String(v);
  if (s === '') return '""';
  const needsQuote = /^[\s#\-?:,\[\]{}&*!|>'"%@`]|[\s:]$|[:#]\s|\n|^(?:true|false|null|yes|no|on|off|~|[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)$/i.test(s);
  return needsQuote ? JSON.stringify(s) : s;
}

export function stringifyYaml(value, indent = 0) {
  const pad = ' '.repeat(indent);
  if (value === null || value === undefined || typeof value !== 'object') {
    return formatYamlScalar(value);
  }
  if (Array.isArray(value)) {
    if (!value.length) return '[]';
    return value.map((item) => {
      if (item !== null && typeof item === 'object' && !Array.isArray(item)) {
        const entries = Object.entries(item);
        if (!entries.length) return `${pad}- {}`;
        const [k0, v0] = entries[0];
        const firstLine = (v0 !== null && typeof v0 === 'object' && (!Array.isArray(v0) ? Object.keys(v0).length : v0.length))
          ? `${pad}- ${formatYamlScalar(k0)}:\n${stringifyYaml(v0, indent + 4)}`
          : `${pad}- ${formatYamlScalar(k0)}: ${formatYamlScalar(v0)}`;
        const rest = entries.slice(1).map(([k, v]) => {
          const kPad = ' '.repeat(indent + 2);
          if (v !== null && typeof v === 'object' && (!Array.isArray(v) ? Object.keys(v).length : v.length)) {
            return `${kPad}${formatYamlScalar(k)}:\n${stringifyYaml(v, indent + 4)}`;
          }
          return `${kPad}${formatYamlScalar(k)}: ${formatYamlScalar(v)}`;
        });
        return [firstLine, ...rest].join('\n');
      }
      if (Array.isArray(item)) {
        return `${pad}-\n${stringifyYaml(item, indent + 2)}`;
      }
      return `${pad}- ${formatYamlScalar(item)}`;
    }).join('\n');
  }
  const entries = Object.entries(value);
  if (!entries.length) return '{}';
  return entries.map(([k, v]) => {
    if (v !== null && typeof v === 'object' && (!Array.isArray(v) ? Object.keys(v).length : v.length)) {
      return `${pad}${formatYamlScalar(k)}:\n${stringifyYaml(v, indent + 2)}`;
    }
    return `${pad}${formatYamlScalar(k)}: ${formatYamlScalar(v)}`;
  }).join('\n');
}

/** Converts a YAML or JSON strategy document to the target format ('yaml' | 'json'). */
export function convertSpecFormat(source, targetFormat) {
  const current = detectScriptFormat(source);
  if (current === 'js') {
    throw new SpecError('Only YAML and JSON strategy documents can be converted directly.');
  }
  const obj = parseSpecDocument(source, current);
  if (targetFormat === 'json') return `${JSON.stringify(obj, null, 2)}\n`;
  if (targetFormat === 'yaml') return `${stringifyYaml(obj)}\n`;
  throw new SpecError(`Unsupported target format: ${targetFormat}`);
}

// ---------------------------------------------------------------------------
// Safe Zero-Eval Pine-Style Expression Parser & Vector Evaluator
// ---------------------------------------------------------------------------

function tokenizeExpr(expr) {
  const tokens = [];
  let i = 0;
  const s = String(expr);
  while (i < s.length) {
    const ch = s[i];
    if (/\s/.test(ch)) { i++; continue; }
    // Two-char operators
    const two = s.slice(i, i + 2);
    if (['>=', '<=', '==', '!=', '&&', '||'].includes(two)) {
      tokens.push({ t: 'op', v: two }); i += 2; continue;
    }
    if ('+-*/><!()[],.'.includes(ch)) {
      tokens.push({ t: 'punc', v: ch }); i++; continue;
    }
    // Strings
    if (ch === '"' || ch === "'") {
      const q = ch;
      let j = i + 1;
      let out = '';
      while (j < s.length && s[j] !== q) {
        if (s[j] === '\\' && j + 1 < s.length) { out += s[j + 1]; j += 2; }
        else { out += s[j]; j++; }
      }
      if (j >= s.length) throw new SpecError(`Unclosed string in expression: ${expr}`);
      tokens.push({ t: 'str', v: out });
      i = j + 1;
      continue;
    }
    // Numbers
    if (/\d/.test(ch) || (ch === '.' && /\d/.test(s[i + 1] || ''))) {
      const m = /^(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?/i.exec(s.slice(i));
      tokens.push({ t: 'num', v: Number(m[0]) });
      i += m[0].length;
      continue;
    }
    // Identifiers (optional leading $ for input references)
    if (/[A-Za-z_$]/.test(ch)) {
      const m = /^\$?[A-Za-z_][\w]*/.exec(s.slice(i));
      const word = m[0];
      const low = word.toLowerCase();
      if (low === 'and') tokens.push({ t: 'op', v: '&&' });
      else if (low === 'or') tokens.push({ t: 'op', v: '||' });
      else if (low === 'not') tokens.push({ t: 'punc', v: '!' });
      else if (low === 'true') tokens.push({ t: 'bool', v: true });
      else if (low === 'false') tokens.push({ t: 'bool', v: false });
      else tokens.push({ t: 'id', v: word });
      i += word.length;
      continue;
    }
    throw new SpecError(`Unexpected character "${ch}" in expression: ${expr}`);
  }
  return tokens;
}

function parseExpressionAst(expr) {
  const tokens = tokenizeExpr(expr);
  let pos = 0;
  const peek = () => tokens[pos] || null;
  const next = () => tokens[pos++] || null;
  const match = (t, v) => {
    const tk = peek();
    if (tk && tk.t === t && (v === undefined || tk.v === v)) { pos++; return tk; }
    return null;
  };

  function parseOr() {
    let left = parseAnd();
    while (match('op', '||')) left = { type: 'bin', op: '||', left, right: parseAnd() };
    return left;
  }
  function parseAnd() {
    let left = parseCompare();
    while (match('op', '&&')) left = { type: 'bin', op: '&&', left, right: parseCompare() };
    return left;
  }
  function parseCompare() {
    let left = parseAdd();
    while (peek() && ((peek().t === 'op' && ['==', '!=', '>=', '<='].includes(peek().v))
      || (peek().t === 'punc' && ['>', '<'].includes(peek().v)))) {
      const op = next().v;
      left = { type: 'bin', op, left, right: parseAdd() };
    }
    return left;
  }
  function parseAdd() {
    let left = parseMul();
    while (peek() && peek().t === 'punc' && (peek().v === '+' || peek().v === '-')) {
      const op = next().v;
      left = { type: 'bin', op, left, right: parseMul() };
    }
    return left;
  }
  function parseMul() {
    let left = parseUnary();
    while (peek() && peek().t === 'punc' && (peek().v === '*' || peek().v === '/')) {
      const op = next().v;
      left = { type: 'bin', op, left, right: parseUnary() };
    }
    return left;
  }
  function parseUnary() {
    if (match('punc', '!')) return { type: 'unary', op: '!', arg: parseUnary() };
    if (match('punc', '-')) return { type: 'unary', op: '-', arg: parseUnary() };
    if (match('punc', '+')) return parseUnary();
    return parsePostfix();
  }
  function parsePostfix() {
    let node = parsePrimary();
    while (peek()) {
      if (match('punc', '.')) {
        const prop = match('id');
        if (!prop) throw new SpecError(`Expected property name after "." in expression: ${expr}`);
        node = { type: 'member', object: node, prop: prop.v };
      } else if (match('punc', '(')) {
        const args = [];
        if (!match('punc', ')')) {
          do { args.push(parseOr()); } while (match('punc', ','));
          if (!match('punc', ')')) throw new SpecError(`Expected ")" in expression: ${expr}`);
        }
        node = { type: 'call', callee: node, args };
      } else if (match('punc', '[')) {
        const offset = parseOr();
        if (!match('punc', ']')) throw new SpecError(`Expected "]" in expression: ${expr}`);
        node = { type: 'index', target: node, offset };
      } else {
        break;
      }
    }
    return node;
  }
  function parsePrimary() {
    const tk = peek();
    if (!tk) throw new SpecError(`Unexpected end of expression: ${expr}`);
    if (tk.t === 'num') { pos++; return { type: 'lit', value: tk.v }; }
    if (tk.t === 'bool') { pos++; return { type: 'lit', value: tk.v }; }
    if (tk.t === 'str') { pos++; return { type: 'lit', value: tk.v }; }
    if (tk.t === 'id') { pos++; return { type: 'id', name: tk.v }; }
    if (match('punc', '(')) {
      const inner = parseOr();
      if (!match('punc', ')')) throw new SpecError(`Expected ")" in expression: ${expr}`);
      return inner;
    }
    throw new SpecError(`Unexpected token "${tk.v}" in expression: ${expr}`);
  }

  const ast = parseOr();
  if (pos < tokens.length) {
    throw new SpecError(`Unexpected token "${tokens[pos].v}" in expression: ${expr}`);
  }
  return ast;
}

// ---------------------------------------------------------------------------
// Indicator & Expression Evaluation against Wickline's Worker API
// ---------------------------------------------------------------------------

function makeEnv(api) {
  const n = api.n;
  const scope = new Map([
    ['open', api.open], ['high', api.high], ['low', api.low], ['close', api.close],
    ['volume', api.volume], ['time', api.time], ['hl2', api.hl2], ['hlc3', api.hlc3],
    ['ohlc4', api.ohlc4], ['bar_index', api.bar_index], ['n', api.n], ['na', NaN],
    ['ta', api.ta],
  ]);

  const isSeries = (v) => Array.isArray(v) || ArrayBuffer.isView(v);
  const toArr = (v) => {
    if (isSeries(v)) return v;
    if (typeof v === 'boolean') return new Array(n).fill(v ? 1 : 0);
    if (typeof v === 'number') return new Array(n).fill(v);
    throw new SpecError(`Expected a series or number, got ${typeof v}`);
  };
  const combine = (a, b, fn) => {
    const aArr = isSeries(a);
    const bArr = isSeries(b);
    if (!aArr && !bArr) return fn(a, b);
    const out = new Array(n);
    for (let i = 0; i < n; i++) out[i] = fn(aArr ? a[i] : a, bArr ? b[i] : b);
    return out;
  };
  const shiftSeries = (series, offset) => {
    const k = Math.max(0, Math.round(Number(offset) || 0));
    const arr = toArr(series);
    if (k === 0) return arr;
    const out = new Array(n).fill(NaN);
    for (let i = k; i < n; i++) out[i] = arr[i - k];
    return out;
  };

  const builtinFns = {
    crossover: (a, b) => api.ta.crossover(toArr(a), toArr(b)),
    crossunder: (a, b) => api.ta.crossunder(toArr(a), toArr(b)),
    cross: (a, b) => api.ta.cross(toArr(a), toArr(b)),
    rising: (src, len = 1) => {
      const a = toArr(src);
      const k = Math.max(1, Math.round(Number(len) || 1));
      const out = new Array(n).fill(false);
      for (let i = k; i < n; i++) {
        let ok = true;
        for (let j = 0; j < k; j++) {
          if (!(a[i - j] > a[i - j - 1])) { ok = false; break; }
        }
        out[i] = ok;
      }
      return out;
    },
    falling: (src, len = 1) => {
      const a = toArr(src);
      const k = Math.max(1, Math.round(Number(len) || 1));
      const out = new Array(n).fill(false);
      for (let i = k; i < n; i++) {
        let ok = true;
        for (let j = 0; j < k; j++) {
          if (!(a[i - j] < a[i - j - 1])) { ok = false; break; }
        }
        out[i] = ok;
      }
      return out;
    },
    abs: (x) => (isSeries(x) ? Array.from(x, (v) => Math.abs(v)) : Math.abs(x)),
    min: (a, b) => combine(a, b, Math.min),
    max: (a, b) => combine(a, b, Math.max),
    nz: (x, y = 0) => api.nz(x, y),
    iff: (c, a, b) => api.iff(c, a, b),
    shift: (src, k = 1) => shiftSeries(src, k),
    ref: (src, k = 1) => shiftSeries(src, k),
  };

  function resolveName(rawName) {
    const clean = rawName.startsWith('$') ? rawName.slice(1) : rawName;
    if (scope.has(clean)) return scope.get(clean);
    if (Object.hasOwn(builtinFns, clean)) return builtinFns[clean];
    if (Object.hasOwn(api.ta, clean)) return api.ta[clean];
    throw new SpecError(`Unknown identifier "${rawName}"`);
  }

  function evalAst(node) {
    switch (node.type) {
      case 'lit': return node.value;
      case 'id': return resolveName(node.name);
      case 'member': {
        const obj = evalAst(node.object);
        if (obj == null || typeof obj !== 'object') {
          throw new SpecError(`Cannot read ".${node.prop}" of ${obj}`);
        }
        if (!Object.hasOwn(obj, node.prop)) {
          throw new SpecError(`Unknown property ".${node.prop}"`);
        }
        return obj[node.prop];
      }
      case 'index': {
        const target = evalAst(node.target);
        const offset = evalAst(node.offset);
        return shiftSeries(target, offset);
      }
      case 'unary': {
        const v = evalAst(node.arg);
        if (node.op === '-') return isSeries(v) ? Array.from(v, (x) => -x) : -v;
        if (node.op === '!') return isSeries(v) ? Array.from(v, (x) => !x) : !v;
        return v;
      }
      case 'bin': {
        const l = evalAst(node.left);
        const r = evalAst(node.right);
        switch (node.op) {
          case '+': return combine(l, r, (a, b) => a + b);
          case '-': return combine(l, r, (a, b) => a - b);
          case '*': return combine(l, r, (a, b) => a * b);
          case '/': return combine(l, r, (a, b) => a / b);
          case '>': return combine(l, r, (a, b) => a > b);
          case '>=': return combine(l, r, (a, b) => a >= b);
          case '<': return combine(l, r, (a, b) => a < b);
          case '<=': return combine(l, r, (a, b) => a <= b);
          case '==': return combine(l, r, (a, b) => a === b);
          case '!=': return combine(l, r, (a, b) => a !== b);
          case '&&': return combine(l, r, (a, b) => Boolean(a) && Boolean(b));
          case '||': return combine(l, r, (a, b) => Boolean(a) || Boolean(b));
          default: throw new SpecError(`Unsupported operator "${node.op}"`);
        }
      }
      case 'call': {
        const fn = evalAst(node.callee);
        if (typeof fn !== 'function') {
          throw new SpecError('Attempted to call a non-function in expression');
        }
        const args = node.args.map(evalAst);
        return fn(...args);
      }
      default:
        throw new SpecError(`Unsupported expression node: ${node.type}`);
    }
  }

  function resolveValue(val) {
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (trimmed.startsWith('$')) return resolveName(trimmed);
      if (scope.has(trimmed)) return scope.get(trimmed);
      // Dotted reference like "macd.signal" or full expression like "close > ema20"
      return evalAst(parseExpressionAst(trimmed));
    }
    return val;
  }

  function resolveNum(val, fallback = undefined) {
    if (val === undefined || val === null) return fallback;
    if (typeof val === 'number') return val;
    if (typeof val === 'string') {
      const v = resolveValue(val);
      if (typeof v === 'number' && Number.isFinite(v)) return v;
    }
    throw new SpecError(`Expected numeric value, got ${JSON.stringify(val)}`);
  }

  function evalCondition(cond) {
    if (cond === true || cond === false) return cond;
    if (typeof cond === 'string') {
      const v = evalAst(parseExpressionAst(cond));
      return isSeries(v) ? v : Boolean(v);
    }
    if (cond && typeof cond === 'object' && !Array.isArray(cond)) {
      if (Array.isArray(cond.all) || Array.isArray(cond.and)) {
        const list = cond.all || cond.and;
        return list.map(evalCondition).reduce((acc, cur) => combine(acc, cur, (a, b) => Boolean(a) && Boolean(b)));
      }
      if (Array.isArray(cond.any) || Array.isArray(cond.or)) {
        const list = cond.any || cond.or;
        return list.map(evalCondition).reduce((acc, cur) => combine(acc, cur, (a, b) => Boolean(a) || Boolean(b)));
      }
      if (cond.not !== undefined) {
        const inner = evalCondition(cond.not);
        return isSeries(inner) ? Array.from(inner, (x) => !x) : !inner;
      }
      for (const crossOp of ['crossover', 'crossunder', 'cross']) {
        if (Array.isArray(cond[crossOp]) && cond[crossOp].length === 2) {
          return builtinFns[crossOp](resolveValue(cond[crossOp][0]), resolveValue(cond[crossOp][1]));
        }
      }
      const shortCmp = { above: '>', below: '<', atLeast: '>=', atMost: '<=' };
      for (const [k, op] of Object.entries(shortCmp)) {
        if (Array.isArray(cond[k]) && cond[k].length === 2) {
          return evalAst({
            type: 'bin', op,
            left: { type: 'lit', value: resolveValue(cond[k][0]) },
            right: { type: 'lit', value: resolveValue(cond[k][1]) },
          });
        }
      }
      const opMap = {
        '>': '>', gt: '>', above: '>', '>=': '>=', gte: '>=', atleast: '>=',
        '<': '<', lt: '<', below: '<', '<=': '<=', lte: '<=', atmost: '<=',
        '==': '==', eq: '==', '!=': '!=', neq: '!=',
        crossover: 'crossover', crossunder: 'crossunder', cross: 'cross',
      };
      const rawOp = String(cond.op || '').toLowerCase();
      const op = opMap[rawOp];
      if (!op) throw new SpecError(`Unsupported condition object: ${JSON.stringify(cond)}`);
      const left = resolveValue(cond.left ?? cond.a);
      const right = resolveValue(cond.right ?? cond.b);
      if (op === 'crossover' || op === 'crossunder' || op === 'cross') {
        return builtinFns[op](left, right);
      }
      return evalAst({
        type: 'bin', op,
        left: { type: 'lit', value: left },
        right: { type: 'lit', value: right },
      });
    }
    throw new SpecError(`Invalid condition: ${JSON.stringify(cond)}`);
  }

  return { scope, isSeries, toArr, shiftSeries, resolveValue, resolveNum, evalAst, evalCondition };
}

// Indicators that take chart bars internally (already bound on `api.ta`) rather than a `source` array.
const BAR_TA_FNS = new Set([
  'atr', 'tr', 'mfi', 'obv', 'wpr', 'dmi', 'supertrend', 'vwap', 'psar',
  'alligator', 'chandelier', 'chandeKroll', 'ssl', 'rwi', 'elderRay', 'massIndex',
  'smi', 'rvgi', 'imi', 'qstick', 'squeeze', 'klinger', 'eom', 'nvi', 'pvi',
  'vwmacd', 'atrp', 'chaikinVolatility', 'starc', 'vwapBands',
]);

function computeIndicator(def, api, env) {
  if (typeof def === 'string') {
    return env.evalAst(parseExpressionAst(def));
  }
  if (!def || typeof def !== 'object') {
    throw new SpecError(`Indicator definition must be an object or expression string`);
  }
  if (typeof def.expr === 'string') {
    return env.evalAst(parseExpressionAst(def.expr));
  }
  const fnName = String(def.fn || def.type || def.indicator || '').trim();
  if (!fnName) throw new SpecError('Indicator requires "fn" (e.g. ema, sma, rsi, macd, bb, atr, supertrend)');
  const fn = Object.hasOwn(api.ta, fnName) ? api.ta[fnName] : null;
  if (typeof fn !== 'function') throw new SpecError(`Unknown indicator function "${fnName}"`);

  let result;
  if (Array.isArray(def.args)) {
    result = fn(...def.args.map((a) => env.resolveValue(a)));
  } else if (fnName === 'macd') {
    const src = env.toArr(env.resolveValue(def.source ?? 'close'));
    result = fn(src, env.resolveNum(def.fast, 12), env.resolveNum(def.slow, 26), env.resolveNum(def.signal, 9));
  } else if (fnName === 'bb') {
    const src = env.toArr(env.resolveValue(def.source ?? 'close'));
    result = fn(src, env.resolveNum(def.length ?? def.period, 20), env.resolveNum(def.mult ?? def.stddev, 2));
  } else if (fnName === 'stoch') {
    const src = env.toArr(env.resolveValue(def.source ?? 'close'));
    const h = env.toArr(env.resolveValue(def.high ?? 'high'));
    const l = env.toArr(env.resolveValue(def.low ?? 'low'));
    const rawK = fn(src, h, l, env.resolveNum(def.k ?? def.length ?? def.period, 14));
    const smooth = env.resolveNum(def.smooth, 1);
    const k = smooth > 1 ? api.ta.sma(rawK, smooth) : rawK;
    const dLen = env.resolveNum(def.d, 3);
    result = def.d !== undefined || def.smooth !== undefined ? { k, d: api.ta.sma(k, dLen) } : k;
  } else if (fnName === 'supertrend') {
    result = fn(env.resolveNum(def.factor ?? def.mult, 3), env.resolveNum(def.length ?? def.atrLength ?? def.period, 10));
  } else if (fnName === 'dmi') {
    const diLen = env.resolveNum(def.diLen ?? def.length ?? def.period, 14);
    const adxLen = env.resolveNum(def.adxLen ?? diLen, 14);
    result = fn(diLen, adxLen);
  } else if (fnName === 'psar') {
    result = fn(env.resolveNum(def.start, 0.02), env.resolveNum(def.increment ?? def.inc, 0.02), env.resolveNum(def.maximum ?? def.max, 0.2));
  } else if (fnName === 'vwma') {
    const src = env.toArr(env.resolveValue(def.source ?? 'close'));
    const vol = env.toArr(env.resolveValue(def.volume ?? 'volume'));
    result = fn(src, vol, env.resolveNum(def.length ?? def.period, 20));
  } else if (BAR_TA_FNS.has(fnName)) {
    const args = [];
    if (def.length !== undefined || def.period !== undefined) args.push(env.resolveNum(def.length ?? def.period));
    if (def.mult !== undefined) args.push(env.resolveNum(def.mult));
    result = fn(...args);
  } else {
    const src = env.toArr(env.resolveValue(def.source ?? 'close'));
    const len = def.length ?? def.period ?? def.lookback;
    result = len !== undefined ? fn(src, env.resolveNum(len)) : fn(src);
  }

  if (def.output && result && typeof result === 'object' && Object.hasOwn(result, def.output)) {
    result = result[def.output];
  }
  if (def.bars !== undefined && fnName === 'shift') {
    result = env.shiftSeries(env.resolveValue(def.source ?? 'close'), env.resolveNum(def.bars, 0));
  } else if (def.shift !== undefined && env.isSeries(result)) {
    result = env.shiftSeries(result, env.resolveNum(def.shift, 0));
  }
  return result;
}

// ---------------------------------------------------------------------------
// Execute ApexSwing Lab 6-Section Declarative YAML/JSON Strategy
// ---------------------------------------------------------------------------

function executeApexSwingSpec(rawSpec, api) {
  const validated = validateApexSwingSpec(rawSpec);
  const bars = api._bars || Array.from({ length: api.n }, (_, i) => ({
    time: api.time[i],
    open: api.open[i],
    high: api.high[i],
    low: api.low[i],
    close: api.close[i],
    volume: api.volume[i],
  }));
  const benchmarkBars = api._benchmarkBars || null;

  if (specNeedsBenchmark(validated) && !benchmarkBars?.length) {
    const benchSym = benchmarkSymbolFor(api.symbol, validated.metadata.universe);
    api.log(`Benchmark ${benchSym} bars not loaded; market regime / RS rules evaluated without benchmark data.`);
  }

  const config = buildSingleSymbolBacktestConfig(validated, bars, {
    symbol: api.symbol || validated.metadata.universe[0] || '',
    benchmarkBars,
  });

  api.strategy(validated.metadata.name, {
    shortName: validated.metadata.strategy_id.slice(0, 30),
    overlay: rawSpec.overlay !== false,
    capital: config.props.initialCapital,
    size: { percent: config.props.sizeValue },
    commission: 0,
    slippage: 0,
    pyramiding: 1,
    fillOn: 'open',
    ...config.props,
  });

  api._setApexMeta?.({
    strategyId: validated.metadata.strategy_id,
    thesis: validated.metadata.thesis,
    direction: validated.metadata.direction,
    universe: validated.metadata.universe,
    timeframe: validated.metadata.timeframe || '',
    dataStart: validated.metadata.data_start || '',
    dataEnd: validated.metadata.data_end || '',
    positionSizing: validated.risk.position_sizing || 'percent_equity',
    intrabarOrder: validated.risk.intrabar_fill_order,
    maxOpenPositions: validated.risk.max_open_positions ?? 1,
    needsBenchmark: specNeedsBenchmark(validated),
    hasBenchmark: Boolean(benchmarkBars?.length),
  });

  // Auto-plot price-scale indicators referenced in rules so users see them directly on the chart
  const autoPlots = extractAutoPlots(validated, config.ctx);
  for (const p of autoPlots) {
    api.plot(p.series, { title: p.title, color: p.color, style: p.style });
  }

  for (const e of config.rules.entries) {
    api.strategy.entry(e.id, e.dir, e.when);
  }
  for (const c of config.rules.closes) {
    api.strategy.close(c.id, c.when, { requireMinProfitPct: c.requireMinProfitPct });
  }
  for (const x of config.rules.exits) {
    api.strategy.exit(x);
  }

  if (validated.validation && api._setValidation) {
    api._setValidation((mergedProps, tfSec) => {
      const sliceRun = (startIdx, endIdx) => {
        const subBars = bars.slice(startIdx, endIdx + 1);
        const subRules = {
          entries: config.rules.entries.map((e) => ({
            ...e,
            when: Array.isArray(e.when) ? e.when.slice(startIdx, endIdx + 1) : e.when,
          })),
          closes: config.rules.closes.map((c) => ({
            ...c,
            when: Array.isArray(c.when) ? c.when.slice(startIdx, endIdx + 1) : c.when,
          })),
          exits: config.rules.exits,
        };
        const subProps = {
          ...mergedProps,
          dataStartTs: null,
          dataEndTs: null,
          atrSeries: mergedProps.atrSeries ? mergedProps.atrSeries.slice(startIdx, endIdx + 1) : null,
        };
        return runBacktest(subBars, subRules, subProps, null, tfSec);
      };
      return runValidationSuite(bars, sliceRun, validated.validation);
    });
  }
}

// ---------------------------------------------------------------------------
// Execute Parsed YAML/JSON Strategy Spec against Wickline's Script Worker API
// ---------------------------------------------------------------------------

export function executeStrategySpec(spec, api) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    throw new SpecError('Strategy document must be a YAML mapping or JSON object');
  }
  if (isApexSwingSpec(spec)) {
    executeApexSwingSpec(spec, api);
    return;
  }

  const stratCfg = (spec.strategy && typeof spec.strategy === 'object') ? spec.strategy : {};
  const indCfg = (spec.indicator && typeof spec.indicator === 'object') ? spec.indicator : {};
  const isStrategy = String(spec.type || '').toLowerCase() !== 'indicator'
    && Boolean(spec.strategy || spec.entries || spec.rules || spec.exits || String(spec.type || '').toLowerCase() === 'strategy');

  const name = spec.name || spec.title || stratCfg.name || indCfg.name || (isStrategy ? 'Untitled YAML Strategy' : 'Untitled YAML Indicator');
  const overlay = spec.overlay ?? stratCfg.overlay ?? indCfg.overlay ?? isStrategy;
  const precision = spec.precision ?? stratCfg.precision ?? indCfg.precision;
  const shortName = spec.shortName ?? stratCfg.shortName ?? indCfg.shortName;

  if (isStrategy) {
    api.strategy(name, {
      shortName,
      overlay,
      precision,
      capital: stratCfg.capital ?? spec.capital,
      size: stratCfg.size ?? spec.size,
      commission: stratCfg.commission ?? spec.commission,
      slippage: stratCfg.slippage ?? spec.slippage,
      pyramiding: stratCfg.pyramiding ?? spec.pyramiding,
      fillOn: stratCfg.fillOn ?? spec.fillOn,
    });
  } else {
    api.indicator(name, { shortName, overlay, precision });
  }

  const env = makeEnv(api);

  // 1) Inputs (editable live in Indicator / Strategy Settings!)
  const inputsDef = spec.inputs ?? spec.params ?? {};
  if (Array.isArray(inputsDef)) {
    for (const item of inputsDef) {
      if (!item || typeof item !== 'object' || !item.id) {
        throw new SpecError('Each array item in "inputs" must have an "id" and "default"');
      }
      const val = api.input(item.title || item.id, item.default ?? item.def ?? 0, {
        min: item.min, max: item.max, step: item.step, options: item.options, type: item.type,
      });
      env.scope.set(item.id, val);
    }
  } else if (inputsDef && typeof inputsDef === 'object') {
    for (const [id, cfg] of Object.entries(inputsDef)) {
      if (cfg !== null && typeof cfg === 'object' && !Array.isArray(cfg)) {
        const defVal = cfg.default ?? cfg.def ?? cfg.value ?? 0;
        const val = api.input(cfg.title || cfg.label || id, defVal, {
          min: cfg.min, max: cfg.max, step: cfg.step, options: cfg.options, type: cfg.type,
        });
        env.scope.set(id, val);
      } else {
        const val = api.input(id, cfg);
        env.scope.set(id, val);
      }
    }
  }

  // 2) Indicators / computed series
  const indicatorsDef = spec.indicators ?? spec.series ?? {};
  if (Array.isArray(indicatorsDef)) {
    for (const item of indicatorsDef) {
      if (!item || typeof item !== 'object' || !item.id) {
        throw new SpecError('Each array item in "indicators" must have an "id"');
      }
      env.scope.set(item.id, computeIndicator(item, api, env));
    }
  } else if (indicatorsDef && typeof indicatorsDef === 'object') {
    for (const [id, def] of Object.entries(indicatorsDef)) {
      env.scope.set(id, computeIndicator(def, api, env));
    }
  }

  // 3) Plots, hlines, fills, markers
  const plotRefs = new Map();
  if (Array.isArray(spec.plots)) {
    for (const p of spec.plots) {
      if (typeof p === 'string') {
        const key = api.plot(env.resolveValue(p), { title: p });
        plotRefs.set(p, key);
        continue;
      }
      if (!p || typeof p !== 'object') continue;
      const src = p.series ?? p.source ?? p.expr ?? p.id;
      if (src == null) throw new SpecError('Each entry in "plots" requires a "series" or "expr"');
      const key = api.plot(env.resolveValue(src), {
        title: p.title || (typeof src === 'string' ? src : undefined),
        color: p.color,
        style: p.style,
        width: p.width,
      });
      if (p.id) plotRefs.set(p.id, key);
      if (typeof src === 'string') plotRefs.set(src, key);
    }
  }

  if (Array.isArray(spec.hlines)) {
    for (const h of spec.hlines) {
      if (typeof h === 'number' || typeof h === 'string') {
        api.hline(env.resolveNum(h));
      } else if (h && typeof h === 'object') {
        api.hline(env.resolveNum(h.price ?? h.level ?? h.value), { color: h.color });
      }
    }
  }

  if (Array.isArray(spec.fills)) {
    for (const f of spec.fills) {
      if (!f || typeof f !== 'object') continue;
      const resolveFillRef = (r) => {
        if (typeof r === 'number') return r;
        if (typeof r === 'string' && plotRefs.has(r)) return plotRefs.get(r);
        if (typeof r === 'string' && r.startsWith('$')) return env.resolveNum(r);
        if (typeof r === 'string' && env.scope.has(r) && typeof env.scope.get(r) === 'number') return env.scope.get(r);
        return r;
      };
      api.fill(resolveFillRef(f.from ?? f.a), resolveFillRef(f.to ?? f.b), { color: f.color });
    }
  }

  if (Array.isArray(spec.markers)) {
    for (const m of spec.markers) {
      if (!m || typeof m !== 'object') continue;
      api.marker(env.evalCondition(m.when ?? m.condition), {
        position: m.position, shape: m.shape, color: m.color, text: m.text, size: m.size,
      });
    }
  }

  if (!isStrategy) return;

  // 4) Strategy entries, closes, exits (also supports nested `rules: { entries, closes, exits }`)
  const rulesBox = (spec.rules && typeof spec.rules === 'object') ? spec.rules : {};
  const entries = spec.entries ?? rulesBox.entries ?? [];
  const closes = spec.closes ?? rulesBox.closes ?? [];
  const rawExits = spec.exits ?? spec.exit ?? rulesBox.exits ?? rulesBox.exit ?? [];
  const exits = Array.isArray(rawExits) ? rawExits : (rawExits && typeof rawExits === 'object' ? [rawExits] : []);

  if (!Array.isArray(entries)) throw new SpecError('"entries" must be a list of entry rules');
  for (let idx = 0; idx < entries.length; idx++) {
    const e = entries[idx];
    if (!e || typeof e !== 'object') throw new SpecError(`entries[${idx}] must be an object`);
    const side = e.side ?? e.direction ?? e.dir ?? e.action;
    if (!side) throw new SpecError(`entries[${idx}] requires "side" ("long" or "short")`);
    const id = e.id || e.name || (String(side).toLowerCase() === 'short' || String(side).toLowerCase() === 'sell' ? `Short ${idx + 1}` : `Long ${idx + 1}`);
    const when = env.evalCondition(e.when ?? e.condition ?? true);
    const qty = e.qty != null ? env.resolveNum(e.qty) : undefined;
    api.strategy.entry(id, side, when, { qty, comment: e.comment });
  }

  if (!Array.isArray(closes)) throw new SpecError('"closes" must be a list of close rules');
  for (let idx = 0; idx < closes.length; idx++) {
    const c = closes[idx];
    if (!c || typeof c !== 'object') throw new SpecError(`closes[${idx}] must be an object`);
    const when = env.evalCondition(c.when ?? c.condition ?? true);
    api.strategy.close(c.id ?? c.name ?? c.from ?? null, when);
  }

  let maxBars = env.resolveNum(stratCfg.maxBars ?? spec.maxBars, 0);
  for (let idx = 0; idx < exits.length; idx++) {
    const x = exits[idx];
    if (!x || typeof x !== 'object') continue;
    if (x.maxBars != null) maxBars = env.resolveNum(x.maxBars, maxBars);
    const stopLoss = env.resolveNum(x.stopLoss ?? x.stopLossPct ?? x.sl, 0);
    const takeProfit = env.resolveNum(x.takeProfit ?? x.takeProfitPct ?? x.tp, 0);
    const trailing = env.resolveNum(x.trailing ?? x.trailingPct ?? x.trail, 0);
    const stopPrice = x.stopPrice != null ? env.resolveValue(x.stopPrice) : null;
    const limitPrice = x.limitPrice != null ? env.resolveValue(x.limitPrice) : null;
    if (stopLoss || takeProfit || trailing || stopPrice != null || limitPrice != null) {
      api.strategy.exit({ from: x.from ?? null, stopLoss, takeProfit, trailing, stopPrice, limitPrice });
    }
  }

  if (maxBars > 0) {
    api.strategy.onBar((i, s) => {
      if (s.position.side && s.position.barsInTrade >= maxBars) {
        s.close(null, { comment: `Max ${maxBars} bars` });
      }
    });
  }
}

/** Convenience entry point for `script-worker.js`: detects format, parses YAML/JSON, and runs against `api`. */
export function runDeclarativeSpec(source, api) {
  const fmt = detectScriptFormat(source);
  const spec = parseSpecDocument(source, fmt);
  executeStrategySpec(spec, api);
  return { format: fmt, spec };
}
