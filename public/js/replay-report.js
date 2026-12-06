// Bar Replay Session Report: native bottom panel matching Strategy Tester / Paper Trading.

const STORAGE_KEY = 'wickline.replayReports';

function loadReports() {
  try { return JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]'); } catch { return []; }
}
function saveReports(list) {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(list)); } catch {}
}
function fmtMoney(v, sign = false) {
  if (!Number.isFinite(v)) return '-';
  const s = v < 0 ? '-' : (sign && v > 0 ? '+' : '');
  return s + '$' + Math.abs(v).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
function fmtPct(v, sign = false) {
  if (!Number.isFinite(v)) return '-';
  const s = v < 0 ? '-' : (sign && v > 0 ? '+' : '');
  return s + Math.abs(v).toFixed(2) + '%';
}
function fmtTime(t) {
  if (!t) return '-';
  const ms = t > 1e12 ? t : t * 1000;
  return new Date(ms).toLocaleString(undefined, { month: 'short', day: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export function buildReplayReport(acct, meta = {}) {
  const rawHistory = acct?.history || acct?.trades || acct?.closed || [];
  const startBal = Number(acct?.settings?.balance ?? acct?.initialBalance ?? 100000);
  const equity = Number.isFinite(acct?.equity) ? acct.equity : Number(acct?.balance ?? startBal);

  const trades = rawHistory.map((tr) => {
    const pnl = Number(tr.pnl ?? tr.realized ?? tr.profit ?? 0);
    const entry = Number(tr.entry ?? tr.entryPrice ?? tr.openPrice ?? tr.price ?? 0);
    const exit = Number(tr.exit ?? tr.exitPrice ?? tr.closePrice ?? 0);
    const qty = Number(tr.qty ?? tr.size ?? 0);
    const notional = Math.abs(entry * qty);
    const pct = notional > 0 ? (pnl / notional) * 100 : null;
    return {
      symbol: tr.symbol || tr.sym || '-',
      side: tr.side || (qty >= 0 ? 'long' : 'short'),
      qty: Math.abs(qty),
      entry,
      exit,
      pnl,
      pct,
      openTime: tr.openTime ?? tr.entryTime ?? tr.openedAt ?? null,
      closeTime: tr.closeTime ?? tr.exitTime ?? tr.closedAt ?? tr.time ?? null,
      reason: tr.reason || '',
    };
  });

  const wins = trades.filter((t) => t.pnl > 0);
  const losses = trades.filter((t) => t.pnl < 0);
  const grossWin = wins.reduce((s, t) => s + t.pnl, 0);
  const grossLoss = Math.abs(losses.reduce((s, t) => s + t.pnl, 0));
  const netPnl = equity - startBal;
  const netPct = startBal > 0 ? (netPnl / startBal) * 100 : 0;
  const winRate = trades.length ? (wins.length / trades.length) * 100 : 0;
  const profitFactor = grossLoss > 0 ? grossWin / grossLoss : (grossWin > 0 ? Infinity : 0);
  const avgWin = wins.length ? grossWin / wins.length : 0;
  const avgLoss = losses.length ? -grossLoss / losses.length : 0;
  const bestTrade = trades.length ? Math.max(...trades.map((t) => t.pnl)) : 0;
  const worstTrade = trades.length ? Math.min(...trades.map((t) => t.pnl)) : 0;

  let peak = startBal, cur = startBal, maxDdPct = 0;
  for (const tr of trades) {
    cur += tr.pnl;
    if (cur > peak) peak = cur;
    const dd = peak > 0 ? ((peak - cur) / peak) * 100 : 0;
    if (dd > maxDdPct) maxDdPct = dd;
  }

  return {
    id: 'rp_' + Date.now(),
    createdAt: Date.now(),
    title: meta.title || `Replay Session - ${new Date().toLocaleDateString()}`,
    notes: '',
    stats: {
      startBal, equity, netPnl, netPct,
      totalTrades: trades.length, wins: wins.length, losses: losses.length,
      winRate, profitFactor, avgWin, avgLoss, bestTrade, worstTrade, maxDdPct,
    },
    trades,
  };
}

function downloadFile(name, content, mime) {
  const blob = new Blob([content], { type: mime });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

function toCsv(report) {
  const hdr = ['Symbol', 'Side', 'Qty', 'Entry', 'Exit', 'PnL', 'Return%', 'Opened', 'Closed', 'Reason'];
  const rows = report.trades.map((t) => [
    t.symbol, t.side, t.qty, t.entry, t.exit, t.pnl.toFixed(2),
    t.pct != null ? t.pct.toFixed(2) : '', fmtTime(t.openTime), fmtTime(t.closeTime), t.reason,
  ].map((v) => `"${String(v ?? '').replace(/"/g, '""')}"`).join(','));
  return [hdr.join(','), ...rows].join('\n');
}

let activeTab = 'saved';
let current = null;

function renderPanel() {
  const sec = document.getElementById('replay-report');
  const body = document.getElementById('rp-rep-body');
  const tabs = document.getElementById('rp-rep-tabs');
  if (!sec || !body || !tabs) return;

  const saved = loadReports();
  const isSaved = current && saved.some((r) => r.id === current.id);
  const s = current?.stats;

  tabs.innerHTML = `
    ${current ? `<button data-tab="current" class="${activeTab==='current'?'on':''}">Current session</button>` : ''}
    <button data-tab="saved" class="${activeTab==='saved'?'on':''}">Saved reports (${saved.length})</button>
  `;
  tabs.querySelectorAll('[data-tab]').forEach((b) => {
    b.onclick = () => { activeTab = b.dataset.tab; renderPanel(); };
  });

  if (activeTab === 'current' && current) {
    body.innerHTML = `
      <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:10px;">
        <input id="rp-rep-title" value="${esc(current.title)}" placeholder="Session title..." style="flex:1;min-width:200px;padding:5px 8px;background:var(--panel-2,#1c212c);color:inherit;border:1px solid var(--border,#2a3040);border-radius:4px;font-size:12px;">
        <button id="rp-rep-save" class="tb-btn" style="padding:4px 10px;background:var(--accent,#3b82f6);color:#fff;border-radius:4px;">${isSaved ? 'Update Saved' : 'Save Report'}</button>
        <button id="rp-rep-csv" class="tb-btn" style="padding:4px 8px;border:1px solid var(--border,#2a3040);border-radius:4px;">CSV</button>
        <button id="rp-rep-json" class="tb-btn" style="padding:4px 8px;border:1px solid var(--border,#2a3040);border-radius:4px;">JSON</button>
      </div>
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:6px;margin-bottom:10px;">
        ${[
          ['Net P&L', fmtMoney(s.netPnl, true), s.netPnl >= 0 ? 'var(--up,#22c55e)' : 'var(--down,#ef4444)'],
          ['Return', fmtPct(s.netPct, true), s.netPct >= 0 ? 'var(--up,#22c55e)' : 'var(--down,#ef4444)'],
          ['Ending Equity', fmtMoney(s.equity), ''],
          ['Trades', `${s.totalTrades} (${s.wins}W / ${s.losses}L)`, ''],
          ['Win Rate', fmtPct(s.winRate), ''],
          ['Profit Factor', s.profitFactor === Infinity ? '&infin;' : s.profitFactor.toFixed(2), ''],
          ['Avg Win / Loss', `${fmtMoney(s.avgWin, true)} / ${fmtMoney(s.avgLoss)}`, ''],
          ['Max Drawdown', fmtPct(s.maxDdPct), 'var(--down,#ef4444)'],
        ].map(([k, v, col]) => `
          <div style="padding:6px 8px;background:var(--panel-2,#1c212c);border:1px solid var(--border,#2a3040);border-radius:4px;">
            <div style="font-size:10px;color:var(--muted,#9ca3af);">${k}</div>
            <div style="font-size:13px;font-weight:600;${col ? 'color:'+col : ''}">${v}</div>
          </div>`).join('')}
      </div>
      ${current.trades.length ? `
        <table style="width:100%;border-collapse:collapse;font-size:12px;">
          <thead>
            <tr style="text-align:left;color:var(--muted,#9ca3af);border-bottom:1px solid var(--border,#2a3040);">
              <th style="padding:5px;">Symbol</th><th style="padding:5px;">Side</th><th style="padding:5px;">Qty</th>
              <th style="padding:5px;">Entry</th><th style="padding:5px;">Exit</th><th style="padding:5px;">P&amp;L</th>
              <th style="padding:5px;">Return</th><th style="padding:5px;">Opened</th><th style="padding:5px;">Closed</th>
            </tr>
          </thead>
          <tbody>
            ${current.trades.map((tr, idx) => `
              <tr data-trade-idx="${idx}" title="Click to jump to trade on chart" style="border-bottom:1px solid var(--border,#2a3040);cursor:pointer;">
                <td style="padding:5px;font-weight:600;">${esc(tr.symbol)}</td>
                <td style="padding:5px;text-transform:uppercase;">${esc(tr.side)}</td>
                <td style="padding:5px;">${tr.qty}</td>
                <td style="padding:5px;">${tr.entry ? tr.entry.toFixed(2) : '-'}</td>
                <td style="padding:5px;">${tr.exit ? tr.exit.toFixed(2) : '-'}</td>
                <td style="padding:5px;font-weight:600;color:${tr.pnl>=0?'var(--up,#22c55e)':'var(--down,#ef4444)'};">${fmtMoney(tr.pnl, true)}</td>
                <td style="padding:5px;color:${(tr.pct??0)>=0?'var(--up,#22c55e)':'var(--down,#ef4444)'};">${tr.pct != null ? fmtPct(tr.pct, true) : '-'}</td>
                <td style="padding:5px;color:var(--muted,#9ca3af);">${fmtTime(tr.openTime)}</td>
                <td style="padding:5px;color:var(--muted,#9ca3af);">${fmtTime(tr.closeTime)}</td>
              </tr>`).join('')}
          </tbody>
        </table>` : '<div style="color:var(--muted,#9ca3af);font-size:12px;padding:8px 0;">No closed trades recorded in this session.</div>'}
    `;

    body.querySelector('#rp-rep-save')?.addEventListener('click', () => {
      current.title = body.querySelector('#rp-rep-title').value.trim() || current.title;
      const list = loadReports().filter((x) => x.id !== current.id);
      list.unshift(current);
      saveReports(list);
      renderPanel();
    });
    body.querySelector('#rp-rep-csv')?.addEventListener('click', () => downloadFile(`${current.id}.csv`, toCsv(current), 'text/csv'));
    body.querySelector('#rp-rep-json')?.addEventListener('click', () => downloadFile(`${current.id}.json`, JSON.stringify(current, null, 2), 'application/json'));
    body.querySelectorAll('[data-trade-idx]').forEach((row) => {
      row.onclick = () => {
        const tr = current?.trades?.[Number(row.dataset.tradeIdx)];
        if (tr) window.__reviewReplayTrade?.(tr);
      };
    });
  } else {
    body.innerHTML = saved.length ? saved.map((r) => `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;padding:8px 10px;margin-bottom:6px;background:var(--panel-2,#1c212c);border:1px solid var(--border,#2a3040);border-radius:4px;">
        <div>
          <div style="font-weight:600;font-size:12px;">${esc(r.title)}</div>
          <div style="font-size:11px;color:var(--muted,#9ca3af);">${fmtTime(r.createdAt)} &middot; ${r.stats.totalTrades} trades &middot; Win rate ${fmtPct(r.stats.winRate)} &middot; Net <span style="color:${r.stats.netPnl>=0?'var(--up,#22c55e)':'var(--down,#ef4444)'}">${fmtMoney(r.stats.netPnl, true)} (${fmtPct(r.stats.netPct, true)})</span></div>
        </div>
        <div style="display:flex;gap:6px;">
          <button data-open="${r.id}" class="tb-btn" style="padding:3px 8px;border:1px solid var(--border,#2a3040);border-radius:4px;">Open</button>
          <button data-del="${r.id}" class="tb-btn" style="padding:3px 8px;border:1px solid var(--border,#2a3040);border-radius:4px;color:var(--down,#ef4444);">Delete</button>
        </div>
      </div>`).join('') : '<div style="color:var(--muted,#9ca3af);font-size:12px;padding:12px 0;">No saved replay reports yet. Finish a Bar Replay session and click "Save Report".</div>';

    body.querySelectorAll('[data-open]').forEach((b) => {
      b.onclick = () => { current = loadReports().find((x) => x.id === b.dataset.open) || null; activeTab = 'current'; renderPanel(); };
    });
    body.querySelectorAll('[data-del]').forEach((b) => {
      b.onclick = () => { saveReports(loadReports().filter((x) => x.id !== b.dataset.del)); renderPanel(); };
    });
  }
}

export function openReplayReportModal(report = null) {
  if (report && !((report.trades && report.trades.length > 0) || (report.stats?.totalTrades > 0))) return;
  const sec = document.getElementById('replay-report');
  if (!sec) return;
  if (report) { current = report; activeTab = 'current'; }
  else if (!current) { activeTab = 'saved'; }
  sec.hidden = false;
  renderPanel();
  window.dispatchEvent(new Event('resize'));
}

export function closeReplayReportPanel() {
  const sec = document.getElementById('replay-report');
  if (sec) sec.hidden = true;
  window.dispatchEvent(new Event('resize'));
}

window.__openReplayReports = () => {
  const sec = document.getElementById('replay-report');
  if (sec && !sec.hidden) closeReplayReportPanel();
  else openReplayReportModal(null);
};

document.getElementById('rp-rep-close')?.addEventListener('click', closeReplayReportPanel);
document.getElementById('rp-top-reports')?.addEventListener('click', () => window.__openReplayReports());
document.getElementById('rp-reports-btn')?.addEventListener('click', () => openReplayReportModal(null));
