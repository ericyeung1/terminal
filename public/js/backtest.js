// Bar-by-bar backtest engine for strategy scripts (Wickline JS + Declarative YAML/JSON + ApexSwing Lab parity).
//
// How orders are simulated (and how to read the results):
//  - Signals are evaluated on a bar's close. With fillOn 'open' (default) the order fills at the
//    NEXT bar's open; with 'close' it fills at the same bar's close. Zero lookahead.
//  - Stop-loss / take-profit / trailing / breakeven / scale-out exits check each subsequent bar's
//    high and low. Gap-through opens fill at the open price. Same-bar stop+target touches default
//    to 'stop_first' (conservative), with optional 'target_first'.
//  - Supports legacy % commission/slippage AND ApexSwing costs (commission_per_share, commission_bps,
//    slippage_bps, borrow_fee_annual_pct), 5 position sizing modes, daily loss limit, time stops,
//    min-profit exit gating, and asset-class annualization (252d equities / 365d crypto).

import { classifyUsMarketSession } from './market-sessions.js';

const DEFAULTS = {
  initialCapital: 10000,
  sizeType: 'percent', // 'percent' of equity, 'cash' amount, or 'fixed' quantity
  sizeValue: 100,
  commission: 0,       // legacy percent per fill
  slippage: 0,         // legacy percent per fill
  pyramiding: 1,
  fillOn: 'open',      // 'open' = next bar's open, 'close' = this bar's close
  // ApexSwing Lab execution parity options (all neutral by default for 100% backward compatibility)
  intrabarOrder: 'stop_first', // 'stop_first' | 'target_first'
  commissionBps: 0,            // notional bps per side (10 = 0.10%)
  commissionPerShare: 0,       // cash per share per side (equities)
  slippageBps: 0,              // adverse slippage in bps on entry & exit
  borrowFeeAnnualPct: 0,       // annual % borrow fee accrued on open short positions
  positionSizing: null,        // 'fixed_dollar_risk' | 'percent_equity_risk' | 'fixed_dollar_notional' | 'fixed_shares' | 'volatility_atr'
  riskPerTrade: null,          // dollar risk, % equity risk, dollar notional, or share count depending on positionSizing
  atrStopMult: 2,              // ATR stop multiplier for volatility_atr sizing
  maxPositionPctEquity: null,  // cap position notional at % of equity
  maxOpenPositions: null,      // portfolio/strategy cap on open positions
  dailyLossLimitPct: null,     // halt new entries for the rest of the day once daily drawdown reaches X%
  scaleOutPct: 0,              // % of position to scale out (e.g. 50)
  scaleOutAtR: 0,              // R-multiple trigger for partial scale-out
  scaleOutAfterDays: 0,        // days/bars trigger for partial scale-out
  moveStopToBreakevenAtR: 0,   // R-multiple trigger to move stop to entry price
  timeStopDays: 0,             // exit after D daily bars or D calendar days (intraday)
  requireMinProfitPct: null,   // gate rule-based closes on open return >= P%
  assetClass: 'auto',          // 'auto' | 'equity' | 'crypto'
  symbol: '',                  // used for auto assetClass detection & crypto quantization
  fractionalDecimals: null,    // crypto defaults to 6 when positionSizing is set; null keeps exact float for legacy
  dataStartTs: null,           // optional UTC seconds window start (indicators warm up prior to this)
  dataEndTs: null,             // optional UTC seconds window end
  atrSeries: null,             // optional precomputed ATR(14) series for volatility_atr sizing
  // Schema V2 (VectorBT parity) options (neutral defaults for 100% backward compatibility)
  session: null,               // null | 'rth' | 'extended' | '24x7'
  freq: null,                  // optional bar frequency label ('1m', '5m', '1h', '1d', ...)
  tzOffset: 0,                 // chart display-time offset from UTC in seconds
};

export const STRATEGY_DEFAULTS = DEFAULTS;

const CRYPTO_QUOTE_RE = /(?:USDT|USDC|BUSD|FDUSD|TUSD|DAI|BTC|ETH)$|(?:^|[:/])(?:BTC|ETH|SOL|BNB|XRP|DOGE|ADA|AVAX|DOT|LINK|LTC|UNI|MATIC|ARB|OP|SUI|TON|PEPE|SHIB|ATOM|NEAR|APT|TRX|BCH|XLM)[-/_]?(?:USD|USDT|USDC|EUR)$/i;
const CRYPTO_EXCHANGE_RE = /^(?:BINANCE|COINBASE|BYBIT|OKX|KRAKEN|KUCOIN|BITFINEX|BITSTAMP|GEMINI|HTX|GATEIO|MEXC):/i;

/** Detects whether a symbol is 'crypto' or 'equity'. Empty symbol defaults to 'crypto' (365d) for legacy compatibility. */
export function detectAssetClass(symbol) {
  const s = String(symbol || '').trim().toUpperCase();
  if (!s) return 'crypto';
  if (CRYPTO_EXCHANGE_RE.test(s) || CRYPTO_QUOTE_RE.test(s) || /-USD$/.test(s) || /\/USD/.test(s)) return 'crypto';
  return 'equity';
}

/** Exact annualization bars/year: equities use 252 trading days (6.5h RTH intraday); crypto uses 365 calendar days (2190 on 4h). */
export function barsPerYearFor(tfSec = 86400, assetClass = 'crypto') {
  const sec = Math.max(60, Number(tfSec) || 86400);
  if (assetClass === 'equity') {
    if (sec >= 86400) return 252 / (sec / 86400);
    return 252 * (23400 / sec); // 6.5 US regular trading hours (23,400s) per trading day
  }
  return (365 * 86400) / sec;
}

const truthy = (when, i) => {
  if (when === true) return true;
  if (!when) return false;
  if (typeof when === 'function') return !!when(i);
  const v = when[i];
  return !!v && !Number.isNaN(v);
};

const valueAt = (v, i) => {
  if (v == null) return null;
  const x = typeof v === 'number' ? v : v[i];
  return Number.isFinite(x) ? x : null;
};

function quantizeQty(qty, decimals) {
  if (decimals == null || !Number.isFinite(decimals)) return qty;
  const f = 10 ** Math.max(0, Math.min(8, Math.floor(decimals)));
  return Math.floor(qty * f + 1e-12) / f;
}

/**
 * bars:  [{ time, open, high, low, close, volume }]
 * rules: { entries: [{ id, dir, when, qty?, comment? }], closes: [{ id|null, when, requireMinProfitPct? }],
 *          exits: [{ from|null, stopLoss?, takeProfit?, trailing?, stopPrice?, limitPrice? }] }
 * onBar: optional (i, s) => void for stateful logic (see strategy.onBar in the docs)
 */
export function runBacktest(bars, rules, props = {}, onBar = null, tfSec = 86400) {
  const P = { ...DEFAULTS, ...Object.fromEntries(Object.entries(props).filter(([, v]) => v != null)) };
  P.pyramiding = Math.max(1, Math.floor(P.pyramiding));
  if (P.maxOpenPositions != null) {
    P.maxOpenPositions = Math.max(1, Math.floor(P.maxOpenPositions));
  }
  P.intrabarOrder = P.intrabarOrder === 'target_first' ? 'target_first' : 'stop_first';
  const resolvedAssetClass = P.assetClass === 'equity' || P.assetClass === 'crypto'
    ? P.assetClass
    : detectAssetClass(P.symbol);
  const annualizationDays = resolvedAssetClass === 'equity' ? 252 : 365;
  const barsPerYear = barsPerYearFor(tfSec, resolvedAssetClass);
  const effectiveQtyDecimals = P.fractionalDecimals != null
    ? P.fractionalDecimals
    : (P.positionSizing && resolvedAssetClass === 'crypto' ? 6 : null);

  const n = bars.length;
  const lots = [];
  const trades = [];
  const markers = [];
  const equity = new Float64Array(n);
  const drawdown = new Float64Array(n);
  const buyHold = new Float64Array(n);
  let realized = 0;
  let commissionPaid = 0;
  let borrowFeesPaid = 0;
  let pending = [];
  let barsInMarket = 0;
  let curDay = null;
  let dayStartEquity = P.initialCapital;
  let dailyHalted = false;
  let windowFirstClose = null;
  let windowLastClose = null;
  let windowStartIdx = -1;
  let windowEndIdx = -1;

  const totalSlipRate = (P.slippage || 0) / 100 + (P.slippageBps || 0) / 10000;
  const slip = (price, isBuy) => price * (1 + (isBuy ? 1 : -1) * totalSlipRate);
  const calcComm = (px, qty) => {
    const notional = Math.abs(px * qty);
    return (notional * (P.commission || 0)) / 100
      + (notional * (P.commissionBps || 0)) / 10000
      + Math.abs(qty) * (P.commissionPerShare || 0);
  };
  const openPnl = (price) => lots.reduce((a, l) => a + (l.side === 'long' ? price - l.price : l.price - price) * l.qty, 0);
  const equityAt = (price) => P.initialCapital + realized + openPnl(price);
  const side = () => lots[0]?.side || null;
  const inWindow = (ts) => (P.dataStartTs == null || ts >= P.dataStartTs) && (P.dataEndTs == null || ts <= P.dataEndTs);
  const inSession = (bar) => {
    if (P.session !== 'rth' || (tfSec || 86400) >= 86400) return true;
    const utcSec = Number.isFinite(bar?.utcTime) ? bar.utcTime : (bar.time - (P.tzOffset || 0));
    return classifyUsMarketSession(utcSec) === 'rth';
  };
  const elapsedDaysReached = (lot, i, days) => {
    if (!(days > 0)) return false;
    if ((tfSec || 86400) >= 86400) return (i - lot.i) >= days;
    return (bars[i].time - lot.entryTime) >= days * 86400;
  };

  function resolveInitialStopDist(dir, px, i) {
    const long = dir === 'long';
    let dist = null;
    const consider = (d) => {
      if (Number.isFinite(d) && d > 0 && (dist == null || d < dist)) dist = d;
    };
    const ref = i > 0 ? i - 1 : i;
    for (const r of rules.exits || []) {
      if (r.stopLoss > 0) consider(px * (r.stopLoss / 100));
      const sp = valueAt(r.stopPrice, ref);
      if (sp != null) consider(long ? px - sp : sp - px);
    }
    if (dist == null && P.atrSeries && Number.isFinite(P.atrSeries[ref]) && P.atrSeries[ref] > 0) {
      consider(P.atrSeries[ref] * (P.atrStopMult || 2));
    }
    return dist;
  }

  function closeLot(lot, price, i, reason, closeFraction = 1) {
    const frac = Math.max(0, Math.min(1, closeFraction));
    if (frac <= 0) return;
    const isPartial = frac < 0.999999;
    let qtyToClose = isPartial ? lot.qty * frac : lot.qty;
    if (isPartial && effectiveQtyDecimals != null) qtyToClose = quantizeQty(qtyToClose, effectiveQtyDecimals);
    if (!(qtyToClose > 0)) return;
    if (qtyToClose >= lot.qty * 0.999999) qtyToClose = lot.qty;
    const actualFrac = qtyToClose / lot.qty;

    const px = slip(price, lot.side === 'short');
    const comm = calcComm(px, qtyToClose);
    const gross = (lot.side === 'long' ? px - lot.price : lot.price - px) * qtyToClose;
    const entryCommShare = lot.entryComm * actualFrac;
    const borrowShare = lot.borrowFee * actualFrac;
    realized += gross - comm;
    commissionPaid += comm;
    const pnl = gross - comm - entryCommShare - borrowShare;
    trades.push({
      id: lot.id, side: lot.side, qty: qtyToClose, comment: lot.comment,
      entryIndex: lot.i, entryPrice: lot.price, exitIndex: i, exitPrice: px, reason,
      pnl, pnlPct: (pnl / (lot.price * qtyToClose)) * 100,
      commission: comm + entryCommShare,
      borrowFee: borrowShare,
      runup: lot.runup * actualFrac, runupPct: (lot.runup / (lot.price * lot.qty)) * 100,
      drawdown: lot.dd * actualFrac, drawdownPct: (lot.dd / (lot.price * lot.qty)) * 100,
      bars: i - lot.i,
    });
    if (qtyToClose >= lot.qty - 1e-12) {
      lots.splice(lots.indexOf(lot), 1);
    } else {
      lot.qty -= qtyToClose;
      lot.entryComm -= entryCommShare;
      lot.borrowFee -= borrowShare;
      lot.runup *= (1 - actualFrac);
      lot.dd *= (1 - actualFrac);
      lot.scaledOut = true;
    }
    markers.push({ i, kind: 'exit', side: lot.side, reason, id: lot.id, price: px });
  }

  function computeOrderQty(order, px, eq, i) {
    if (order.qty > 0) return order.qty;
    let qty;
    const stopDist = resolveInitialStopDist(order.dir, px, i);
    const ref = i > 0 ? i - 1 : i;
    const atrVal = P.atrSeries ? P.atrSeries[ref] : NaN;

    if (P.positionSizing) {
      const rpt = Number(P.riskPerTrade);
      switch (P.positionSizing) {
        case 'fixed_dollar_risk': {
          const dollars = Number.isFinite(rpt) && rpt > 0 ? rpt : eq * 0.01;
          qty = stopDist && stopDist > 0 ? dollars / stopDist : dollars / px;
          break;
        }
        case 'percent_equity_risk': {
          const pct = Number.isFinite(rpt) && rpt > 0 ? rpt : 1;
          const dollars = eq * (pct / 100);
          qty = stopDist && stopDist > 0 ? dollars / stopDist : dollars / px;
          break;
        }
        case 'fixed_dollar_notional': {
          const dollars = Number.isFinite(rpt) && rpt > 0 ? rpt : eq;
          qty = dollars / px;
          break;
        }
        case 'fixed_shares': {
          qty = Number.isFinite(rpt) && rpt > 0 ? rpt : 1;
          break;
        }
        case 'volatility_atr': {
          const dollars = Number.isFinite(rpt) && rpt > 0
            ? (rpt <= 100 ? eq * (rpt / 100) : rpt)
            : eq * 0.01;
          const atrDist = Number.isFinite(atrVal) && atrVal > 0 ? atrVal * (P.atrStopMult || 2) : stopDist;
          qty = atrDist && atrDist > 0 ? dollars / atrDist : dollars / px;
          break;
        }
        default:
          qty = (eq * P.sizeValue) / 100 / px;
      }
    } else {
      qty = P.sizeType === 'fixed' ? P.sizeValue : P.sizeType === 'cash' ? P.sizeValue / px : (eq * P.sizeValue) / 100 / px;
    }

    if (P.maxPositionPctEquity != null && P.maxPositionPctEquity > 0) {
      const maxQty = (eq * (P.maxPositionPctEquity / 100)) / px;
      qty = Math.min(qty, maxQty);
    }
    if (effectiveQtyDecimals != null) qty = quantizeQty(qty, effectiveQtyDecimals);
    return qty;
  }

  function openLot(order, price, i) {
    if (dailyHalted) return;
    if (!inWindow(bars[i].time)) return;
    if (!inSession(bars[i])) return;
    const px = slip(price, order.dir === 'long');
    const eq = equityAt(price);
    const qty = computeOrderQty(order, px, eq, i);
    if (!(qty > 0) || !Number.isFinite(qty) || eq <= 0) return;
    const comm = calcComm(px, qty);
    realized -= comm;
    commissionPaid += comm;
    const initialStopDist = resolveInitialStopDist(order.dir, px, i);
    lots.push({
      id: order.id, side: order.dir, qty, price: px, i, entryTime: bars[i].time,
      entryComm: comm, borrowFee: 0, comment: order.comment || '',
      best: order.dir === 'long' ? -Infinity : Infinity, runup: 0, dd: 0,
      initialStopDist, breakeven: false, scaledOut: false,
    });
    markers.push({ i, kind: 'entry', side: order.dir, id: order.id, price: px, comment: order.comment || '' });
  }

  function execute(order, price, i) {
    if (order.type === 'close') {
      for (const lot of [...lots]) {
        if (order.id == null || lot.id === order.id) {
          if (order.lotRef && lot !== order.lotRef) continue;
          closeLot(lot, price, i, order.reason || 'Close');
        }
      }
      return;
    }
    if (order.type === 'scale_out') {
      for (const lot of [...lots]) {
        if (order.lotRef && lot !== order.lotRef) continue;
        if (lot.scaledOut) continue;
        closeLot(lot, price, i, order.reason || 'Scale out', (order.pct || P.scaleOutPct) / 100);
      }
      return;
    }
    if (side() && side() !== order.dir) for (const lot of [...lots]) closeLot(lot, price, i, 'Reverse');
    const cap = P.maxOpenPositions != null ? Math.min(P.pyramiding, P.maxOpenPositions) : P.pyramiding;
    if (lots.length >= cap) return;
    openLot(order, price, i);
  }

  function executeAll(orders, price, i) {
    // Closes & scale-outs first, then entries (so "close long, go short" on the same bar works).
    for (const o of orders) if (o.type === 'close' || o.type === 'scale_out') execute(o, price, i);
    for (const o of orders) if (o.type === 'entry') execute(o, price, i);
  }

  /** Stop-loss, take-profit, trailing, breakeven, and R-based scale-out exits during bar i. */
  function checkExits(i, b) {
    if (!lots.length) return;
    const hasExitRules = (rules.exits && rules.exits.length > 0)
      || P.moveStopToBreakevenAtR > 0
      || (P.scaleOutPct > 0 && P.scaleOutAtR > 0);
    if (!hasExitRules) return;

    for (const lot of [...lots]) {
      if (P.fillOn === 'close' && lot.i === i) continue; // opened at this close
      const long = lot.side === 'long';
      let stop = null, stopReason = 'Stop loss', target = null;
      const addStop = (price, reason) => {
        if (price != null && (stop == null || (long ? price > stop : price < stop))) { stop = price; stopReason = reason; }
      };
      const addTarget = (price) => {
        if (price != null && (target == null || (long ? price < target : price > target))) target = price;
      };
      const ref = i > 0 ? i - 1 : i; // price levels are known at the previous close
      for (const r of rules.exits || []) {
        if (r.from != null && r.from !== lot.id) continue;
        if (r.stopLoss > 0) addStop(long ? lot.price * (1 - r.stopLoss / 100) : lot.price * (1 + r.stopLoss / 100), 'Stop loss');
        if (r.takeProfit > 0) addTarget(long ? lot.price * (1 + r.takeProfit / 100) : lot.price * (1 - r.takeProfit / 100));
        addStop(valueAt(r.stopPrice, ref), 'Stop');
        addTarget(valueAt(r.limitPrice, ref));
        if (r.trailing > 0 && Number.isFinite(lot.best)) {
          addStop(long ? lot.best * (1 - r.trailing / 100) : lot.best * (1 + r.trailing / 100), 'Trailing stop');
        }
      }
      if (lot.breakeven) addStop(lot.price, 'Breakeven stop');

      // 1. Gap-through open fills at the open price (mutually exclusive since stop and target sit on opposite sides)
      let exited = false;
      if (long) {
        if (stop != null && b.open <= stop) { closeLot(lot, b.open, i, stopReason); exited = true; }
        else if (target != null && b.open >= target) { closeLot(lot, b.open, i, 'Take profit'); exited = true; }
      } else {
        if (stop != null && b.open >= stop) { closeLot(lot, b.open, i, stopReason); exited = true; }
        else if (target != null && b.open <= target) { closeLot(lot, b.open, i, 'Take profit'); exited = true; }
      }
      if (exited) continue;

      // 2. Intrabar touch resolution (stop_first conservative default vs target_first option)
      const stopHit = stop != null && (long ? b.low <= stop : b.high >= stop);
      const targetHit = target != null && (long ? b.high >= target : b.low <= target);
      if (stopHit && targetHit) {
        if (P.intrabarOrder === 'target_first') closeLot(lot, target, i, 'Take profit');
        else closeLot(lot, stop, i, stopReason);
        continue;
      }
      if (stopHit) { closeLot(lot, stop, i, stopReason); continue; }
      if (targetHit) { closeLot(lot, target, i, 'Take profit'); continue; }

      // 3. Partial scale-out at R-multiple (only when lot survived stop/target on this bar)
      if (P.scaleOutPct > 0 && P.scaleOutPct < 100 && P.scaleOutAtR > 0 && !lot.scaledOut && lot.initialStopDist > 0) {
        const rLevel = long
          ? lot.price + P.scaleOutAtR * lot.initialStopDist
          : lot.price - P.scaleOutAtR * lot.initialStopDist;
        const rHit = long ? b.high >= rLevel : b.low <= rLevel;
        if (rHit) {
          const fillPx = long ? Math.max(b.open, rLevel) : Math.min(b.open, rLevel);
          closeLot(lot, fillPx, i, `Scale out ${P.scaleOutAtR}R`, P.scaleOutPct / 100);
        }
      }

      // 4. Move stop to breakeven at R-multiple (applies from the next bar onward; zero intrabar lookahead)
      if (P.moveStopToBreakevenAtR > 0 && !lot.breakeven && lot.initialStopDist > 0) {
        const beLevel = long
          ? lot.price + P.moveStopToBreakevenAtR * lot.initialStopDist
          : lot.price - P.moveStopToBreakevenAtR * lot.initialStopDist;
        if (long ? b.high >= beLevel : b.low <= beLevel) {
          lot.breakeven = true;
        }
      }
    }
  }

  // The object strategy.onBar callbacks receive.
  let queue = [];
  const s = {
    get position() {
      if (!lots.length) return { side: null, qty: 0, avgPrice: null, openProfit: 0, barsInTrade: 0 };
      const qty = lots.reduce((a, l) => a + l.qty, 0);
      const avg = lots.reduce((a, l) => a + l.price * l.qty, 0) / qty;
      return { side: side(), qty, avgPrice: avg, openProfit: openPnl(bars[s.i].close), barsInTrade: s.i - lots[0].i };
    },
    get equity() { return equityAt(bars[s.i].close); },
    i: 0,
    long(id = 'Long', opts = {}) { queue.push({ type: 'entry', id: String(id), dir: 'long', qty: opts.qty, comment: opts.comment }); },
    short(id = 'Short', opts = {}) { queue.push({ type: 'entry', id: String(id), dir: 'short', qty: opts.qty, comment: opts.comment }); },
    close(id = null, opts = {}) { queue.push({ type: 'close', id: id == null ? null : String(id), reason: opts.comment || 'Close' }); },
  };

  for (let i = 0; i < n; i++) {
    const b = bars[i];

    // Track data window bounds for Buy & Hold and return stats
    if (inWindow(b.time)) {
      if (windowStartIdx === -1) { windowStartIdx = i; windowFirstClose = b.close; }
      windowEndIdx = i;
      windowLastClose = b.close;
    }

    // Daily loss limit reset at UTC day rollover
    const dayKey = Math.floor(b.time / 86400);
    if (dayKey !== curDay) {
      curDay = dayKey;
      dayStartEquity = equityAt(b.open);
      dailyHalted = false;
    }

    // Accrue short borrow fee on open short lots
    if (P.borrowFeeAnnualPct > 0 && lots.length && i > 0) {
      const dtSec = Math.max(0, b.time - bars[i - 1].time) || tfSec || 86400;
      const rate = (P.borrowFeeAnnualPct / 100) * (dtSec / (365 * 86400));
      for (const lot of lots) {
        if (lot.side === 'short') {
          const fee = Math.abs(lot.price * lot.qty) * rate;
          lot.borrowFee += fee;
          realized -= fee;
          borrowFeesPaid += fee;
        }
      }
    }

    if (pending.length) { executeAll(pending, b.open, i); pending = []; }
    checkExits(i, b);

    for (const lot of lots) {
      // track the best price (for trailing stops) and each trade's run-up / drawdown
      lot.best = lot.side === 'long' ? Math.max(lot.best, b.high) : Math.min(lot.best, b.low);
      const fav = (lot.side === 'long' ? b.high - lot.price : lot.price - b.low) * lot.qty;
      const adv = (lot.side === 'long' ? lot.price - b.low : b.high - lot.price) * lot.qty;
      lot.runup = Math.max(lot.runup, fav);
      lot.dd = Math.max(lot.dd, adv);
    }

    // Update daily loss halt status after intrabar moves
    if (P.dailyLossLimitPct > 0 && dayStartEquity > 0) {
      const curEq = equityAt(b.close);
      if (((dayStartEquity - curEq) / dayStartEquity) * 100 >= P.dailyLossLimitPct) {
        dailyHalted = true;
      }
    }

    // Signals on this bar's close
    queue = [];
    for (const r of rules.closes || []) {
      if (!truthy(r.when, i)) continue;
      const minProf = r.requireMinProfitPct ?? P.requireMinProfitPct;
      if (minProf != null) {
        for (const lot of lots) {
          if (r.id != null && lot.id !== r.id) continue;
          const openRetPct = lot.side === 'long'
            ? (b.close / lot.price - 1) * 100
            : (lot.price / b.close - 1) * 100;
          if (openRetPct >= minProf) {
            queue.push({ type: 'close', id: lot.id, lotRef: lot, reason: r.reason || 'Close' });
          }
        }
      } else {
        queue.push({ type: 'close', id: r.id, reason: r.reason || 'Close' });
      }
    }

    // Time stop & time-based partial scale-out
    if (P.timeStopDays > 0 && lots.length) {
      for (const lot of lots) {
        if (elapsedDaysReached(lot, i, P.timeStopDays)) {
          queue.push({ type: 'close', id: lot.id, lotRef: lot, reason: 'Time stop' });
        }
      }
    }
    if (P.scaleOutPct > 0 && P.scaleOutPct < 100 && P.scaleOutAfterDays > 0 && lots.length) {
      for (const lot of lots) {
        if (!lot.scaledOut && elapsedDaysReached(lot, i, P.scaleOutAfterDays)) {
          queue.push({ type: 'scale_out', id: lot.id, lotRef: lot, pct: P.scaleOutPct, reason: 'Scale out' });
        }
      }
    }

    if (!dailyHalted && inWindow(b.time) && inSession(b)) {
      for (const r of rules.entries || []) {
        if (truthy(r.when, i)) queue.push({ type: 'entry', id: r.id, dir: r.dir, qty: r.qty, comment: r.comment });
      }
    }

    if (onBar) { s.i = i; onBar(i, s); }
    if (P.fillOn === 'close') executeAll(queue, b.close, i);
    else pending = queue;
    if (lots.length) barsInMarket++;
    equity[i] = equityAt(b.close);
  }

  // Report
  const first = windowFirstClose ?? bars[0]?.close;
  const last = windowLastClose != null ? { close: windowLastClose } : bars[n - 1];
  let peak = -Infinity, maxDD = 0, maxDDPct = 0;
  for (let i = 0; i < n; i++) {
    peak = Math.max(peak, equity[i]);
    const dd = peak - equity[i];
    drawdown[i] = peak > 0 ? -(dd / peak) * 100 : 0;
    if (dd > maxDD) maxDD = dd;
    if (peak > 0 && dd / peak > maxDDPct) maxDDPct = dd / peak;
    buyHold[i] = first ? (P.initialCapital * bars[i].close) / first : P.initialCapital;
  }
  const finalBar = bars[n - 1];
  const openTrades = lots.map((l) => {
    const pnl = (l.side === 'long' ? finalBar.close - l.price : l.price - finalBar.close) * l.qty - l.entryComm - l.borrowFee;
    return { id: l.id, side: l.side, qty: l.qty, entryIndex: l.i, entryPrice: l.price, pnl, pnlPct: (pnl / (l.price * l.qty)) * 100, bars: n - 1 - l.i, comment: l.comment };
  });

  const statStart = windowStartIdx >= 0 ? windowStartIdx : 0;
  const statEnd = windowEndIdx >= 0 ? windowEndIdx : n - 1;
  const rets = [];
  for (let i = Math.max(1, statStart + 1); i <= statEnd; i++) {
    if (equity[i - 1] > 0) rets.push(equity[i] / equity[i - 1] - 1);
  }
  const mean = rets.reduce((a, r) => a + r, 0) / (rets.length || 1);
  const sd = Math.sqrt(rets.reduce((a, r) => a + (r - mean) ** 2, 0) / (rets.length || 1));
  const downside = Math.sqrt(rets.reduce((a, r) => a + Math.min(r, 0) ** 2, 0) / (rets.length || 1));
  const perYear = Math.sqrt(barsPerYear);

  const summary = {
    ...stats(trades, P.initialCapital),
    long: stats(trades.filter((t) => t.side === 'long'), P.initialCapital),
    short: stats(trades.filter((t) => t.side === 'short'), P.initialCapital),
    maxDrawdown: maxDD,
    maxDrawdownPct: maxDDPct * 100,
    openPnl: openTrades.reduce((a, t) => a + t.pnl, 0),
    finalEquity: equity[n - 1] ?? P.initialCapital,
    buyHoldPct: first && last ? (last.close / first - 1) * 100 : null,
    sharpe: sd > 0 ? (mean / sd) * perYear : null,
    sortino: downside > 0 ? (mean / downside) * perYear : null,
    exposurePct: n ? (barsInMarket / n) * 100 : 0,
    commissionPaid,
    borrowFeesPaid,
    annualizationDays,
    barsPerYear,
    bars: n,
  };

  return { props: P, trades, openTrades, markers, equity, drawdown, buyHold, summary };
}

export function stats(list, capital) {
  const wins = list.filter((t) => t.pnl > 0);
  const losses = list.filter((t) => t.pnl <= 0);
  const sum = (a, k = 'pnl') => a.reduce((x, t) => x + (t[k] || 0), 0);
  const gp = sum(wins), gl = sum(losses);
  let streakW = 0, streakL = 0, maxW = 0, maxL = 0;
  for (const t of list) {
    if (t.pnl > 0) { streakW++; streakL = 0; } else { streakL++; streakW = 0; }
    maxW = Math.max(maxW, streakW);
    maxL = Math.max(maxL, streakL);
  }
  const avg = (a, k = 'pnl') => (a.length ? sum(a, k) / a.length : null);
  return {
    netProfit: gp + gl,
    netProfitPct: ((gp + gl) / capital) * 100,
    grossProfit: gp,
    grossLoss: gl,
    profitFactor: gl < 0 ? gp / -gl : gp > 0 ? Infinity : null,
    trades: list.length,
    wins: wins.length,
    losses: losses.length,
    winRate: list.length ? (wins.length / list.length) * 100 : null,
    avgTrade: avg(list),
    avgTradePct: avg(list, 'pnlPct'),
    avgWin: avg(wins),
    avgLoss: avg(losses),
    ratioWinLoss: wins.length && losses.length && avg(losses) < 0 ? avg(wins) / -avg(losses) : null,
    largestWin: wins.length ? Math.max(...wins.map((t) => t.pnl)) : null,
    largestLoss: losses.length ? Math.min(...losses.map((t) => t.pnl)) : null,
    avgBars: avg(list, 'bars'),
    maxConsecWins: maxW,
    maxConsecLosses: maxL,
    commission: sum(list, 'commission'),
  };
}
