// Saved layouts, indicator templates and drawing templates (#43) in the real app, offline.
// Run: node test/templates.e2e.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const file = fileURLToPath(import.meta.url);
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

if (!process.versions.electron) {
  const { createRequire } = await import('node:module');
  const { spawn } = await import('node:child_process');
  const { startServer } = await import('../server.mjs');
  const electron = process.env.WICKLINE_TEST_ELECTRON || createRequire(import.meta.url)('electron');
  const profile = mkdtempSync(path.join(os.tmpdir(), 'wickline-templates-'));
  const { server, port } = await startServer({ port: 0, host: '127.0.0.1' });
  try {
    const env = { ...process.env, WICKLINE_TPL_PROFILE: profile, WICKLINE_TPL_ORIGIN: `http://127.0.0.1:${port}` };
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.NODE_OPTIONS;
    const code = await new Promise((resolve, reject) => {
      const child = spawn(electron, [file], { windowsHide: true, stdio: 'inherit', env });
      const timer = setTimeout(() => { child.kill(); reject(new Error('Template UI checks timed out')); }, 120000);
      child.on('error', (e) => { clearTimeout(timer); reject(e); });
      child.on('exit', (c) => { clearTimeout(timer); resolve(c); });
    });
    assert.equal(code, 0, 'Template UI checks failed');
  } catch (e) {
    console.error(e);
    process.exitCode = 1;
  } finally {
    server.closeAllConnections();
    server.close();
  }
} else {
  const { app, BrowserWindow, session } = await import('electron');
  app.setPath('userData', process.env.WICKLINE_TPL_PROFILE);
  app.commandLine.appendSwitch('lang', 'en-US');
  app.on('window-all-closed', () => {});
  app.whenReady().then(async () => {
    const origin = process.env.WICKLINE_TPL_ORIGIN;
    session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
      const u = new URL(details.url);
      callback({ cancel: u.origin !== origin || (u.pathname.startsWith('/api/') && u.pathname !== '/api/health') });
    });
    const win = new BrowserWindow({ width: 1600, height: 900, show: false,
      webPreferences: { backgroundThrottling: false, offscreen: true } });
    const run = (code) => win.webContents.executeJavaScript(code);
    const errors = [];
    win.webContents.on('console-message', (e) => {
      if (e.level === 'error' && !/Failed to load resource|ERR_ABORTED/.test(e.message)) errors.push(e.message);
    });
    let passed = 0;
    const check = async (name, code) => {
      assert.equal(await run(code), true, name);
      console.log(`  ok ${name}`);
      passed++;
    };
    const pointer = async (selector) => {
      const p = await run(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2}; })()`);
      for (const type of ['mouseMove', 'mouseDown', 'mouseUp']) {
        win.webContents.sendInputEvent({ type, x: Math.round(p.x), y: Math.round(p.y), button: 'left', clickCount: 1 });
      }
      await wait(60);
    };
    const key = async (keyCode, modifiers = []) => {
      for (const type of ['keyDown', 'keyUp']) win.webContents.sendInputEvent({ type, keyCode, modifiers });
      await wait(60);
    };
    const type = async (text) => {
      for (const ch of text) win.webContents.sendInputEvent({ type: 'char', keyCode: ch });
      await wait(60);
    };
    const shot = async (name) => {
      if (!process.env.WICKLINE_TPL_SHOTS) return;
      mkdirSync(process.env.WICKLINE_TPL_SHOTS, { recursive: true });
      await wait(150);
      const image = await win.webContents.capturePage();
      writeFileSync(path.join(process.env.WICKLINE_TPL_SHOTS, `${name}.png`), image.toPNG());
    };
    // Bars for every chart, without the network. The browser's confirm() must never be used (the app asks in its own dialog).
    const fixture = `(() => {
      window.confirm = () => { window.__nativeConfirm = true; return false; };
      for (const v of window.__wickline.views()) {
        v.loadGen++; v.feed?.close(); v.feed = {close(){},canLoadMore:false};
        v.bars = Array.from({length:200}, (_,i) => ({time:1700000000+i*86400,open:100+i,high:104+i,low:98+i,close:102+i,volume:1000}));
        v.meta = {precision:2,tzOffset:0}; v.drawings.setContext(v.state.symbol,v.tf.sec);
        v.renderAll(true); v.showError(null); v.q('.overlay.loading').hidden = true;
      }
      window.V = () => window.__wickline.views();
      window.d = window.V()[0].drawings;
    })()`;
    const save = async (scope, name) => {
      await run(`document.querySelector(${JSON.stringify(`${scope} .tpl-save input`)}).focus()`);
      await type(name);
      // A real Enter: key down, its character (which submits the form), key up.
      win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Return' });
      win.webContents.sendInputEvent({ type: 'char', keyCode: '\r' });
      win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Return' });
      await wait(80);
    };
    const ready = async () => {
      for (let i = 0; i < 100 && !await run(`!!window.__wickline?.views().length`); i++) await wait(30);
      await run(fixture);
      await wait(200);
    };
    try {
      await win.loadURL(`${origin}/?e2e#s=YAHOO:AAPL&tf=1D`);
      await ready();

      // --- Saved layouts ------------------------------------------------------------------------
      await pointer('#layout-btn');
      await check('the Layout menu has an empty Saved layouts list and a name box', `!document.querySelector('#layout-menu').hidden
        && document.querySelector('#layout-menu').textContent.includes('Saved layouts')
        && !!document.querySelector('#layout-menu .tpl-empty') && !!document.querySelector('#layout-menu .tpl-save input')`);
      await run(`V()[0].setChartType('line')`);
      const before = await run(`JSON.stringify(V()[0].state.indicators.map(i => i.type))`);
      await save('#layout-menu', 'One line');
      await check('typing a name and Enter saves the layout and lists it', `[...document.querySelectorAll('#layout-menu .tpl-name')].map(e => e.textContent).join() === 'One line'`);
      await shot('layout-menu');
      await run(`document.querySelector('#layout-menu [data-layout="2h"]').click()`);
      await run(fixture);
      await run(`V()[0].setChartType('bars'); V()[0].setIndicators([])`);
      await check('the charts changed after saving', `V().length === 2 && V()[0].state.chartType === 'bars' && V()[0].state.indicators.length === 0`);
      await pointer('#layout-btn');
      await pointer('#layout-menu [data-tpl-apply]');
      await run(fixture);
      await check('loading it brings back the grid, chart type and indicators', `V().length === 1 && V()[0].state.chartType === 'line'
        && JSON.stringify(V()[0].state.indicators.map(i => i.type)) === ${JSON.stringify(before)} && document.querySelector('#layout-menu').hidden`);
      await wait(250);
      await check('the loaded layout becomes the saved workspace (it survives a restart)', `(() => { const w = JSON.parse(localStorage.getItem('wickline.workspace') || '{}');
        return w.layout === '1' && w.charts?.[0]?.chartType === 'line'; })()`);
      await pointer('#layout-btn');
      await save('#layout-menu', 'one LINE');
      await check('saving over a name asks in the app\'s own dialog, with Replace focused', `!!document.querySelector('.confirm-modal') && document.querySelector('.confirm-modal [data-confirm="yes"]').textContent === 'Replace'
        && document.activeElement === document.querySelector('.confirm-modal [data-confirm="yes"]')`);
      await shot('confirm-replace');
      await pointer('.confirm-modal [data-confirm="yes"]');
      await check('Replace replaces it instead of adding another, and the menu stays open', `document.querySelectorAll('#layout-menu .tpl-row').length === 1
        && document.querySelector('#layout-menu .tpl-name').textContent === 'one LINE' && !document.querySelector('#layout-menu').hidden && !document.querySelector('.confirm-modal')`);
      await pointer('#layout-menu [data-tpl-del]');
      await check('× asks before deleting, with a red Delete button', `!!document.querySelector('.confirm-modal .btn-danger') && document.querySelector('.confirm-msg').textContent.includes('one LINE')`);
      await shot('confirm-delete');
      await key('Escape');
      await check('Escape cancels: the layout and the open menu stay', `!document.querySelector('.confirm-modal') && document.querySelectorAll('#layout-menu .tpl-row').length === 1 && !document.querySelector('#layout-menu').hidden`);
      await pointer('#layout-menu [data-tpl-del]');
      await pointer('.confirm-modal [data-confirm="no"]');
      await check('Cancel keeps it too', `!document.querySelector('.confirm-modal') && document.querySelectorAll('#layout-menu .tpl-row').length === 1`);
      await pointer('#layout-menu [data-tpl-del]');
      await key('Return');
      await check('Enter confirms: × deletes the saved layout', `!document.querySelector('.confirm-modal') && document.querySelectorAll('#layout-menu .tpl-row').length === 0 && !!document.querySelector('#layout-menu .tpl-empty')`);
      await key('Escape');
      await run(`document.querySelector('#layout-menu').hidden = true`);

      // --- Indicator templates ----------------------------------------------------------------
      await run(`V()[0].setIndicators([{type:'ema',params:{length:50,source:'close'},colors:{ma:'#ff0000'}},{type:'rsi',params:{length:7,source:'close'}}])`);
      await pointer('#ind-btn');
      await run(`document.querySelector('#ind-cats [data-cat="Templates"]').click()`);
      await check('the Indicators dialog has a Templates tab', `!document.querySelector('#ind-modal').hidden && !!document.querySelector('#ind-list .tpl-save') && !!document.querySelector('#ind-list .tpl-empty')`);
      await save('#ind-list', 'EMA + RSI');
      await check('saving lists the template with its indicators', `document.querySelector('#ind-list .tpl-name')?.textContent === 'EMA + RSI'
        && document.querySelector('#ind-list .tpl-apply small').textContent.includes('RSI')`);
      await shot('indicator-templates');
      const ids = await run(`JSON.stringify(V()[0].state.indicators.map(i => i.id))`);
      await run(`V()[0].setIndicators([{type:'macd',params:{}}])`);
      await pointer('#ind-list [data-tpl-apply]');
      await check('applying replaces the chart\'s indicators with the saved set and settings', `(() => {
        const list = V()[0].state.indicators;
        return list.length === 2 && list[0].type === 'ema' && list[0].params.length === 50 && list[0].colors.ma === '#ff0000'
          && list[1].type === 'rsi' && list[1].params.length === 7 && document.querySelector('#ind-modal').hidden
          && list.every(i => !${ids}.includes(i.id)) && V()[0].live.size === 2;
      })()`);
      await pointer('#ind-btn');
      await run(`document.querySelector('#ind-cats [data-cat="Templates"]').click()`);
      await pointer('#ind-list [data-tpl-del]');
      await pointer('.confirm-modal [data-confirm="yes"]');
      await check('× then Delete removes an indicator template; the dialog stays open', `!!document.querySelector('#ind-list .tpl-empty') && !document.querySelector('#ind-modal').hidden`);
      await run(`document.querySelector('#ind-modal').hidden = true`);

      // --- Drawing templates ------------------------------------------------------------------
      await run(`d.setTool('hline'); d.handleClick({point:{x:200,y:200}})`);
      await check('a placed drawing is selected and its toolbar has a templates button', `!!d.selected && !document.querySelector('.draw-bar').hidden && !document.querySelector('.draw-bar [data-db="tpl"]').hidden`);
      await run(`d.updateSelected({color:'#F23645', style:'dashed', width:5})`);
      await pointer('.draw-bar [data-db="tpl"]');
      await check('the button opens the style templates for that tool', `!!document.querySelector('.tpl-pop.tpl-draw:not([hidden])') && document.querySelector('.tpl-pop .pop-title').textContent.includes('Horizontal')`);
      await run(`document.querySelector('.tpl-pop .tpl-save input').focus()`);
      await key('Delete');
      await check('keys typed in the name box don\'t reach the chart (Delete keeps the drawing)', `d.items.length === 1 && !!d.selected`);
      await save('.tpl-pop', 'Red dashed');
      await check('saving lists the style with its color', `document.querySelector('.tpl-pop .tpl-name')?.textContent === 'Red dashed' && !!document.querySelector('.tpl-pop .tpl-swatch')`);
      await shot('drawing-templates');
      await pointer('.tpl-pop [data-tpl-default="set"]');
      await check('"Use for new drawings" stores a default and offers a reset', `!!document.querySelector('.tpl-pop [data-tpl-default="reset"]')`);
      await key('Escape');
      await run(`d.select(null); d.setTool('hline'); d.handleClick({point:{x:200,y:300}})`);
      await check('a new drawing of that tool starts with the default look', `(() => { const x = d.items[1]; return x.color === '#F23645' && x.style === 'dashed' && x.width === 5; })()`);
      await run(`d.updateSelected({color:'#2962FF', style:'solid', width:1})`);
      await pointer('.draw-bar [data-db="tpl"]');
      await pointer('.tpl-pop [data-tpl-apply]');
      await check('applying a style template restyles the selected drawing and closes', `(() => { const x = d.selected; return x.color === '#F23645' && x.style === 'dashed' && x.width === 5 && document.querySelector('.tpl-pop').hidden; })()`);
      await check('applying a style is one undo step', `d.undo() && d.selected.width === 1 && d.redo() && d.selected.width === 5`);
      await pointer('.draw-bar [data-db="tpl"]');
      await pointer('.tpl-pop [data-tpl-default="reset"]');
      await key('Escape');
      await run(`d.select(null); d.setTool('hline'); d.handleClick({point:{x:200,y:400}})`);
      await check('after Reset default new drawings use the standard look again', `(() => { const x = d.items[2]; return x.color === '#FF9800' && x.width === undefined && x.style === undefined; })()`);
      await run(`d.select(d.items[0].id)`);
      await pointer('.draw-bar [data-db="tpl"]');
      await pointer('.tpl-pop [data-tpl-del]');
      await pointer('.confirm-modal [data-confirm="no"]');
      await check('cancelling a style delete keeps the popover and the style', `!document.querySelector('.tpl-pop').hidden && document.querySelectorAll('.tpl-pop .tpl-row').length === 1`);
      await run(`d.select(null)`);
      await check('deselecting closes the popover', `document.querySelector('.tpl-pop').hidden`);

      // --- Everything persists ----------------------------------------------------------------
      await pointer('#layout-btn');
      await save('#layout-menu', 'Keep me');
      await win.loadURL(`${origin}/?e2e#s=YAHOO:AAPL&tf=1D`);
      await ready();
      await pointer('#layout-btn');
      await check('saved layouts and drawing styles are still there after a reload', `[...document.querySelectorAll('#layout-menu .tpl-name')].some(e => e.textContent === 'Keep me')
        && JSON.parse(localStorage.getItem('wickline.drawingTemplates')).some(e => e.name === 'Red dashed' && e.tool === 'hline')`);

      // --- The app's other questions use the same in-app dialog --------------------------------
      await run(`window.d = V()[0].drawings; d.setTool('hline'); d.handleClick({point:{x:200,y:200}}); d.select(null)`);
      await pointer('#clear-drawings');
      await check('Clear all drawings asks in the app dialog with Remove', `document.querySelector('.confirm-modal [data-confirm="yes"]')?.textContent === 'Remove'`);
      await pointer('.confirm-modal [data-confirm="no"]');
      await check('...Cancel keeps the drawings', `!document.querySelector('.confirm-modal') && d.items.length > 0`);
      await pointer('#clear-drawings');
      await pointer('.confirm-modal [data-confirm="yes"]');
      await check('...Remove clears them', `!document.querySelector('.confirm-modal') && d.items.length === 0`);
      await pointer('#ed-btn');
      await run(`(() => { const t = document.querySelector('#ed-text'); t.value += '\\n// edited'; t.dispatchEvent(new Event('input', {bubbles:true})); })()`);
      const code = await run(`document.querySelector('#ed-text').value`);
      await pointer('#ed-new');
      await pointer('#ed-new-menu [data-tpl="1"]');
      await check('a new script over unsaved edits asks with Discard', `document.querySelector('.confirm-modal [data-confirm="yes"]')?.textContent === 'Discard'`);
      await key('Escape');
      await check('...Escape keeps the edits', `!document.querySelector('.confirm-modal') && document.querySelector('#ed-text').value === ${JSON.stringify(code)}`);
      await pointer('#ed-new');
      await pointer('#ed-new-menu [data-tpl="1"]');
      await pointer('.confirm-modal [data-confirm="yes"]');
      await check('...Discard loads the new script', `!document.querySelector('.confirm-modal') && document.querySelector('#ed-text').value !== ${JSON.stringify(code)}`);
      await shot('editor-after-discard');

      await check('the browser\'s native confirm box was never used', `!window.__nativeConfirm`);
      assert.deepEqual(errors, [], 'no application console errors');
      console.log(`templates UI: ${passed} checks passed`);
      win.destroy();
      app.exit(0);
    } catch (e) {
      console.error(e);
      console.error('console errors:', errors);
      await shot('failure');
      win.destroy();
      app.exit(1);
    }
  }).catch((error) => { console.error(error); app.exit(1); });
}
