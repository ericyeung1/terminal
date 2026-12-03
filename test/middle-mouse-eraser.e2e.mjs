// Real Electron mouse input and cross-process drawing persistence; all market data is deterministic.
// Run: npm run test:e2e:eraser. No third-party test runner is needed.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const file = fileURLToPath(import.meta.url);
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
if (!process.versions.electron) {
  const { createRequire } = await import('node:module');
  const { spawn } = await import('node:child_process');
  const { startServer } = await import('../server.mjs');
  const electron = createRequire(import.meta.url)('electron');
  const profile = mkdtempSync(path.join(os.tmpdir(), 'wickline-eraser-'));
  const { server, port } = await startServer({ port: 0, host: '127.0.0.1' });
  console.log(`middle mouse eraser fixture: http://127.0.0.1:${port}, profile=${profile}`);
  try {
    for (const phase of ['exercise', 'restore']) {
      const code = await new Promise((resolve, reject) => {
        const child = spawn(electron, [file, phase], { windowsHide: true, stdio: 'inherit',
          env: { ...process.env, WICKLINE_ERASER_PROFILE: profile, WICKLINE_ERASER_ORIGIN: `http://127.0.0.1:${port}` } });
        const timer = setTimeout(() => { child.kill(); reject(new Error(`${phase} timed out`)); }, 120000);
        child.on('error', (error) => { clearTimeout(timer); reject(error); });
        child.on('exit', (code) => { clearTimeout(timer); resolve(code); });
      });
      assert.equal(code, 0, `${phase} failed`);
    }
  } catch (error) { console.error(error); process.exitCode = 1; }
  finally { server.closeAllConnections(); server.close(); }
} else {
  const { app, BrowserWindow, session } = await import('electron');
  const profile = process.env.WICKLINE_ERASER_PROFILE;
  app.setPath('userData', profile);
  app.commandLine.appendSwitch('lang', 'en-US');
  app.on('window-all-closed', () => {});
  app.whenReady().then(async () => {
    const origin = process.env.WICKLINE_ERASER_ORIGIN;
    session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
      const url = new URL(details.url);
      callback({ cancel: url.origin !== origin || (url.pathname.startsWith('/api/') && url.pathname !== '/api/health') });
    });
    const win = new BrowserWindow({ width: 1400, height: 900, show: false, webPreferences: { backgroundThrottling: false } });
    const errors = [];
    win.webContents.on('console-message', (event) => {
      if (event.level === 'error' && !/Failed to load resource|ERR_ABORTED/.test(event.message)) errors.push(event.message);
    });
    let passed = 0, failed = 0;
    const check = (name, ok, detail = '') => {
      if (ok) passed++; else failed++;
      console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` - ${detail}` : ''}`);
    };
    const run = (code) => win.webContents.executeJavaScript(code);
    const frame = async () => {
      for (let attempt = 0; ; attempt++) {
        try { return await win.webContents.capturePage(); }
        catch (error) { if (!/UnknownVizError/.test(String(error)) || attempt === 4) throw error; await wait(80); }
      }
    };
    const until = async (code) => {
      for (let i = 0; i < 150; i++) { if (await run(code)) return; await wait(40); }
      throw new Error(`Timed out: ${code}`);
    };
    let held = null;
    const mouse = (type, p, button = 'middle') => {
      if (type === 'mouseDown') held = button;
      if (type === 'mouseUp') held = null;
      win.webContents.sendInputEvent({ type, x: Math.round(p.x), y: Math.round(p.y),
        ...(button === 'none' ? {} : { button }), modifiers: held ? [`${held}buttondown`] : [], clickCount: 1 });
    };
    const click = async (p, button = 'middle') => { mouse('mouseMove', p, 'none'); mouse('mouseDown', p, button); mouse('mouseUp', p, button); await wait(60); };
    const key = async (keyCode, modifiers = []) => {
      for (const type of ['keyDown','keyUp']) win.webContents.sendInputEvent({ type, keyCode, modifiers });
      await wait(40);
    };
    const at = (x, y, view = 0) => run(`(() => {const r=window.__wickline.views()[${view}].chartEl.getBoundingClientRect();const pane=window.__wickline.views()[${view}].chart.panes()[0].getHTMLElement().getBoundingClientRect();return {x:r.left+${x},y:pane.top+${y}};})()`);
    const anchor = (id, view = 0) => run(`(() => {const v=window.__wickline.views()[${view}],d=v.drawings.items.find(d=>d.id===${JSON.stringify(id)}),r=v.chartEl.getBoundingClientRect(),p=v.chart.panes()[0].getHTMLElement().getBoundingClientRect();return {x:r.left+v.drawings._x(d.p1.time),y:p.top+180};})()`);
    const ids = (view = 0) => run(`window.__wickline.views()[${view}].drawings.items.map(d=>d.id)`);
    const idle = () => run(`!document.querySelector('#charts').classList.contains('middle-erasing') && window.__wickline.views().every(v=>!v.drawings.erasing)`);
    const fixture = (items, view = 0) => run(`window.__eraserFixture(${view},${JSON.stringify(items)})`);
    const prepare = () => run(`(() => {
      for (const v of window.__wickline.views()) {
        v.loadGen++;v.feed?.close();v.feed={close(){},canLoadMore:false};
        v.bars=Array.from({length:220},(_,i)=>({time:1700000000+i*86400,open:100+i*.2,high:105+i*.2,low:97+i*.2,close:102+i*.2,volume:1000}));
        v.meta={precision:2,tzOffset:0};v.renderAll(true);v.showError(null);v.q('.overlay.loading').hidden=true;
        v.drawings.setContext(v.state.symbol,v.tf.sec);
      }
      window.__eraserFixture=(index,items)=>{
        const v=window.__wickline.views()[index],l=v.drawings;
        l.items=items.map(({id,type='vline',x=200,y=180,locked})=>{
          const p=(a,b)=>{const r=l._point(a,b,true);return {time:r.time,price:r.price}};
          return {id,type,color:'#4FA3F7',p1:p(x,y),p2:p(x+120,y+60),p3:p(x,y-60),...(locked?{locked:true}:{})};
        });
        l.select(null);l._changed(true);
      };
    })()`);
    try {
      const restoring = process.argv.at(-1) === 'restore';
      await win.loadURL(`${origin}/?e2e${restoring ? '' : '#s=YAHOO:AAPL&tf=1D'}`);
      await until(`!!window.__wickline?.views().length && !!document.querySelector('#toolbar [data-tool]')`);
      await prepare();
      await wait(150); await frame(); win.webContents.focus();
      if (process.argv.at(-1) === 'restore') {
        const expected = JSON.parse(readFileSync(path.join(profile,'eraser-expected.json'),'utf8'));
        check('new Electron process restores the remaining drawings with all properties', JSON.stringify(await run(`window.__wickline.views().map(v=>v.drawings.items)`))===JSON.stringify(expected));
        check('erased drawings stay absent after a real process restart', !(await run(`window.__wickline.views().flatMap(v=>v.drawings.items.map(d=>d.id))`)).some(id=>id.startsWith('deleted-')));
        check('temporary erasing state is never restored from storage', await idle());
        const indicators=JSON.parse(readFileSync(path.join(profile,'eraser-indicators-expected.json'),'utf8'));
        check('indicators remain unchanged after a real process restart', JSON.stringify(await run(`window.__wickline.views().map(v=>v.state.indicators)`))===JSON.stringify(indicators));
      } else {
        await run(`window.__middleDefault=[];for(const type of ['pointerdown','mousedown','auxclick'])window.addEventListener(type,e=>{if(e.button===1){window.__middlePointer=e.pointerId??window.__middlePointer;setTimeout(()=>window.__middleDefault.push({type,prevented:e.defaultPrevented,inChart:!!e.target.closest?.('.chart-host')}),0)}},true)`);
        await fixture([{id:'single'}]);
        await run(`Object.assign(window.__wickline.views()[0].drawings.items[0],{text:'Original label',width:3,lineStyle:'dashed'});window.__wickline.views()[0].drawings._changed(true)`);
        const singleBefore=await run(`JSON.stringify(window.__wickline.views()[0].drawings.items)`);
        await click(await anchor('single'));
        check('native middle click deletes one drawing and suppresses chart autoscroll', (await ids()).length===0 && await idle() && await run(`window.__middleDefault.filter(e=>e.inChart).every(e=>e.prevented)`));
        await key('Z',['control']);
        check('Ctrl+Z restores exact drawing attributes', await run(`JSON.stringify(window.__wickline.views()[0].drawings.items)===${JSON.stringify(singleBefore)}`));
        await key('Y',['control']);
        check('Ctrl+Y redoes the deletion', (await ids()).length===0);

        await fixture([{id:'locked',x:160,locked:true},...[280,470,650].map(x=>({id:`fast-${x}`,x}))]);
        const sweepBefore=await run(`JSON.stringify(window.__wickline.views()[0].drawings.items)`);
        const from=await at(40,180),to=await at(730,180);
        mouse('mouseMove',from,'none');mouse('mouseDown',from);mouse('mouseMove',await at(300,180));
        await wait(1250);mouse('mouseMove',to);mouse('mouseUp',to);await wait(60);
        check('fast sweep catches intermediate drawings but protects locked ones', (await ids()).join()==='locked');
        await key('Z',['control']);
        check('one Ctrl+Z restores the entire sweep despite a long pause', await run(`JSON.stringify(window.__wickline.views()[0].drawings.items)===${JSON.stringify(sweepBefore)}`));
        await key('Y',['control']);
        check('one redo repeats the whole sweep', (await ids()).join()==='locked');

        await fixture([{id:'old',x:500}]);await key('T',['alt']);await click(await at(140,230),'left');
        const pending=await run(`JSON.stringify(window.__wickline.views()[0].drawings.pending.p1)`);
        const old=await anchor('old');mouse('mouseMove',old,'none');await wait(50);mouse('mouseDown',old);await wait(40);
        const before=await run(`JSON.stringify(window.__wickline.views()[0].drawings.pending)`);
        mouse('mouseMove',await at(600,280));await wait(50);
        check('held middle uses an arrow and freezes the current unfinished preview', await run(`getComputedStyle(document.querySelector('.chart-host')).cursor==='default' && JSON.stringify(window.__wickline.views()[0].drawings.pending)===${JSON.stringify(before)}`));
        mouse('mouseUp',await at(600,280));await wait(40);
        check('same-chart release preserves the tool and drawing anchor', await idle() && await run(`window.__wickline.views()[0].drawings.tool==='trend' && JSON.stringify(window.__wickline.views()[0].drawings.pending.p1)===${JSON.stringify(pending)}`));
        await click(await at(620,260),'left');
        check('left drawing completes normally after erasing', await run(`window.__wickline.views()[0].drawings.items.length===1 && !window.__wickline.views()[0].drawings.pending`));
        await key('Escape');await fixture([]);

        const indicatorsBefore=await run(`JSON.stringify(window.__wickline.views()[0].state.indicators)`);
        const indicatorPoint=type=>run(`(()=>{const v=window.__wickline.views()[0],e=[...v.live.values()].find(e=>e.inst.type===${JSON.stringify(type)}),api=e.series[0].api,r=api.getPane().getHTMLElement().getBoundingClientRect(),host=v.chartEl.getBoundingClientRect(),range=v.chart.timeScale().getVisibleLogicalRange(),index=Math.floor((Math.max(30,range.from)+Math.min(v.bars.length-2,range.to))/2),d=api.dataByIndex(index);return {x:host.left+v.chart.timeScale().logicalToCoordinate(index),y:r.top+api.priceToCoordinate(d.value)}})()`);
        for(const type of ['ema','volume','rsi'])await click(await indicatorPoint(type));
        const legend=await run(`(()=>{const r=window.__wickline.views()[0].el.querySelector('.lg-row .lg-name').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
        await click(legend);
        check('middle clicks on overlay plots, volume, pane plots and legend names never remove indicators', await run(`JSON.stringify(window.__wickline.views()[0].state.indicators)===${JSON.stringify(indicatorsBefore)} && window.__wickline.views()[0].main.data().length===220`));
        // Native wheel routing needs a focused window; keep it off-screen and out of the taskbar.
        win.setSkipTaskbar(true);win.setPosition(-10000,-10000);win.show();win.focus();await wait(100);
        await run(`window.__wheelEvents=0;window.addEventListener('wheel',()=>window.__wheelEvents++,true)`);
        const wheel=await at(500,240),span=()=>run(`(()=>{const r=window.__wickline.views()[0].chart.timeScale().getVisibleLogicalRange();return r.to-r.from})()`);
        await frame();win.webContents.focus();mouse('mouseMove',wheel,'none');await wait(80);const oldSpan=await span();
        win.webContents.sendInputEvent({type:'mouseWheel',x:Math.round(wheel.x),y:Math.round(wheel.y),deltaX:0,deltaY:-120,canScroll:true});await wait(250);
        const newSpan=await span(),wheelEvents=await run(`window.__wheelEvents`);
        check('ordinary wheel zoom remains enabled', wheelEvents>0 && Math.abs(newSpan-oldSpan)>1, `events=${wheelEvents}, before=${oldSpan}, after=${newSpan}`);

        await prepare();await fixture([{id:'axis-keep',x:200}]);
        const axis=await run(`(()=>{const r=window.__wickline.views()[0].chartEl.getBoundingClientRect();return {x:r.right-15,y:r.top+170}})()`);
        await click(axis);
        const pane=await run(`(()=>{const r=window.__wickline.views()[0].chart.panes()[1].getHTMLElement().getBoundingClientRect();return {x:r.left+200,y:r.top+25}})()`);await click(pane);
        check('axes and indicator panes cannot erase main-pane drawings', (await ids()).join()==='axis-keep');
        const safe=await at(600,230);
        mouse('mouseMove',safe,'none');mouse('mouseDown',safe);await run(`window.dispatchEvent(new PointerEvent('pointercancel',{pointerId:window.__middlePointer}))`);mouse('mouseUp',safe);await wait(30);
        check('pointer cancellation clears temporary erasing state', await idle());
        mouse('mouseDown',safe);await run(`document.querySelector('#charts').releasePointerCapture(window.__middlePointer)`);mouse('mouseMove',{x:safe.x+2,y:safe.y});mouse('mouseUp',safe);await wait(40);
        check('lost pointer capture cannot leave the eraser stuck', await idle());

        await run(`document.querySelector('#layout-menu [data-layout="2v"]').click()`);
        await until(`window.__wickline.views().length===2`);await prepare();await wait(100);
        await fixture([{id:'left-target',x:130},{id:'left-keep',x:290}]);
        await fixture([{id:'right-target',x:130},{id:'right-keep',x:290}],1);
        await click(await at(60,240),'left');await key('T',['alt']);await click(await at(70,230),'left');
        check('cross-chart cancellation fixture has an unfinished source drawing', await run(`!!window.__wickline.views()[0].drawings.pending`));
        const left=await anchor('left-target'),right=await anchor('right-target',1);
        mouse('mouseMove',left,'none');mouse('mouseDown',left);mouse('mouseMove',right);mouse('mouseUp',right);await wait(80);
        check('cross-chart sweep erases only the drawings under each local pointer', (await ids()).join()==='left-keep' && (await ids(1)).join()==='right-keep');
        check('activating another chart cancels the previous unfinished drawing and resets its tool', await run(`!window.__wickline.views()[0].drawings.pending && window.__wickline.views()[0].drawings.tool==='cursor'`));
        await key('Z',['control']);
        check('Undo is local to the last erased chart', (await ids()).join()==='left-keep' && (await ids(1)).join()==='right-target,right-keep');
        await key('Y',['control']);
        check('Redo remains local to the active chart', (await ids()).join()==='left-keep' && (await ids(1)).join()==='right-keep');

        await fixture([{id:'deleted-left',x:120},{id:'survivor-left',x:280}]);
        await fixture([{id:'deleted-right',x:120},{id:'survivor-right',x:280}],1);
        await click(await anchor('deleted-left'));await click(await anchor('deleted-right',1));
        await until(`JSON.parse(localStorage.getItem('wickline.workspace'))?.layout==='2v'`);
        check('drawing deletion persists immediately without changing indicator or candle data', await run(`window.__wickline.views().every(v=>JSON.stringify(v.drawings.items)===localStorage.getItem('wickline.drawings.'+v.state.symbol) && v.state.indicators.length===3 && v.main.data().length===220 && [...v.live.values()].every(e=>e.out && e.series.every(s=>s.api.data().length>0)))`));
        writeFileSync(path.join(profile,'eraser-expected.json'),JSON.stringify(await run(`window.__wickline.views().map(v=>v.drawings.items)`)));
        writeFileSync(path.join(profile,'eraser-indicators-expected.json'),JSON.stringify(await run(`window.__wickline.views().map(v=>v.state.indicators)`)));
      }
      check('no application console errors',errors.length===0,errors.join('; '));
      session.defaultSession.flushStorageData();await session.defaultSession.cookies.flushStore();
      console.log(`middle mouse eraser Electron ${process.argv.at(-1)}: ${passed} passed, ${failed} failed`);
      win.destroy();app.exit(failed?1:0);
    } catch(error) {console.error(error);if(errors.length)console.error(errors.join('\n'));win.destroy();app.exit(1)}
  }).catch(error=>{console.error(error);app.exit(1)});
}
