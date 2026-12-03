// Offline, real Electron input. No daily entry/profile/port or network market data is used.
// Run: WICKLINE_TEST_ELECTRON=<electron executable> node test/price-axis-actions.e2e.mjs
// Every invocation keeps its own native-* artifacts, including failures and the restored profile.
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const file = fileURLToPath(import.meta.url);
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const base = process.env.WICKLINE_PRICE_AXIS_ARTIFACTS || path.join(os.tmpdir(), 'wickline-price-axis-e2e');
const output = process.env.WICKLINE_PRICE_AXIS_OUTPUT || path.join(base, `native-${new Date().toISOString().replace(/[:.]/g, '-')}-${process.pid}`);
const log = (...args) => {
  const text = args.map((a) => typeof a === 'string' ? a : JSON.stringify(a)).join(' ');
  console.log(text);
  appendFileSync(path.join(output, 'native.log'), text + '\n');
};
const writeJSON = (name, data) => writeFileSync(path.join(output, name), JSON.stringify(data, null, 2) + '\n');

if (!process.versions.electron) {
  const { createRequire } = await import('node:module');
  const { spawn } = await import('node:child_process');
  const { createConnection } = await import('node:net');
  const { startServer } = await import('../server.mjs');
  mkdirSync(base, { recursive: true });
  // Never reuse or clean a prior test profile, even when the caller provides an output path.
  assert.equal(path.resolve(path.dirname(output)), path.resolve(base), 'artifacts must be in the dedicated cache');
  assert.match(path.basename(output), /^native-/);
  mkdirSync(output);
  const profile = path.join(output, 'profile');
  mkdirSync(profile);
  const electron = process.env.WICKLINE_TEST_ELECTRON || createRequire(import.meta.url)('electron');
  const fingerprints = () => Object.fromEntries(['public/js/price-axis-actions.js', 'public/js/chart-view.js', 'public/js/drawings.js', 'public/js/app.js', 'public/css/style.css', 'test/price-axis-actions.e2e.mjs'].map((name) => [name, createHash('sha256').update(readFileSync(new URL('../' + name, import.meta.url))).digest('hex')]));
  const summary = { output, profile, electron, node: process.execPath, started: new Date().toISOString(), before: fingerprints(), phases: [] };
  let server;
  try {
    const privateServer = await startServer({ port: 0, host: '127.0.0.1' });
    server = privateServer.server;
    summary.origin = `http://127.0.0.1:${privateServer.port}`;
    log('Artifacts:', output);
    log('Private server:', summary.origin, 'profile:', profile);
    for (const phase of ['exercise', 'restore']) {
      const env = { ...process.env, WICKLINE_PRICE_AXIS_OUTPUT: output, WICKLINE_PRICE_AXIS_PROFILE: profile, WICKLINE_PRICE_AXIS_ORIGIN: summary.origin };
      delete env.ELECTRON_RUN_AS_NODE;
      delete env.NODE_OPTIONS;
      const phaseResult = { phase, started: new Date().toISOString() };
      const exit = await new Promise((resolve, reject) => {
        const child = spawn(electron, [file, phase], { windowsHide: true, stdio: 'inherit', env });
        phaseResult.pid = child.pid;
        log('Start Electron:', { phase, pid: child.pid });
        const timer = setTimeout(() => {
          phaseResult.timedOut = true;
          // This child is exclusively owned by this invocation; never terminate user processes.
          child.kill();
        }, 180000);
        child.once('error', (error) => { clearTimeout(timer); reject(error); });
        child.once('exit', (code, signal) => { clearTimeout(timer); resolve({ code, signal }); });
      });
      Object.assign(phaseResult, exit, { finished: new Date().toISOString(), exited: true });
      summary.phases.push(phaseResult);
      log('Electron exit:', phaseResult);
      if (phaseResult.timedOut || exit.code !== 0) process.exitCode = 1;
      if (phase === 'exercise' && !existsSync(path.join(output, 'expected.json'))) break;
    }
  } catch (error) {
    summary.error = String(error.stack || error);
    log(summary.error);
    process.exitCode = 1;
  } finally {
    if (server) {
      const port = server.address()?.port;
      server.closeAllConnections();
      await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      summary.serverClosed = !server.listening;
      summary.portReleased = await new Promise((resolve) => {
        const socket = createConnection({ host: '127.0.0.1', port });
        socket.once('connect', () => { socket.destroy(); resolve(false); });
        socket.once('error', (error) => { socket.destroy(); resolve(error.code === 'ECONNREFUSED'); });
        socket.setTimeout(1500, () => { socket.destroy(); resolve(false); });
      });
      if (!summary.serverClosed || !summary.portReleased) process.exitCode = 1;
      log('Private server cleanup:', { port, closed: summary.serverClosed, released: summary.portReleased });
    }
    summary.after = fingerprints();
    summary.sourceChangedDuringRun = JSON.stringify(summary.before) !== JSON.stringify(summary.after);
    if (summary.sourceChangedDuringRun) { process.exitCode = 1; log('FAIL: source changed during native exercise/restore'); }
    summary.finished = new Date().toISOString();
    summary.ok = !process.exitCode && summary.phases.length === 2;
    writeJSON('result.json', summary);
    log('Native price-axis E2E:', summary.ok ? 'PASS' : 'FAIL');
  }
} else {
  const { app, BrowserWindow, session } = await import('electron');
  const phase = process.argv.at(-1);
  const profile = process.env.WICKLINE_PRICE_AXIS_PROFILE;
  app.setPath('userData', profile);
  app.commandLine.appendSwitch('lang', 'en-US');
  app.commandLine.appendSwitch('force-device-scale-factor', '1');
  app.on('window-all-closed', () => {});
  app.whenReady().then(async () => {
    const origin = process.env.WICKLINE_PRICE_AXIS_ORIGIN;
    const denied = new Set();
    session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
      const u = new URL(details.url);
      const cancel = u.origin !== origin || (u.pathname.startsWith('/api/') && u.pathname !== '/api/health');
      if (cancel) denied.add(u.origin + u.pathname);
      callback({ cancel });
    });
    session.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
    const win = new BrowserWindow({ width: 1600, height: 950, x: -10000, y: -10000, show: false, skipTaskbar: true,
      webPreferences: { backgroundThrottling: false } });
    // Keep the compositor alive at a private screen position; hiding a shown native window
    // can suspend capture/resize in Chromium. Unlike offscreen:true, this also supports OS blur.
    win.showInactive();
    const run = (code) => win.webContents.executeJavaScript(code);
    const results = [], errors = [], shots = [];
    let other, held = false, shift = false;
    const check = async (name, value, detail) => {
      const actual = typeof value === 'string' ? await run(value) : value;
      const ok = actual === true;
      if (!ok && detail === undefined) detail = await run(`({moves:window.__axisNativeMoves,actions:window.__wickline?.views().map(v=>({hidden:v.priceAxisActions.root.hidden,menuHidden:v.priceAxisActions.menu.hidden,point:v.priceAxisActions.point?.price,target:v.priceAxisActions.target?.price}))})`).catch(() => null);
      results.push({ name, ok, ...(detail === undefined ? {} : { detail }) });
      log(`${phase}: ${ok ? 'ok' : 'FAIL'} ${name}`, detail === undefined ? '' : detail);
      return ok;
    };
    win.webContents.on('console-message', (event) => {
      if (event.level === 'error' && !/Failed to load resource|ERR_ABORTED|ERR_BLOCKED_BY_CLIENT/.test(event.message)) errors.push(event.message);
    });
    win.webContents.on('render-process-gone', (_event, details) => errors.push(JSON.stringify(details)));
    const until = async (code) => {
      for (let i = 0; i < 150; i++) { if (await run(code)) return; await wait(40); }
      throw new Error('Timed out: ' + code);
    };
    const frame = async () => {
      await wait(60);
      for (let i = 0; ; i++) {
        try { return await win.webContents.capturePage(); }
        catch (error) { if (i === 4 || !/UnknownVizError/.test(String(error))) throw error; await wait(80); }
      }
    };
    const shot = async (name) => {
      const image = await frame();
      assert.equal(image.isEmpty(), false, 'screenshot contains a native frame');
      const target = path.join(output, `${phase}-${name}.png`);
      writeFileSync(target, image.toPNG(), {flag:'wx'});
      shots.push(target);
      log('Screenshot:', target);
    };
    const mouse = (type, p, button = 'left') => {
      if (type === 'mouseDown') held = true;
      if (type === 'mouseUp') held = false;
      win.webContents.sendInputEvent({ type, x: Math.round(p.x), y: Math.round(p.y),
        ...(button === 'none' ? {} : { button }), clickCount: 1,
        modifiers: [...(held ? ['leftbuttondown'] : []), ...(shift ? ['shift'] : [])] });
    };
    const move = async (p) => { mouse('mouseMove', p, 'none'); await wait(65); };
    const center = (selector) => run(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el || !el.getClientRects().length) throw Error('Not visible: ' + ${JSON.stringify(selector)}); const r = el.getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2}; })()`);
    const click = async (p) => {
      if (typeof p === 'string') p = await center(p);
      await move(p);
      mouse('mouseDown', p); mouse('mouseUp', p);
      await wait(80);
    };
    const key = async (keyCode, modifiers = []) => {
      for (const type of ['keyDown', 'keyUp']) win.webContents.sendInputEvent({ type, keyCode, modifiers });
      await wait(60);
    };
    const setShift = (on) => {
      shift = on;
      win.webContents.sendInputEvent({ type: on ? 'keyDown' : 'keyUp', keyCode: 'Shift', modifiers: on ? ['shift'] : [] });
    };
    const text = async (selector, value) => {
      await click(selector); await key('A', ['control']); await win.webContents.insertText(value); await key('Tab');
    };
    const view = (i = 0) => `window.__wickline.views()[${i}]`;
    const a = (i = 0) => `${view(i)}.priceAxisActions`;
    const d = (i = 0) => `${view(i)}.drawings`;
    const fixture = async () => {
      // Only candles/feed metadata are synthetic. Drawings/alerts are never injected or copied.
      await run(`(() => {
        for (const v of window.__wickline.views()) {
          v.loadGen++; v.feed?.close(); v.feed = {close(){},canLoadMore:false};
          const base = v.state.symbol === 'YAHOO:MSFT' ? 300 : 100;
          v.bars = Array.from({length:240},(_,i) => ({time:1700000000+i*v.tf.sec,
            open:base+i*.37,high:base+i*.37+3.12,low:base+i*.37-2.31,close:base+i*.37+1.23,volume:1000+i}));
          v.meta = {precision:v.state.symbol === 'YAHOO:MSFT' ? 2 : 3,tzOffset:0};
          v.main.applyOptions({priceFormat:v.priceFormat()});
          v.drawings.setContext(v.state.symbol,v.tf.sec); v.renderAll(true);
          v.showError(null); v.q('.overlay.loading').hidden=true;
        }
      })()`);
      await frame(); await wait(150);
    };
    const point = (kind = 'main', ratio = .43, i = 0) => run(`(() => {
      const v=${view(i)}, r=v.chartEl.getBoundingClientRect(), pane=v.chart.panes()[${kind === 'sub' ? 1 : 0}];
      if (!pane) throw Error('Missing pane: ${kind}');
      const pr=pane.getHTMLElement().getBoundingClientRect(), w=v.chart.timeScale().width(), left=v.chart.priceScale('left').width();
      const p={x:Math.round(r.left+left+${kind === 'axis' ? 'w+v.chart.priceScale("right").width()*.65' : 'w*.56'}),
        y:Math.round(${kind === 'time' ? 'r.bottom-v.chart.timeScale().height()/2' : `pr.top+pane.getHeight()*${ratio}`})};
      const raw=v.main.coordinateToPrice(p.y-v.chart.panes()[0].getHTMLElement().getBoundingClientRect().top);
      return {...p,price:Number.isFinite(raw)?Number(raw.toFixed(v.meta.precision)):null};
    })()`);
    const hover = async (kind = 'main', ratio = .43, i = 0) => {
      const p = await point(kind, ratio, i);
      await move({ x: p.x - 11, y: p.y + 2 }); await move(p); return p;
    };
    const open = async (ratio = .43, i = 0) => {
      const p = await hover('main', ratio, i);
      await until(`!${a(i)}.root.hidden`);
      const pButton = await run(`(() => {const r=${a(i)}.button.getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
      await click(pButton);
      await until(`!${a(i)}.menu.hidden`);
      return p;
    };
    const choose = async (action, i = 0) => click(`#${await run(`${a(i)}.menu.id`)} [data-price-action="${action}"]`);
    const clearMenu = () => run(`document.activeElement?.blur(); window.__wickline.views().forEach(v=>v.priceAxisActions.close())`);
    const scenario = async (name, fn) => {
      log('Scenario:', phase, name);
      try { await fn(); }
      catch (error) { await check(name + ' completes', false, String(error.stack || error)); await shot(name.replace(/[^a-z0-9]/gi, '-') + '-failure'); }
      finally {
        // Release only our own input when a failed assertion interrupted a native gesture.
        if (held) { mouse('mouseUp', {x:2,y:2}); await wait(60); }
        if (shift) setShift(false);
        await clearMenu();
      }
    };
    try {
      await win.loadURL(`${origin}/?e2e${phase === 'restore' ? '' : '#s=YAHOO:AAPL&tf=1h'}`);
      await until('!!window.__wickline?.views().length');
      // Observe genuine native events for failure diagnostics; never dispatch DOM events.
      await run(`window.__axisNativeMoves=[]; addEventListener('pointermove',e=>{window.__axisNativeMoves.push({x:e.clientX,y:e.clientY,buttons:e.buttons,shift:e.shiftKey});if(window.__axisNativeMoves.length>8)window.__axisNativeMoves.shift()},true)`);
      await fixture();
      win.webContents.focus();
      await check('native input uses a deterministic 1x CSS coordinate space', 'devicePixelRatio === 1', await run('({devicePixelRatio,width:innerWidth,height:innerHeight})'));
      if (phase === 'restore') {
        const expected = JSON.parse(readFileSync(path.join(output, 'expected.json'), 'utf8'));
        await check('restore uses a genuinely different Electron process', process.pid !== expected.pid, { exercise: expected.pid, restore: process.pid });
        const actual = await run(`({symbol:${view()}.state.symbol,tf:${view()}.state.tf,items:${d()}.items,alerts:JSON.parse(localStorage.getItem('wickline.alerts')||'[]')})`);
        await check('second process reads saved symbol/timeframe without exercise hash', actual.symbol === expected.symbol && actual.tf === expected.tf, actual);
        await check('second process restores exact ordinary drawings, ids, prices and styles', JSON.stringify(actual.items) === JSON.stringify(expected.items), actual.items);
        await check('second process restores alerts without reinjecting them', JSON.stringify(actual.alerts) === JSON.stringify(expected.alerts), actual.alerts);
        await check('restored alert is present in the real list and real chart price line', `${view()}.alertLines.some(l=>l.options().price===${expected.alerts[0]?.price}) && !!document.querySelector('#al-rows [data-al-sym="YAHOO:AAPL"]')`);
        await check('restored chart has no stale menu, guide, selection or unfinished gesture', `${a()}.root.hidden && ${a()}.menu.hidden && ${a()}.guide.hidden && !${a()}.point && !${a()}.target && !${d()}.pending && !${d()}.measuring`);
        await click('[data-tab="alerts"]');
        await shot('persisted-hline-alert');
        await hover('axis', .42);
        await check('restored chart accepts genuine native price-axis movement', `!${a()}.root.hidden && Number.isFinite(${a()}.point.price)`);
      } else {
        await scenario('hover geometry', async () => {
          const main = await hover();
          await check('native main-pane move shows plus and main-series precision price', `!${a()}.root.hidden && !${a()}.guide.hidden && ${a()}.point.price === ${main.price} && ${a()}.value.textContent===${view()}.formatPrice(${main.price})`);
          await check('guide spans only the main plot and matches actual pointer coordinate', `(() => { const v=${view()},g=v.priceAxisActions.guide.getBoundingClientRect(),p=v.chart.panes()[0].getHTMLElement().getBoundingClientRect();return Math.abs(g.top-${main.y})<1.1 && Math.abs(g.width-v.chart.timeScale().width())<1 && g.left>=p.left-1;})()`);
          const axis = await hover('axis', .57);
          await check('native right-axis move shows the same main-series coordinate conversion', `!${a()}.root.hidden && ${a()}.point.price===${axis.price}`);
          await run(`if (${view()}.chart.panes().length<2) ${view()}.addIndicator('rsi'); ${view()}.renderAll(false)`); await frame();
          await hover('sub', .55);
          await check('subpane hides plus, guide and remembered point', `${a()}.root.hidden && ${a()}.guide.hidden && !${a()}.point`);
          await hover('main'); await hover('time');
          await check('time axis hides price actions', `${a()}.root.hidden && ${a()}.guide.hidden && !${a()}.point`);
          await hover('main'); await shot('dark-hover');
        });
        await scenario('existing menu ownership', async () => {
          await click('#layout-btn');
          await until(`!document.querySelector('#layout-menu').hidden`);
          // Use the exposed plus below the tall layout popup, not a point behind that popup.
          await open(.94);
          await check('native plus replaces an already-open layout menu instead of stacking menus', `document.querySelector('#layout-menu').hidden && !${a()}.menu.hidden && ${a()}.menu.querySelectorAll('[role="menuitem"]').length===2`);
          await shot('replaces-layout-menu');
          await key('Escape');
        });
        await scenario('frozen hline and editing', async () => {
          await run(`localStorage.setItem('wickline.drawingDefaults',JSON.stringify({hline:{color:'#FF9800',width:3,style:'dashed'}})); ${d()}.setMagnet('strong')`);
          const p = await open(.41);
          await check('native plus click opens precisely the two requested actions', `${a()}.menu.children.length===2 && [...${a()}.menu.querySelectorAll('button')].map(b=>b.dataset.priceAction).join(',')==='alert,hline' && ${a()}.button.getAttribute('aria-expanded')==='true'`);
          const frozen = await run(`${a()}.target.price`);
          await move(await center(`#${await run(`${a()}.menu.id`)} [data-price-action="hline"]`));
          await check('moving into menu freezes the captured precision price', `${a()}.target.price===${p.price} && ${a()}.target.price===${frozen} && ${a()}.point.price===${p.price}`);
          await shot('frozen-dark-menu');
          const count = await run(`${d()}.items.length`), undo = await run(`${d()}._history().undo.length`);
          await choose('hline');
          await check('native hline menu click adds one ordinary selected drawing at frozen price', `${d()}.items.length===${count + 1} && ${d()}.selected?.type==='hline' && ${d()}.selected.p1.price===${frozen} && ${d()}.selected.p2.price===${frozen} && ${d()}.tool==='cursor' && !${d()}.pending`);
          await check('quick hline honors saved default style rather than magnet snapping', `${d()}.selected?.color==='#FF9800' && ${d()}.selected.width===3 && ${d()}.selected.style==='dashed' && ${d()}.magnet==='strong' && !${view()}.bars.some(b=>[b.open,b.high,b.low,b.close].includes(${frozen}))`);
          await check('creation saves immediately and records exactly one history step', `${d()}._history().undo.length===${undo + 1} && JSON.parse(localStorage.getItem('wickline.drawings.YAHOO:AAPL')).at(-1).id===${d()}.selectedId && ${a()}.menu.hidden && ${a()}.root.hidden`);
          await click('#undo-btn');
          await check('one native toolbar undo removes just the quick hline', `${d()}.items.length===${count}`);
          await click('#redo-btn');
          await check('one native toolbar redo restores the same exact frozen hline', `${d()}.items.length===${count + 1} && ${d()}.items.at(-1).p1.price===${frozen}`);
          // Redo intentionally clears selection; native click on the actual line selects it again.
          const linePoint = await run(`(() => {const v=${view()},r=v.chartEl.getBoundingClientRect(),p=v.chart.panes()[0].getHTMLElement().getBoundingClientRect(); return {x:r.left+v.chart.timeScale().width()*.4,y:p.top+v.main.priceToCoordinate(${frozen})};})()`);
          await click(linePoint);
          await check('restored hline is normally hit-test selectable with its drawing toolbar', `${d()}.selected?.type==='hline' && !${view()}.q('.draw-bar').hidden && !${view()}.q('[data-db="edit"]').hidden`);
          await click('.draw-bar [data-db="edit"]');
          await check('ordinary exact-point editor opens with frozen price', `!document.querySelector('.point-editor').hidden && Number(document.querySelector('[data-pe="price"]').value)===${frozen}`);
          const edited = Number((frozen + .217).toFixed(3));
          await text('.point-editor [data-pe="price"]', String(edited));
          await text('.point-editor [data-pe="label"]', 'Native price-axis E2E');
          await click('.point-editor [data-pe="done"]');
          await check('native editor changes price and label on the same ordinary hline', `${d()}.selected.p1.price===${edited} && ${d()}.selected.label==='Native price-axis E2E'`);
          await click('#undo-btn'); await click('#undo-btn');
          await check('normal edit undo returns to original captured price', `${d()}.items.at(-1).p1.price===${frozen} && !${d()}.items.at(-1).label`);
          await click('#redo-btn'); await click('#redo-btn');
          await check('normal edit redo restores edited price and label', `${d()}.items.at(-1).p1.price===${edited} && ${d()}.items.at(-1).label==='Native price-axis E2E'`);
          await shot('ordinary-edited-hline');
        });
        await scenario('Escape priority and real alert', async () => {
          await run(`${d()}.select(${d()}.items[0].id)`);
          const before = await run(`JSON.stringify({items:${d()}.items,selected:${d()}.selectedId,history:[...${d()}._histories]})`);
          await open(.54); await key('Escape');
          await check('first native Escape closes only quick menu, preserving drawing selection/history', await run(`${a()}.menu.hidden`) && before === await run(`JSON.stringify({items:${d()}.items,selected:${d()}.selectedId,history:[...${d()}._histories]})`));
          const p = await open(.62); await choose('alert');
          await check('native alert click opens real modal with exact symbol and 3-decimal frozen price', `!document.querySelector('#alert-modal').hidden && document.querySelector('#al-symbol').textContent==='AAPL' && document.querySelector('#al-price').value===(${p.price}).toFixed(3)`);
          await shot('alert-modal');
          await click('#alert-form button[type="submit"]');
          await check('native alert submission persists exact symbol and frozen price', `document.querySelector('#alert-modal').hidden && JSON.parse(localStorage.getItem('wickline.alerts')).some(x=>x.symbol==='YAHOO:AAPL'&&x.price===${p.price}&&x.active)`);
          await click('[data-tab="alerts"]');
          await check('submitted alert appears in both list and native chart price-line API', `${view()}.alertLines.some(l=>l.options().price===${p.price}) && !!document.querySelector('#al-rows [data-al-sym="YAHOO:AAPL"]')`);
          await shot('alert-list-and-line');
        });
        await scenario('log coordinates and native axis drag', async () => {
          await run(`${view()}.setLogScale(true)`); await frame();
          const p = await hover('main', .35);
          await check('log scale uses the main series logarithmic coordinate conversion', `${view()}.state.logScale && !${a()}.root.hidden && ${a()}.point.price===${p.price}`);
          const p2 = await open(.48); await choose('hline');
          await check('native log-scale hline action uses the frozen logarithmic price', `${d()}.items.at(-1).p1.price===${p2.price}`);
          await shot('log-hline');
          await hover('axis', .48);
          const label = await run(`(() => {const r=${a()}.value.getBoundingClientRect();return {x:r.left+r.width*.6,y:r.top+r.height/2};})()`);
          await check('price text is pointer-transparent rather than a plus-sized input interceptor', `getComputedStyle(${a()}.root).pointerEvents==='none' && getComputedStyle(${a()}.value).pointerEvents==='none' && getComputedStyle(${a()}.button).pointerEvents==='auto'`);
          const before = await run(`Math.abs(${view()}.main.priceToCoordinate(160)-${view()}.main.priceToCoordinate(180))`);
          await move(label); mouse('mouseDown', label);
          for (let n = 1; n <= 8; n++) { mouse('mouseMove', {x:label.x,y:label.y+n*9}); await wait(25); }
          mouse('mouseUp', {x:label.x,y:label.y+72}); await wait(140);
          const after = await run(`Math.abs(${view()}.main.priceToCoordinate(160)-${view()}.main.priceToCoordinate(180))`);
          await check('native drag starting on price text still scales the actual main axis', Number.isFinite(before) && Number.isFinite(after) && Math.abs(before - after) > 1, {before,after});
          await run(`${view()}.setLogScale(false); ${view()}.resetView()`); await frame();
        });
        await scenario('tools measurement replay and no data', async () => {
          await run(`${view()}.setTool('trend')`); await hover();
          await check('selected drawing tool suppresses plus', `${a()}.root.hidden`);
          await click(await point('main', .4)); await hover('main', .5);
          await check('native unfinished trend suppresses plus', `!!${d()}.pending && ${a()}.root.hidden`);
          await key('Escape'); await key('Escape'); await run(`${view()}.setTool('cursor')`);
          setShift(true); await hover('main', .4);
          await check('native Shift hover suppresses plus before measuring', `${a()}.root.hidden`);
          const start = await point('main', .76);
          await move(start); mouse('mouseDown', start);
          // Native pointer capture settles asynchronously; do not synthesize an immediate release.
          await until(`!!${view()}.shiftMeasure.session?.captured`); await frame();
          mouse('mouseUp', start); setShift(false); await hover('main', .5);
          await check('active native Shift measurement suppresses plus', `${d()}.measuring && ${a()}.root.hidden`, await run(`({measuring:${d()}.measuring,session:!!${view()}.shiftMeasure.session,hidden:${a()}.root.hidden})`));
          await click(await point('main', .84)); await key('Escape');
          await run(`${view()}.startReplayPick()`); await hover('main');
          await check('replay candle-pick suppresses plus', `${view()}.replayPick && ${a()}.root.hidden`);
          await key('Escape');
          await run(`window.__savedBars=${view()}.bars; ${view()}.bars=[]; ${view()}.renderAll(false)`); await hover();
          await check('no-data chart never exposes quick actions', `${view()}.bars.length===0 && ${a()}.root.hidden && ${a()}.guide.hidden`);
          await run(`${view()}.bars=window.__savedBars; delete window.__savedBars; ${view()}.renderAll(true)`); await frame();
        });
        await scenario('lifecycle dismissal', async () => {
          await open(); await click('#clock');
          await check('real outside click closes menu and clears captured price', `${a()}.menu.hidden && ${a()}.root.hidden && !${a()}.target && !${a()}.point`);
          // Real OS focus transitions, using only this test's two off-screen native windows.
          win.show(); win.focus(); win.webContents.focus(); await until('document.hasFocus()');
          await run(`window.__axisBlurCount=0; window.addEventListener('blur',()=>window.__axisBlurCount++)`);
          await open();
          other = new BrowserWindow({width:360,height:220,x:-10000,y:-10000,show:false,skipTaskbar:true});
          await other.loadURL('about:blank'); other.show(); other.focus();
          await until('!document.hasFocus() && window.__axisBlurCount>0');
          const focus = {sourceFocused:win.isFocused(),otherFocused:other.isFocused(),blurCount:await run('window.__axisBlurCount')};
          await check('real Electron window blur closes menu and clears frozen target', !focus.sourceFocused && focus.otherFocused && await run(`${a()}.menu.hidden && !${a()}.target && ${a()}.guide.hidden`), focus);
          other.destroy(); other = null; win.focus(); win.webContents.focus(); await until('document.hasFocus()');
          win.webContents.focus(); await clearMenu();
          await open(); await run(`${view()}.setSymbol('YAHOO:MSFT')`);
          await check('symbol switch clears menu before asynchronous load completes', `${a()}.menu.hidden && !${a()}.target && !${a()}.point`);
          await fixture(); await open(); await run(`${view()}.setTimeframe('4h')`);
          await check('timeframe switch clears menu before asynchronous load completes', `${a()}.menu.hidden && !${a()}.target && ${a()}.root.hidden`);
          await fixture(); await open(); await run(`window.__oldMain=${view()}.main; ${view()}.rebuildSeries(); undefined`);
          await check('series rebuild leaves no old-series target or visible menu', `${view()}.main!==window.__oldMain && ${a()}.menu.hidden && !${a()}.target && !${a()}.point`);
          await run(`${view()}.setSymbol('YAHOO:AAPL'); ${view()}.setTimeframe('1h')`); await fixture();
        });
        await scenario('inactive chart and same-symbol sync', async () => {
          await click('#layout-btn'); await click('#layout-menu [data-layout="2h"]');
          await until('window.__wickline.views().length===2');
          await run(`${view(1)}.setSymbol('YAHOO:MSFT')`); await fixture();
          await click(await point('main', .33, 0));
          await check('native main click establishes first chart as active', `${view(0)}.el.classList.contains('active') && !${view(1)}.el.classList.contains('active')`);
          const before0 = await run(`${d(0)}.items.length`), before1 = await run(`${d(1)}.items.length`);
          const p = await open(.47, 1);
          await check('native plus click activates previously inactive chart before action', `${view(1)}.el.classList.contains('active') && !${view(0)}.el.classList.contains('active') && ${a(1)}.target.symbol==='YAHOO:MSFT'`);
          await choose('hline', 1);
          await check('inactive-chart action targets its own symbol without touching first chart', `${d(1)}.items.length===${before1 + 1} && ${d(1)}.items.at(-1).p1.price===${p.price} && ${d(0)}.items.length===${before0}`);
          await run(`${view(1)}.setSymbol('YAHOO:AAPL')`); await fixture();
          const sameCount = await run(`${d(0)}.items.length`);
          const same = await open(.62, 1); await choose('hline', 1);
          await check('same-symbol charts synchronize newly created line without overwriting prior lines', `${d(0)}.items.length===${sameCount + 1} && JSON.stringify(${d(0)}.items)===JSON.stringify(${d(1)}.items) && ${d(0)}.items.at(-1).p1.price===${same.price}`);
          await open(.36, 1);
          await run(`window.__removedActions=${a(1)}; window.__removedView=${view(1)}; undefined`);
          await click('#layout-btn'); await click('#layout-menu [data-layout="1"]');
          await check('layout destruction removes menu, guide, root and stale target', `window.__removedView.destroyed && !window.__removedActions.menu.isConnected && !window.__removedActions.root.isConnected && !window.__removedActions.guide.isConnected && !window.__removedActions.target && document.querySelectorAll('body .price-axis-menu').length===1`);
          await fixture();
        });
        await scenario('themes and narrow viewport', async () => {
          for (const theme of ['light','dark']) {
            if (await run('document.documentElement.dataset.theme') !== theme) await click('#theme-btn');
            await open(.8);
            await check(`${theme} menu is inside viewport with legible nontransparent colors`, `(() => {const r=${a()}.menu.getBoundingClientRect(),s=getComputedStyle(${a()}.menu);return document.documentElement.dataset.theme==='${theme}' && r.left>=0 && r.top>=0 && r.right<=innerWidth && r.bottom<=innerHeight && s.backgroundColor!=='rgba(0, 0, 0, 0)' && s.color!==s.backgroundColor;})()`);
            await shot(`${theme}-menu`); await key('Escape'); await clearMenu();
          }
          for (const width of [420,320]) {
            win.setSize(width,760); await wait(240); await frame();
            await open(.86);
            await check(`${width}px narrow menu stays in viewport with exactly two accessible items`, `(() => {const r=${a()}.menu.getBoundingClientRect(); return r.left>=0 && r.top>=0 && r.right<=innerWidth+.1 && r.bottom<=innerHeight+.1 && ${a()}.menu.querySelectorAll('[role="menuitem"]').length===2;})()`);
            await shot(`narrow-${width}-menu`); await key('Escape'); await clearMenu();
          }
          win.setSize(1600,950); await wait(200); await frame();
        });
        // Capture expected persisted user data only after exercising the actual UI. Restoration never writes it.
        await run(`${view()}.setSymbol('YAHOO:AAPL'); ${view()}.setTimeframe('1h'); ${view()}.setTool('cursor')`);
        await fixture(); await clearMenu(); await wait(260);
        const expected = await run(`({symbol:${view()}.state.symbol,tf:${view()}.state.tf,items:${d()}.items,alerts:JSON.parse(localStorage.getItem('wickline.alerts')||'[]')})`);
        await check('persistence fixture contains real hline and real alert created by native actions', expected.items.length >= 1 && expected.items.every((x) => x.type === 'hline') && expected.alerts.length >= 1);
        writeJSON('expected.json', {pid:process.pid,...expected});
        await shot('final-before-restart');
      }
      await check('no unexpected application console or renderer errors', errors.length === 0, errors);
      await session.defaultSession.flushStorageData();
      await session.defaultSession.cookies.flushStore();
    } catch (error) {
      await check('phase completes without harness exception', false, String(error.stack || error));
      try { await shot('fatal-failure'); } catch (captureError) { log('Screenshot failed:', String(captureError)); }
    } finally {
      if (held) mouse('mouseUp', {x:2,y:2});
      if (shift) setShift(false);
      if (other && !other.isDestroyed()) other.destroy();
      const passed = results.filter((r) => r.ok).length, failed = results.length - passed;
      writeJSON(`${phase}-result.json`, {phase,pid:process.pid,passed,failed,results,shots,blockedNetwork:[...denied],errors});
      log(`price-axis ${phase}: ${passed} passed, ${failed} failed`);
      if (!win.isDestroyed()) win.destroy();
      app.exit(failed ? 1 : 0);
    }
  }).catch((error) => { log(String(error.stack || error)); app.exit(1); });
}
