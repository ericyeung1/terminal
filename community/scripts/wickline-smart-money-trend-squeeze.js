// Smart Money Trend & Squeeze
// Wickline community script by Wickline, shared under the MIT license.

// HTF Trend (EMA50/200) + EMA20 reclaim/loss + RSI(14) momentum filter with SL/TP and 72-bar time stop.
// Pair with the Smart Money panel (Real signals only) or Bar Replay:
//   LONG:  Funding APR < -5% (squeeze) or rising OI + Top-Trader skew >= 1.25 (skip > +30% crowded longs)
//   SHORT: Funding APR > +20% (crowded longs) or Top-Trader skew <= 0.80 (skip < -25% deep squeeze)
strategy('Smart Money Trend & Squeeze', { overlay: true, capital: 10000, commission: 0.06 });

const triggerLen = input('Trigger EMA', 20, { min: 2 });
const midLen = input('Mid Trend EMA', 50, { min: 5 });
const regimeLen = input('Regime EMA', 200, { min: 20 });
const rsiLen = input('RSI length', 14, { min: 2 });
const volLen = input('Volume SMA', 20, { min: 2 });
const volMult = input('Min volume multiple (0=off)', 0, { min: 0, step: 0.05 });
const stopLoss = input('Stop loss %', 2.5, { min: 0, step: 0.5 });
const takeProfit = input('Take profit %', 4.5, { min: 0, step: 0.5 });
const maxBars = input('Max bars in trade', 72, { min: 0 });

const ema20 = ta.ema(close, triggerLen);
const ema50 = ta.ema(close, midLen);
const ema200 = ta.ema(close, regimeLen);
const r = ta.rsi(close, rsiLen);
const volSma = ta.sma(volume, volLen);

plot(ema20, { title: 'EMA 20', color: '#00BCD4' });
plot(ema50, { title: 'EMA 50', color: '#FF9800' });
plot(ema200, { title: 'EMA 200', color: '#AB47BC', width: 2 });

const reclaimUp = ta.crossover(close, ema20);
const loseDown = ta.crossunder(close, ema20);
const volOk = volume.map((v, i) => volMult <= 0 || !volSma[i] || v >= volSma[i] * volMult);

const longSig = reclaimUp.map((x, i) => x && ema50[i] > ema200[i] && r[i] >= 45 && r[i] <= 68 && volOk[i]);
const shortSig = loseDown.map((x, i) => x && ema50[i] < ema200[i] && r[i] >= 32 && r[i] <= 55 && volOk[i]);

strategy.entry('Long', 'long', longSig);
strategy.entry('Short', 'short', shortSig);
strategy.close('Long', ta.crossunder(ema20, ema50));
strategy.close('Short', ta.crossover(ema20, ema50));
strategy.exit({ stopLoss, takeProfit });

if (maxBars > 0) {
  strategy.onBar((_i, s) => {
    if (s.position.side && s.position.barsInTrade >= maxBars) {
      s.close(null, { comment: `Max ${maxBars} bars` });
    }
  });
}
