// Builds strategies from a JSON or YAML description instead of code. The description is turned into
// the same JavaScript the script editor runs, so the sandbox, limits and backtester are unchanged.
// Only a documented subset is accepted; every name is validated, so nothing the user types is run as code.

const IDENT = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;
const COLOR = /^#[0-9a-fA-F]{3,8}$/;
const SERIES = new Set(['open', 'high', 'low', 'close', 'volume', 'hl2', 'hlc3', 'ohlc4']);
const SRC_LEN = new Set(['sma', 'ema', 'wma', 'rma', 'hma', 'dema', 'tema', 'linreg', 'stdev', 'sum', 'highest', 'lowest',
  'change', 'mom', 'roc', 'rsi', 'zscore', 'percentrank']);
const BAR_LEN = new Set(['atr', 'mfi', 'wpr']);
const BAR_NONE = new Set(['tr', 'obv', 'vwap']);
const TOP_KEYS = new Set(['name', 'strategy', 'capital', 'commission', 'size', 'overlay', 'inputs', 'indicators', 'plots',
  'hlines', 'entries', 'closes', 'exits']);
const IND_KEYS = new Set(['type', 'source', 'length', 'bars', 'fast', 'slow', 'signal', 'factor', 'output']);
const CMP = new Map([['above', '>'], ['below', '<'], ['atLeast', '>='], ['atMost', '<=']]);
const MAX_CONDITIONS = 200;
const MAX_DEPTH = 8;

class SpecError extends Error {}
const fail = (msg) => { throw new SpecError(`Strategy spec: ${msg}`); };
const isMap = (v) => v && typeof v === 'object' && !Array.isArray(v);

/** True when the text is a JSON/YAML strategy description rather than JavaScript. */
export function looksLikeSpec(code) {
  const s = String(code ?? '').replace(/^\uFEFF/, '').trimStart();
  if (s[0] === '{') return true;
  return /^(?:(?:#[^\n]*|---\s*)\n\s*)*(?:name|strategy|inputs|indicators|entries)\s*:/.test(s);
}

// --- a small YAML subset: mappings, lists, scalars, quoted strings, inline { } and [ ] ----------------

function stripComment(line) {
  let q = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) { if (c === q) q = null; } else if (c === '"' || c === "'") q = c;
    else if (c === '#' && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i);
  }
  return line;
}

function scalar(raw, depth = 0) {
  const s = raw.trim();
  if (s === '' || s === '~' || s === 'null') return null;
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (/^-?\d+(\.\d+)?([eE][-+]?\d+)?$/.test(s) || /^-?\.\d+$/.test(s)) return Number(s);
  if (s[0] === '"') { try { return JSON.parse(s); } catch { fail(`bad quoted text ${s.slice(0, 30)}`); } }
  if (s[0] === "'" && s.length > 1 && s.endsWith("'")) return s.slice(1, -1).replace(/''/g, "'");
  if (s[0] === '{' || s[0] === '[') return parseFlow(s, depth + 1);
  return s;
}

function parseFlow(s, depth = 0) {
  if (depth > 20) fail('inline { } / [ ] nested too deeply');
  let i = 0;
  const ws = () => { while (i < s.length && /\s/.test(s[i])) i++; };
  const token = (stops) => {
    ws();
    if (s[i] === '"' || s[i] === "'") {
      const q = s[i];
      let j = i + 1;
      while (j < s.length && s[j] !== q) { if (s[j] === '\\' && q === '"') j++; j++; }
      const raw = s.slice(i, j + 1);
      i = j + 1;
      return raw;
    }
    let j = i;
    let nest = 0;
    while (j < s.length && (nest > 0 || !stops.includes(s[j]))) {
      if (s[j] === '{' || s[j] === '[') nest++;
      if (s[j] === '}' || s[j] === ']') nest--;
      j++;
    }
    const raw = s.slice(i, j).trim();
    i = j;
    return raw;
  };
  const value = () => {
    ws();
    if (s[i] === '{') {
      i++;
      const o = Object.create(null);
      ws();
      if (s[i] === '}') { i++; return o; }
      for (;;) {
        const k = String(scalar(token(':'), depth));
        ws();
        if (s[i] !== ':') fail('expected ":" inside { }');
        i++;
        o[k] = value();
        ws();
        if (s[i] === ',') { i++; continue; }
        if (s[i] === '}') { i++; return o; }
        fail('missing } in an inline mapping');
      }
    }
    if (s[i] === '[') {
      i++;
      const a = [];
      ws();
      if (s[i] === ']') { i++; return a; }
      for (;;) {
        a.push(value());
        ws();
        if (s[i] === ',') { i++; continue; }
        if (s[i] === ']') { i++; return a; }
        fail('missing ] in an inline list');
      }
    }
    return scalar(token(',}]'), depth);
  };
  const v = value();
  ws();
  if (i < s.length) fail('unexpected text after an inline value');
  return v;
}

const KEY_LINE = /^([^:#'"[\]{}\s-][^:]*?|-?[A-Za-z0-9_][^:]*?):(?:\s+(.*))?$/;
const isItem = (text) => text === '-' || text.startsWith('- ');

function parseYaml(text) {
  const lines = [];
  text.split(/\r?\n/).forEach((raw, idx) => {
    if (/^\s*\t/.test(raw)) fail(`line ${idx + 1}: use spaces, not tabs, to indent`);
    const s = stripComment(raw);
    if (!s.trim() || s.trim() === '---') return;
    lines.push({ indent: s.match(/^ */)[0].length, text: s.trim(), line: idx + 1 });
  });
  if (!lines.length) fail('the description is empty');
  let pos = 0;

  const block = (indent) => (isItem(lines[pos].text) ? list(indent) : map(indent));

  const list = (indent) => {
    const out = [];
    while (pos < lines.length && lines[pos].indent === indent && isItem(lines[pos].text)) {
      const l = lines[pos];
      const rest = l.text.slice(1).trim();
      if (!rest) {
        pos++;
        out.push(pos < lines.length && lines[pos].indent > indent ? block(lines[pos].indent) : null);
      } else if (KEY_LINE.test(rest) && !/^[{["']/.test(rest)) {
        const childIndent = indent + (l.text.length - rest.length);
        lines[pos] = { indent: childIndent, text: rest, line: l.line };
        out.push(map(childIndent));
      } else {
        pos++;
        out.push(scalar(rest));
      }
    }
    return out;
  };

  const map = (indent) => {
    const o = Object.create(null);
    while (pos < lines.length && lines[pos].indent === indent && !isItem(lines[pos].text)) {
      const l = lines[pos];
      const m = KEY_LINE.exec(l.text);
      if (!m) fail(`line ${l.line}: expected "key: value"`);
      const key = m[1].trim();
      if (key in o) fail(`line ${l.line}: "${key}" is listed twice`);
      const rest = (m[2] || '').trim();
      pos++;
      if (rest) {
        try { o[key] = scalar(rest); } catch (e) { fail(`line ${l.line}: ${String(e.message).replace(/^Strategy spec: /, '')}`); }
      } else if (pos < lines.length && lines[pos].indent > indent) {
        o[key] = block(lines[pos].indent);
      } else if (pos < lines.length && lines[pos].indent === indent && isItem(lines[pos].text)) {
        o[key] = list(indent);
      } else {
        o[key] = null;
      }
    }
    if (pos < lines.length && lines[pos].indent > indent) fail(`line ${lines[pos].line}: unexpected indentation`);
    return o;
  };

  const v = block(lines[0].indent);
  if (pos < lines.length) fail(`line ${lines[pos].line}: unexpected text`);
  return v;
}

function parseSpec(text) {
  const s = text.replace(/^\uFEFF/, '');
  if (s.trimStart()[0] === '{') {
    try { return JSON.parse(s); } catch (e) { fail(`invalid JSON: ${e.message}`); }
  }
  return parseYaml(s);
}

// --- description → script ---------------------------------------------------------------------------

/** Turns a JSON/YAML strategy description into the script the editor runs. Throws an Error with a plain message. */
export function compileSpec(text) {
  const spec = parseSpec(String(text));
  if (!isMap(spec)) fail('the top level must be a mapping (key: value pairs)');
  for (const k of Object.keys(spec)) if (!TOP_KEYS.has(k)) fail(`unknown key "${k}"`);

  const name = spec.name ?? (typeof spec.strategy === 'string' ? spec.strategy : null);
  if (typeof name !== 'string' || !name.trim()) fail('"name" is required');

  const q = (s) => JSON.stringify(String(s).slice(0, 80));
  const num = (v, what) => {
    if (typeof v !== 'number' || !Number.isFinite(v)) fail(`${what} must be a number`);
    return v;
  };
  const ident = (v, what) => {
    if (!IDENT.test(v)) fail(`${what} "${String(v).slice(0, 30)}" must start with a letter and use only letters, digits and _`);
    return v;
  };
  const list = (v, what) => {
    if (v == null) return [];
    if (!Array.isArray(v)) fail(`${what} must be a list`);
    return v;
  };
  const mapOf = (v, what) => {
    if (v == null) return {};
    if (!isMap(v)) fail(`${what} must be a mapping`);
    return v;
  };

  const opts = {};
  if (spec.capital != null) opts.capital = num(spec.capital, 'capital');
  if (spec.commission != null) opts.commission = num(spec.commission, 'commission');
  if (spec.overlay != null) {
    if (typeof spec.overlay !== 'boolean') fail('overlay must be true or false');
    opts.overlay = spec.overlay;
  }
  if (spec.size != null) {
    const sz = mapOf(spec.size, 'size');
    for (const k of Object.keys(sz)) if (k !== 'percent') fail(`size: unknown key "${k}" (use percent)`);
    if (sz.percent != null) opts.size = { percent: num(sz.percent, 'size.percent') };
  }

  const head = [`// Generated from a JSON/YAML strategy description.`, `strategy(${q(name)}, ${JSON.stringify(opts)});`];
  const out = [];
  const refs = new Map(); // name → { js, series }
  const define = (key, js, series) => {
    if (SERIES.has(key) || refs.has(key)) fail(`the name "${key}" is already used`);
    refs.set(key, { js, series });
  };

  const operand = (x) => {
    if (typeof x === 'number') return { js: String(num(x, 'a number')), series: false };
    if (typeof x === 'string') {
      if (SERIES.has(x)) return { js: x, series: true };
      if (refs.has(x)) return refs.get(x);
    }
    return fail(`unknown reference "${String(x).slice(0, 30)}" (define it under inputs or indicators first)`);
  };
  const param = (x, what) => {
    if (x == null) fail(`${what} is required`);
    const o = operand(x);
    if (o.series) fail(`${what} must be a number or an input, not a series`);
    return o.js;
  };
  const seriesRef = (x, what) => {
    const o = operand(x);
    if (!o.series) fail(`${what} must be a price series or an indicator`);
    return o.js;
  };

  // inputs
  for (const [key, def] of Object.entries(mapOf(spec.inputs, 'inputs'))) {
    ident(key, 'input name');
    const d = isMap(def) ? def : { default: def };
    const o = {};
    for (const k of ['min', 'max', 'step']) if (d[k] != null) o[k] = num(d[k], `inputs.${key}.${k}`);
    const title = d.title != null ? String(d.title) : key;
    const extra = Object.keys(o).length ? `, ${JSON.stringify(o)}` : '';
    out.push(`const i_${key} = input(${q(title)}, ${num(d.default, `inputs.${key}.default`)}${extra});`);
    define(key, `i_${key}`, false);
  }

  // indicators
  for (const [key, def] of Object.entries(mapOf(spec.indicators, 'indicators'))) {
    ident(key, 'indicator name');
    if (!isMap(def)) fail(`indicators.${key} must be a mapping with a "type"`);
    for (const k of Object.keys(def)) if (!IND_KEYS.has(k)) fail(`indicators.${key}: unknown key "${k}"`);
    const type = String(def.type);
    const where = `indicators.${key}`;
    const src = () => seriesRef(def.source ?? 'close', `${where}.source`);
    const pick = (v, allowed) => {
      if (!allowed.includes(v)) fail(`${where}.output must be one of ${allowed.join(', ')}`);
      return v;
    };
    let expr;
    if (SRC_LEN.has(type)) expr = `ta.${type}(${src()}, ${param(def.length, `${where}.length`)})`;
    else if (BAR_LEN.has(type)) expr = `ta.${type}(${param(def.length, `${where}.length`)})`;
    else if (BAR_NONE.has(type)) expr = `ta.${type}()`;
    else if (type === 'shift') expr = `ta.shift(${src()}, ${param(def.bars, `${where}.bars`)})`;
    else if (type === 'macd') {
      expr = `ta.macd(${src()}, ${param(def.fast ?? 12, `${where}.fast`)}, ${param(def.slow ?? 26, `${where}.slow`)}, ${param(def.signal ?? 9, `${where}.signal`)}).${pick(def.output ?? 'macd', ['macd', 'signal', 'hist'])}`;
    } else if (type === 'supertrend') {
      expr = `ta.supertrend(${param(def.factor ?? 3, `${where}.factor`)}, ${param(def.length ?? 10, `${where}.length`)}).${pick(def.output ?? 'value', ['value', 'direction'])}`;
    } else fail(`${where}: unknown type "${type.slice(0, 30)}"`);
    out.push(`const s_${key} = ${expr};`);
    define(key, `s_${key}`, true);
  }

  // plots
  for (const item of list(spec.plots, 'plots')) {
    const p = isMap(item) ? item : { series: item };
    const js = seriesRef(p.series, 'plots: series');
    const o = { title: p.title != null ? String(p.title).slice(0, 40) : String(p.series) };
    if (p.color != null) {
      if (typeof p.color !== 'string' || !COLOR.test(p.color)) fail('plots: color must look like #FF9800');
      o.color = p.color;
    }
    out.push(`plot(${js}, ${JSON.stringify(o)});`);
  }
  for (const h of list(spec.hlines, 'hlines')) out.push(`hline(${param(h, 'hlines: value')});`);

  // conditions
  let nCond = 0;
  const pair = (args, op) => {
    if (!Array.isArray(args) || args.length !== 2) fail(`"${op}" takes a list of two values, like [fast, slow]`);
    return [operand(args[0]), operand(args[1])];
  };
  const el = (o) => (o.series ? `${o.js}[i]` : o.js);
  const cond = (node, depth = 0) => {
    if (depth > MAX_DEPTH) fail('conditions are nested too deeply');
    if (!isMap(node)) fail('a condition must be a mapping like { crossover: [fast, slow] }');
    const keys = Object.keys(node);
    if (keys.length !== 1) fail('each condition needs exactly one operator (crossover, above, and, or, ...)');
    if (++nCond > MAX_CONDITIONS) fail('too many conditions');
    const op = keys[0];
    const args = node[op];
    const id = `c_${nCond}`;
    if (op === 'crossover' || op === 'crossunder') {
      const [a, b] = pair(args, op);
      out.push(`const ${id} = ta.${op}(${a.js}, ${b.js});`);
    } else if (CMP.has(op)) {
      const [a, b] = pair(args, op);
      out.push(`const ${id} = close.map((_, i) => ${el(a)} ${CMP.get(op)} ${el(b)});`);
    } else if (op === 'and' || op === 'or') {
      if (!Array.isArray(args) || args.length < 2) fail(`"${op}" takes a list of at least two conditions`);
      const ids = args.map((c) => cond(c, depth + 1));
      out.push(`const ${id} = close.map((_, i) => ${ids.map((x) => `${x}[i]`).join(op === 'and' ? ' && ' : ' || ')});`);
    } else if (op === 'not') {
      const c = cond(args, depth + 1);
      out.push(`const ${id} = close.map((_, i) => !${c}[i]);`);
    } else fail(`unknown operator "${op.slice(0, 30)}"`);
    return id;
  };

  // orders
  const entries = list(spec.entries, 'entries');
  if (!entries.length) fail('"entries" needs at least one entry rule');
  if (entries.length > 20) fail('at most 20 entry rules');
  for (const e of entries) {
    if (!isMap(e) || typeof e.name !== 'string' || !e.name.trim()) fail('each entry needs a "name"');
    if (e.side !== 'long' && e.side !== 'short') fail(`entry "${e.name.slice(0, 30)}": side must be long or short`);
    const c = cond(e.when);
    out.push(`strategy.entry(${q(e.name)}, ${JSON.stringify(e.side)}, ${c});`);
  }
  for (const e of list(spec.closes, 'closes')) {
    if (!isMap(e) || typeof e.name !== 'string' || !e.name.trim()) fail('each close rule needs the "name" of the entry it closes');
    const c = cond(e.when);
    out.push(`strategy.close(${q(e.name)}, ${c});`);
  }
  if (spec.exits != null) {
    const ex = mapOf(spec.exits, 'exits');
    const parts = [];
    for (const k of Object.keys(ex)) {
      if (k !== 'stopLoss' && k !== 'takeProfit' && k !== 'trailing') fail(`exits: unknown key "${k}" (use stopLoss, takeProfit, trailing)`);
      parts.push(`${k}: ${param(ex[k], `exits.${k}`)}`);
    }
    if (parts.length) out.push(`strategy.exit({ ${parts.join(', ')} });`);
  }

  return `${head.join('\n')}\n${out.join('\n')}\n`;
}

export const SPEC_YAML_EXAMPLE = `# EMA cross strategy described as YAML. Results appear in the Strategy tester.
name: EMA Cross (YAML)
capital: 10000
commission: 0.1
size: { percent: 100 }

inputs:
  fastLen: { title: Fast EMA, default: 12, min: 1 }
  slowLen: { title: Slow EMA, default: 26, min: 1 }
  stopLoss: { title: Stop loss %, default: 3, min: 0, step: 0.5 }
  takeProfit: { title: Take profit %, default: 6, min: 0, step: 0.5 }

indicators:
  fast: { type: ema, source: close, length: fastLen }
  slow: { type: ema, source: close, length: slowLen }

plots:
  - { series: fast, color: "#00BCD4" }
  - { series: slow, color: "#FF9800" }

entries:
  - name: Long
    side: long
    when: { crossover: [fast, slow] }
  - name: Short
    side: short
    when: { crossunder: [fast, slow] }

exits:
  stopLoss: stopLoss
  takeProfit: takeProfit
`;

export const SPEC_JSON_EXAMPLE = `{
  "name": "RSI Mean Reversion (JSON)",
  "commission": 0.1,
  "overlay": false,
  "inputs": {
    "rsiLen": { "title": "RSI length", "default": 14, "min": 2 },
    "oversold": { "title": "Buy when RSI crosses above", "default": 30 },
    "exitLevel": { "title": "Sell when RSI reaches", "default": 60 },
    "stopLoss": { "title": "Stop loss %", "default": 8, "min": 0, "step": 0.5 }
  },
  "indicators": {
    "r": { "type": "rsi", "source": "close", "length": "rsiLen" }
  },
  "plots": [{ "series": "r", "color": "#7E57C2" }],
  "hlines": ["oversold", "exitLevel"],
  "entries": [
    { "name": "Buy", "side": "long", "when": { "crossover": ["r", "oversold"] } }
  ],
  "closes": [
    { "name": "Buy", "when": { "atLeast": ["r", "exitLevel"] } }
  ],
  "exits": { "stopLoss": "stopLoss" }
}
`;
