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
  'schema_version', 'id', 'description',
  'name', 'title', 'type', 'overlay', 'precision', 'shortName', 'version',
  'strategy', 'indicator', 'settings', 'capital', 'commission', 'slippage',
  'execution', 'freq', 'session', 'fill_timing', 'fees_pct', 'slippage_pct',
  'sl_stop', 'tp_stop', 'ts_stop', 'backtest_meta',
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

/** True when a parsed strategy object declares Schema V2 (`schema_version: "2.0"`). */
export function isSchemaV2Spec(obj) {
  return Boolean(obj && typeof obj === 'object' && !Array.isArray(obj) && String(obj.schema_version ?? '') === '2.0');
}

/** Detects the strategy schema dialect: '2.0', 'apexswing', or '1.0'. */
export function detectSchemaVersion(obj) {
  if (isSchemaV2Spec(obj)) return '2.0';
  if (isApexSwingSpec(obj)) return 'apexswing';
  return '1.0';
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
    if (isSchemaV2Spec(obj)) return true;
    if (isApexSwingSpec(obj)) return true;
    if (String(obj.type || '').toLowerCase() === 'indicator' && !obj.entries && !obj.rules && !obj.strategy) {
      return false;
    }
    return Boolean(obj.strategy || obj.entries || obj.rules || obj.exits || String(obj.type || '').toLowerCase() === 'strategy');
  } catch {
    return /\b(?:schema_version|strategy|strategy_id|execution|entries|entry|exits|exit|rules|risk|costs|validation)\s*:|"(?:schema_version|strategy|strategy_id|execution|entries|entry|exits|exit|rules|risk|costs|validation)"\s*:/.test(s);
  }
}

/** True when YAML/JSON code uses ApexSwing benchmark primitives (`market_above_sma`, `market_ema_uptrend`, `min_rs_rating`). */
export function strategyNeedsBenchmark(source) {
  const fmt = detectScriptFormat(source);
  if (fmt === 'js') return false;
  try {
    const obj = parseSpecDocument(source, fmt);
    if (isSchemaV2Spec(obj) || !isApexSwingSpec(obj)) return false;
    const validated = validateApexSwingSpec(obj);
    return specNeedsBenchmark(validated);
  } catch {
    return /\b(?:market_above_sma|market_ema_uptrend|min_rs_rating)\b/.test(String(source || ''));
  }
}

const SMART_MONEY_ID_RE = /\b(?:funding_rate|funding_apr|perp_basis|open_interest|oi_change_pct|top_trader_ratio|smart_money_bias|smart_money_available|smart_money|sm_funding_apr|sm_oi_change|sm_top_ratio|sm_basis|sm_bias|sm_available)\b/;

/** True when YAML/JSON code references historical Smart Money derivatives series. */
export function strategyNeedsSmartMoney(source) {
  const s = String(source ?? '');
  const fmt = detectScriptFormat(s);
  if (fmt === 'js') return false;
  if (SMART_MONEY_ID_RE.test(s)) return true;
  try {
    const obj = parseSpecDocument(s, fmt);
    if (!obj || typeof obj !== 'object') return false;
    return Boolean(obj.smartMoney || obj.smart_money || obj.data?.smartMoney || obj.data?.smart_money);
  } catch {
    return false;
  }
}

/**
 * Aligns point-in-time historical Smart Money points onto chart bars with strict zero-lookahead
 * (`point.time <= barUtcTime`). Values older than 72 hours are treated as NaN (unavailable).
 */
export function alignSmartMoneySeries(bars, smData, tzOffset = 0) {
  const n = Array.isArray(bars) ? bars.length : 0;
  const funding_rate = new Array(n).fill(NaN);
  const funding_apr = new Array(n).fill(NaN);
  const perp_basis = new Array(n).fill(NaN);
  const open_interest = new Array(n).fill(NaN);
  const oi_change_pct = new Array(n).fill(NaN);
  const top_trader_ratio = new Array(n).fill(NaN);
  const smart_money_bias = new Array(n).fill(NaN);
  const smart_money_available = new Array(n).fill(0);

  const rawPoints = Array.isArray(smData) ? smData : (Array.isArray(smData?.points) ? smData.points : []);
  const points = rawPoints
    .filter((p) => p && Number.isFinite(Number(p.time)))
    .map((p) => ({
      time: Number(p.time) > 1e12 ? Math.floor(Number(p.time) / 1000) : Math.floor(Number(p.time)),
      fundingRate: p.fundingRate != null && Number.isFinite(Number(p.fundingRate)) ? Number(p.fundingRate) : NaN,
      fundingApr: p.fundingApr != null && Number.isFinite(Number(p.fundingApr)) ? Number(p.fundingApr) : NaN,
      basisBps: p.basisBps != null && Number.isFinite(Number(p.basisBps)) ? Number(p.basisBps) : NaN,
      oiUsd: p.oiUsd != null && Number.isFinite(Number(p.oiUsd)) ? Number(p.oiUsd) : NaN,
      oiChangePct: p.oiChangePct != null && Number.isFinite(Number(p.oiChangePct)) ? Number(p.oiChangePct) : NaN,
      topTraderRatio: p.topTraderRatio != null && Number.isFinite(Number(p.topTraderRatio)) ? Number(p.topTraderRatio) : NaN,
      smBias: p.smBias != null && Number.isFinite(Number(p.smBias)) ? Number(p.smBias) : NaN,
    }))
    .sort((a, b) => a.time - b.time);

  const MAX_STALE_SEC = 72 * 3600;
  let availableBars = 0;
  if (points.length > 0 && n > 0) {
    let j = -1;
    const off = Number.isFinite(tzOffset) ? tzOffset : 0;
    for (let i = 0; i < n; i++) {
      const b = bars[i];
      const barUtc = Number.isFinite(b?.utcTime) ? b.utcTime : (Number(b?.time) - off);
      if (!Number.isFinite(barUtc)) continue;
      while (j + 1 < points.length && points[j + 1].time <= barUtc) j++;
      if (j < 0) continue;
      const pt = points[j];
      if (barUtc - pt.time > MAX_STALE_SEC) continue;
      funding_rate[i] = pt.fundingRate;
      funding_apr[i] = pt.fundingApr;
      perp_basis[i] = pt.basisBps;
      open_interest[i] = pt.oiUsd;
      oi_change_pct[i] = pt.oiChangePct;
      top_trader_ratio[i] = pt.topTraderRatio;
      smart_money_bias[i] = pt.smBias;
      if (Number.isFinite(pt.fundingApr) || Number.isFinite(pt.oiUsd) || Number.isFinite(pt.topTraderRatio)) {
        smart_money_available[i] = 1;
        availableBars++;
      }
    }
  }

  return {
    funding_rate,
    funding_apr,
    perp_basis,
    open_interest,
    oi_change_pct,
    top_trader_ratio,
    smart_money_bias,
    smart_money_available,
    smart_money: {
      funding_rate,
      funding_apr,
      perp_basis,
      basis_bps: perp_basis,
      open_interest,
      oi_usd: open_interest,
      oi_change_pct,
      top_trader_ratio,
      bias: smart_money_bias,
      available: smart_money_available,
    },
    availableBars,
  };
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
  const sm = alignSmartMoneySeries(
    api._bars || Array.from({ length: n }, (_, i) => ({ time: api.time?.[i] })),
    api._smartMoney || null,
    api._tzOffset || 0,
  );
  const scope = new Map([
    ['open', api.open], ['high', api.high], ['low', api.low], ['close', api.close],
    ['volume', api.volume], ['time', api.time], ['hl2', api.hl2], ['hlc3', api.hlc3],
    ['ohlc4', api.ohlc4], ['bar_index', api.bar_index], ['n', api.n], ['na', NaN],
    ['ta', api.ta],
    // Historical point-in-time Smart Money derivatives series (zero lookahead)
    ['funding_rate', sm.funding_rate],
    ['funding_apr', sm.funding_apr],
    ['perp_basis', sm.perp_basis],
    ['open_interest', sm.open_interest],
    ['oi_change_pct', sm.oi_change_pct],
    ['top_trader_ratio', sm.top_trader_ratio],
    ['smart_money_bias', sm.smart_money_bias],
    ['smart_money_available', sm.smart_money_available],
    // Concise aliases + structured namespace (`smart_money.funding_apr`, etc.)
    ['sm_funding_apr', sm.funding_apr],
    ['sm_basis', sm.perp_basis],
    ['sm_oi_change', sm.oi_change_pct],
    ['sm_top_ratio', sm.top_trader_ratio],
    ['sm_bias', sm.smart_money_bias],
    ['sm_available', sm.smart_money_available],
    ['smart_money', sm.smart_money],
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
    isnan: (x) => (isSeries(x) ? Array.from(x, (v) => !Number.isFinite(v)) : !Number.isFinite(x)),
    isfinite: (x) => (isSeries(x) ? Array.from(x, (v) => Number.isFinite(v)) : Number.isFinite(x)),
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

  const shiftBoolSeries = (series, offset) => {
    const k = Math.max(0, Math.round(Number(offset) || 0));
    if (k === 0) return series;
    if (!isSeries(series)) return new Array(n).fill(false).map((_, i) => (i >= k ? Boolean(series) : false));
    const out = new Array(n).fill(false);
    for (let i = k; i < n; i++) out[i] = Boolean(series[i - k]);
    return out;
  };

  const crossAboveStrict = (a, b) => {
    const aa = toArr(a);
    const bb = toArr(b);
    const out = new Array(n).fill(false);
    for (let i = 1; i < n; i++) {
      const av = aa[i], bv = bb[i], ap = aa[i - 1], bp = bb[i - 1];
      out[i] = Number.isFinite(av) && Number.isFinite(bv) && Number.isFinite(ap) && Number.isFinite(bp)
        && av > bv && ap <= bp;
    }
    return out;
  };

  const crossBelowStrict = (a, b) => {
    const aa = toArr(a);
    const bb = toArr(b);
    const out = new Array(n).fill(false);
    for (let i = 1; i < n; i++) {
      const av = aa[i], bv = bb[i], ap = aa[i - 1], bp = bb[i - 1];
      out[i] = Number.isFinite(av) && Number.isFinite(bv) && Number.isFinite(ap) && Number.isFinite(bp)
        && av < bv && ap >= bp;
    }
    return out;
  };

  const etTimeFmt = typeof Intl !== 'undefined'
    ? new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour12: false, hour: '2-digit', minute: '2-digit' })
    : null;
  const parseHHMM = (str) => {
    const m = /^(\d{2}):(\d{2})$/.exec(String(str || '').trim());
    if (!m) throw new SpecError(`Invalid time "${str}" (expected "HH:MM")`);
    const hh = Number(m[1]), mm = Number(m[2]);
    if (hh > 23 || mm > 59) throw new SpecError(`Invalid time "${str}" (hours 00-23, minutes 00-59)`);
    return hh * 60 + mm;
  };
  const barMinutesOfDay = (i, tzName) => {
    const rawT = api._bars?.[i]?.utcTime;
    const off = Number.isFinite(api._tzOffset) ? api._tzOffset : 0;
    const utcSec = Number.isFinite(rawT) ? rawT : (Number(api.time?.[i]) - off);
    if (!Number.isFinite(utcSec)) return NaN;
    const d = new Date(utcSec * 1000);
    if (tzName === 'UTC' || !etTimeFmt) return d.getUTCHours() * 60 + d.getUTCMinutes();
    const parts = etTimeFmt.formatToParts(d);
    let h = 0, min = 0;
    for (const p of parts) {
      if (p.type === 'hour') h = Number(p.value) % 24;
      else if (p.type === 'minute') min = Number(p.value);
    }
    return h * 60 + min;
  };
  const compareScalar = (a, b, cmp) => {
    if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
    if (cmp === '>') return a > b;
    if (cmp === '>=') return a >= b;
    if (cmp === '<') return a < b;
    if (cmp === '<=') return a <= b;
    if (cmp === '==') return a === b;
    if (cmp === '!=') return a !== b;
    return false;
  };

  function resolveValue(val) {
    if (val && typeof val === 'object' && !Array.isArray(val) && !isSeries(val)) {
      if (typeof val.value === 'number') return val.value;
      if (typeof val.ref === 'string') {
        let base = resolveValue(val.ref);
        const off = val.offset != null ? Math.max(0, Math.round(Number(val.offset) || 0)) : 0;
        if (off > 0) base = shiftSeries(base, off);
        if (val.mult != null && val.mult !== 1) base = combine(base, Number(val.mult), (a, b) => a * b);
        if (val.add != null && val.add !== 0) base = combine(base, Number(val.add), (a, b) => a + b);
        return base;
      }
    }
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
      const nodeOffset = cond.offset != null ? Math.max(0, Math.round(Number(cond.offset) || 0)) : 0;
      const applyNodeOffset = (res) => (nodeOffset > 0 ? shiftBoolSeries(res, nodeOffset) : res);

      if (Array.isArray(cond.all) || Array.isArray(cond.and)) {
        const list = cond.all || cond.and;
        if (!list.length) return applyNodeOffset(true);
        const out = list.map(evalCondition).reduce((acc, cur) => combine(acc, cur, (a, b) => Boolean(a) && Boolean(b)));
        return applyNodeOffset(out);
      }
      if (Array.isArray(cond.any) || Array.isArray(cond.or)) {
        const list = cond.any || cond.or;
        if (!list.length) return applyNodeOffset(false);
        const out = list.map(evalCondition).reduce((acc, cur) => combine(acc, cur, (a, b) => Boolean(a) || Boolean(b)));
        return applyNodeOffset(out);
      }
      if (cond.not !== undefined) {
        const inner = evalCondition(cond.not);
        const out = isSeries(inner) ? Array.from(inner, (x) => !x) : !inner;
        return applyNodeOffset(out);
      }
      if (cond.at_least !== undefined) {
        const cfg = cond.at_least;
        const count = Math.max(1, Math.round(Number(cfg?.count) || 1));
        const list = Array.isArray(cfg?.of) ? cfg.of : [];
        const evaluated = list.map(evalCondition);
        const out = new Array(n).fill(false);
        for (let i = 0; i < n; i++) {
          let hits = 0;
          for (let j = 0; j < evaluated.length; j++) {
            const v = isSeries(evaluated[j]) ? evaluated[j][i] : evaluated[j];
            if (v) hits++;
          }
          out[i] = hits >= count;
        }
        return applyNodeOffset(out);
      }
      for (const crossOp of ['crossover', 'crossunder', 'cross', 'cross_above', 'cross_below']) {
        if (Array.isArray(cond[crossOp]) && cond[crossOp].length === 2) {
          const a = resolveValue(cond[crossOp][0]);
          const b = resolveValue(cond[crossOp][1]);
          const out = crossOp === 'cross_above'
            ? crossAboveStrict(a, b)
            : crossOp === 'cross_below'
              ? crossBelowStrict(a, b)
              : builtinFns[crossOp](a, b);
          return applyNodeOffset(out);
        }
      }
      const shortCmp = { above: '>', below: '<', atLeast: '>=', atMost: '<=' };
      for (const [k, op] of Object.entries(shortCmp)) {
        if (Array.isArray(cond[k]) && cond[k].length === 2) {
          const out = evalAst({
            type: 'bin', op,
            left: { type: 'lit', value: resolveValue(cond[k][0]) },
            right: { type: 'lit', value: resolveValue(cond[k][1]) },
          });
          return applyNodeOffset(out);
        }
      }

      const rawOp = String(cond.op || '').toLowerCase();

      // Common vectorized condition primitives
      if (rawOp === 'rising' || rawOp === 'falling') {
        const src = resolveValue(cond.left ?? cond.series ?? 'close');
        const barsCount = Math.max(1, Math.round(resolveNum(cond.bars, 1)));
        const out = rawOp === 'rising' ? builtinFns.rising(src, barsCount) : builtinFns.falling(src, barsCount);
        return applyNodeOffset(out);
      }
      if (rawOp === 'consecutive') {
        const inner = evalCondition(cond.condition);
        const barsCount = Math.max(1, Math.round(resolveNum(cond.bars, 2)));
        const out = new Array(n).fill(false);
        let streak = 0;
        for (let i = 0; i < n; i++) {
          const ok = Boolean(isSeries(inner) ? inner[i] : inner);
          streak = ok ? streak + 1 : 0;
          out[i] = streak >= barsCount;
        }
        return applyNodeOffset(out);
      }
      if (rawOp === 'within_bars') {
        const inner = evalCondition(cond.condition);
        const barsCount = Math.max(1, Math.round(resolveNum(cond.bars, 5)));
        const out = new Array(n).fill(false);
        let lastTrue = -1;
        for (let i = 0; i < n; i++) {
          const ok = Boolean(isSeries(inner) ? inner[i] : inner);
          if (ok) lastTrue = i;
          out[i] = lastTrue >= 0 && (i - lastTrue) < barsCount;
        }
        return applyNodeOffset(out);
      }
      if (rawOp === 'breakout_high' || rawOp === 'breakout_low') {
        const len = Math.max(1, Math.round(resolveNum(cond.length, 20)));
        const src = toArr(resolveValue(cond.source ?? 'close'));
        const refBand = rawOp === 'breakout_high'
          ? shiftSeries(api.ta.highest(api.high, len), 1)
          : shiftSeries(api.ta.lowest(api.low, len), 1);
        const out = new Array(n).fill(false);
        for (let i = 0; i < n; i++) {
          const s = src[i], b = refBand[i];
          if (!Number.isFinite(s) || !Number.isFinite(b)) continue;
          out[i] = rawOp === 'breakout_high' ? s > b : s < b;
        }
        return applyNodeOffset(out);
      }
      if (rawOp === 'volume_spike') {
        const len = Math.max(1, Math.round(resolveNum(cond.length, 20)));
        const mult = resolveNum(cond.mult, 1.5);
        const avg = api.ta.sma(api.volume, len);
        const out = new Array(n).fill(false);
        for (let i = 0; i < n; i++) {
          const v = api.volume[i], a = avg[i];
          out[i] = Number.isFinite(v) && Number.isFinite(a) && a > 0 && v > a * mult;
        }
        return applyNodeOffset(out);
      }
      if (rawOp === 'volatility_contraction') {
        const shortLen = Math.max(1, Math.round(resolveNum(cond.short_length, 5)));
        const longLen = Math.max(2, Math.round(resolveNum(cond.long_length, 20)));
        const maxRatio = resolveNum(cond.max_ratio, 0.75);
        const sAtr = api.ta.atr(shortLen);
        const lAtr = api.ta.atr(longLen);
        const out = new Array(n).fill(false);
        for (let i = 0; i < n; i++) {
          const s = sAtr[i], l = lAtr[i];
          out[i] = Number.isFinite(s) && Number.isFinite(l) && l > 0 && (s / l) <= maxRatio;
        }
        return applyNodeOffset(out);
      }
      if (rawOp === 'pct_change') {
        const src = toArr(resolveValue(cond.left ?? 'close'));
        const barsCount = Math.max(1, Math.round(resolveNum(cond.bars, 1)));
        const cmp = String(cond.cmp || '>=');
        const threshold = resolveNum(cond.right ?? cond.value);
        const out = new Array(n).fill(false);
        for (let i = barsCount; i < n; i++) {
          const cur = src[i], prev = src[i - barsCount];
          if (!Number.isFinite(cur) || !Number.isFinite(prev) || prev === 0) continue;
          const pct = ((cur - prev) / prev) * 100;
          out[i] = compareScalar(pct, threshold, cmp);
        }
        return applyNodeOffset(out);
      }
      if (rawOp === 'pct_diff') {
        const l = toArr(resolveValue(cond.left));
        const r = toArr(resolveValue(cond.right));
        const cmp = String(cond.cmp || '<=');
        const threshold = resolveNum(cond.value);
        const useAbs = Boolean(cond.abs);
        const out = new Array(n).fill(false);
        for (let i = 0; i < n; i++) {
          const lv = l[i], rv = r[i];
          if (!Number.isFinite(lv) || !Number.isFinite(rv) || rv === 0) continue;
          const rawPct = ((lv - rv) / rv) * 100;
          const metric = useAbs ? Math.abs(rawPct) : rawPct;
          out[i] = compareScalar(metric, threshold, cmp);
        }
        return applyNodeOffset(out);
      }
      if (rawOp === 'bullish_candle' || rawOp === 'bearish_candle') {
        const minBody = resolveNum(cond.min_body_pct, 0);
        const out = new Array(n).fill(false);
        for (let i = 0; i < n; i++) {
          const o = api.open[i], h = api.high[i], l = api.low[i], c = api.close[i];
          if (!Number.isFinite(o) || !Number.isFinite(h) || !Number.isFinite(l) || !Number.isFinite(c)) continue;
          const dirOk = rawOp === 'bullish_candle' ? c > o : c < o;
          if (!dirOk) continue;
          if (minBody > 0) {
            const range = h - l;
            out[i] = range > 0 && (Math.abs(c - o) / range) >= minBody;
          } else {
            out[i] = true;
          }
        }
        return applyNodeOffset(out);
      }
      if (rawOp === 'gap_up' || rawOp === 'gap_down') {
        const minPct = resolveNum(cond.min_pct, 0);
        const out = new Array(n).fill(false);
        for (let i = 1; i < n; i++) {
          const o = api.open[i], pc = api.close[i - 1];
          if (!Number.isFinite(o) || !Number.isFinite(pc) || pc <= 0) continue;
          out[i] = rawOp === 'gap_up'
            ? o > pc * (1 + minPct / 100)
            : o < pc * (1 - minPct / 100);
        }
        return applyNodeOffset(out);
      }
      if (rawOp === 'inside_bar' || rawOp === 'outside_bar') {
        const out = new Array(n).fill(false);
        for (let i = 1; i < n; i++) {
          const h = api.high[i], l = api.low[i], ph = api.high[i - 1], pl = api.low[i - 1];
          if (!Number.isFinite(h) || !Number.isFinite(l) || !Number.isFinite(ph) || !Number.isFinite(pl)) continue;
          out[i] = rawOp === 'inside_bar'
            ? (h <= ph && l >= pl)
            : (h >= ph && l <= pl && (h > ph || l < pl));
        }
        return applyNodeOffset(out);
      }
      if (rawOp === 'time_between') {
        const startMin = parseHHMM(cond.start);
        const endMin = parseHHMM(cond.end);
        const tz = cond.timezone || 'America/New_York';
        const out = new Array(n).fill(false);
        for (let i = 0; i < n; i++) {
          const m = barMinutesOfDay(i, tz);
          if (!Number.isFinite(m)) continue;
          out[i] = startMin <= endMin ? (m >= startMin && m <= endMin) : (m >= startMin || m <= endMin);
        }
        return applyNodeOffset(out);
      }

      const opMap = {
        '>': '>', gt: '>', above: '>', '>=': '>=', gte: '>=', atleast: '>=',
        '<': '<', lt: '<', below: '<', '<=': '<=', lte: '<=', atmost: '<=',
        '==': '==', eq: '==', '!=': '!=', neq: '!=',
        crossover: 'crossover', crossunder: 'crossunder', cross: 'cross',
        cross_above: 'cross_above', cross_below: 'cross_below',
        between: 'between', not_between: 'not_between',
      };
      const op = opMap[rawOp];
      if (!op) throw new SpecError(`Unsupported condition object: ${JSON.stringify(cond)}`);

      const leftOff = cond.left_offset != null ? Math.max(0, Math.round(Number(cond.left_offset) || 0)) : 0;
      const rightOff = cond.right_offset != null ? Math.max(0, Math.round(Number(cond.right_offset) || 0)) : 0;
      let left = resolveValue(cond.left ?? cond.a);
      if (leftOff > 0) left = shiftSeries(left, leftOff);

      if (op === 'between' || op === 'not_between') {
        const bounds = Array.isArray(cond.right) && cond.right.length === 2
          ? cond.right
          : [cond.min, cond.max];
        if (bounds[0] === undefined || bounds[1] === undefined) {
          throw new SpecError(`Condition "${op}" requires either "right": [min, max] or "min" and "max"`);
        }
        let lo = resolveValue(bounds[0]);
        let hi = resolveValue(bounds[1]);
        if (rightOff > 0) {
          lo = shiftSeries(lo, rightOff);
          hi = shiftSeries(hi, rightOff);
        }
        if (op === 'between') {
          const ge = combine(left, lo, (a, b) => a >= b);
          const le = combine(left, hi, (a, b) => a <= b);
          return applyNodeOffset(combine(ge, le, (a, b) => Boolean(a) && Boolean(b)));
        }
        const lt = combine(left, lo, (a, b) => a < b);
        const gt = combine(left, hi, (a, b) => a > b);
        return applyNodeOffset(combine(lt, gt, (a, b) => Boolean(a) || Boolean(b)));
      }

      let right = resolveValue(cond.right ?? cond.b);
      if (rightOff > 0) right = shiftSeries(right, rightOff);

      if (op === 'cross_above') return applyNodeOffset(crossAboveStrict(left, right));
      if (op === 'cross_below') return applyNodeOffset(crossBelowStrict(left, right));
      if (op === 'crossover' || op === 'crossunder' || op === 'cross') {
        return applyNodeOffset(builtinFns[op](left, right));
      }
      const out = evalAst({
        type: 'bin', op,
        left: { type: 'lit', value: left },
        right: { type: 'lit', value: right },
      });
      return applyNodeOffset(out);
    }
    throw new SpecError(`Invalid condition: ${JSON.stringify(cond)}`);
  }

  return {
    scope, isSeries, toArr, shiftSeries, shiftBoolSeries,
    crossAboveStrict, crossBelowStrict,
    resolveValue, resolveNum, evalAst, evalCondition,
  };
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
// Schema V2 (pandas-ta + VectorBT Parity) Validator, Migrator & Executor
// ---------------------------------------------------------------------------

const V2_TOP_KEYS = new Set([
  'schema_version', 'id', 'name', 'shortName', 'description', 'overlay', 'precision',
  'inputs', 'indicators', 'execution', 'risk',
  'freq', 'session', 'fill_timing', 'fees_pct', 'slippage_pct', 'sl_stop', 'tp_stop', 'ts_stop',
  'rules', 'entries', 'closes', 'plots', 'hlines', 'fills', 'markers', 'backtest_meta',
]);
const V2_INDICATOR_KINDS = new Set([
  'ema', 'sma', 'rsi', 'macd', 'bbands', 'atr', 'vwap',
  'adx', 'stoch', 'supertrend', 'donchian', 'obv', 'cci', 'mfi', 'roc',
]);
const V2_SOURCES = new Set(['open', 'high', 'low', 'close', 'volume']);
const V2_FREQS = new Set(['1m', '3m', '5m', '15m', '30m', '1h', '2h', '4h', '1d', '1w']);
const V2_SESSIONS = new Set(['rth', 'extended', '24x7']);
const V2_FILL_TIMINGS = new Set(['next_open', 'same_close']);
const V2_VWAP_ANCHORS = new Set(['D', 'session', 'utc_day', 'et_day', 'rth']);
const V2_COMPARE_OPS = new Set(['>', '<', '>=', '<=', '==', '!=', 'cross_above', 'cross_below', 'between', 'not_between']);
const V2_PRIMITIVE_OPS = new Set([
  'rising', 'falling', 'consecutive', 'within_bars',
  'breakout_high', 'breakout_low',
  'volume_spike', 'volatility_contraction',
  'pct_change', 'pct_diff',
  'bullish_candle', 'bearish_candle', 'gap_up', 'gap_down', 'inside_bar', 'outside_bar',
  'time_between',
]);
const V2_CMP_SUBOPS = new Set(['>', '>=', '<', '<=']);
const V2_TIMEZONES = new Set(['America/New_York', 'UTC']);
const HHMM_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

const isPlainObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const fmtPandasFloat = (v) => (Number.isInteger(v) ? `${v}.0` : String(v));

function validateV2Offset(val, path) {
  if (val === undefined) return 0;
  if (!Number.isInteger(val) || val < 0) {
    throw new SpecError(`${path}: offset must be a non-negative integer, got ${JSON.stringify(val)}`);
  }
  return val;
}

function validateV2PosInt(val, path, min = 1) {
  if (val === undefined) return;
  if (typeof val === 'string' && /^\$?[A-Za-z_][A-Za-z0-9_]*$/.test(val)) return;
  if (!Number.isInteger(val) || val < min) {
    throw new SpecError(`${path}: must be an integer >= ${min}, got ${JSON.stringify(val)}`);
  }
}

function validateV2NumOrRef(val, path, { min = -Infinity, max = Infinity, exclusiveMin = false } = {}) {
  if (val === undefined) return;
  if (typeof val === 'string' && /^\$?[A-Za-z_][A-Za-z0-9_]*$/.test(val)) return;
  if (typeof val !== 'number' || !Number.isFinite(val)) {
    throw new SpecError(`${path}: must be a finite number or $input ref, got ${JSON.stringify(val)}`);
  }
  if ((exclusiveMin ? val <= min : val < min) || val > max) {
    throw new SpecError(`${path}: out of range (${exclusiveMin ? '>' : '>='} ${min}, <= ${max}), got ${val}`);
  }
}

function validateV2Operand(op, path) {
  if (typeof op === 'number' && Number.isFinite(op)) return;
  if (typeof op === 'string' && op.trim().length > 0) return;
  if (isPlainObj(op)) {
    const keys = Object.keys(op);
    if (typeof op.value === 'number' && Number.isFinite(op.value) && keys.length === 1) return;
    if (typeof op.ref === 'string' && op.ref.trim().length > 0
      && keys.every((k) => k === 'ref' || k === 'offset' || k === 'mult' || k === 'add')) {
      validateV2Offset(op.offset, `${path}.offset`);
      if (op.mult !== undefined && (typeof op.mult !== 'number' || !Number.isFinite(op.mult))) {
        throw new SpecError(`${path}.mult: must be a finite number`);
      }
      if (op.add !== undefined && (typeof op.add !== 'number' || !Number.isFinite(op.add))) {
        throw new SpecError(`${path}.add: must be a finite number`);
      }
      return;
    }
  }
  throw new SpecError(`${path}: invalid operand ${JSON.stringify(op)} (expected number, string ref, or { ref, offset?, mult?, add? })`);
}

function validateV2RuleNode(node, path, depth = 0) {
  if (depth > 24) throw new SpecError(`${path}: rule tree exceeds maximum nesting depth`);
  if (typeof node === 'boolean') return;
  if (!isPlainObj(node)) {
    throw new SpecError(`${path}: rule node must be an object or boolean`);
  }
  validateV2Offset(node.offset, `${path}.offset`);

  if (node.and !== undefined) {
    if (!Array.isArray(node.and) || node.and.length === 0) {
      throw new SpecError(`${path}.and: must be a non-empty array of rule nodes`);
    }
    node.and.forEach((child, idx) => validateV2RuleNode(child, `${path}.and[${idx}]`, depth + 1));
    return;
  }
  if (node.or !== undefined) {
    if (!Array.isArray(node.or) || node.or.length === 0) {
      throw new SpecError(`${path}.or: must be a non-empty array of rule nodes`);
    }
    node.or.forEach((child, idx) => validateV2RuleNode(child, `${path}.or[${idx}]`, depth + 1));
    return;
  }
  if (node.not !== undefined) {
    validateV2RuleNode(node.not, `${path}.not`, depth + 1);
    return;
  }
  if (node.at_least !== undefined) {
    const cfg = node.at_least;
    if (!isPlainObj(cfg) || !Array.isArray(cfg.of) || cfg.of.length === 0) {
      throw new SpecError(`${path}.at_least: requires { count: int >= 1, of: [RuleNode, ...] }`);
    }
    if (!Number.isInteger(cfg.count) || cfg.count < 1 || cfg.count > cfg.of.length) {
      throw new SpecError(`${path}.at_least.count: must be an integer between 1 and ${cfg.of.length}`);
    }
    cfg.of.forEach((child, idx) => validateV2RuleNode(child, `${path}.at_least.of[${idx}]`, depth + 1));
    return;
  }

  const op = node.op;
  if (typeof op !== 'string') {
    throw new SpecError(`${path}: missing string "op" (or logical combinator and/or/not/at_least)`);
  }

  // Condition primitives
  if (V2_PRIMITIVE_OPS.has(op)) {
    const allowed = {
      rising: ['op', 'left', 'bars', 'offset'],
      falling: ['op', 'left', 'bars', 'offset'],
      consecutive: ['op', 'condition', 'bars', 'offset'],
      within_bars: ['op', 'condition', 'bars', 'offset'],
      breakout_high: ['op', 'length', 'source', 'offset'],
      breakout_low: ['op', 'length', 'source', 'offset'],
      volume_spike: ['op', 'length', 'mult', 'offset'],
      volatility_contraction: ['op', 'short_length', 'long_length', 'max_ratio', 'offset'],
      pct_change: ['op', 'left', 'bars', 'cmp', 'right', 'offset'],
      pct_diff: ['op', 'left', 'right', 'cmp', 'value', 'abs', 'offset'],
      bullish_candle: ['op', 'min_body_pct', 'offset'],
      bearish_candle: ['op', 'min_body_pct', 'offset'],
      gap_up: ['op', 'min_pct', 'offset'],
      gap_down: ['op', 'min_pct', 'offset'],
      inside_bar: ['op', 'offset'],
      outside_bar: ['op', 'offset'],
      time_between: ['op', 'start', 'end', 'timezone', 'offset'],
    }[op];
    for (const k of Object.keys(node)) {
      if (!allowed.includes(k)) throw new SpecError(`${path}: unexpected property "${k}" for op "${op}"`);
    }

    switch (op) {
      case 'rising':
      case 'falling':
        if (node.left === undefined) throw new SpecError(`${path}: "${op}" requires "left" operand`);
        validateV2Operand(node.left, `${path}.left`);
        validateV2PosInt(node.bars, `${path}.bars`, 1);
        return;
      case 'consecutive':
      case 'within_bars':
        if (node.condition === undefined) throw new SpecError(`${path}: "${op}" requires "condition" RuleNode`);
        validateV2RuleNode(node.condition, `${path}.condition`, depth + 1);
        validateV2PosInt(node.bars, `${path}.bars`, 1);
        return;
      case 'breakout_high':
      case 'breakout_low':
        validateV2PosInt(node.length, `${path}.length`, 1);
        if (node.source !== undefined && !V2_SOURCES.has(node.source)) {
          throw new SpecError(`${path}.source: must be one of ${[...V2_SOURCES].join(', ')}`);
        }
        return;
      case 'volume_spike':
        validateV2PosInt(node.length, `${path}.length`, 1);
        validateV2NumOrRef(node.mult, `${path}.mult`, { min: 0, exclusiveMin: true });
        return;
      case 'volatility_contraction':
        validateV2PosInt(node.short_length, `${path}.short_length`, 1);
        validateV2PosInt(node.long_length, `${path}.long_length`, 2);
        validateV2NumOrRef(node.max_ratio, `${path}.max_ratio`, { min: 0, exclusiveMin: true });
        return;
      case 'pct_change':
        if (node.left !== undefined) validateV2Operand(node.left, `${path}.left`);
        validateV2PosInt(node.bars, `${path}.bars`, 1);
        if (node.cmp !== undefined && !V2_CMP_SUBOPS.has(node.cmp)) {
          throw new SpecError(`${path}.cmp: must be one of >, >=, <, <=`);
        }
        if (node.right === undefined) throw new SpecError(`${path}: "pct_change" requires numeric "right" percentage`);
        validateV2NumOrRef(node.right, `${path}.right`);
        return;
      case 'pct_diff':
        if (node.left === undefined || node.right === undefined) {
          throw new SpecError(`${path}: "pct_diff" requires both "left" and "right" operands`);
        }
        validateV2Operand(node.left, `${path}.left`);
        validateV2Operand(node.right, `${path}.right`);
        if (node.cmp !== undefined && !V2_CMP_SUBOPS.has(node.cmp)) {
          throw new SpecError(`${path}.cmp: must be one of >, >=, <, <=`);
        }
        if (node.value === undefined) throw new SpecError(`${path}: "pct_diff" requires numeric "value" percentage`);
        validateV2NumOrRef(node.value, `${path}.value`);
        if (node.abs !== undefined && typeof node.abs !== 'boolean') {
          throw new SpecError(`${path}.abs: must be a boolean`);
        }
        return;
      case 'bullish_candle':
      case 'bearish_candle':
        validateV2NumOrRef(node.min_body_pct, `${path}.min_body_pct`, { min: 0, max: 1 });
        return;
      case 'gap_up':
      case 'gap_down':
        validateV2NumOrRef(node.min_pct, `${path}.min_pct`, { min: 0 });
        return;
      case 'inside_bar':
      case 'outside_bar':
        return;
      case 'time_between':
        if (typeof node.start !== 'string' || !HHMM_RE.test(node.start)) {
          throw new SpecError(`${path}.start: must be "HH:MM" (00:00-23:59)`);
        }
        if (typeof node.end !== 'string' || !HHMM_RE.test(node.end)) {
          throw new SpecError(`${path}.end: must be "HH:MM" (00:00-23:59)`);
        }
        if (node.timezone !== undefined && !V2_TIMEZONES.has(node.timezone)) {
          throw new SpecError(`${path}.timezone: must be "America/New_York" or "UTC"`);
        }
        return;
    }
  }

  if (!V2_COMPARE_OPS.has(op)) {
    throw new SpecError(`${path}: unsupported operator ${JSON.stringify(op)} (expected one of ${[...V2_COMPARE_OPS, ...V2_PRIMITIVE_OPS].join(', ')})`);
  }
  if (node.left === undefined) throw new SpecError(`${path}: missing "left" operand`);
  validateV2Operand(node.left, `${path}.left`);
  validateV2Offset(node.left_offset, `${path}.left_offset`);
  validateV2Offset(node.right_offset, `${path}.right_offset`);

  if (op === 'between' || op === 'not_between') {
    if (Array.isArray(node.right)) {
      if (node.right.length !== 2) throw new SpecError(`${path}.right: "${op}" requires [min, max]`);
      validateV2Operand(node.right[0], `${path}.right[0]`);
      validateV2Operand(node.right[1], `${path}.right[1]`);
    } else if (node.min !== undefined && node.max !== undefined) {
      validateV2Operand(node.min, `${path}.min`);
      validateV2Operand(node.max, `${path}.max`);
    } else {
      throw new SpecError(`${path}: "${op}" requires "right": [min, max] or both "min" and "max"`);
    }
  } else {
    if (node.right === undefined) throw new SpecError(`${path}: missing "right" operand`);
    validateV2Operand(node.right, `${path}.right`);
  }
}

/**
 * Validates a Schema V2 strategy object against the shared `strategy.schema.json` contract.
 * Returns normalized execution/risk/indicator/rule structures or throws `SpecError`.
 */
export function validateStrategyV2Spec(raw) {
  if (!isPlainObj(raw)) throw new SpecError('Strategy V2 document must be a JSON object or YAML mapping');
  if (String(raw.schema_version ?? '') !== '2.0') {
    throw new SpecError(`Expected schema_version "2.0", got ${JSON.stringify(raw.schema_version)}`);
  }
  for (const k of Object.keys(raw)) {
    if (!V2_TOP_KEYS.has(k)) throw new SpecError(`Unknown top-level key "${k}" in Schema V2 strategy`);
  }
  if (typeof raw.name !== 'string' || !raw.name.trim()) {
    throw new SpecError('Schema V2 strategy requires a non-empty "name"');
  }

  // Normalize indicators list
  const indicators = [];
  if (Array.isArray(raw.indicators)) {
    raw.indicators.forEach((item, idx) => {
      if (!isPlainObj(item)) throw new SpecError(`indicators[${idx}] must be an object`);
      indicators.push({ ...item, _path: `indicators[${idx}]` });
    });
  } else if (isPlainObj(raw.indicators)) {
    for (const [alias, item] of Object.entries(raw.indicators)) {
      if (!isPlainObj(item)) throw new SpecError(`indicators.${alias} must be an object`);
      indicators.push({ alias, ...item, _path: `indicators.${alias}` });
    }
  } else if (raw.indicators !== undefined) {
    throw new SpecError('"indicators" must be an array or object');
  }

  for (const ind of indicators) {
    const p = ind._path;
    if (typeof ind.kind !== 'string' || !V2_INDICATOR_KINDS.has(ind.kind)) {
      throw new SpecError(`${p}.kind: must be one of ${[...V2_INDICATOR_KINDS].join(', ')} (lowercase), got ${JSON.stringify(ind.kind)}`);
    }
    if (ind.source !== undefined && (typeof ind.source !== 'string' || !V2_SOURCES.has(ind.source))) {
      throw new SpecError(`${p}.source: must be one of ${[...V2_SOURCES].join(', ')}, got ${JSON.stringify(ind.source)}`);
    }
    if (ind.ddof !== undefined && ind.ddof !== 0 && ind.ddof !== 1) {
      throw new SpecError(`${p}.ddof: must be 0 or 1`);
    }
    if (ind.anchor !== undefined && (typeof ind.anchor !== 'string' || !V2_VWAP_ANCHORS.has(ind.anchor))) {
      throw new SpecError(`${p}.anchor: must be one of ${[...V2_VWAP_ANCHORS].join(', ')}`);
    }
  }

  // Execution & risk
  const execRaw = isPlainObj(raw.execution) ? raw.execution : {};
  if (raw.execution !== undefined && !isPlainObj(raw.execution)) {
    throw new SpecError('"execution" must be an object');
  }
  const riskRaw = isPlainObj(raw.risk) ? raw.risk : {};
  if (raw.risk !== undefined && !isPlainObj(raw.risk)) {
    throw new SpecError('"risk" must be an object');
  }

  const freq = execRaw.freq ?? raw.freq ?? null;
  if (freq !== null && (typeof freq !== 'string' || !V2_FREQS.has(freq))) {
    throw new SpecError(`execution.freq: must be one of ${[...V2_FREQS].join(', ')}, got ${JSON.stringify(freq)}`);
  }
  const session = execRaw.session ?? raw.session ?? 'extended';
  if (typeof session !== 'string' || !V2_SESSIONS.has(session)) {
    throw new SpecError(`execution.session: must be one of ${[...V2_SESSIONS].join(', ')}, got ${JSON.stringify(session)}`);
  }
  const fill_timing = execRaw.fill_timing ?? raw.fill_timing ?? 'next_open';
  if (typeof fill_timing !== 'string' || !V2_FILL_TIMINGS.has(fill_timing)) {
    throw new SpecError(`execution.fill_timing: must be "next_open" or "same_close", got ${JSON.stringify(fill_timing)}`);
  }

  const optBoundNum = (v, lo, hi, path) => {
    if (v === undefined || v === null) return null;
    if (typeof v !== 'number' || !Number.isFinite(v) || v < lo || v > hi) {
      throw new SpecError(`${path}: must be a number between ${lo} and ${hi}, got ${JSON.stringify(v)}`);
    }
    return v;
  };
  const fees_pct = optBoundNum(execRaw.fees_pct ?? raw.fees_pct, 0, 10, 'execution.fees_pct') ?? 0;
  const slippage_pct = optBoundNum(execRaw.slippage_pct ?? raw.slippage_pct, 0, 10, 'execution.slippage_pct') ?? 0;
  const sl_stop = optBoundNum(riskRaw.sl_stop ?? execRaw.sl_stop ?? raw.sl_stop, 0, 1, 'risk.sl_stop');
  const tp_stop = optBoundNum(riskRaw.tp_stop ?? execRaw.tp_stop ?? raw.tp_stop, 0, 10, 'risk.tp_stop');
  const ts_stop = optBoundNum(riskRaw.ts_stop ?? execRaw.ts_stop ?? raw.ts_stop, 0, 1, 'risk.ts_stop');
  const max_bars = riskRaw.max_bars ?? null;
  if (max_bars !== null && (!Number.isInteger(max_bars) || max_bars < 1)) {
    throw new SpecError(`risk.max_bars: must be an integer >= 1`);
  }
  const intrabar_order = riskRaw.intrabar_order ?? execRaw.intrabar_order ?? 'stop_first';
  if (intrabar_order !== 'stop_first' && intrabar_order !== 'target_first') {
    throw new SpecError(`intrabar_order must be "stop_first" or "target_first"`);
  }

  // Rules validation
  const rulesObj = isPlainObj(raw.rules) ? raw.rules : {};
  if (raw.rules !== undefined && !isPlainObj(raw.rules)) throw new SpecError('"rules" must be an object');
  for (const key of ['long_entry', 'long_exit', 'short_entry', 'short_exit']) {
    if (rulesObj[key] !== undefined) validateV2RuleNode(rulesObj[key], `rules.${key}`);
  }

  const entries = raw.entries ?? rulesObj.entries ?? [];
  if (!Array.isArray(entries)) throw new SpecError('"entries" must be an array');
  entries.forEach((e, idx) => {
    if (!isPlainObj(e)) throw new SpecError(`entries[${idx}] must be an object`);
    if (e.side !== 'long' && e.side !== 'short') {
      throw new SpecError(`entries[${idx}].side must be "long" or "short"`);
    }
    if (e.when === undefined) throw new SpecError(`entries[${idx}].when is required`);
    validateV2RuleNode(e.when, `entries[${idx}].when`);
  });

  const closes = raw.closes ?? rulesObj.closes ?? [];
  if (!Array.isArray(closes)) throw new SpecError('"closes" must be an array');
  closes.forEach((c, idx) => {
    if (!isPlainObj(c)) throw new SpecError(`closes[${idx}] must be an object`);
    if (c.when === undefined) throw new SpecError(`closes[${idx}].when is required`);
    validateV2RuleNode(c.when, `closes[${idx}].when`);
  });

  if (raw.backtest_meta !== undefined && !isPlainObj(raw.backtest_meta)) {
    throw new SpecError('"backtest_meta" must be an object');
  }

  return {
    schema_version: '2.0',
    id: raw.id || null,
    name: raw.name.trim(),
    shortName: raw.shortName,
    description: raw.description || '',
    overlay: raw.overlay ?? true,
    precision: raw.precision,
    inputs: raw.inputs,
    indicators,
    execution: {
      freq,
      session,
      fill_timing,
      capital: execRaw.capital ?? 10000,
      size: execRaw.size ?? { percent: 100 },
      pyramiding: execRaw.pyramiding ?? 1,
      fees_pct,
      slippage_pct,
      intrabar_order,
    },
    risk: { sl_stop, tp_stop, ts_stop, max_bars, intrabar_order },
    rules: {
      long_entry: rulesObj.long_entry,
      long_exit: rulesObj.long_exit,
      short_entry: rulesObj.short_entry,
      short_exit: rulesObj.short_exit,
      entries,
      closes,
    },
    plots: raw.plots,
    hlines: raw.hlines,
    fills: raw.fills,
    markers: raw.markers,
    backtest_meta: raw.backtest_meta || null,
  };
}

/**
 * Computes a Schema V2 `pandas-ta` indicator and registers deterministic output aliases
 * (`EMA_9`, `SMA_20`, `RSI_14`, `ATR_14`, `VWAP_D`, `MACD_12_26_9` / `MACDh_...` / `MACDs_...`,
 * `BBL_20_2.0` / `BBM_...` / `BBU_...`) plus any explicit `alias` in `env.scope`.
 */
function registerV2Indicator(ind, api, env, session) {
  const kind = ind.kind;
  const srcName = ind.source ?? 'close';
  const src = env.toArr(env.resolveValue(srcName));

  switch (kind) {
    case 'ema': {
      const length = env.resolveNum(ind.length, 10);
      const series = api.ta.ema(src, length);
      env.scope.set(`EMA_${length}`, series);
      if (ind.alias) env.scope.set(ind.alias, series);
      return series;
    }
    case 'sma': {
      const length = env.resolveNum(ind.length, 10);
      const series = api.ta.sma(src, length);
      env.scope.set(`SMA_${length}`, series);
      if (ind.alias) env.scope.set(ind.alias, series);
      return series;
    }
    case 'rsi': {
      const length = env.resolveNum(ind.length, 14);
      const series = api.ta.rsi(src, length);
      env.scope.set(`RSI_${length}`, series);
      if (ind.alias) env.scope.set(ind.alias, series);
      return series;
    }
    case 'atr': {
      const length = env.resolveNum(ind.length, 14);
      const series = api.ta.atr(length);
      env.scope.set(`ATR_${length}`, series);
      if (ind.alias) env.scope.set(ind.alias, series);
      return series;
    }
    case 'vwap': {
      const anchor = ind.anchor || 'D';
      const series = api.ta.vwap({ anchor, tzOffset: api._tzOffset || 0, session });
      env.scope.set('VWAP_D', series);
      env.scope.set(`VWAP_${anchor}`, series);
      if (ind.alias) env.scope.set(ind.alias, series);
      return series;
    }
    case 'macd': {
      const fast = env.resolveNum(ind.fast, 12);
      const slow = env.resolveNum(ind.slow, 26);
      const signal = env.resolveNum(ind.signal, 9);
      const res = api.ta.macd(src, fast, slow, signal);
      env.scope.set(`MACD_${fast}_${slow}_${signal}`, res.macd);
      env.scope.set(`MACDh_${fast}_${slow}_${signal}`, res.hist);
      env.scope.set(`MACDs_${fast}_${slow}_${signal}`, res.signal);
      if (ind.alias) {
        if (ind.output && Object.hasOwn(res, ind.output)) {
          env.scope.set(ind.alias, res[ind.output]);
        } else {
          env.scope.set(ind.alias, res);
          env.scope.set(`${ind.alias}_macd`, res.macd);
          env.scope.set(`${ind.alias}_hist`, res.hist);
          env.scope.set(`${ind.alias}_signal`, res.signal);
        }
      }
      return res;
    }
    case 'bbands': {
      const length = env.resolveNum(ind.length, 20);
      const std = env.resolveNum(ind.std, 2.0);
      const ddof = ind.ddof ?? 0;
      const res = api.ta.bb(src, length, std, ddof);
      const sFmt = fmtPandasFloat(std);
      env.scope.set(`BBL_${length}_${sFmt}`, res.lower);
      env.scope.set(`BBM_${length}_${sFmt}`, res.basis);
      env.scope.set(`BBU_${length}_${sFmt}`, res.upper);
      if (Number.isInteger(std)) {
        env.scope.set(`BBL_${length}_${std}`, res.lower);
        env.scope.set(`BBM_${length}_${std}`, res.basis);
        env.scope.set(`BBU_${length}_${std}`, res.upper);
      }
      if (ind.alias) {
        const mapped = { lower: res.lower, mid: res.basis, basis: res.basis, upper: res.upper };
        if (ind.output && Object.hasOwn(mapped, ind.output)) {
          env.scope.set(ind.alias, mapped[ind.output]);
        } else {
          env.scope.set(ind.alias, mapped);
        }
      }
      return res;
    }
    case 'adx': {
      const length = env.resolveNum(ind.length, 14);
      const res = api.ta.dmi(length, length);
      env.scope.set(`ADX_${length}`, res.adx);
      env.scope.set(`DMP_${length}`, res.plus);
      env.scope.set(`DMN_${length}`, res.minus);
      if (ind.alias) {
        const mapped = { adx: res.adx, dmp: res.plus, dmn: res.minus, plus: res.plus, minus: res.minus };
        if (ind.output && Object.hasOwn(mapped, ind.output)) env.scope.set(ind.alias, mapped[ind.output]);
        else env.scope.set(ind.alias, mapped);
      }
      return res;
    }
    case 'stoch': {
      const kLen = env.resolveNum(ind.k ?? ind.length, 14);
      const dLen = env.resolveNum(ind.d, 3);
      const smoothK = env.resolveNum(ind.smooth_k, 3);
      const rawK = api.ta.stoch(api.close, api.high, api.low, kLen);
      const k = smoothK > 1 ? api.ta.sma(rawK, smoothK) : rawK;
      const d = api.ta.sma(k, dLen);
      env.scope.set(`STOCHk_${kLen}_${dLen}_${smoothK}`, k);
      env.scope.set(`STOCHd_${kLen}_${dLen}_${smoothK}`, d);
      if (ind.alias) {
        const mapped = { k, d };
        if (ind.output && Object.hasOwn(mapped, ind.output)) env.scope.set(ind.alias, mapped[ind.output]);
        else env.scope.set(ind.alias, mapped);
      }
      return { k, d };
    }
    case 'supertrend': {
      const length = env.resolveNum(ind.length, 10);
      const mult = env.resolveNum(ind.multiplier ?? ind.std, 3.0);
      const res = api.ta.supertrend(mult, length);
      const mFmt = fmtPandasFloat(mult);
      env.scope.set(`SUPERT_${length}_${mFmt}`, res.value);
      env.scope.set(`SUPERTd_${length}_${mFmt}`, res.direction);
      if (Number.isInteger(mult)) {
        env.scope.set(`SUPERT_${length}_${mult}`, res.value);
        env.scope.set(`SUPERTd_${length}_${mult}`, res.direction);
      }
      if (ind.alias) {
        const mapped = { value: res.value, direction: res.direction };
        if (ind.output && Object.hasOwn(mapped, ind.output)) env.scope.set(ind.alias, mapped[ind.output]);
        else env.scope.set(ind.alias, mapped);
      }
      return res;
    }
    case 'donchian': {
      const lowerLen = env.resolveNum(ind.lower_length ?? ind.length, 20);
      const upperLen = env.resolveNum(ind.upper_length ?? ind.length, 20);
      const lower = api.ta.lowest(api.low, lowerLen);
      const upper = api.ta.highest(api.high, upperLen);
      const mid = upper.map((u, i) => (Number.isFinite(u) && Number.isFinite(lower[i]) ? (u + lower[i]) / 2 : NaN));
      env.scope.set(`DCL_${lowerLen}_${upperLen}`, lower);
      env.scope.set(`DCM_${lowerLen}_${upperLen}`, mid);
      env.scope.set(`DCU_${lowerLen}_${upperLen}`, upper);
      if (ind.alias) {
        const mapped = { lower, mid, upper };
        if (ind.output && Object.hasOwn(mapped, ind.output)) env.scope.set(ind.alias, mapped[ind.output]);
        else env.scope.set(ind.alias, mapped);
      }
      return { lower, mid, upper };
    }
    case 'obv': {
      const series = api.ta.obv();
      env.scope.set('OBV', series);
      if (ind.alias) env.scope.set(ind.alias, series);
      return series;
    }
    case 'cci': {
      const length = env.resolveNum(ind.length, 14);
      const series = api.ta.cci(src, length);
      env.scope.set(`CCI_${length}`, series);
      if (ind.alias) env.scope.set(ind.alias, series);
      return series;
    }
    case 'mfi': {
      const length = env.resolveNum(ind.length, 14);
      const series = api.ta.mfi(length);
      env.scope.set(`MFI_${length}`, series);
      if (ind.alias) env.scope.set(ind.alias, series);
      return series;
    }
    case 'roc': {
      const length = env.resolveNum(ind.length, 10);
      const series = api.ta.roc(src, length);
      env.scope.set(`ROC_${length}`, series);
      if (ind.alias) env.scope.set(ind.alias, series);
      return series;
    }
    default:
      throw new SpecError(`Unsupported Schema V2 indicator kind "${kind}"`);
  }
}

function bindInputsToEnv(inputsDef, api, env) {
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
}

function renderVisualsFromSpec(spec, api, env) {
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
}

function executeSchemaV2Spec(rawSpec, api) {
  const v2 = validateStrategyV2Spec(rawSpec);
  const exec = v2.execution;
  const risk = v2.risk;

  api.strategy(v2.name, {
    shortName: v2.shortName,
    overlay: v2.overlay,
    precision: v2.precision,
    capital: exec.capital,
    size: exec.size,
    commission: exec.fees_pct,
    slippage: exec.slippage_pct,
    pyramiding: exec.pyramiding,
    fillOn: exec.fill_timing === 'same_close' ? 'close' : 'open',
    intrabarOrder: risk.intrabar_order,
    session: exec.session,
    freq: exec.freq,
    tzOffset: api._tzOffset || 0,
  });

  api._setSchemaVersion?.('2.0');
  if (v2.backtest_meta) api._setBacktestMeta?.(v2.backtest_meta);

  const env = makeEnv(api);
  bindInputsToEnv(v2.inputs, api, env);

  for (const ind of v2.indicators) {
    registerV2Indicator(ind, api, env, exec.session);
  }

  renderVisualsFromSpec(v2, api, env);

  // VectorBT-style directional rule slots
  if (v2.rules.long_entry !== undefined) {
    api.strategy.entry('Long', 'long', env.evalCondition(v2.rules.long_entry));
  }
  if (v2.rules.short_entry !== undefined) {
    api.strategy.entry('Short', 'short', env.evalCondition(v2.rules.short_entry));
  }
  if (v2.rules.long_exit !== undefined) {
    api.strategy.close('Long', env.evalCondition(v2.rules.long_exit));
  }
  if (v2.rules.short_exit !== undefined) {
    api.strategy.close('Short', env.evalCondition(v2.rules.short_exit));
  }

  // Explicit entry / close rule arrays
  v2.rules.entries.forEach((e, idx) => {
    const id = e.id || (e.side === 'short' ? `Short ${idx + 1}` : `Long ${idx + 1}`);
    const qty = e.qty != null ? env.resolveNum(e.qty) : undefined;
    api.strategy.entry(id, e.side, env.evalCondition(e.when), { qty, comment: e.comment });
  });
  v2.rules.closes.forEach((c) => {
    api.strategy.close(c.id ?? null, env.evalCondition(c.when));
  });

  // VectorBT decimal fractions (0.02 = 2%) -> backtest.js percentage points (2)
  const stopLoss = risk.sl_stop != null && risk.sl_stop > 0 ? risk.sl_stop * 100 : 0;
  const takeProfit = risk.tp_stop != null && risk.tp_stop > 0 ? risk.tp_stop * 100 : 0;
  const trailing = risk.ts_stop != null && risk.ts_stop > 0 ? risk.ts_stop * 100 : 0;
  if (stopLoss || takeProfit || trailing) {
    api.strategy.exit({ from: null, stopLoss, takeProfit, trailing });
  }

  if (risk.max_bars && risk.max_bars > 0) {
    api.strategy.onBar((i, s) => {
      if (s.position.side && s.position.barsInTrade >= risk.max_bars) {
        s.close(null, { comment: `Max ${risk.max_bars} bars` });
      }
    });
  }
}

/**
 * Migrates a V1 declarative strategy object into a Schema V2 ("2.0") object.
 * Already-V2 objects are returned normalized as-is; preserves `backtest_meta`.
 */
export function migrateV1ToV2(raw) {
  if (!isPlainObj(raw)) throw new SpecError('Cannot migrate non-object strategy spec to Schema V2');
  if (isSchemaV2Spec(raw)) return raw;

  const stratCfg = isPlainObj(raw.strategy) ? raw.strategy : {};
  const indicators = [];
  const rawInds = raw.indicators ?? raw.series ?? {};
  const kindMap = { bb: 'bbands', bbands: 'bbands', ema: 'ema', sma: 'sma', rsi: 'rsi', macd: 'macd', atr: 'atr', vwap: 'vwap' };
  const convertInd = (alias, def) => {
    if (!isPlainObj(def)) return;
    const rawKind = String(def.kind || def.fn || def.type || def.indicator || '').toLowerCase();
    const kind = kindMap[rawKind];
    if (!kind) return;
    const item = { kind };
    if (alias) item.alias = alias;
    if (def.source && V2_SOURCES.has(String(def.source).toLowerCase())) item.source = String(def.source).toLowerCase();
    if (def.length ?? def.period) item.length = def.length ?? def.period;
    if (def.fast != null) item.fast = def.fast;
    if (def.slow != null) item.slow = def.slow;
    if (def.signal != null) item.signal = def.signal;
    if (def.std ?? def.mult ?? def.stddev) item.std = def.std ?? def.mult ?? def.stddev;
    if (def.ddof != null) item.ddof = def.ddof;
    if (def.anchor) item.anchor = def.anchor;
    if (def.output) item.output = def.output;
    indicators.push(item);
  };
  if (Array.isArray(rawInds)) rawInds.forEach((d) => convertInd(d?.id || d?.alias, d));
  else if (isPlainObj(rawInds)) Object.entries(rawInds).forEach(([k, d]) => convertInd(k, d));

  const migrateCond = (c) => {
    if (typeof c === 'boolean') return c;
    if (!isPlainObj(c)) return c;
    if (Array.isArray(c.all) || Array.isArray(c.and)) return { and: (c.all || c.and).map(migrateCond) };
    if (Array.isArray(c.any) || Array.isArray(c.or)) return { or: (c.any || c.or).map(migrateCond) };
    if (c.not !== undefined) return { not: migrateCond(c.not) };
    if (Array.isArray(c.crossover) && c.crossover.length === 2) return { op: 'cross_above', left: c.crossover[0], right: c.crossover[1] };
    if (Array.isArray(c.crossunder) && c.crossunder.length === 2) return { op: 'cross_below', left: c.crossunder[0], right: c.crossunder[1] };
    const shortMap = { above: '>', below: '<', atLeast: '>=', atMost: '<=' };
    for (const [k, op] of Object.entries(shortMap)) {
      if (Array.isArray(c[k]) && c[k].length === 2) return { op, left: c[k][0], right: c[k][1] };
    }
    if (c.op) {
      const m = { crossover: 'cross_above', crossunder: 'cross_below', gt: '>', gte: '>=', lt: '<', lte: '<=', eq: '==' };
      const op = m[String(c.op).toLowerCase()] || c.op;
      const out = { op, left: c.left ?? c.a };
      if (c.right !== undefined || c.b !== undefined) out.right = c.right ?? c.b;
      if (c.min !== undefined) out.min = c.min;
      if (c.max !== undefined) out.max = c.max;
      if (c.offset != null) out.offset = c.offset;
      return out;
    }
    return c;
  };

  const rawExits = raw.exits ?? raw.exit ?? raw.rules?.exits ?? [];
  const firstExit = Array.isArray(rawExits) ? (rawExits[0] || {}) : (isPlainObj(rawExits) ? rawExits : {});
  const pctToFrac = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Number((v / 100).toPrecision(8)) : null);

  const fillOn = stratCfg.fillOn ?? raw.fillOn ?? 'open';
  const v2 = {
    schema_version: '2.0',
    name: String(raw.name || raw.title || stratCfg.name || 'Migrated Strategy'),
    overlay: raw.overlay ?? stratCfg.overlay ?? true,
    indicators,
    execution: {
      session: raw.session || 'extended',
      fill_timing: fillOn === 'close' ? 'same_close' : 'next_open',
      capital: stratCfg.capital ?? raw.capital ?? 10000,
      size: stratCfg.size ?? raw.size ?? { percent: 100 },
      pyramiding: stratCfg.pyramiding ?? raw.pyramiding ?? 1,
      fees_pct: stratCfg.commission ?? raw.commission ?? 0,
      slippage_pct: stratCfg.slippage ?? raw.slippage ?? 0,
    },
    risk: {
      sl_stop: pctToFrac(firstExit.stopLoss ?? firstExit.stopLossPct ?? firstExit.sl),
      tp_stop: pctToFrac(firstExit.takeProfit ?? firstExit.takeProfitPct ?? firstExit.tp),
      ts_stop: pctToFrac(firstExit.trailing ?? firstExit.trailingPct ?? firstExit.trail),
    },
    entries: (raw.entries ?? raw.rules?.entries ?? []).map((e, i) => ({
      id: e.id || e.name || (String(e.side || '').toLowerCase() === 'short' ? `Short ${i + 1}` : `Long ${i + 1}`),
      side: String(e.side ?? e.direction ?? 'long').toLowerCase() === 'short' ? 'short' : 'long',
      when: migrateCond(e.when ?? e.condition ?? true),
    })),
    closes: (raw.closes ?? raw.rules?.closes ?? []).map((c) => ({
      id: c.id ?? c.name ?? c.from ?? null,
      when: migrateCond(c.when ?? c.condition ?? true),
    })),
  };
  if (raw.inputs || raw.params) v2.inputs = raw.inputs ?? raw.params;
  if (Array.isArray(raw.plots)) v2.plots = raw.plots;
  if (Array.isArray(raw.hlines)) v2.hlines = raw.hlines;
  if (isPlainObj(raw.backtest_meta)) v2.backtest_meta = raw.backtest_meta;
  return v2;
}

// ---------------------------------------------------------------------------
// Execute Parsed YAML/JSON Strategy Spec against Wickline's Script Worker API
// ---------------------------------------------------------------------------

export function executeStrategySpec(spec, api) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    throw new SpecError('Strategy document must be a YAML mapping or JSON object');
  }
  if (isSchemaV2Spec(spec)) {
    executeSchemaV2Spec(spec, api);
    return;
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
    api._setSchemaVersion?.('1.0');
    if (isPlainObj(spec.backtest_meta)) api._setBacktestMeta?.(spec.backtest_meta);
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
