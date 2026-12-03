// Offline price-axis state/geometry and real drawing history/storage regressions.
// Real browser input and layout are covered separately by price-axis-actions.e2e.mjs.
import assert from 'node:assert/strict';
import { axisPrice, menuPosition, PriceAxisActions } from '../public/js/price-axis-actions.js';
import { DrawingLayer } from '../public/js/drawings.js';

let n = 0;
const ok = (name, fn) => { fn(); n++; console.log(`  ok ${name}`); };

ok('price conversion uses the actual series coordinate, rounded to display precision', () => {
  assert.equal(axisPrice({ coordinateToPrice: (y) => 60112.476 + y }, 0, 2), 60112.48);
  assert.equal(axisPrice({ coordinateToPrice: (y) => 1.2345678 + y }, 0, 5), 1.23457);
});
ok('zero and negative prices are valid, not treated as missing', () => {
  for (const p of [0, -12.345]) assert.equal(axisPrice({ coordinateToPrice: () => p }, 0, 3), p);
});
ok('null, undefined and non-finite conversions never create a target', () => {
  for (const p of [null, undefined, NaN, Infinity, -Infinity]) assert.equal(axisPrice({ coordinateToPrice: () => p }, 0), null);
  assert.equal(axisPrice(null, 0), null);
});
ok('integer, crypto and compact-axis precision retain real underlying prices', () => {
  for (const [v,p] of [[60112.7,0],[0.00000123456,8],[2.043e12,0]]) {
    assert.equal(axisPrice({ coordinateToPrice: () => v }, 0, p), Number(v.toFixed(p)));
  }
});
ok('menu placement flips up and left at the viewport edge', () => {
  assert.deepEqual(menuPosition({right:990,bottom:690}, {width:340,height:100}, {width:1000,height:700}), {left:650,top:592});
});
ok('menu placement stays in bounds near the upper-left corner', () => {
  assert.deepEqual(menuPosition({right:20,bottom:10}, {width:300,height:120}, {width:320,height:500}), {left:8,top:14});
});

const saved = new Map();
globalThis.localStorage = { getItem: (k) => saved.get(k) ?? null, setItem: (k,v) => saved.set(k,String(v)) };
function layer(key = `AXIS-${n}`) {
  const d = new DrawingLayer({ formatPrice: String });
  d.attached({ chart: {timeScale: () => ({width: () => 800})},
    series: {priceToCoordinate: (p) => 100-p, coordinateToPrice: (y) => 100-y}, requestUpdate() {} });
  d.setContext(key, 3600);
  d.setBars([{time:1000,open:40,high:60,low:30,close:50},{time:4600,open:50,high:60,low:30,close:50}]);
  return d;
}
ok('a quick line has an exact price and normal editable drawing shape', () => {
  const d = layer(), item = d.addHorizontalLine(45.67);
  assert.equal(item.type, 'hline');
  assert.deepEqual(item.p1, {time:4600,price:45.67});
  assert.deepEqual(item.p2, item.p1);
  assert.notEqual(item.p2, item.p1);
  assert.equal(d.selectedId, item.id);
  assert.equal(d.tool, 'cursor');
  d.updateSelected({color:'#FF0000',width:3});
  assert.equal(item.color, '#FF0000');
  assert.equal(item.width, 3);
});
ok('a quick line is exactly one undo step and can be redone', () => {
  const d = layer(), item = d.addHorizontalLine(55.22);
  assert.equal(d._history().undo.length, 1);
  assert.equal(d.canUndo, true);
  assert.equal(d.undo(), true);
  assert.equal(d.items.length, 0);
  assert.equal(d.canUndo, false);
  assert.equal(d.redo(), true);
  assert.equal(d.items[0].id, item.id);
  assert.equal(d.items[0].p1.price, 55.22);
});
ok('multiple quick lines remain separate history steps', () => {
  const d = layer();
  d.addHorizontalLine(40); d.addHorizontalLine(41);
  assert.equal(d._history().undo.length, 2);
  d.undo(); assert.equal(d.items.length, 1);
  d.undo(); assert.equal(d.items.length, 0);
});
ok('quick lines are saved per symbol and restored by a fresh layer', () => {
  const d = layer(), item = d.addHorizontalLine(12.34), restored = layer(d.key);
  assert.equal(restored.items[0].id, item.id);
  assert.equal(restored.items[0].p1.price, 12.34);
  assert.equal(layer('OTHER-SYMBOL').items.length, 0);
});
ok('adding a quick line picks up newer same-symbol storage before saving', () => {
  const a = layer(), b = layer(a.key);
  a.addHorizontalLine(40);
  b.addHorizontalLine(50);
  assert.deepEqual(b.items.map((d) => d.p1.price), [40,50]);
  b.undo(); assert.deepEqual(b.items.map((d) => d.p1.price), [40]);
});
ok('strong drawing magnet cannot replace the selected axis price', () => {
  const d = layer(); d.setMagnet('strong');
  assert.equal(d.addHorizontalLine(45.67).p1.price, 45.67);
});
ok('quick lines honor the saved horizontal-line default style', () => {
  const d = layer();
  let requested;
  d.styleFor = (tool) => { requested = tool; return {color:'#123456',width:4,style:'dashed',text:'Level'}; };
  const item = d.addHorizontalLine(42);
  assert.equal(requested, 'hline');
  assert.equal(item.color, '#123456');
  assert.equal(item.style, 'dashed');
  assert.equal(item.width, 4);
  assert.equal(item.text, 'Level');
});
ok('missing style templates do not break quick placement', () => {
  const d = layer(); d.styleFor = () => { throw Error('unavailable'); };
  assert.equal(d.addHorizontalLine(0).color, '#FF9800');
});
for (const mode of ['no-key','no-series','no-bars','non-finite','tool','pending','drag','erasing','measuring']) {
  ok(`${mode} refuses quick placement without changing storage or history`, () => {
    const d = layer();
    let p = 45;
    if (mode === 'no-key') d.key = null;
    else if (mode === 'no-series') d.series = null;
    else if (mode === 'no-bars') d.bars = [];
    else if (mode === 'non-finite') p = NaN;
    else if (mode === 'tool') d.setTool('trend');
    else d[mode] = {};
    const before = JSON.stringify([...saved]);
    assert.equal(d.addHorizontalLine(p), false);
    assert.equal(JSON.stringify([...saved]), before);
    assert.equal(d.items.length, 0);
  });
}
ok('completed temporary readouts clear only when a line is actually added', () => {
  const d = layer(); d.measurement = {type:'measure'};
  assert.equal(d.addHorizontalLine(NaN), false); assert.ok(d.measurement);
  assert.ok(d.addHorizontalLine(-12.34)); assert.equal(d.measurement, null);
});

// A small DOM model to exercise controller events and cleanup without a browser dependency.
class Element {
  constructor(doc) { this.ownerDocument=doc; this.children=[]; this.events=new Map(); this.attrs={}; this.style={}; this.hidden=false; }
  append(...items) { this.children.push(...items); }
  remove() { this.removed = true; }
  setAttribute(k,v) { this.attrs[k]=v; }
  contains(node) { return node === this || this.children.some((c) => c.contains(node)); }
  addEventListener(t,f) { const set=this.events.get(t)||new Set(); set.add(f); this.events.set(t,set); }
  removeEventListener(t,f) { this.events.get(t)?.delete(f); }
  fire(type, overrides={}) {
    const e={target:this,clientX:400,clientY:200,buttons:0,pointerType:'mouse',preventDefault(){this.prevented=true;},stopPropagation(){this.stopped=true;},...overrides};
    for (const f of this.events.get(type)||[]) f(e);
    return e;
  }
  getBoundingClientRect() { return {left:100,top:50,right:900,bottom:350}; }
  focus() { this.ownerDocument.activeElement=this; }
  set innerHTML(text) {
    if (text.includes('aria-haspopup')) {
      this.button=new Element(this.ownerDocument); this.span=new Element(this.ownerDocument); this.append(this.button,this.span);
    } else {
      this.items=['alert','hline'].map((action) => { const b=new Element(this.ownerDocument); b.dataset={priceAction:action}; b.span=new Element(this.ownerDocument); b.append(b.span); return b; });
      this.append(...this.items);
    }
  }
  querySelector(s) {
    if (s==='button') return this.button;
    if (s==='span') return this.span;
    return this.items.find((b)=>s.includes(`"${b.dataset.priceAction}"`)).span;
  }
  querySelectorAll() { return this.items; }
  get offsetWidth() { return 300; }
  get offsetHeight() { return 100; }
}
const oldObserver = globalThis.ResizeObserver;
globalThis.ResizeObserver = class { observe(){} disconnect(){this.disconnected=true;} };
function controller() {
  const doc=new Element(null); doc.ownerDocument=doc;
  doc.createElement=()=>new Element(doc); doc.body=new Element(doc);
  doc.defaultView=new Element(doc); Object.assign(doc.defaultView,{innerWidth:1000,innerHeight:700});
  const el=new Element(doc), chartEl=new Element(doc), d=layer();
  el.append(chartEl);
  const overlays={'.overlay.loading':{hidden:true},'.overlay.error':{hidden:true}};
  const calls=[];
  const pane=new Element(doc);
  const v={el,chartEl,drawings:d,bars:d.bars,main:d.series,state:{symbol:d.key,tf:'1h'},meta:{precision:2},loadGen:1,
    chart:{panes:()=>[{getHTMLElement:()=>pane,getHeight:()=>300}],priceScale:(side)=>({width:()=>side==='left'?0:80}),timeScale:()=>({width:()=>720})},
    q:(s)=>overlays[s],formatPrice:(p)=>p.toFixed(2),ticker:'TEST',hooks:{onActivate:()=>calls.push('activate'),onCreateAlert:(_,p)=>calls.push(['alert',p])}};
  const c=new PriceAxisActions(v);
  return {c,v,doc,calls,overlays};
}
ok('mouse hover shows a price and a plus at the main plot edge', () => {
  const {c}=controller(); c.view.chartEl.fire('pointermove');
  assert.equal(c.root.hidden,false); assert.equal(c.point.price,-50);
  assert.equal(c.root.style.left,'692px'); assert.equal(c.guide.style.top,'150px');
  c.destroy();
});
ok('moving from plot into the right scale still uses the main price coordinate', () => {
  const {c}=controller(); c.move({clientX:860,clientY:200,buttons:0});
  assert.equal(c.point.price,-50); c.destroy();
});
for (const [x,y] of [[400,351],[400,49],[99,200],[901,200]]) {
  ok(`outside the main pane (${x},${y}) hides the control`, () => {
    const {c}=controller(); c.move({clientX:x,clientY:y}); assert.equal(c.root.hidden,true); c.destroy();
  });
}
for (const mode of ['destroyed','rebuilding','replayPick','drag','pending','erasing','measuring','tool','loading','error','symbol-context']) {
  ok(`${mode} suppresses the quick control`, () => {
    const {c,v,overlays}=controller();
    if(mode==='tool') v.drawings.tool='trend';
    else if(mode==='loading'||mode==='error') overlays[`.overlay.${mode}`].hidden=false;
    else if(mode==='symbol-context') v.state.symbol='DIFFERENT';
    else if(['pending','erasing','measuring'].includes(mode)) v.drawings[mode]=true;
    else v[mode]=true;
    c.view.chartEl.fire('pointermove'); assert.equal(c.root.hidden,true); c.destroy();
  });
}
ok('touch, Shift and pressed buttons do not steal existing chart gestures', () => {
  const {c}=controller();
  for (const e of [{pointerType:'touch'},{shiftKey:true},{buttons:1},{buttons:4}]) {
    c.view.chartEl.fire('pointermove',e); assert.equal(c.root.hidden,true);
  }
  c.destroy();
});
ok('existing alert labels keep the plus off their clickable area', () => {
  const {c,v}=controller();
  v.alertLineHit=()=>({id:'alert',label:true});
  c.view.chartEl.fire('pointermove'); assert.equal(c.root.hidden,true);
  v.alertLineHit=()=>({id:'alert',label:false});
  c.view.chartEl.fire('pointermove'); assert.equal(c.root.hidden,false);
  v.alertLineHit=()=>({id:'alert',label:true});
  c.root.fire('pointermove'); assert.equal(c.root.hidden,true);
  c.destroy();
});
ok('an explicitly opened plus menu is not dismissed by the alert-label hover rule', () => {
  const {c,v}=controller();
  c.view.chartEl.fire('pointermove'); c.open();
  v.alertLineHit=()=>({id:'alert',label:true});
  c.root.fire('pointermove'); assert.equal(c.menu.hidden,false);
  c.destroy();
});
ok('quick-add remains available at an existing alert without covering its title', () => {
  const {c,v}=controller(); v.alertLineHit=()=>({id:'alert',label:false});
  c.view.chartEl.fire('pointermove');
  assert.equal(c.root.hidden,false); assert.equal(c.root.style.left,'536px');
  assert.equal(c.value.textContent,'-50.00');
  c.button.fire('click'); assert.equal(c.menu.hidden,false); assert.equal(c.target.price,-50);
  c.destroy();
});
ok('a tiny plot preserves alert-label access instead of covering it with quick-add', () => {
  const {c,v}=controller(); v.alertLineHit=()=>({id:'alert',label:false});
  v.chart.timeScale=()=>({width:()=>130});
  c.view.chartEl.fire('pointermove'); assert.equal(c.root.hidden,true); assert.equal(c.guide.hidden,true);
  c.destroy();
});
ok('plus leaves mousedown available to the app outside-click handlers', () => {
  const {c}=controller();
  assert.equal(c.button.fire('mousedown').stopped, undefined);
  assert.equal(c.button.fire('pointerdown').stopped, true);
  assert.equal(c.button.fire('dblclick').stopped, true);
  c.destroy();
});
ok('opening captures the price, activates its chart and offers exactly two actions', () => {
  const {c,calls}=controller(); c.view.chartEl.fire('pointermove'); c.open();
  assert.equal(c.menu.hidden,false); assert.equal(c.menu.items.length,2);
  assert.equal(calls[0],'activate'); assert.notEqual(c.target,c.point);
  const price=c.target.price;
  c.view.chartEl.fire('pointermove',{clientY:250});
  assert.equal(c.target.price,price); assert.equal(c.point.price,price); c.destroy();
});
ok('alert action passes the frozen price to the existing alert hook without creating a line', () => {
  const {c,v,calls}=controller(); c.view.chartEl.fire('pointermove'); c.open(); c.choose('alert');
  assert.deepEqual(calls,['activate',['alert',-50]]); assert.equal(v.drawings.items.length,0);
  assert.equal(c.menu.hidden,true); c.destroy();
});
ok('horizontal-line action uses the captured price and normal drawing history', () => {
  const {c,v}=controller(); c.view.chartEl.fire('pointermove'); c.open(); c.choose('hline');
  assert.equal(v.drawings.items[0].p1.price,-50); assert.equal(v.drawings._history().undo.length,1);
  c.destroy();
});
for (const mode of ['symbol','tf','series','generation']) {
  ok(`a stale ${mode} target cannot act`, () => {
    const {c,v,calls}=controller(); c.view.chartEl.fire('pointermove'); c.open();
    if(mode==='symbol'||mode==='tf') v.state[mode]='OTHER';
    if(mode==='series') v.main={};
    if(mode==='generation') v.loadGen++;
    c.choose('alert'); assert.deepEqual(calls,['activate']); assert.equal(c.menu.hidden,true); c.destroy();
  });
}
ok('opening another chart menu closes the old one', () => {
  const a=controller(), b=controller();
  a.c.view.chartEl.fire('pointermove'); a.c.open();
  b.c.view.chartEl.fire('pointermove'); b.c.open();
  assert.equal(a.c.menu.hidden,true); assert.equal(b.c.menu.hidden,false);
  a.c.destroy(); b.c.destroy();
});
ok('Escape closes just the menu and restores focus to the plus', () => {
  const {c,doc}=controller(); c.view.chartEl.fire('pointermove'); c.open();
  const e=c.menu.fire('keydown',{key:'Escape'});
  assert.equal(e.stopped,true); assert.equal(e.prevented,true); assert.equal(c.menu.hidden,true);
  assert.equal(doc.activeElement,c.button); assert.equal(c.root.hidden,false); c.destroy();
});
ok('arrow keys, Home and End move focus between the two menu items', () => {
  const {c,doc}=controller(); c.view.chartEl.fire('pointermove'); c.open();
  for (const [key,i] of [['ArrowDown',1],['ArrowDown',0],['ArrowUp',1],['Home',0],['End',1]]) {
    c.menu.fire('keydown',{key}); assert.equal(doc.activeElement,c.menu.items[i]);
  }
  c.destroy();
});
for (const mode of ['pointerdown','blur','resize','wheel','hidden','focusout']) {
  ok(`${mode} dismisses a menu without acting`, () => {
    const {c,doc,calls}=controller(); c.view.chartEl.fire('pointermove'); c.open();
    if(mode==='pointerdown') doc.fire('pointerdown',{target:doc});
    if(mode==='blur'||mode==='resize') c.win.fire(mode);
    if(mode==='wheel') c.view.chartEl.fire('wheel');
    if(mode==='hidden') {doc.hidden=true;doc.fire('visibilitychange');}
    if(mode==='focusout') doc.fire('focusin',{target:doc});
    assert.equal(c.menu.hidden,true); assert.deepEqual(calls,['activate']); c.destroy();
  });
}
ok('destroy removes external menu, overlay and all event listeners', () => {
  const {c,doc}=controller(); c.view.chartEl.fire('pointermove'); c.open(); c.destroy();
  assert.equal(c.menu.removed,true); assert.equal(c.root.removed,true); assert.equal(c.guide.removed,true);
  assert.equal(c.resizeObserver.disconnected,true);
  for(const target of [doc,doc.defaultView,c.button,c.menu,c.root,c.view.chartEl]) {
    assert.equal([...target.events.values()].reduce((n,s)=>n+s.size,0),0);
  }
});
if (oldObserver === undefined) delete globalThis.ResizeObserver; else globalThis.ResizeObserver=oldObserver;
delete globalThis.localStorage;
console.log(`price axis actions: ${n} checks passed`);
