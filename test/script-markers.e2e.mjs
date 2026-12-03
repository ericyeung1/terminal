// Offline Electron checks. Run: npm run test:e2e:markers
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { app, BrowserWindow, session } from 'electron';
import { startServer } from '../server.mjs';

app.setPath('userData', mkdtempSync(path.join(os.tmpdir(), 'wickline-script-markers-')));
app.commandLine.appendSwitch('lang', 'en-US');
app.on('window-all-closed', () => {});
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const fixture = `indicator('Text-only bar labels', {overlay:true});
const size = input('Marker size', 0, {min:0, max:4, step:0.5});
const position = input('Position', 'below', {options:['below','above']});
if (timeframe.intraday) {
  for (let count = 2; count <= n; count += 2) {
    marker(bar_index.map(i => i === count - 1), {size, position, color:'#000000', text:String(count)});
  }
}`;
let server, win;
let passed = 0;
function check(name, value) {
  assert.ok(value, name);
  passed++;
  console.log(`  ok   ${name}`);
}
const watchdog = setTimeout(() => { console.error('Marker UI checks timed out'); app.exit(1); }, 90000);

app.whenReady().then(async () => {
  try {
    const started = await startServer({port:0, host:'127.0.0.1', dataDir:null});
    server = started.server;
    const origin = `http://127.0.0.1:${started.port}`;
    session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
      const url = new URL(details.url);
      callback({cancel:url.origin !== origin || (url.pathname.startsWith('/api/') && url.pathname !== '/api/health')});
    });
    win = new BrowserWindow({width:1400, height:900, show:false, webPreferences:{backgroundThrottling:false}});
    const errors = [];
    win.webContents.on('console-message', event => {
      if (event.level === 'error' && !/Failed to load resource|ERR_ABORTED|ERR_BLOCKED_BY_CLIENT/.test(event.message)) errors.push(event.message);
    });
    const run = code => win.webContents.executeJavaScript(code);
    async function until(condition) {
      for (let i = 0; i < 160; i++) {
        if (await run(condition)) return;
        await wait(40);
      }
      throw new Error(`Timed out: ${condition}`);
    }
    const entry = '[...window.__wickline.views()[0].live.values()].find(e=>e.script)';
    async function ready() {
      await until(`(() => {const e=${entry}; return e && !e.running && !e.error && e.markerData?.length===32;})()`);
    }
    async function prepare(clear = false) {
      await run(`(async () => {
        const {parseTf} = await import('./js/timeframes.js');
        const v = window.__wickline.views()[0];
        v.loadGen++; v.feed?.close(); v.feed = {close(){}, canLoadMore:false};
        if (${clear}) for (const inst of [...v.state.indicators]) v.removeIndicator(inst.id);
        v.tf = parseTf('5m'); v.state.tf = '5m';
        v.bars = Array.from({length:64}, (_,i) => {
          const open=100+i*0.12+Math.sin(i/4)*1.5;
          const close=open+(i%3===0 ? -0.7 : 0.8);
          return {time:1795737600+i*300, open, close, high:Math.max(open,close)+0.35,
            low:Math.min(open,close)-0.4, volume:1000+i*10};
        });
        v.meta={precision:2,tzOffset:0,name:'Offline marker API test'};
        v.renderAll(true); v.updateTitle(); v.showError(null); v.q('.overlay.loading').hidden=true;
        if(document.documentElement.dataset.theme!=='light') document.querySelector('#theme-btn').click();
      })()`);
    }
    async function capture(name) {
      const dir = process.env.WICKLINE_MARKER_SHOTS;
      if (!dir) return;
      mkdirSync(dir, {recursive:true});
      win.showInactive();
      await run('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
      await wait(150);
      writeFileSync(path.join(dir, name + '.png'), (await win.webContents.capturePage()).toPNG());
    }
    async function setSize(size, position = 'below') {
      await run(`(() => {const v=window.__wickline.views()[0]; const e=${entry}; e.inst.params.in0=${size}; e.inst.params.in1='${position}'; v.runScript(e,true);})()`);
      await ready();
    }

    await win.loadURL(`${origin}/?e2e`);
    await until('!!window.__wickline?.views().length');
    await prepare(true);
    await run(`document.querySelector('#ed-btn').click(); const input=document.querySelector('#ed-text'); input.focus(); input.setSelectionRange(0,input.value.length);`);
    await win.webContents.insertText(fixture);
    await run(`document.querySelector('#ed-name').value='Text-only bar labels'; document.querySelector('#ed-text').focus();`);
    win.webContents.sendInputEvent({type:'keyDown',keyCode:'Enter',modifiers:['control']});
    win.webContents.sendInputEvent({type:'keyUp',keyCode:'Enter',modifiers:['control']});
    await ready();
    check('the editor compiles and adds the size-zero script', await run(`!document.querySelector('#ed-console .ed-msg.error')`));
    check('bar labels remain even and black', await run(`(${entry}).markerData.every(m=>Number(m.text)%2===0 && m.color==='#000000')`));
    check('zero reaches the chart marker layer with the label text intact', await run(`(${entry}).markersApi.markers().every(m=>m.size===0 && m.text.length>0 && m.position==='belowBar')`));
    await run(`document.querySelector('#ed-close').click(); window.__wickline.views()[0].chart.timeScale().fitContent();`);
    await capture('text-only-below');

    await setSize(1);
    check('size one restores normal marker symbols', await run(`(${entry}).markersApi.markers().every(m=>m.size===1)`));
    await capture('normal-symbols');
    await setSize(0, 'above');
    check('text-only labels also work above the candles', await run(`(${entry}).markersApi.markers().every(m=>m.size===0 && m.position==='aboveBar')`));
    await capture('text-only-above');
    await run(`document.querySelector('.lg-row[data-id] [data-act="eye"]').click()`);
    check('the eye button hides the text-only marker layer', await run(`(${entry}).markersApi.markers().length===0`));
    await run(`document.querySelector('.lg-row[data-id] [data-act="eye"]').click()`);
    check('showing the indicator restores text-only markers', await run(`(${entry}).markersApi.markers().length===32 && (${entry}).markersApi.markers().every(m=>m.size===0)`));
    await run(`(async()=>{const {parseTf}=await import('./js/timeframes.js');const v=window.__wickline.views()[0];v.tf=parseTf('1D');v.state.tf='1D';v.runScript(${entry},true);})()`);
    await until(`!(${entry}).running && (${entry}).markerData?.length===0`);
    check('removing all labels clears the existing chart layer', await run(`(${entry}).markersApi.markers().length===0`));
    await prepare();
    await ready();
    check('labels return after new data and timeframe changes', await run(`(${entry}).markersApi.markers().every(m=>m.size===0)`));
    await until(`(() => {const e=${entry};const saved=JSON.parse(localStorage.getItem('wickline.workspace')||'null');return saved?.charts?.some(chart=>chart.indicators?.some(inst=>inst.id===e.inst.id&&inst.params?.in0===0&&inst.params?.in1==='above'));})()`);
    check('workspace parameters are persisted before reloading', true);
    await win.loadURL(`${origin}/?e2e&reload=1`);
    await until('!!window.__wickline?.views().length');
    await prepare();
    await ready();
    check('a reloaded workspace still renders text-only labels', await run(`(${entry}).markersApi.markers().every(m=>m.size===0)`));
    check('the renderer has no unexpected errors', errors.length === 0);
    console.log(`${passed} marker UI checks passed`);
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  } finally {
    clearTimeout(watchdog);
    win?.destroy();
    server?.closeAllConnections();
    await new Promise(resolve => server ? server.close(resolve) : resolve());
    app.exit(process.exitCode || 0);
  }
}).catch(error => { console.error(error); app.exit(1); });
