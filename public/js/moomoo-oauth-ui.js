async function refreshMoomooOAuthUi() {
  const connectBtn = document.getElementById('set-moomoo-oauth-connect');
  const disconnectBtn = document.getElementById('set-moomoo-oauth-disconnect');
  const testBtn = document.getElementById('set-moomoo-oauth-test');
  const resEl = document.getElementById('set-moomoo-oauth-result');
  if (!connectBtn) return;
  try {
    const r = await fetch('/api/moomoo-oauth/status');
    const st = await r.json();
    connectBtn.hidden = Boolean(st.connected);
    disconnectBtn.hidden = !st.connected;
    testBtn.hidden = !st.connected;
    if (resEl) {
      resEl.textContent = st.connected
        ? `Connected via OAuth (${st.scope || 'quote:read'}).`
        : 'Not connected. Click "Connect Moomoo" to sign in via OAuth 2.1.';
    }
  } catch (e) {
    if (resEl) resEl.textContent = 'OAuth status unavailable: ' + e.message;
  }
}

function initMoomooOAuthUi() {
  const connectBtn = document.getElementById('set-moomoo-oauth-connect');
  const disconnectBtn = document.getElementById('set-moomoo-oauth-disconnect');
  const testBtn = document.getElementById('set-moomoo-oauth-test');
  const resEl = document.getElementById('set-moomoo-oauth-result');
  if (!connectBtn) return;

  connectBtn.addEventListener('click', () => {
    window.open('/api/moomoo-oauth/login', 'moomoo-oauth', 'width=540,height=720');
  });

  disconnectBtn?.addEventListener('click', async () => {
    await fetch('/api/moomoo-oauth/logout', { method: 'POST' });
    refreshMoomooOAuthUi();
  });

  testBtn?.addEventListener('click', async () => {
    if (resEl) resEl.textContent = 'Testing Moomoo OAuth WebSocket...';
    try {
      const r = await fetch('/api/moomoo-oauth/test');
      const d = await r.json();
      if (resEl) resEl.textContent = d.ok ? 'Connected and authenticated via Moomoo OAuth.' : `Error: ${d.error || 'Failed'}`;
    } catch (e) {
      if (resEl) resEl.textContent = 'Test failed: ' + e.message;
    }
  });

  window.addEventListener('message', (ev) => {
    if (ev.data?.type === 'moomoo-oauth-done') refreshMoomooOAuthUi();
  });

  document.getElementById('settings-btn')?.addEventListener('click', refreshMoomooOAuthUi);
  refreshMoomooOAuthUi();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initMoomooOAuthUi);
} else {
  initMoomooOAuthUi();
}
