// Native alert-line/body/title/axis editing, isolated offline data and profile. No ordinary user entry.
// WICKLINE_ALERT_CLICK_ARTIFACTS optionally chooses the parent of a new click-* artifact directory.
import assert from 'node:assert/strict';
import {appendFileSync,existsSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
const file=fileURLToPath(import.meta.url), wait=ms=>new Promise(r=>setTimeout(r,ms));
const base=process.env.WICKLINE_ALERT_CLICK_ARTIFACTS||path.join(os.tmpdir(),'wickline-alert-click-e2e');
const output=process.env.WICKLINE_ALERT_CLICK_OUTPUT||path.join(base,`click-native-${new Date().toISOString().replace(/[:.]/g,'-')}-${process.pid}`);
const log=(...args)=>{const s=args.map(a=>typeof a==='string'?a:JSON.stringify(a)).join(' ');console.log(s);appendFileSync(path.join(output,'native.log'),s+'\n');};
const json=(name,data)=>writeFileSync(path.join(output,name),JSON.stringify(data,null,2)+'\n',{flag:'wx'});
const fixtures=[
  {id:'native-alert-a',symbol:'YAHOO:AAPL',price:129.04,condition:'cross',message:'Native level A',active:true,created:1700000000000,line:{visible:true,color:'#FF9800',style:'dotted'}},
  {id:'native-alert-b',symbol:'YAHOO:AAPL',price:132.21,condition:'up',message:'Native level B',active:true,created:1700000000001,line:{visible:true,color:'#20C997',style:'solid'}},
  {id:'native-alert-hidden',symbol:'YAHOO:AAPL',price:126.5,condition:'down',message:'Hidden is not clickable',active:true,created:1700000000002,line:{visible:false,color:'#845EF7',style:'dotted'}},
  {id:'native-alert-triggered',symbol:'YAHOO:AAPL',price:124.75,condition:'cross',message:'Inactive is not clickable',active:false,created:1700000000003,triggeredAt:1700000500000,triggerPrice:124.7,line:{visible:true,color:'#339AF0',style:'dashed'}},
  {id:'native-alert-other-symbol',symbol:'YAHOO:MSFT',price:130.5,condition:'cross',message:'Other symbol',active:true,created:1700000000004,line:{visible:true,color:'#E040FB',style:'solid'}},
];
if(!process.versions.electron){
  const {createRequire}=await import('node:module');const {spawn}=await import('node:child_process');const {createConnection}=await import('node:net');const {startServer}=await import('../server.mjs');
  mkdirSync(base,{recursive:true});assert.equal(path.resolve(path.dirname(output)),path.resolve(base));assert.match(path.basename(output),/^click-/);mkdirSync(output);
  const profile=path.join(output,'profile');mkdirSync(profile);const electron=process.env.WICKLINE_TEST_ELECTRON||createRequire(import.meta.url)('electron');
  const resources=['public/js/chart-view.js','public/js/app.js','public/js/alerts.js','public/js/alert-line-style.js','public/js/price-axis-actions.js','public/index.html','public/css/style.css','test/alert-line-click.e2e.mjs'];
  if(existsSync(new URL('../public/js/alert-line-click.js',import.meta.url)))resources.push('public/js/alert-line-click.js');
  const hash=()=>Object.fromEntries(resources.map(n=>[n,createHash('sha256').update(readFileSync(new URL('../'+n,import.meta.url))).digest('hex')]));
  const result={output,profile,electron,node:process.execPath,before:hash(),started:new Date().toISOString()};let server;
  try{
    const s=await startServer({port:0,host:'127.0.0.1'});server=s.server;result.origin=`http://127.0.0.1:${s.port}`;log('Output:',output,'origin:',result.origin);
    const env={...process.env,WICKLINE_ALERT_CLICK_OUTPUT:output,WICKLINE_ALERT_CLICK_PROFILE:profile,WICKLINE_ALERT_CLICK_ORIGIN:result.origin};delete env.ELECTRON_RUN_AS_NODE;delete env.NODE_OPTIONS;
    const exit=await new Promise((resolve,reject)=>{const child=spawn(electron,[file],{stdio:'inherit',windowsHide:true,env});result.pid=child.pid;const timer=setTimeout(()=>{result.timedOut=true;child.kill();},150000);
      child.once('error',e=>{clearTimeout(timer);reject(e)});child.once('exit',(code,signal)=>{clearTimeout(timer);resolve({code,signal})});});
    Object.assign(result,exit,{exited:true});if(exit.code!==0)process.exitCode=1;log('Electron exit:',exit);
  }catch(e){result.error=String(e.stack||e);log(result.error);process.exitCode=1;}
  finally{
    if(server){const port=server.address()?.port;server.closeAllConnections();await new Promise(r=>server.close(r));result.serverClosed=!server.listening;
      result.portReleased=await new Promise(resolve=>{const s=createConnection({host:'127.0.0.1',port});s.once('connect',()=>{s.destroy();resolve(false)});s.once('error',e=>{s.destroy();resolve(e.code==='ECONNREFUSED')});s.setTimeout(1500,()=>{s.destroy();resolve(false)})});
      log('Private cleanup:',{port,closed:result.serverClosed,released:result.portReleased});if(!result.serverClosed||!result.portReleased)process.exitCode=1;}
    result.after=hash();result.sourceChanged=JSON.stringify(result.before)!==JSON.stringify(result.after);if(result.sourceChanged)process.exitCode=1;
    result.ok=!process.exitCode;result.finished=new Date().toISOString();json('result.json',result);log('Native alert-line clicks:',result.ok?'PASS':'FAIL');
  }
}else{
  const {app,BrowserWindow,session}=await import('electron');app.setPath('userData',process.env.WICKLINE_ALERT_CLICK_PROFILE);
  app.commandLine.appendSwitch('lang','en-US');app.commandLine.appendSwitch('force-device-scale-factor','1.5');app.commandLine.appendSwitch('disable-features','CalculateNativeWinOcclusion');
  app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');app.commandLine.appendSwitch('disable-renderer-backgrounding');app.commandLine.appendSwitch('disable-background-timer-throttling');app.on('window-all-closed',()=>{});
  app.whenReady().then(async()=>{
    const origin=process.env.WICKLINE_ALERT_CLICK_ORIGIN,results=[],errors=[],shots=[],denied=new Set();let held=false,shift=false;
    session.defaultSession.webRequest.onBeforeRequest((d,cb)=>{const u=new URL(d.url),cancel=u.origin!==origin||(u.pathname.startsWith('/api/')&&u.pathname!=='/api/health');if(cancel)denied.add(u.origin+u.pathname);cb({cancel})});
    session.defaultSession.setPermissionRequestHandler((_w,_p,cb)=>cb(false));
    const win=new BrowserWindow({width:1600,height:950,x:-10000,y:-10000,show:false,skipTaskbar:true,webPreferences:{backgroundThrottling:false}});win.showInactive();win.webContents.setAudioMuted(true);
    const run=s=>win.webContents.executeJavaScript(s),views='window.__wickline.views()',v=(i=0)=>`${views}[${i}]`,modal="document.querySelector('#alert-line-modal')";
    win.webContents.on('console-message',e=>{if(e.level==='error'&&!/Failed to load resource|ERR_ABORTED|ERR_BLOCKED_BY_CLIENT/.test(e.message))errors.push(e.message)});
    const until=async s=>{for(let i=0;i<150;i++){if(await run(s))return;await wait(40)}throw Error('Timed out: '+s)};
    const check=async(name,value,detail)=>{const ok=typeof value==='string'?await run(value):value;results.push({name,ok:ok===true,...(detail===undefined?{}:{detail})});log(`${ok===true?'ok':'FAIL'} ${name}`,detail??'');return ok===true;};
    const frame=async()=>{await wait(100);for(let i=0;;i++){try{await win.webContents.capturePage();await wait(70);return await win.webContents.capturePage()}catch(e){if(i===8||!/UnknownVizError/.test(String(e)))throw e;await wait(100)}}};
    const shot=async name=>{const png=(await frame()).toPNG(),p=path.join(output,`${name}.png`);writeFileSync(p,png,{flag:'wx'});shots.push({path:p,width:png.readUInt32BE(16),height:png.readUInt32BE(20),sha256:createHash('sha256').update(png).digest('hex')});log('Screenshot:',p);};
    const mouse=(type,p,button='left')=>{if(type==='mouseDown')held=true;if(type==='mouseUp')held=false;win.webContents.sendInputEvent({type,x:Math.round(p.x),y:Math.round(p.y),button,clickCount:1,modifiers:[...(held&&button==='left'?['leftbuttondown']:[]),...(shift?['shift']:[])]});};
    const move=async p=>{mouse('mouseMove',p);await wait(70);};
    const center=selector=>run(`(()=>{const el=document.querySelector(${JSON.stringify(selector)});if(!el||!el.getClientRects().length)throw Error('Not visible: '+${JSON.stringify(selector)});const r=el.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`);
    const click=async(p,button='left')=>{if(typeof p==='string')p=await center(p);await move(p);mouse('mouseDown',p,button);await wait(35);mouse('mouseUp',p,button);await wait(110);};
    const key=async(keyCode,modifiers=[])=>{for(const type of ['keyDown','keyUp'])win.webContents.sendInputEvent({type,keyCode,modifiers});await wait(60);};
    const setShift=on=>{shift=on;win.webContents.sendInputEvent({type:on?'keyDown':'keyUp',keyCode:'Shift',modifiers:on?['shift']:[]});};
    const at=(price,zone='body',i=0)=>run(`(()=>{const x=${v(i)},r=x.chartEl.getBoundingClientRect(),p=x.chart.panes()[0].getHTMLElement().getBoundingClientRect(),w=x.chart.timeScale().width(),a=x.chart.priceScale('right').width();return{x:r.left+${zone==='body'?'w*.45':zone==='title'?'w-16':'w+a*.65'},y:p.top+x.main.priceToCoordinate(${price})}})()`);
    const items=()=>run("JSON.parse(localStorage.getItem('wickline.alerts')||'[]')");
    const core=({line,...rest})=>JSON.stringify(rest);
    const history=()=>run(`JSON.stringify({items:${v()}.drawings.items,history:[...${v()}.drawings._histories]})`);
    const count=()=>run('window.__nativeEditCalls.length');
    const observe=()=>run(`(()=>{window.__nativeEditCalls||=[];for(const x of ${views}){if(x.hooks.__nativeObserved)continue;const original=x.hooks.onEditAlertLine;if(typeof original!=='function')throw Error('Missing actual onEditAlertLine hook');x.hooks.onEditAlertLine=function(...args){window.__nativeEditCalls.push({id:args[1],viewIndex:${views}.indexOf(args[0]),at:performance.now()});return original.apply(this,args)};x.hooks.__nativeObserved=true;}})()`);
    const fixture=async()=>{
      await run(`(()=>{for(const x of ${views}){x.loadGen++;x.feed?.close();x.feed={close(){},canLoadMore:false};x.setIndicators([]);x.bars=Array.from({length:180},(_,i)=>({time:1700000000+i*3600,open:135+i*.002,high:i===40?141:136+i*.002,low:i===40?119:134+i*.002,close:135.5+i*.002,volume:1000}));x.meta={precision:2,tzOffset:0};x.main.applyOptions({priceFormat:x.priceFormat(),priceLineVisible:false,lastValueVisible:false});x.drawings.setContext(x.state.symbol,x.tf.sec);x.renderAll(true);x.chart.priceScale('right').applyOptions({minimumWidth:110});x.applyAlertLines();x.updateTitle();x.showError(null);x.q('.overlay.loading').hidden=true;}})()`);
      await frame();await observe();await wait(100);
    };
    const cancel=async()=>{await click('#alert-line-form .close');await until(`${modal}.hidden`);};
    const open=async(id,zone='body',i=0)=>{
      const a=(await items()).find(a=>a.id===id),before=await count();assert.ok(a,'fixture alert exists');
      await click(await at(a.price,zone,i));await until(`!${modal}.hidden`);
      const calls=await run('window.__nativeEditCalls');
      await check(`${zone} native click opens the exact alert once: ${id}`,calls.length===before+1&&calls.at(-1).id===id&&calls.at(-1).viewIndex===i,calls.slice(before));
      await check(`${zone} settings summary and controls match ${id}`,`document.querySelector('#al-edit-line-summary').textContent.includes(${JSON.stringify(a.symbol.split(':')[1])})&&document.querySelector('#al-edit-line-summary').textContent.includes(${JSON.stringify(String(a.price))})&&document.querySelector('#al-edit-line-color').value.toUpperCase()===${JSON.stringify(a.line.color)}&&document.querySelector('#al-edit-line-style').value===${JSON.stringify(a.line.style)}`);
      return a;
    };
    const noOpen=async(name,fn)=>{const before=await count();await fn();await wait(130);await check(name,await run(`${modal}.hidden`)&&await count()===before);};
    const select=async(selector,value)=>{const index=await run(`[...document.querySelector(${JSON.stringify(selector)}).options].findIndex(o=>o.value===${JSON.stringify(value)})`);assert.ok(index>=0);await click(selector);await key('Home');for(let i=0;i<index;i++)await key('Down');await key('Enter');await key('Tab');assert.equal(await run(`document.querySelector(${JSON.stringify(selector)}).value`),value);};
    const color=async value=>run(`(()=>{const c=document.querySelector('#al-edit-line-color');if(c.disabled)throw Error('Disabled color fixture');c.value=${JSON.stringify(value)};c.dispatchEvent(new Event('input',{bubbles:true}));c.dispatchEvent(new Event('change',{bubbles:true}));})()`);
    const scenario=async(name,fn)=>{log('Scenario:',name);try{await fn()}catch(e){await check(name+' completes',false,String(e.stack||e));try{await shot(name.replace(/[^a-z0-9]/gi,'-')+'-failure')}catch{}}
      finally{if(held){mouse('mouseUp',{x:2,y:2});await wait(60)}if(shift)setShift(false);if(await run(`!${modal}.hidden`))await key('Escape');}};
    try{
      // Only this new test profile receives deterministic alert records. The actual app manager reads them.
      await win.loadURL(`${origin}/api/health`);await run(`localStorage.setItem('wickline.alerts',${JSON.stringify(JSON.stringify(fixtures))})`);
      await win.loadURL(`${origin}/?e2e#s=YAHOO:AAPL&tf=1h`);await until(`!!window.__wickline?.views().length`);await fixture();win.webContents.focus();
      await check('real fractional DPI is 1.5',await run('devicePixelRatio===1.5'));
      await run(`${v()}.drawings.addHorizontalLine(137.5);${v()}.drawings.select(null);undefined`);
      await check('nonempty ordinary drawing history is available as an invariant',`${v()}.drawings.items.length===1&&${v()}.drawings._history().undo.length===1`);
      await scenario('exact line identities and appearance-only saves',async()=>{
        const h=await history(),before=await items();
        await open('native-alert-a');await color('#d6336c');await click('#alert-line-form button[type="submit"]');await until(`${modal}.hidden`);
        const afterA=await items();
        await check('line A native edit changes only its appearance and never conditions or history',afterA.every((a,i)=>core(a)===core(before[i]))&&afterA.find(a=>a.id==='native-alert-a').line.color==='#D6336C'&&JSON.stringify(afterA.filter(a=>a.id!=='native-alert-a'))===JSON.stringify(before.filter(a=>a.id!=='native-alert-a'))&&h===await history());
        await open('native-alert-b');await select('#al-edit-line-style','dashed');await click('#alert-line-form button[type="submit"]');await until(`${modal}.hidden`);
        const afterB=await items();await check('line B style save targets only its exact id and preserves metadata/history',afterB.find(a=>a.id==='native-alert-b').line.style==='dashed'&&afterB.every((a,i)=>core(a)===core(before[i]))&&h===await history());
        await shot('two-exact-levels-after-style-edits');
      });
      await scenario('native title and right-axis labels',async()=>{
        for(const id of ['native-alert-a','native-alert-b'])for(const zone of ['title','axis']){await open(id,zone);await shot(`${id}-${zone}-settings`);await cancel();}
      });
      await scenario('hidden inactive and other symbol do not hit',async()=>{
        for(const price of [126.5,124.75,130.5])for(const zone of ['body','axis'])await noOpen(`${zone} rejects invisible/inactive/nonmatching level ${price}`,async()=>click(await at(price,zone)));
      });
      await scenario('native drag and middle input never open settings',async()=>{
        await noOpen('native plot drag over an alert is not mistaken for a click',async()=>{const p=await at(129.04);await move(p);mouse('mouseDown',p);for(let n=1;n<=6;n++){mouse('mouseMove',{x:p.x+n*8,y:p.y+n*3});await wait(30)}mouse('mouseUp',{x:p.x+48,y:p.y+18});});
        await run(`${v()}.resetView()`);await frame();
        const beforeScale=await run(`Math.abs(${v()}.main.priceToCoordinate(125)-${v()}.main.priceToCoordinate(135))`);
        await noOpen('native right-axis price drag does not open settings',async()=>{const p=await at(129.04,'axis');await move(p);mouse('mouseDown',p);for(let n=1;n<=7;n++){mouse('mouseMove',{x:p.x,y:p.y+n*8});await wait(25)}mouse('mouseUp',{x:p.x,y:p.y+56});});
        const afterScale=await run(`Math.abs(${v()}.main.priceToCoordinate(125)-${v()}.main.priceToCoordinate(135))`);
        await check('right-axis drag still performs native scaling',Math.abs(afterScale-beforeScale)>1,{beforeScale,afterScale});await run(`${v()}.resetView()`);await frame();
        const state=JSON.stringify(await items()),h=await history();await noOpen('native middle button does not edit alert settings',async()=>click(await at(129.04),'middle'));
        await check('middle input leaves alerts and unrelated drawing history unchanged',JSON.stringify(await items())===state&&await history()===h);
      });
      await scenario('tools and native temporary measurement have priority',async()=>{
        await key('T',['alt']);await noOpen('selected trend tool receives the click instead of editing an alert',async()=>click(await at(129.04)));
        await check('the native trend click really leaves a pending drawing',`${v()}.drawings.tool==='trend'&&!!${v()}.drawings.pending`);
        await noOpen('pending drawing completes normally instead of editing an alert',async()=>click(await at(132.21)));
        await check('second native click really completes the ordinary trend',`!${v()}.drawings.pending&&${v()}.drawings.items.some(d=>d.type==='trend')`);
        await click('#undo-btn');await run(`${v()}.setTool('cursor')`);
        const start=await at(129.04);setShift(true);await move(start);mouse('mouseDown',start);await until(`!!${v()}.shiftMeasure.session?.captured`);await frame();mouse('mouseUp',start);setShift(false);
        await noOpen('native Shift anchor starts measurement without alert editing',async()=>move(await at(132.21)));
        await check('temporary measurement is genuinely active',`${v()}.drawings.measuring&&!!${v()}.shiftMeasure.session`);
        await noOpen('finishing measurement on an alert level does not open settings',async()=>click(await at(132.21)));await key('Escape');
      });
      await scenario('ordinary drawing priority and alert label exception',async()=>{
        const id=await run(`(()=>{const d=${v()}.drawings.addHorizontalLine(129.04);${v()}.drawings.updateSelected({color:'#4FA3F7',style:'solid'});${v()}.drawings.select(null);return d.id})()`);
        await noOpen('ordinary coincident drawing body wins over alert body edit',async()=>click(await at(129.04)));
        await check('the ordinary drawing is really selected',`${v()}.drawings.selectedId===${JSON.stringify(id)}&&!${v()}.q('.draw-bar').hidden`);
        const h=await history();await open('native-alert-a','axis');await cancel();await check('alert price label may open settings without changing ordinary drawing/history',await history()===h);
        await open('native-alert-a','title');await cancel();await shot('ordinary-drawing-priority-preserved');
      });
      await scenario('inactive chart activation and symbol filtering',async()=>{
        await click('#layout-btn');await click('#layout-menu [data-layout="2h"]');await until(`${views}.length===2`);await run(`${v(1)}.setSymbol('YAHOO:AAPL')`);await fixture();
        await click(await at(138,'body',0));await check('first chart is active before clicking the other chart',`${v(0)}.el.classList.contains('active')&&!${v(1)}.el.classList.contains('active')`);
        await open('native-alert-b','body',1);await check('clicking an alert activates its formerly inactive chart',`${v(1)}.el.classList.contains('active')&&!${v(0)}.el.classList.contains('active')`);await cancel();
        await run(`${v(1)}.setSymbol('YAHOO:MSFT')`);await fixture();
        await noOpen('AAPL-only level is not clickable in the MSFT chart',async()=>click(await at(132.21,'body',1)));
        await open('native-alert-other-symbol','axis',1);await cancel();await shot('two-symbol-exact-alert-identities');
      });
      await check('no unexpected application renderer errors',errors.length===0,errors);
      json('final-state.json',{alerts:await items(),calls:await run('window.__nativeEditCalls'),drawings:await run(`${views}.map(x=>x.drawings.items)`)});
      await session.defaultSession.flushStorageData();await session.defaultSession.cookies.flushStore();
    }catch(e){await check('phase completes without harness exception',false,String(e.stack||e));try{await shot('fatal-failure')}catch{}}
    finally{if(held)mouse('mouseUp',{x:2,y:2});if(shift)setShift(false);const passed=results.filter(r=>r.ok).length,failed=results.length-passed;json('checks.json',{pid:process.pid,passed,failed,results,shots,errors,blockedNetwork:[...denied],colorInput:'HTML color value fixture; OS chooser not automated'});log(`Native click checks: ${passed} passed, ${failed} failed`);win.destroy();app.exit(failed?1:0);}
  }).catch(e=>{log(String(e.stack||e));app.exit(1)});
}
