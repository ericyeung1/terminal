// Actual ChartView bitmap regression, not an API-options-only assertion. Offline native Electron.
// WICKLINE_ALERT_RENDER_ARTIFACTS optionally selects the artifact parent; every invocation is new.
import assert from 'node:assert/strict';
import {appendFileSync,existsSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
const file=fileURLToPath(import.meta.url), wait=ms=>new Promise(r=>setTimeout(r,ms));
const base=process.env.WICKLINE_ALERT_RENDER_ARTIFACTS||path.join(os.tmpdir(),'wickline-alert-rendering-e2e');
const output=process.env.WICKLINE_ALERT_RENDER_OUTPUT||path.join(base,`visual-rendering-${new Date().toISOString().replace(/[:.]/g,'-')}-${process.pid}`);
const log=(...args)=>{const s=args.map(a=>typeof a==='string'?a:JSON.stringify(a)).join(' ');console.log(s);appendFileSync(path.join(output,'native.log'),s+'\n');};
const json=(name,data)=>writeFileSync(path.join(output,name),JSON.stringify(data,null,2)+'\n',{flag:'wx'});
if(!process.versions.electron){
  const {createRequire}=await import('node:module');
  const {spawn}=await import('node:child_process');
  const {createConnection}=await import('node:net');
  const {startServer}=await import('../server.mjs');
  mkdirSync(base,{recursive:true});
  assert.equal(path.resolve(path.dirname(output)),path.resolve(base));assert.match(path.basename(output),/^visual-/);mkdirSync(output);
  const electron=process.env.WICKLINE_TEST_ELECTRON||createRequire(import.meta.url)('electron');
  const resources=['public/js/chart-view.js','public/js/app.js','public/js/alert-line-style.js','public/js/price-axis-actions.js','public/index.html','public/css/style.css','public/vendor/lightweight-charts.mjs','test/alert-line-rendering.e2e.mjs'];
  if(existsSync(new URL('../public/js/alert-line-click.js',import.meta.url)))resources.push('public/js/alert-line-click.js');
  const hash=()=>Object.fromEntries(resources.map(n=>[n,createHash('sha256').update(readFileSync(new URL('../'+n,import.meta.url))).digest('hex')]));
  const result={output,node:process.execPath,electron,started:new Date().toISOString(),before:hash(),phases:[]};let server;
  try{
    const s=await startServer({port:0,host:'127.0.0.1'});server=s.server;result.origin=`http://127.0.0.1:${s.port}`;log('Output:',output,'origin:',result.origin);
    for(const scale of [1,1.5,2]){
      const profile=path.join(output,`profile-${scale}`);mkdirSync(profile);
      const env={...process.env,WICKLINE_ALERT_RENDER_OUTPUT:output,WICKLINE_ALERT_RENDER_ORIGIN:result.origin,WICKLINE_ALERT_RENDER_PROFILE:profile};delete env.ELECTRON_RUN_AS_NODE;delete env.NODE_OPTIONS;
      const p={scale,profile,started:new Date().toISOString()};
      const exit=await new Promise((resolve,reject)=>{
        const child=spawn(electron,[file,String(scale)],{stdio:'inherit',windowsHide:true,env});p.pid=child.pid;
        const timer=setTimeout(()=>{p.timedOut=true;child.kill();},90000);
        child.once('error',e=>{clearTimeout(timer);reject(e)});child.once('exit',(code,signal)=>{clearTimeout(timer);resolve({code,signal})});
      });Object.assign(p,exit,{finished:new Date().toISOString()});result.phases.push(p);log('Electron exit:',p);if(exit.code!==0)process.exitCode=1;
    }
  }catch(e){result.error=String(e.stack||e);log(result.error);process.exitCode=1;}
  finally{
    if(server){const port=server.address()?.port;server.closeAllConnections();await new Promise(r=>server.close(r));result.serverClosed=!server.listening;
      result.portReleased=await new Promise(resolve=>{const s=createConnection({host:'127.0.0.1',port});s.once('connect',()=>{s.destroy();resolve(false)});s.once('error',e=>{s.destroy();resolve(e.code==='ECONNREFUSED')});s.setTimeout(1500,()=>{s.destroy();resolve(false)})});
      log('Private cleanup:',{port,closed:result.serverClosed,released:result.portReleased});if(!result.serverClosed||!result.portReleased)process.exitCode=1;}
    result.after=hash();result.sourceChanged=JSON.stringify(result.before)!==JSON.stringify(result.after);if(result.sourceChanged)process.exitCode=1;
    result.ok=!process.exitCode&&result.phases.length===3;result.finished=new Date().toISOString();json('result.json',result);log('Alert bitmap regression:',result.ok?'PASS':'FAIL');
  }
}else{
  const {app,BrowserWindow,session,nativeImage}=await import('electron');
  const scale=Number(process.argv.at(-1));app.setPath('userData',process.env.WICKLINE_ALERT_RENDER_PROFILE);
  app.commandLine.appendSwitch('lang','en-US');app.commandLine.appendSwitch('force-device-scale-factor',String(scale));
  // Child-local only: a normal off-screen window must paint current frames, not an occluded stale frame.
  app.commandLine.appendSwitch('disable-features','CalculateNativeWinOcclusion');app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
  app.commandLine.appendSwitch('disable-renderer-backgrounding');app.commandLine.appendSwitch('disable-background-timer-throttling');app.on('window-all-closed',()=>{});
  app.whenReady().then(async()=>{
    const origin=process.env.WICKLINE_ALERT_RENDER_ORIGIN, errors=[],results=[],shots=[],pixels=[];
    session.defaultSession.webRequest.onBeforeRequest((d,cb)=>{const u=new URL(d.url);cb({cancel:u.origin!==origin||(u.pathname.startsWith('/api/')&&u.pathname!=='/api/health')})});
    session.defaultSession.setPermissionRequestHandler((_w,_p,cb)=>cb(false));
    const win=new BrowserWindow({width:1250,height:780,x:-10000,y:-10000,show:false,skipTaskbar:true,webPreferences:{backgroundThrottling:false}});win.showInactive();win.webContents.setAudioMuted(true);
    const run=s=>win.webContents.executeJavaScript(s);
    win.webContents.on('console-message',e=>{if(e.level==='error'&&!/Failed to load resource|ERR_ABORTED|ERR_BLOCKED_BY_CLIENT/.test(e.message))errors.push(e.message)});
    const until=async s=>{for(let i=0;i<150;i++){if(await run(s))return;await wait(40)}throw Error('Timed out: '+s)};
    const check=async(name,ok,detail)=>{results.push({name,ok:ok===true,...(detail===undefined?{}:{detail})});log(`DPR${scale}: ${ok===true?'ok':'FAIL'} ${name}`,detail??'');};
    const frame=async()=>{await wait(130);for(let i=0;;i++){try{await win.webContents.capturePage();await wait(70);return await win.webContents.capturePage()}catch(e){if(i===8||!/UnknownVizError/.test(String(e)))throw e;await wait(100)}}};
    const mouse=async p=>{win.webContents.sendInputEvent({type:'mouseMove',x:Math.round(p.x),y:Math.round(p.y)});await wait(130)};
    const capture=async name=>{const png=(await frame()).toPNG(),w=png.readUInt32BE(16),h=png.readUInt32BE(20),buf=nativeImage.createFromBuffer(png).toBitmap();assert.equal(buf.length,w*h*4);
      const target=path.join(output,`dpr${scale}-${name}.png`);writeFileSync(target,png,{flag:'wx'});shots.push({path:target,width:w,height:h,sha256:createHash('sha256').update(png).digest('hex')});return {w,h,buf};};
    const stats=mask=>{const runs=[];let state=mask[0],n=0;for(const b of mask){if(b===state)n++;else{runs.push({ink:state,n});state=b;n=1}}runs.push({ink:state,n});
      const inner=runs.slice(1,-1),median=a=>{if(!a.length)return null;return a.sort((a,b)=>a-b)[Math.floor(a.length/2)]};
      return {coverage:mask.filter(Boolean).length/mask.length,medianInk:median(inner.filter(r=>r.ink).map(r=>r.n)),medianGap:median(inner.filter(r=>!r.ink).map(r=>r.n)),firstRuns:runs.slice(0,40)};};
    let channel='BGRA';
    const rgb=(im,x,y)=>{const i=(y*im.w+x)*4;return channel==='BGRA'?[im.buf[i+2],im.buf[i+1],im.buf[i]]:[im.buf[i],im.buf[i+1],im.buf[i+2]];};
    const measure=(image,blank,g)=>{
      const sx=image.w/g.viewport.width,sy=image.h/g.viewport.height,x0=Math.ceil((g.left+45)*sx),x1=Math.floor((g.left+g.width-45)*sx),ey=Math.round(g.target.y*sy),rows=[];
      for(let y=ey-Math.ceil(3*sy);y<=ey+Math.ceil(3*sy);y++){
        const mask=[];for(let x=x0;x<=x1;x++){const a=rgb(image,x,y),b=rgb(blank,x,y),r=a[0]-b[0],green=a[1]-b[1],blue=a[2]-b[2];mask.push(r>22&&green>10&&r>green*1.3&&r>Math.max(blue,0)*2.5)}rows.push({y,mask,stats:stats(mask)});
      }
      const peak=rows.reduce((a,b)=>a.stats.coverage>=b.stats.coverage?a:b);
      return {bitmap:{width:image.w,height:image.h,scaleX:sx,scaleY:sy,channel},roi:{x0,x1,expectedY:ey},peakRow:peak.y,...peak.stats,rows:rows.map(r=>({y:r.y,...r.stats}))};
    };
    const alerts=(style,visible=true)=>run(`v.setAlerts([{id:'render-native-alert',symbol:v.state.symbol,price:129.04,condition:'cross',message:'offline rendering fixture',active:true,created:1700000000000,line:{visible:${visible},color:'#FF9800',style:${JSON.stringify(style)}}}]);undefined`);
    try{
      await win.loadURL(`${origin}/?e2e#s=YAHOO:AAPL&tf=1h`);await until('!!window.__wickline?.views().length');
      if(await run('document.documentElement.dataset.theme')!=='dark'){
        const p=await run(`(()=>{const r=document.querySelector('#theme-btn').getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`);await mouse(p);
        for(const type of ['mouseDown','mouseUp'])win.webContents.sendInputEvent({type,x:Math.round(p.x),y:Math.round(p.y),button:'left',clickCount:1});await wait(100);
      }
      await run(`(()=>{window.v=window.__wickline.views()[0];v.loadGen++;v.feed?.close();v.feed={close(){},canLoadMore:false};v.setIndicators([]);
        v.bars=Array.from({length:180},(_,i)=>({time:1700000000+i*3600,open:135+i*.002,high:i===40?141:136+i*.002,low:i===40?119:134+i*.002,close:135.5+i*.002,volume:1000}));
        v.meta={precision:2,tzOffset:0};v.main.applyOptions({priceFormat:v.priceFormat(),priceLineVisible:false,lastValueVisible:false});v.drawings.setContext(v.state.symbol,v.tf.sec);v.renderAll(true);v.showError(null);v.q('.overlay.loading').hidden=true;v.chart.priceScale('right').applyOptions({autoScale:true,minimumWidth:110,scaleMargins:{top:0,bottom:0}});v.setAlerts([]);})()`);
      await frame();await until('v.chart.panes()[0].getHeight()>200&&v.chart.timeScale().width()>300');await run('v.renderAll(true)');await frame();
      const geometry=await run(`(()=>{const r=v.chartEl.getBoundingClientRect(),p=v.chart.panes()[0].getHTMLElement().getBoundingClientRect();return {viewport:{width:innerWidth,height:innerHeight,dpr:devicePixelRatio},left:r.left,top:p.top,width:v.chart.timeScale().width(),height:v.chart.panes()[0].getHeight(),target:{x:r.left+v.chart.timeScale().width()*.53,y:p.top+v.main.priceToCoordinate(129.04)}}})()`);
      await check('requested real device pixel ratio is active',Math.abs(geometry.viewport.dpr-scale)<.01,geometry);
      assert.ok(geometry.target.y>geometry.top+20&&geometry.target.y<geometry.top+geometry.height-20,'actual target is visible');
      const outside={x:150,y:geometry.viewport.height-8};await mouse(outside);const blank=await capture('baseline');
      for(const style of ['solid','dashed','dotted']){
        await mouse(outside);await alerts(style);const off=await capture(`${style}-off`);
        if(style==='solid'){
          const y=Math.round(geometry.target.y*off.h/geometry.viewport.height),a=Math.ceil((geometry.left+45)*off.w/geometry.viewport.width),b=Math.floor((geometry.left+geometry.width-45)*off.w/geometry.viewport.width),counts={BGRA:0,RGBA:0};
          for(const c of ['BGRA','RGBA']){channel=c;for(let yy=y-5;yy<=y+5;yy++)for(let x=a;x<=b;x++){const p=rgb(off,x,yy);if(p[0]>210&&p[1]>80&&p[1]<195&&p[2]<60)counts[c]++}}
          channel=counts.BGRA>=counts.RGBA?'BGRA':'RGBA';assert.ok(Math.max(counts.BGRA,counts.RGBA)>300,'a genuinely orange solid line must appear in captured bitmap');
        }
        const m=measure(off,blank,geometry);pixels.push({style,mode:'off',metrics:m,optionsContextOnly:await run('v.alertLines[0].options()')});
        if(style==='solid')await check('actual product solid line remains continuous',m.coverage>.95,m);
        if(style==='dashed')await check('actual product dashed line still has one-width dash/gap cadence',m.coverage>.40&&m.coverage<.60&&Math.abs(m.medianGap-2*Math.floor(scale))<=1,m);
        if(style==='dotted'){
          const ink=Math.floor(2*scale),gap=4*ink;
          await check('actual product dotted bitmap has sparse two-width ink and real empty gaps',m.coverage>.14&&m.coverage<.28&&Math.abs(m.medianInk-ink)<=1&&Math.abs(m.medianGap-gap)<=1,m);
          await mouse(geometry.target);const hover=measure(await capture('dotted-native-hover'),blank,geometry);pixels.push({style,mode:'native-hover',metrics:hover});
          await check('native same-price hover retains visible orange sparse dot rows and gaps',hover.coverage>.12&&hover.coverage<.30&&Math.abs(hover.medianInk-ink)<=1&&Math.abs(hover.medianGap-gap)<=1,hover);
        }
      }
      await mouse(outside);await run(`v.drawings.addHorizontalLine(129.04);v.drawings.updateSelected({color:'#FF9800',style:'solid'});v.drawings.select(null);undefined`);
      const drawing=await run('JSON.stringify({items:v.drawings.items,history:[...v.drawings._histories]})');
      const overlap=measure(await capture('independent-drawing-overlap'),blank,geometry);await check('independent same-price solid drawing is allowed to remain continuous',overlap.coverage>.95,overlap);
      await alerts('dotted',false);const drawingOnly=measure(await capture('alert-hidden-drawing-retained'),blank,geometry);
      await check('hiding the alert never deletes or restyles an independent drawing',drawing===await run('JSON.stringify({items:v.drawings.items,history:[...v.drawings._histories]})'));
      await check('drawing-only control still renders its ordinary continuous line',drawingOnly.coverage>.95,drawingOnly);
      await check('hidden alert is genuinely absent while drawing is present',await run('v.alertLines.length===0&&v.drawings.items.length===1'));
      pixels.push({style:'dotted',mode:'drawing-overlap',metrics:overlap},{style:'dotted',mode:'drawing-only-alert-hidden',metrics:drawingOnly});
      await check('no unexpected renderer errors',errors.length===0,errors);
    }catch(e){await check('phase completes without harness exception',false,String(e.stack||e));try{await capture('failure')}catch{}}
    finally{const passed=results.filter(r=>r.ok).length,failed=results.length-passed;json(`dpr${scale}-result.json`,{scale,pid:process.pid,passed,failed,results,pixels,shots,errors});log(`DPR${scale} rendering: ${passed} passed, ${failed} failed`);win.destroy();app.exit(failed?1:0);}
  }).catch(e=>{log(String(e.stack||e));app.exit(1)});
}
