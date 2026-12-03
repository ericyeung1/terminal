// Offline native Electron checks for per-alert price-line preferences and real process restoration.
// Optional: WICKLINE_TEST_ELECTRON and WICKLINE_ALERT_LINE_ARTIFACTS; artifacts/profiles are never reused.
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const file = fileURLToPath(import.meta.url);
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const base = process.env.WICKLINE_ALERT_LINE_ARTIFACTS || path.join(os.tmpdir(), 'wickline-alert-line-style-e2e');
const output = process.env.WICKLINE_ALERT_LINE_OUTPUT || path.join(base, `native-${new Date().toISOString().replace(/[:.]/g, '-')}-${process.pid}`);
const log = (...args) => {
  const text = args.map((a) => typeof a === 'string' ? a : JSON.stringify(a)).join(' ');
  console.log(text);
  appendFileSync(path.join(output, 'native.log'), text + '\n');
};
const writeJSON = (name, data) => writeFileSync(path.join(output, name), JSON.stringify(data, null, 2) + '\n', {flag:'wx'});
const legacy = { id:'legacy-no-line',symbol:'YAHOO:AAPL',condition:'cross',price:160.125,
  message:'Legacy alert without line preferences',active:true,created:1700000000000 };

if (!process.versions.electron) {
  const { createRequire } = await import('node:module');
  const { spawn } = await import('node:child_process');
  const { createConnection } = await import('node:net');
  const { startServer } = await import('../server.mjs');
  mkdirSync(base, {recursive:true});
  assert.equal(path.resolve(path.dirname(output)), path.resolve(base), 'use the dedicated artifact root');
  assert.match(path.basename(output), /^native-/);
  mkdirSync(output);
  const profile = path.join(output, 'profile');
  mkdirSync(profile);
  const electron = process.env.WICKLINE_TEST_ELECTRON || createRequire(import.meta.url)('electron');
  const resources = ['public/js/alerts.js','public/js/alert-line-style.js','public/js/chart-view.js',
    'public/js/app.js','public/index.html','public/css/style.css','test/alert-line-style.e2e.mjs'];
  const fingerprints = () => Object.fromEntries(resources.map((name) => [name,
    createHash('sha256').update(readFileSync(new URL('../' + name, import.meta.url))).digest('hex')]));
  const summary = {output,profile,electron,node:process.execPath,started:new Date().toISOString(),before:fingerprints(),phases:[]};
  let server;
  try {
    const started = await startServer({port:0,host:'127.0.0.1'});
    server = started.server;
    summary.origin = `http://127.0.0.1:${started.port}`;
    log('Artifacts:', output);
    log('Private server:', summary.origin, 'profile:', profile);
    for (const phase of ['exercise','restore']) {
      const env = {...process.env,WICKLINE_ALERT_LINE_OUTPUT:output,WICKLINE_ALERT_LINE_PROFILE:profile,WICKLINE_ALERT_LINE_ORIGIN:summary.origin};
      delete env.ELECTRON_RUN_AS_NODE;
      delete env.NODE_OPTIONS;
      const result = {phase,started:new Date().toISOString()};
      const exit = await new Promise((resolve,reject) => {
        const child = spawn(electron,[file,phase],{windowsHide:true,stdio:'inherit',env});
        result.pid = child.pid;
        log('Start Electron:', {phase,pid:child.pid});
        const timer = setTimeout(() => { result.timedOut = true; child.kill(); },180000);
        child.once('error',(error) => { clearTimeout(timer); reject(error); });
        child.once('exit',(code,signal) => { clearTimeout(timer); resolve({code,signal}); });
      });
      Object.assign(result,exit,{finished:new Date().toISOString(),exited:true});
      summary.phases.push(result);
      log('Electron exit:', result);
      if (result.timedOut || exit.code !== 0) process.exitCode = 1;
      if (phase === 'exercise' && !existsSync(path.join(output,'expected.json'))) break;
    }
  } catch (error) {
    summary.error = String(error.stack || error);
    log(summary.error);
    process.exitCode = 1;
  } finally {
    if (server) {
      const port = server.address()?.port;
      server.closeAllConnections();
      await new Promise((resolve,reject) => server.close((error) => error ? reject(error) : resolve()));
      summary.serverClosed = !server.listening;
      summary.portReleased = await new Promise((resolve) => {
        const socket = createConnection({host:'127.0.0.1',port});
        socket.once('connect',() => { socket.destroy(); resolve(false); });
        socket.once('error',(error) => { socket.destroy(); resolve(error.code === 'ECONNREFUSED'); });
        socket.setTimeout(1500,() => { socket.destroy(); resolve(false); });
      });
      if (!summary.serverClosed || !summary.portReleased) process.exitCode = 1;
      log('Private server cleanup:', {port,closed:summary.serverClosed,released:summary.portReleased});
    }
    summary.after = fingerprints();
    summary.sourceChangedDuringRun = JSON.stringify(summary.before) !== JSON.stringify(summary.after);
    if (summary.sourceChangedDuringRun) { process.exitCode = 1; log('FAIL: resources changed during exercise/restore'); }
    summary.finished = new Date().toISOString();
    summary.ok = !process.exitCode && summary.phases.length === 2;
    writeJSON('result.json',summary);
    log('Native alert-line-style E2E:', summary.ok ? 'PASS' : 'FAIL');
  }
} else {
  const { app, BrowserWindow, session } = await import('electron');
  const phase = process.argv.at(-1);
  app.setPath('userData',process.env.WICKLINE_ALERT_LINE_PROFILE);
  app.commandLine.appendSwitch('lang','en-US');
  app.commandLine.appendSwitch('force-device-scale-factor','1');
  app.on('window-all-closed',() => {});
  app.whenReady().then(async () => {
    const origin = process.env.WICKLINE_ALERT_LINE_ORIGIN;
    const denied = new Set();
    session.defaultSession.webRequest.onBeforeRequest((details,callback) => {
      const u = new URL(details.url);
      const cancel = u.origin !== origin || (u.pathname.startsWith('/api/') && u.pathname !== '/api/health');
      if (cancel) denied.add(u.origin + u.pathname);
      callback({cancel});
    });
    session.defaultSession.setPermissionRequestHandler((_wc,_permission,callback) => callback(false));
    const win = new BrowserWindow({width:1600,height:950,x:-10000,y:-10000,show:false,skipTaskbar:true,
      webPreferences:{backgroundThrottling:false}});
    // Normal native windows, permanently shown off-screen: no hidden/offscreen compositor experiments.
    win.showInactive();
    const run = (code) => win.webContents.executeJavaScript(code);
    const results = [], errors = [], shots = [];
    let held = false;
    const check = async (name,value,detail) => {
      const actual = typeof value === 'string' ? await run(value) : value;
      const ok = actual === true;
      if (!ok && detail === undefined) detail = await run(`({alerts:JSON.parse(localStorage.getItem('wickline.alerts')||'[]'),lines:window.__wickline?.views().map(v=>v.alertLines.map(l=>l.options()))})`).catch(() => null);
      results.push({name,ok,...(detail === undefined ? {} : {detail})});
      log(`${phase}: ${ok ? 'ok' : 'FAIL'} ${name}`, detail === undefined ? '' : detail);
      return ok;
    };
    win.webContents.on('console-message',(event) => {
      if (event.level === 'error' && !/Failed to load resource|ERR_ABORTED|ERR_BLOCKED_BY_CLIENT/.test(event.message)) errors.push(event.message);
    });
    win.webContents.on('render-process-gone',(_event,details) => errors.push(JSON.stringify(details)));
    const until = async (code) => {
      for (let i = 0; i < 150; i++) { if (await run(code)) return; await wait(40); }
      throw Error('Timed out: ' + code);
    };
    const frame = async () => {
      await wait(70);
      for (let i = 0; ; i++) {
        try { return await win.webContents.capturePage(); }
        catch (error) { if (i === 4 || !/UnknownVizError/.test(String(error))) throw error; await wait(80); }
      }
    };
    const shot = async (name) => {
      const image = await frame();
      assert.equal(image.isEmpty(),false,'native screenshot is not empty');
      const target = path.join(output,`${phase}-${name}.png`);
      writeFileSync(target,image.toPNG(),{flag:'wx'});
      shots.push(target);
      log('Screenshot:',target);
    };
    const mouse = (type,p) => {
      if (type === 'mouseDown') held = true;
      if (type === 'mouseUp') held = false;
      win.webContents.sendInputEvent({type,x:Math.round(p.x),y:Math.round(p.y),button:'left',clickCount:1,
        modifiers:held ? ['leftbuttondown'] : []});
    };
    const center = (selector) => run(`(() => {
      const el=document.querySelector(${JSON.stringify(selector)});
      if(!el||!el.getClientRects().length)throw Error('Not visible: '+${JSON.stringify(selector)});
      const r=el.getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2};
    })()`);
    const click = async (selector) => {
      const p = typeof selector === 'string' ? await center(selector) : selector;
      mouse('mouseMove',p); await wait(60); mouse('mouseDown',p); mouse('mouseUp',p); await wait(90);
    };
    const key = async (keyCode,modifiers=[]) => {
      for (const type of ['keyDown','keyUp']) win.webContents.sendInputEvent({type,keyCode,modifiers});
      await wait(50);
    };
    const text = async (selector,value) => {
      await click(selector); await key('A',['control']); await win.webContents.insertText(String(value)); await key('Tab');
    };
    const select = async (selector,value) => {
      const index = await run(`[...document.querySelector(${JSON.stringify(selector)}).options].findIndex(o=>o.value===${JSON.stringify(value)})`);
      assert.ok(index >= 0,'requested select option exists');
      await click(selector); await key('Home');
      for (let i=0;i<index;i++) await key('Down');
      await key('Enter'); await key('Tab');
      assert.equal(await run(`document.querySelector(${JSON.stringify(selector)}).value`),value,'native select keyboard commits the intended option');
    };
    const checkbox = async (selector,on) => {
      if (await run(`document.querySelector(${JSON.stringify(selector)}).checked`) !== on) await click(selector);
      assert.equal(await run(`document.querySelector(${JSON.stringify(selector)}).checked`),on,'native checkbox reaches requested state');
    };
    const color = async (selector,value) => {
      // Deterministic HTML color-input fixture; never open or automate an OS color chooser.
      await run(`(() => {const el=document.querySelector(${JSON.stringify(selector)});if(el.type!=='color'||el.disabled)throw Error('Expected enabled HTML color control');el.value=${JSON.stringify(value)};el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new Event('change',{bubbles:true}));})()`);
    };
    const views = 'window.__wickline.views()';
    const view = (i=0) => `${views}[${i}]`;
    const items = () => run(`JSON.parse(localStorage.getItem('wickline.alerts')||'[]')`);
    const item = (id) => run(`JSON.parse(localStorage.getItem('wickline.alerts')||'[]').find(a=>a.id===${JSON.stringify(id)})`);
    const metadata = ({line,...rest}) => JSON.stringify(rest);
    const lines = (i=0) => run(`${view(i)}.alertLines.map(l=>{const o=l.options();return {price:o.price,color:o.color,lineStyle:o.lineStyle}}).sort((a,b)=>a.price-b.price)`);
    const history = () => run(`JSON.stringify({items:${view()}.drawings.items,history:[...${view()}.drawings._histories]})`);
    const fixture = async () => {
      // Only market candles/feed metadata are fixtures. Never inject new-style alerts or drawings.
      await run(`(() => {for(const v of ${views}) {
        v.loadGen++;v.feed?.close();v.feed={close(){},canLoadMore:false};
        const base=v.state.symbol==='YAHOO:MSFT'?300:100;
        v.bars=Array.from({length:240},(_,i)=>({time:1700000000+i*v.tf.sec,open:base+i*.37,high:base+i*.37+3.12,low:base+i*.37-2.31,close:base+i*.37+1.23,volume:1000+i}));
        v.meta={precision:3,tzOffset:0};v.main.applyOptions({priceFormat:v.priceFormat()});
        v.drawings.setContext(v.state.symbol,v.tf.sec);v.renderAll(true);v.updateTitle();
        // Match load()'s post-render step after replacing its network feed with offline candles.
        v.applyAlertLines();v.showError(null);v.q('.overlay.loading').hidden=true;
      }})()`);
      await frame(); await wait(150);
    };
    const activeBadge = async () => Number(await run(`document.querySelector('#alert-count').textContent`));
    const edit = async (id) => {
      await click(`[data-al="line"][data-id="${id}"]`);
      await until(`!document.querySelector('#alert-line-modal').hidden`);
    };
    const saveEdit = async () => { await click('#alert-line-form button[type="submit"]'); await until(`document.querySelector('#alert-line-modal').hidden`); };
    const create = async ({price,message,visible=true,lineColor='#FF9800',style='dashed'}) => {
      const old = new Set((await items()).map(a=>a.id));
      await click('#alert-btn'); await until(`!document.querySelector('#alert-modal').hidden`);
      await text('#al-price',price); await text('#al-msg',message);
      await checkbox('#al-line-visible',true); await color('#al-line-color',lineColor); await select('#al-line-style',style);
      await checkbox('#al-line-visible',visible);
      await click('#alert-form button[type="submit"]'); await until(`document.querySelector('#alert-modal').hidden`);
      const added = (await items()).filter(a=>!old.has(a.id));
      assert.equal(added.length,1,'one native form submission adds exactly one alert');
      return added[0];
    };
    const expectLines = async (name,i=0) => {
      const all = await items(), symbol = await run(`${view(i)}.state.symbol`);
      // Independent oracle: do not import the product's normalization/style helper here.
      const styles = {solid:0,dashed:2,dotted:4};
      const expected = all.filter(a=>a.active&&a.symbol===symbol&&a.line?.visible!==false)
        .map(a=>({price:a.price,color:a.line?.color||'#FF9800',lineStyle:styles[a.line?.style||'dashed']})).sort((a,b)=>a.price-b.price);
      const actual = await lines(i);
      await check(name,JSON.stringify(actual)===JSON.stringify(expected),{actual,expected});
    };
    const scenario = async (name,fn) => {
      log('Scenario:',phase,name);
      try { await fn(); }
      catch(error) { await check(name+' completes',false,String(error.stack||error)); await shot(name.replace(/[^a-z0-9]/gi,'-')+'-failure'); }
      finally {
        if(held){mouse('mouseUp',{x:2,y:2});await wait(50);}
        // Separate scenarios through native cancellation, never by submitting a synthetic form.
        if(await run(`!!document.querySelector('#alert-line-modal')&&!document.querySelector('#alert-line-modal').hidden`))await key('Escape');
        if(await run(`!!document.querySelector('#alert-modal')&&!document.querySelector('#alert-modal').hidden`))await key('Escape');
      }
    };
    let hiddenId, normalId, activeHiddenId;
    try {
      if (phase === 'exercise') {
        // One explicit legacy-profile fixture, before the app reads it. Restore never executes this.
        await win.loadURL(`${origin}/api/health`);
        await run(`localStorage.setItem('wickline.alerts',${JSON.stringify(JSON.stringify([legacy]))})`);
      }
      await win.loadURL(`${origin}/?e2e${phase==='exercise'?'#s=YAHOO:AAPL&tf=1h':''}`);
      await until(`!!window.__wickline?.views().length`);
      await fixture(); win.webContents.focus();
      await check('native input uses deterministic one-scale coordinates','devicePixelRatio===1');
      await check('create and edit dialogs expose the agreed line preference controls',`['al-line-visible','al-line-color','al-line-style','alert-line-modal','alert-line-form','al-edit-line-visible','al-edit-line-color','al-edit-line-style'].every(id=>!!document.getElementById(id))`);
      await click('[data-tab="alerts"]');
      if (phase === 'restore') {
        const expected = JSON.parse(readFileSync(path.join(output,'expected.json'),'utf8'));
        await check('restoration uses a genuinely different Electron process',process.pid!==expected.pid,{exercise:expected.pid,restore:process.pid});
        const state = await run(`({symbol:${view()}.state.symbol,tf:${view()}.state.tf,drawings:${view()}.drawings.items,alerts:JSON.parse(localStorage.getItem('wickline.alerts')||'[]')})`);
        await check('workspace symbol and interval restore without an exercise URL hash',state.symbol===expected.symbol&&state.tf===expected.tf,state.symbol+' '+state.tf);
        await check('all alert identities, trigger metadata and line preferences survive a real restart',JSON.stringify(state.alerts)===JSON.stringify(expected.alerts),state.alerts);
        await check('ordinary drawings restore unchanged alongside alert preferences',JSON.stringify(state.drawings)===JSON.stringify(expected.drawings));
        await expectLines('restored real chart price lines retain visibility, exact colors and styles');
        await check('legacy no-line alert remains default orange dashed', (await lines()).some(l=>l.price===legacy.price&&l.color==='#FF9800'&&l.lineStyle===2));
        await check('restored active hidden alert remains active/listed but produces no line',`(() => {const a=${view()}.alertList.find(a=>a.id===${JSON.stringify(expected.activeHiddenId)});return a.active&&a.line.visible===false&&!${view()}.alertLines.some(l=>l.options().price===a.price)&&!!document.querySelector('[data-al="line"][data-id="'+a.id+'"]');})()`);
        await check('restored active badge counts visible and hidden alerts alike',await activeBadge()===state.alerts.filter(a=>a.active).length);
        await shot('restored-lines-list');
        await edit(expected.normalId);
        const restored = state.alerts.find(a=>a.id===expected.normalId);
        await check('native reopened edit dialog prefills persisted dotted style and color',`document.querySelector('#al-edit-line-visible').checked===${restored.line.visible}&&document.querySelector('#al-edit-line-color').value.toUpperCase()===${JSON.stringify(restored.line.color)}&&document.querySelector('#al-edit-line-style').value==='dotted'`);
        await shot('restored-style-dialog'); await click('#alert-line-modal .close');
        await check('restored dialog cancellation never writes alert data',JSON.stringify(await items())===JSON.stringify(expected.alerts));
      } else {
        // Transparent observation of the actual app manager; all original sync/check code still runs.
        await run(`import('./js/alerts.js').then(m=>{const sync=m.AlertManager.prototype.sync;m.AlertManager.prototype.sync=function(...args){window.__alertLineManager=this;return sync.apply(this,args)};})`);
        await scenario('legacy and ordinary drawing precondition',async()=>{
          await check('legacy fixture is loaded without adding a line field',`${view()}.alertList.some(a=>a.id==='legacy-no-line'&&!('line'in a))`);
          await expectLines('legacy alert defaults to a visible orange dashed real price line');
          await check('legacy alert is active and listed',await activeBadge()===1&&await run(`!!document.querySelector('[data-al="line"][data-id="legacy-no-line"]')`));
          const p = await run(`(() => {const v=${view()},r=v.chartEl.getBoundingClientRect(),pr=v.chart.panes()[0].getHTMLElement().getBoundingClientRect();return{x:r.left+v.chart.timeScale().width()*.55,y:pr.top+v.chart.panes()[0].getHeight()*.42};})()`);
          mouse('mouseMove',p); await wait(100); await until(`!${view()}.priceAxisActions.root.hidden`);
          const plus = await run(`(() => {const r=${view()}.priceAxisActions.button.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2};})()`);
          await click(plus); await until(`!${view()}.priceAxisActions.menu.hidden`);
          const menuId = await run(`${view()}.priceAxisActions.menu.id`);
          await click(`#${menuId} [data-price-action="hline"]`);
          await check('history precondition contains a genuinely native-created saved drawing',`${view()}.drawings.items.length===1&&${view()}.drawings._history().undo.length===1`);
          await shot('legacy-default');
        });
        await scenario('create hidden alert',async()=>{
          await click('#alert-btn');
          await check('new alert dialog begins with visible orange dashed defaults',`document.querySelector('#al-line-visible').checked&&document.querySelector('#al-line-color').value.toUpperCase()==='#FF9800'&&document.querySelector('#al-line-style').value==='dashed'`);
          await text('#al-price','154.321'); await text('#al-msg','Hidden alert still evaluates');
          await color('#al-line-color','#128abc'); await select('#al-line-style','dotted'); await checkbox('#al-line-visible',false);
          await check('hiding disables controls without discarding their selected values',`document.querySelector('#al-line-color').disabled&&document.querySelector('#al-line-style').disabled&&document.querySelector('#al-line-color').value.toUpperCase()==='#128ABC'&&document.querySelector('#al-line-style').value==='dotted'`);
          const old = new Set((await items()).map(a=>a.id));
          await click('#alert-form button[type="submit"]'); await until(`document.querySelector('#alert-modal').hidden`);
          const created = (await items()).filter(a=>!old.has(a.id)); assert.equal(created.length,1); hiddenId=created[0].id;
          await check('native hidden creation saves its chosen preferences and exact price',created[0].active&&created[0].price===154.321&&JSON.stringify(created[0].line)===JSON.stringify({visible:false,color:'#128ABC',style:'dotted'}),created[0]);
          await check('hidden active alert remains listed, counted and subscribed by the actual manager',`${view()}.alertList.find(a=>a.id===${JSON.stringify(hiddenId)}).active&&window.__alertLineManager.activeCount===2&&window.__alertLineManager.stream.symbols.includes('YAHOO:AAPL')&&!!document.querySelector('[data-al="line"][data-id="${hiddenId}"]')`);
          await check('badge includes the hidden active alert',await activeBadge()===2);
          await expectLines('hidden active alert creates no chart line');
          await shot('hidden-active-alert');
        });
        await scenario('create normal solid custom color',async()=>{
          await click('#alert-btn');
          await check('next new alert resets defaults instead of inheriting previous hidden choices',`document.querySelector('#al-line-visible').checked&&!document.querySelector('#al-line-color').disabled&&document.querySelector('#al-line-color').value.toUpperCase()==='#FF9800'&&document.querySelector('#al-line-style').value==='dashed'`);
          await click('#alert-modal .close');
          const normal = await create({price:172.875,message:'Editable line style',lineColor:'#20c997',style:'solid'}); normalId=normal.id;
          await check('native visible creation persists the normalized solid color',JSON.stringify(normal.line)===JSON.stringify({visible:true,color:'#20C997',style:'solid'}));
          await expectLines('solid custom-color preference reaches the actual LWC price-line options');
          await check('solid line and hidden alert both contribute to activeCount',await run('window.__alertLineManager.activeCount===3')&&await activeBadge()===3);
          await shot('solid-custom-color');
        });
        await scenario('edit hide color dotted without touching alert or drawings',async()=>{
          const before=await item(normalId), h=await history();
          await edit(normalId);
          await check('native list style button opens exact existing solid preferences',`document.querySelector('#al-edit-line-visible').checked&&document.querySelector('#al-edit-line-color').value.toUpperCase()==='#20C997'&&document.querySelector('#al-edit-line-style').value==='solid'`);
          await color('#al-edit-line-color','#845ef7'); await select('#al-edit-line-style','dotted'); await checkbox('#al-edit-line-visible',false);
          await check('edit hide disables style inputs while preserving selected dotted color',`document.querySelector('#al-edit-line-color').disabled&&document.querySelector('#al-edit-line-style').disabled&&document.querySelector('#al-edit-line-color').value.toUpperCase()==='#845EF7'&&document.querySelector('#al-edit-line-style').value==='dotted'`);
          await shot('edit-hidden-dotted'); await saveEdit();
          const after=await item(normalId);
          await check('style save changes line only, never symbol price condition message active or created',metadata(after)===metadata(before)&&JSON.stringify(after.line)===JSON.stringify({visible:false,color:'#845EF7',style:'dotted'}),after);
          await check('style edit adds no drawing history step and changes no saved drawing',h===await history());
          await check('hidden edited alert stays counted and listed',await activeBadge()===3&&await run(`!!document.querySelector('[data-al="line"][data-id="${normalId}"]')`));
          await expectLines('native hide removes only that alert price line');
          await edit(normalId); await checkbox('#al-edit-line-visible',true); await saveEdit();
          await expectLines('native re-show restores selected dotted color at the original alert price');
          await check('re-show preserves the entire original non-style alert record',metadata(await item(normalId))===metadata(before));
          await shot('dotted-custom-color');
        });
        await scenario('cancel has no persistence or history effects',async()=>{
          const before=JSON.stringify(await items()), l=JSON.stringify(await lines()), h=await history();
          await edit(normalId); await color('#al-edit-line-color','#d6336c'); await select('#al-edit-line-style','solid'); await checkbox('#al-edit-line-visible',false);
          await click('#alert-line-form .close');
          await check('native cancel discards changed visibility color and line style',JSON.stringify(await items())===before&&JSON.stringify(await lines())===l&&await history()===h);
          await edit(normalId); await color('#al-edit-line-color','#11aa44'); await key('Escape');
          await check('native Escape cancels only the style dialog without saving',`document.querySelector('#alert-line-modal').hidden`);
          await check('Escape leaves alert storage and drawing history byte-identical',JSON.stringify(await items())===before&&await history()===h);
        });
        await scenario('hidden evaluation and triggered metadata preservation',async()=>{
          const before=await item(hiddenId);
          // Synthetic quotes go through the real app's QuoteStream callback and original AlertManager.check.
          await run(`window.__alertLineManager.stream.emit('YAHOO:AAPL',154.121);window.__alertLineManager.stream.emit('YAHOO:AAPL',154.521)`);
          const triggered=await item(hiddenId);
          await check('hidden-line alert still genuinely triggers via the actual quote evaluator',before.active&&!triggered.active&&Number.isFinite(triggered.triggeredAt)&&triggered.triggerPrice===154.521,triggered);
          await check('triggered hidden alert remains listed and activeCount decreases normally',await run('window.__alertLineManager.activeCount===2')&&await activeBadge()===2&&await run(`!!document.querySelector('[data-al="line"][data-id="${hiddenId}"]').closest('.al-row.done')`));
          await expectLines('triggered alert never creates a price line');
          const h=await history();
          await edit(hiddenId); await checkbox('#al-edit-line-visible',true); await color('#al-edit-line-color','#e8590c'); await select('#al-edit-line-style','dashed'); await saveEdit();
          const after=await item(hiddenId);
          await check('editing a triggered alert retains triggeredAt triggerPrice active and all core metadata',metadata(after)===metadata(triggered)&&JSON.stringify(after.line)===JSON.stringify({visible:true,color:'#E8590C',style:'dashed'}),after);
          await check('editing triggered alert style never rearms it or touches drawing history',!after.active&&await activeBadge()===2&&await history()===h);
          await expectLines('inactive alert stays line-free even if its display preference is visible');
          const hidden=await create({price:180.125,message:'Persist active hidden',visible:false});activeHiddenId=hidden.id;
          await check('fresh active hidden alert is retained separately for real restoration',hidden.active&&hidden.line.visible===false&&await activeBadge()===3);
        });
        await scenario('rebuild symbol switches and same-symbol charts',async()=>{
          const before=JSON.stringify(await lines());
          await run(`window.__oldAlertMain=${view()}.main;${view()}.rebuildSeries();undefined`);await frame();
          await check('rebuilding actually replaces main series and preserves all line preferences',await run(`${view()}.main!==window.__oldAlertMain`)&&JSON.stringify(await lines())===before);
          await run(`${view()}.setSymbol('YAHOO:MSFT')`);await fixture();
          await check('different symbol never receives AAPL alert lines',(await lines()).length===0);
          await run(`${view()}.setSymbol('YAHOO:AAPL')`);await fixture();
          await expectLines('returning to the symbol restores its exact visible styles');
          await click('#layout-btn');await click('#layout-menu [data-layout="2h"]');await until(`${views}.length===2`);
          await run(`${view(1)}.setSymbol('YAHOO:AAPL')`);await fixture();
          await expectLines('first same-symbol chart has correct alert style mapping',0);await expectLines('second same-symbol chart has identical alert style mapping',1);
          const beforeAlert=await item(normalId);
          await edit(normalId);await color('#al-edit-line-color','#1c7ed6');await saveEdit();
          await check('native list edit synchronizes both chart instances without changing alert price',metadata(await item(normalId))===metadata(beforeAlert)&&JSON.stringify(await lines(0))===JSON.stringify(await lines(1)));
          await expectLines('same-symbol sync applies the newly selected dotted color',1);
          await run(`${view(1)}.setSymbol('YAHOO:MSFT')`);await fixture();
          await check('other chart symbol switch removes only its own unrelated lines',(await lines(1)).length===0&&(await lines(0)).length===2);
          await shot('two-symbol-filtering');
          await click('#layout-btn');await click('#layout-menu [data-layout="1"]');await fixture();
        });
        await scenario('deep light and narrow style dialogs',async()=>{
          for(const theme of ['light','dark']) {
            if(await run('document.documentElement.dataset.theme')!==theme)await click('#theme-btn');
            await edit(normalId);
            await check(`${theme} style modal remains inside viewport with legible colors`,`(() => {const card=document.querySelector('#alert-line-modal [role="dialog"]'),r=card.getBoundingClientRect(),s=getComputedStyle(card);return document.documentElement.dataset.theme==='${theme}'&&r.left>=0&&r.top>=0&&r.right<=innerWidth&&r.bottom<=innerHeight&&s.color!==s.backgroundColor;})()`);
            await shot(`${theme}-style-dialog`);await click('#alert-line-modal .close');
          }
          for(const width of [420,320]) {
            // Open while the list is visible; responsive layout may hide the side panel when narrow.
            await edit(normalId);win.setSize(width,760);await wait(240);await frame();
            await check(`${width}px style dialog and native save/cancel controls stay in viewport`,`(() => {const card=document.querySelector('#alert-line-modal [role="dialog"]'),r=card.getBoundingClientRect(),buttons=[...document.querySelectorAll('#alert-line-form button')];return r.left>=0&&r.top>=0&&r.right<=innerWidth+.1&&r.bottom<=innerHeight+.1&&buttons.every(b=>{const q=b.getBoundingClientRect();return q.left>=0&&q.right<=innerWidth+.1&&q.top>=0&&q.bottom<=innerHeight+.1;});})()`);
            await shot(`narrow-${width}-style-dialog`);await click('#alert-line-modal .close');win.setSize(1600,950);await wait(180);await frame();
          }
        });
        await run(`${view()}.setSymbol('YAHOO:AAPL');${view()}.setTimeframe('1h')`);await fixture();await wait(260);
        const expected=await run(`({symbol:${view()}.state.symbol,tf:${view()}.state.tf,drawings:${view()}.drawings.items,alerts:JSON.parse(localStorage.getItem('wickline.alerts')||'[]')})`);
        await check('real restore fixture includes legacy visible dotted triggered and active-hidden records',expected.alerts.length===4&&!!hiddenId&&!!normalId&&!!activeHiddenId&&expected.drawings.length===1);
        writeJSON('expected.json',{pid:process.pid,hiddenId,normalId,activeHiddenId,...expected});
        await expectLines('final app chart has only active matching visible alert lines');
        await shot('final-before-restart');
      }
      await check('no unexpected application console or renderer errors',errors.length===0,errors);
      await session.defaultSession.flushStorageData();await session.defaultSession.cookies.flushStore();
    } catch(error) {
      await check('phase completes without harness exception',false,String(error.stack||error));
      try{await shot('fatal-failure');}catch(captureError){log('Screenshot failed:',String(captureError));}
    } finally {
      if(held)mouse('mouseUp',{x:2,y:2});
      const passed=results.filter(r=>r.ok).length,failed=results.length-passed;
      writeJSON(`${phase}-result.json`,{phase,pid:process.pid,passed,failed,results,shots,blockedNetwork:[...denied],errors,
        colorInputMethod:'deterministic HTML color-input fixture; OS color chooser not automated'});
      log(`alert-line-style ${phase}: ${passed} passed, ${failed} failed`);
      if(!win.isDestroyed())win.destroy();app.exit(failed?1:0);
    }
  }).catch(error=>{log(String(error.stack||error));app.exit(1);});
}
