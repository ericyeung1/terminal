import fs from 'node:fs';
let rr = fs.readFileSync('public/js/replay-report.js', 'utf8');

const anchor = `export function openReplayReportModal(report = null) {
  const sec = document.getElementById('replay-report');
  if (!sec) return;`;

const replacement = `export function openReplayReportModal(report = null) {
  if (report && !((report.trades && report.trades.length > 0) || (report.totalTrades > 0))) return;
  const sec = document.getElementById('replay-report');
  if (!sec) return;`;

if (!rr.includes(anchor)) throw new Error('Could not find openReplayReportModal anchor in public/js/replay-report.js');
rr = rr.replace(anchor, replacement);
fs.writeFileSync('public/js/replay-report.js', rr, 'utf8');
console.log('Updated openReplayReportModal to skip when 0 trades');
