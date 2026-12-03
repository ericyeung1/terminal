// Offline toolbar checks with real Electron input. Run: node test/drawing-history.e2e.mjs.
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
  const profile = mkdtempSync(path.join(os.tmpdir(), 'wickline-drawing-history-'));
  const { server, port } = await startServer({ port: 0, host: '127.0.0.1' });
  try {
    const env = { ...process.env, WICKLINE_HISTORY_PROFILE: profile, WICKLINE_HISTORY_ORIGIN: `http://127.0.0.1:${port}` };
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.NODE_OPTIONS;
    const code = await new Promise((resolve, reject) => {
      const child = spawn(electron, [file], { windowsHide: true, stdio: 'inherit', env });
      const timer = setTimeout(() => { child.kill(); reject(new Error('Drawing history UI checks timed out')); }, 90000);
      child.on('error', (e) => { clearTimeout(timer); reject(e); });
      child.on('exit', (code) => { clearTimeout(timer); resolve(code); });
    });
    assert.equal(code, 0, 'Drawing history UI checks failed');
  } catch (e) {
    console.error(e);
    process.exitCode = 1;
  } finally {
    server.closeAllConnections();
    server.close();
  }
} else {
  const { app, BrowserWindow, session } = await import('electron');
  app.setPath('userData', process.env.WICKLINE_HISTORY_PROFILE);
  app.commandLine.appendSwitch('lang', 'en-US');
  app.on('window-all-closed', () => {});
  app.whenReady().then(async () => {
    const origin = process.env.WICKLINE_HISTORY_ORIGIN;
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
      await wait(50);
    };
    const key = async (keyCode, modifiers = []) => {
      for (const type of ['keyDown', 'keyUp']) win.webContents.sendInputEvent({ type, keyCode, modifiers });
      await wait(50);
    };
    const shot = async (name) => {
      if (!process.env.WICKLINE_HISTORY_SHOTS) return;
      mkdirSync(process.env.WICKLINE_HISTORY_SHOTS, { recursive: true });
      await wait(150);
      const image = await win.webContents.capturePage();
      assert.equal(image.isEmpty(), false);
      writeFileSync(path.join(process.env.WICKLINE_HISTORY_SHOTS, `${name}.png`), image.toPNG());
    };
    const fixture = `(() => {
      for (const v of window.__wickline.views()) {
        v.loadGen++; v.feed?.close(); v.feed = {close(){},canLoadMore:false};
        v.bars = Array.from({length:200}, (_,i) => ({time:1700000000+i*86400,open:100+i,high:104+i,low:98+i,close:102+i,volume:1000}));
        v.meta = {precision:2,tzOffset:0}; v.drawings.setContext(v.state.symbol,v.tf.sec);
        v.renderAll(true); v.showError(null); v.q('.overlay.loading').hidden = true;
      }
      window.d = window.__wickline.views()[0].drawings;
    })()`;
    try {
      await win.loadURL(`${origin}/?e2e#s=YAHOO:AAPL&tf=1D`);
      for (let i = 0; i < 100 && !await run(`!!window.__wickline?.views().length`); i++) await wait(30);
      await run(fixture);
      await wait(200);
      await check('empty history disables both buttons', `document.querySelector('#undo-btn').disabled && document.querySelector('#redo-btn').disabled`);
      await check('buttons fit between layout and log with matching hit areas', `(() => {
        const [l,u,r,g] = ['layout-btn','undo-btn','redo-btn','log-btn'].map(id => document.getElementById(id).getBoundingClientRect());
        return l.right <= u.left && u.right <= r.left && r.right <= g.left && u.width === 34 && r.width === 34 && u.height === 34 && u.y === g.y;
      })()`);
      await run(`d.setTool('hline'); d.handleClick({point:{x:180,y:160}})`);
      await check('placing enables undo only', `!document.querySelector('#undo-btn').disabled && document.querySelector('#redo-btn').disabled && d.items.length === 1`);
      await shot('ready-before-undo');
      await pointer('#undo-btn');
      await check('real undo click removes the drawing and enables redo', `d.items.length === 0 && document.querySelector('#undo-btn').disabled && !document.querySelector('#redo-btn').disabled`);
      await pointer('#redo-btn');
      await check('real redo click restores the drawing', `d.items.length === 1 && !document.querySelector('#undo-btn').disabled && document.querySelector('#redo-btn').disabled`);
      await key('Z', ['control']);
      await check('keyboard undo updates the buttons', `d.items.length === 0 && document.querySelector('#undo-btn').disabled && !document.querySelector('#redo-btn').disabled`);
      await key('Y', ['control']);
      await check('keyboard redo updates the buttons', `d.items.length === 1 && !document.querySelector('#undo-btn').disabled && document.querySelector('#redo-btn').disabled`);
      await run(`d.select(d.items[0].id); d.updateSelected({color:'#FF0000'})`);
      await pointer('#undo-btn');
      await check('style undo shares the existing history', `d.items[0].color !== '#FF0000' && !document.querySelector('#redo-btn').disabled`);
      await pointer('#redo-btn');
      await check('style redo restores the edit', `d.items[0].color === '#FF0000'`);
      await run(`d.deleteSelected()`);
      await pointer('#undo-btn');
      await check('undo restores a deleted drawing', `d.items.length === 1 && d.items[0].color === '#FF0000'`);
      await run(`d.setTool('trend'); d.handleClick({point:{x:180,y:180}})`);
      await check('unfinished drawing allows cancel via undo and blocks redo', `!!d.pending && !document.querySelector('#undo-btn').disabled && document.querySelector('#redo-btn').disabled`);
      await pointer('#undo-btn');
      await check('undo cancels only the unfinished drawing', `!d.pending && d.items.length === 1 && !document.querySelector('#redo-btn').disabled`);
      await run(`d.setTool('hline'); d.handleClick({point:{x:240,y:240}})`);
      await check('new drawing clears the old redo branch', `d.items.length === 2 && document.querySelector('#redo-btn').disabled`);
      await pointer('#layout-btn');
      await run(`document.querySelector('#layout-menu [data-layout="2h"]').click()`);
      await run(fixture);
      await run(`window.__wickline.views()[1].el.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,button:0}))`);
      await check('switching active charts disables history for the empty chart', `document.querySelector('#undo-btn').disabled && document.querySelector('#redo-btn').disabled`);
      await run(`window.__wickline.views()[0].el.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,button:0}))`);
      await check('returning to the first chart restores its undo state', `!document.querySelector('#undo-btn').disabled && document.querySelector('#redo-btn').disabled`);
      await pointer('#undo-btn');
      await check('only the active chart is changed', `d.items.length === 1 && window.__wickline.views()[1].drawings.items.length === 0`);
      await pointer('#layout-btn');
      await run(`document.querySelector('#layout-menu [data-layout="1"]').click()`);
      for (const theme of ['light','dark']) {
        await pointer('#theme-btn');
        await check(`${theme} theme is applied by the real theme control`, `document.documentElement.dataset.theme === '${theme}'`);
        await check(`${theme} theme keeps native disabled and accessible labels`, `document.querySelector('#undo-btn').getAttribute('aria-label').includes('Undo') && getComputedStyle(document.querySelector('#undo-btn svg')).width === '20px'`);
        await shot(`${theme}-toolbar`);
      }
      win.setSize(420, 760);
      await wait(200);
      await pointer('#more-btn');
      await check('narrow window exposes enabled history in the overflow menu', `!!document.querySelector('#more-menu [data-for="undo-btn"]') && !document.querySelector('#more-menu [data-for="undo-btn"]').disabled && !document.querySelector('#more-menu [data-for="redo-btn"]').disabled`);
      await shot('narrow-menu');
      await pointer('#more-menu [data-for="undo-btn"]');
      await pointer('#more-btn');
      await check('overflow undo uses the same individual history steps', `d.items.length === 1 && d.items[0].color !== '#FF0000'`);
      await pointer('#more-menu [data-for="undo-btn"]');
      await pointer('#more-btn');
      await check('overflow menu mirrors the now empty undo stack', `d.items.length === 0 && document.querySelector('#more-menu [data-for="undo-btn"]').disabled && !document.querySelector('#more-menu [data-for="redo-btn"]').disabled`);
      await key('Y', ['control']);
      await check('open overflow menu stays synchronized after keyboard redo', `!document.querySelector('#more-menu [data-for="undo-btn"]').disabled && d.items.length === 1`);
      assert.deepEqual(errors, [], 'no application console errors');
      console.log(`drawing history UI: ${passed} checks passed`);
      win.destroy();
      app.exit(0);
    } catch (e) {
      console.error(e);
      await shot('failure');
      win.destroy();
      app.exit(1);
    }
  }).catch((error) => { console.error(error); app.exit(1); });
}
