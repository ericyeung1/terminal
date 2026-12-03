// Offline native Electron settings checks, with a second-process persistence check.
// Run: npm run test:e2e:colors. Optional WICKLINE_COLOR_SHOTS and WICKLINE_COLOR_SCRIPT.
// --preview leaves an isolated synthetic-data window open for manual picker testing.
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const file = fileURLToPath(import.meta.url);
const preview = process.argv.includes('--preview');
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const probe = `indicator('Color picker probe', { overlay: true });
const color = input('Label color', '#000000', { type: 'color' });
input('Ordinary hex text', '#fedcba');
input('Enabled', true);
input('Choice', 'A', { options: ['A', 'B'] });
input('Number', 2, { min: 1, max: 100, step: 1 });
plot(close, { title: 'Color probe', color });
marker(close.map((_, i) => i % 2 === 1), { color, text: '2' });`;

if (!process.versions.electron) {
  const { createRequire } = await import('node:module');
  const { spawn } = await import('node:child_process');
  const { startServer } = await import('../server.mjs');
  const electron = createRequire(import.meta.url)('electron');
  const profile = mkdtempSync(path.join(os.tmpdir(), 'wickline-color-'));
  const { server, port } = await startServer({ port: 0, host: '127.0.0.1' });
  try {
    for (const phase of preview ? ['exercise'] : ['exercise', 'restore']) {
      const code = await new Promise((resolve, reject) => {
        const env = { ...process.env, WICKLINE_COLOR_PROFILE: profile, WICKLINE_COLOR_ORIGIN: `http://127.0.0.1:${port}` };
        delete env.ELECTRON_RUN_AS_NODE;
        delete env.ELECTRON_CRASHPAD_PIPE_NAME;
        const child = spawn(electron, [file, phase, ...(preview ? ['--preview'] : [])], { windowsHide: !preview, stdio: 'inherit', env });
        const timer = preview ? null : setTimeout(() => { child.kill(); reject(new Error(`${phase} timed out`)); }, 120000);
        child.on('error', error => { clearTimeout(timer); reject(error); });
        child.on('exit', code => { clearTimeout(timer); resolve(code); });
      });
      assert.equal(code, 0, `${phase} failed`);
    }
  } catch (error) { console.error(error); process.exitCode = 1; }
  finally { server.closeAllConnections(); server.close(); }
} else {
  const { app, BrowserWindow, session } = await import('electron');
  app.setPath('userData', process.env.WICKLINE_COLOR_PROFILE);
  app.commandLine.appendSwitch('lang', 'en-US');
  app.on('window-all-closed', () => {});
  app.whenReady().then(async () => {
    const origin = process.env.WICKLINE_COLOR_ORIGIN;
    session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
      const u = new URL(details.url);
      callback({ cancel: u.origin !== origin || (u.pathname.startsWith('/api/') && u.pathname !== '/api/health') });
    });
    const win = new BrowserWindow({ width: 1440, height: 960, show: false, webPreferences: { backgroundThrottling: false } });
    if (preview) {
      win.on('page-title-updated', e => e.preventDefault());
      win.setTitle('Wickline · Color picker preview · isolated synthetic data');
    }
    const errors = [];
    win.webContents.on('console-message', event => {
      if (event.level === 'error' && !/Failed to load resource|ERR_ABORTED/.test(event.message)) errors.push(event.message);
    });
    let passed = 0;
    const check = (name, ok) => { assert.ok(ok, name); passed++; console.log(`  ok ${name}`); };
    const run = code => win.webContents.executeJavaScript(code);
    const until = async condition => {
      for (let i = 0; i < 200; i++) { if (await run(condition)) return; await wait(40); }
      throw new Error(`Timed out: ${condition}`);
    };
    const prepare = async () => {
      await until('!!window.__wickline?.views().length');
      await run(`(() => {
        window.v = window.__wickline.views()[0];
        v.loadGen++; v.feed?.close(); v.feed = { close() {}, canLoadMore: false };
        v.state.tf = '1m';
        v.bars = Array.from({ length: 80 }, (_, i) => ({ time: 1795737600 + i * 60,
          open: 100 + i * .12 + Math.sin(i / 5) * 2, high: 101 + i * .12 + Math.sin(i / 5) * 2,
          low: 99 + i * .12 + Math.sin(i / 5) * 2, close: 100.5 + i * .12 + Math.sin(i / 5) * 2, volume: 1000 + i * 20 }));
        v.meta = { precision: 2, tzOffset: 0, name: 'Synthetic picker test data' };
        v.renderAll(true); v.updateTitle(); v.showError(null); v.q('.overlay.loading').hidden = true;
        window.probeEntry = () => [...v.live.values()].find(e => e.inst.scriptId === 'e2e-color-probe');
        window.barEntry = () => [...v.live.values()].find(e => e.inst.scriptId === 'e2e-bar-count');
        window.openColorSettings = e => v.openSettings(e.inst.id, e.row.querySelector('[data-act="settings"]'));
      })()`);
    };
    const settled = () => until('!!probeEntry()?.def && !probeEntry().running && !probeEntry().error && probeEntry().markerData?.length > 0');
    const select = async (key, value) => {
      await run(`(() => { const field = document.querySelector('#ind-settings [data-param="${key}"]'); field.value = ${JSON.stringify(value)}; field.dispatchEvent(new Event('input', { bubbles: true })); })()`);
      await settled();
    };
    const capture = async name => {
      if (!process.env.WICKLINE_COLOR_SHOTS) return;
      mkdirSync(process.env.WICKLINE_COLOR_SHOTS, { recursive: true });
      await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      await wait(120);
      writeFileSync(path.join(process.env.WICKLINE_COLOR_SHOTS, `${name}.png`), (await win.webContents.capturePage()).toPNG());
      if (name === 'bar-count-native-color-control') {
        const rect = await run('(() => { const r = document.querySelector("#ind-settings").getBoundingClientRect(); return { x: Math.max(0, Math.floor(r.x) - 12), y: Math.max(0, Math.floor(r.y) - 12), width: Math.ceil(r.width) + 24, height: Math.ceil(r.height) + 24 }; })()');
        writeFileSync(path.join(process.env.WICKLINE_COLOR_SHOTS, 'bar-count-settings-detail.png'), (await win.webContents.capturePage(rect)).toPNG());
      }
    };
    try {
      await win.loadURL(`${origin}/?e2e`);
      await prepare();
      if (process.argv.includes('restore')) {
        await settled();
        check('a new Electron process restores the saved color', await run('probeEntry().inst.params.in0 === "#123abc"'));
        check('restored marker colors match the saved setting', await run('probeEntry().markerData.every(m => m.color === "#123abc")'));
        await run('openColorSettings(probeEntry())');
        check('restored UI is still a native picker with the selected value', await run('document.querySelector("#ind-settings [data-param=in0]").type === "color" && document.querySelector("#ind-settings [data-param=in0]").value === "#123abc"'));
        check('built-in color customization persists independently', await run('[...v.live.values()].find(e => e.inst.type === "ema").inst.colors.ma === "#9955cc"'));
      } else {
        await run(`(async () => { const { scriptStore } = await import('/js/scripts.js'); scriptStore.save({ id: 'e2e-color-probe', name: 'Color picker probe', code: ${JSON.stringify(probe)} }); v.addScript('e2e-color-probe'); })()`);
        await settled();
        await run('window.builtin = [...v.live.values()].find(e => e.inst.type === "ema"); openColorSettings(builtin)');
        const builtinStyle = await run('(() => { const f = document.querySelector("#ind-settings input[data-color]"); const s = getComputedStyle(f); return [f.type, s.width, s.height, s.padding, s.borderRadius]; })()');
        await capture('builtin-color-control');
        await run('(() => { const f = document.querySelector("#ind-settings input[data-color]"); f.value = "#9955cc"; f.dispatchEvent(new Event("input", { bubbles: true })); })()');
        check('built-in color picker still edits the built-in series', await run('builtin.inst.colors.ma === "#9955cc" && builtin.series[0].api.options().color === "#9955cc"'));
        await run('openColorSettings(probeEntry())');
        const scriptStyle = await run('(() => { const f = document.querySelector("#ind-settings [data-param=in0]"); const s = getComputedStyle(f); return [f.type, s.width, s.height, s.padding, s.borderRadius]; })()');
        check('script picker uses the exact built-in native control and styling', JSON.stringify(builtinStyle) === JSON.stringify(scriptStyle) && scriptStyle[0] === 'color');
        check('default picker is black, not a text field', await run('document.querySelector("#ind-settings [data-param=in0]").value === "#000000"'));
        check('hex-looking ordinary text remains a text field', await run('document.querySelector("#ind-settings [data-param=in1]").type === "text"'));
        check('checkbox, select and number controls keep their types', await run('document.querySelector("#ind-settings [data-param=in2]").type === "checkbox" && document.querySelector("#ind-settings [data-param=in3]").tagName === "SELECT" && document.querySelector("#ind-settings [data-param=in4]").type === "number"'));
        await select('in0', '#16a085');
        check('color selection recalculates marker color immediately', await run('probeEntry().inst.params.in0 === "#16a085" && probeEntry().markerData.every(m => m.color === "#16a085")'));
        check('color selection also recalculates plot color', await run('probeEntry().series[0].api.options().color === "#16a085"'));
        check('script color changes do not alter built-in colors', await run('builtin.inst.colors.ma === "#9955cc"'));
        await until('JSON.parse(localStorage.getItem("wickline.workspace"))?.charts?.some(c => c.indicators.some(i => i.scriptId === "e2e-color-probe" && i.params.in0 === "#16a085"))');
        check('the workspace persists the selected script color', await run('JSON.parse(localStorage.getItem("wickline.workspace")).charts.some(c => c.indicators.some(i => i.scriptId === "e2e-color-probe" && i.params.in0 === "#16a085"))'));
        for (const saved of ['Dark', 'Light', '\"><img src=x onerror=alert(1)>']) {
          await run(`probeEntry().inst.params.in0 = ${JSON.stringify(saved)}; v.computeAndSet(probeEntry())`);
          await settled();
          await run('openColorSettings(probeEntry())');
          check(`legacy/invalid value ${JSON.stringify(saved)} safely renders black`, await run('document.querySelector("#ind-settings [data-param=in0]").value === "#000000" && probeEntry().markerData.every(m => m.color === "#000000")'));
        }
        await run('probeEntry().inst.params.in0 = "  #ABCDEF  "; v.computeAndSet(probeEntry())');
        await settled();
        await run('openColorSettings(probeEntry())');
        check('valid legacy text colors migrate without losing their value', await run('probeEntry().inst.params.in0 === "#abcdef" && document.querySelector("#ind-settings [data-param=in0]").value === "#abcdef"'));
        await run('document.querySelector("#ind-settings [data-act=defaults]").click()');
        await settled();
        await run('openColorSettings(probeEntry())');
        check('Defaults restores black and preserves the native picker', await run('document.querySelector("#ind-settings [data-param=in0]").type === "color" && document.querySelector("#ind-settings [data-param=in0]").value === "#000000"'));
        await select('in0', '#123abc');
        await run('document.querySelector("#ind-settings [data-act=close]").click(); openColorSettings(probeEntry())');
        check('reopening settings retains the selected color', await run('document.querySelector("#ind-settings [data-param=in0]").value === "#123abc"'));
        await capture('script-native-color-control');
        if (process.env.WICKLINE_COLOR_SCRIPT) {
          const code = readFileSync(process.env.WICKLINE_COLOR_SCRIPT, 'utf8');
          await run(`(async () => { const { scriptStore } = await import('/js/scripts.js'); scriptStore.save({ id: 'e2e-bar-count', name: 'Bar Count', code: ${JSON.stringify(code)} }); v.addScript('e2e-bar-count'); })()`);
          await until('!!barEntry()?.def && !barEntry().running && !barEntry().error && barEntry().markerData?.length > 0');
          await run('openColorSettings(barEntry())');
          check('real Bar Count keeps all 11 inputs and color key in7', await run('barEntry().def.params.length === 11 && barEntry().def.params[7].key === "in7" && document.querySelector("#ind-settings [data-param=in7]").type === "color"'));
          check('real Bar Count defaults to black text-only labels', await run('barEntry().inst.params.in7 === "#000000" && barEntry().markerData.every(m => m.size === 0 && m.color === "#000000" && m.text)'));
          await run('window.otherBarParams = JSON.stringify(Object.entries(barEntry().inst.params).filter(([k]) => k !== "in7"))');
          await run('(() => { const f = document.querySelector("#ind-settings [data-param=in7]"); f.value = "#16a085"; f.dispatchEvent(new Event("input", { bubbles: true })); })()');
          await until('!barEntry().running && barEntry().markerData.every(m => m.color === "#16a085")');
          check('real Bar Count colors are updated without changing the count step', await run('barEntry().inst.params.in1 === 2 && barEntry().markerData.every(m => Number(m.text) % 2 === 0)'));
          check('all other Bar Count parameters survive a color change', await run('JSON.stringify(Object.entries(barEntry().inst.params).filter(([k]) => k !== "in7")) === otherBarParams'));
          // Hide only the synthetic probe via the real legend action for a clean Bar Count preview.
          await run('probeEntry().row.querySelector("[data-act=eye]").click(); openColorSettings(barEntry())');
          await capture('bar-count-native-color-control');
          if (!preview) await run('probeEntry().row.querySelector("[data-act=eye]").click()');
        }
        await until('JSON.parse(localStorage.getItem("wickline.workspace"))?.charts?.some(c => c.indicators.some(i => i.scriptId === "e2e-color-probe" && i.params.in0 === "#123abc"))');
      }
      check('no application console errors', errors.length === 0);
      session.defaultSession.flushStorageData();
      await session.defaultSession.cookies.flushStore();
      console.log(`color inputs Electron ${process.argv.includes('restore') ? 'restore' : 'exercise'}: ${passed} passed`);
      if (preview) {
        if (process.env.WICKLINE_COLOR_SCRIPT) await run('v.removeIndicator(probeEntry().inst.id); openColorSettings(barEntry())');
        win.on('closed', () => app.exit(0));
        win.show(); win.focus();
        assert.ok(win.isVisible(), 'the manual preview window must be visible');
        console.log(`PREVIEW READY: isolated profile ${process.env.WICKLINE_COLOR_PROFILE}; synthetic data only; close the window to stop.`);
      }
      else { win.destroy(); app.exit(0); }
    } catch (error) { console.error(error); if (errors.length) console.error(errors.join('\n')); win.destroy(); app.exit(1); }
  }).catch(error => { console.error(error); app.exit(1); });
}
