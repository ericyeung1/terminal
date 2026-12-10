// Isolated risk and position-size calculator.
(() => {
  const modal = document.getElementById('risk-modal');
  const form = document.getElementById('risk-form');
  const results = document.getElementById('risk-results');
  if (!modal || !form || !results) return;

  const open = () => {
    modal.hidden = false;
    calculate();
  };
  const close = () => { modal.hidden = true; };

  const num = (id) => Number(document.getElementById(id)?.value ?? 0);
  const money = (v) => Number.isFinite(v) ? v.toLocaleString(undefined, { style: 'currency', currency: 'USD', maximumFractionDigits: 2 }) : '—';

  function calculate() {
    const account = num('risk-account');
    const riskPct = num('risk-percent');
    const entry = num('risk-entry');
    const stop = num('risk-stop');
    const target = num('risk-target');
    const multiplier = num('risk-multiplier') || 1;

    const riskAmount = account * (riskPct / 100);
    const stopDistance = Math.abs(entry - stop);
    const rewardDistance = Math.abs(target - entry);
    const units = stopDistance > 0 ? Math.floor(riskAmount / (stopDistance * multiplier)) : 0;
    const positionValue = units * entry * multiplier;
    const potentialProfit = units * rewardDistance * multiplier;
    const actualRisk = units * stopDistance * multiplier;
    const rr = stopDistance > 0 ? rewardDistance / stopDistance : 0;
    const direction = target > entry ? 'Long' : target < entry ? 'Short' : '—';
    const valid = account > 0 && entry > 0 && stop > 0 && target > 0 && stopDistance > 0 && units > 0;

    results.innerHTML = valid ? `
      <div><span>Direction</span><b>${direction}</b></div>
      <div><span>Shares / contracts</span><b>${units.toLocaleString()}</b></div>
      <div><span>Position value</span><b>${money(positionValue)}</b></div>
      <div><span>Planned risk</span><b>${money(riskAmount)}</b></div>
      <div><span>Actual risk</span><b>${money(actualRisk)}</b></div>
      <div><span>Potential profit</span><b class="risk-good">${money(potentialProfit)}</b></div>
      <div><span>Reward : risk</span><b>${rr.toFixed(2)} : 1</b></div>
    ` : `
      <div><span>Status</span><b class="risk-bad">Enter valid account, entry, stop, and target values</b></div>
    `;
  }

  document.getElementById('risk-btn')?.addEventListener('click', (event) => {
    event.stopPropagation();
    open();
  });
  form.addEventListener('input', calculate);
  form.addEventListener('submit', (event) => event.preventDefault());
  modal.addEventListener('mousedown', (event) => { if (event.target === modal) close(); });
  modal.querySelectorAll('.close').forEach((button) => button.addEventListener('click', close));
})();
