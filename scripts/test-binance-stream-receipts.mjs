import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';
const require=createRequire(import.meta.url),ts=require('typescript');
require.extensions['.ts']=(module,file)=>{
 const compiled=ts.transpileModule(readFileSync(file,'utf8'),{
  compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,esModuleInterop:true},fileName:file,
 }).outputText;
 // Probe the real pooled store without adding a production test export or copying its logic.
 module._compile(compiled+(file.endsWith('/useBinanceStream.ts')?'\nexports.ProbeHub = SymbolHub;':''),file);
};
const {ProbeHub}=require('../src/lib/hooks/useBinanceStream.ts');

function fixture(t,market='USDM',symbol='BTCUSDT') {
 let now=100_000,id=0;const timers=new Map(),sockets=[];
 const save=new Map(['window','document','WebSocket','fetch','setInterval','clearInterval','setTimeout','clearTimeout']
  .map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)]));
 const realNow=Date.now;
 t.after(()=>{hub.destroy();Date.now=realNow;for(const [k,d] of save)d?Object.defineProperty(globalThis,k,d):delete globalThis[k];});
 Date.now=()=>now;
 const schedule=(fn,ms,repeat)=>{const key=++id;timers.set(key,{fn,ms,repeat,at:now+ms});return key;};
 globalThis.setInterval=(fn,ms)=>schedule(fn,ms,true);globalThis.setTimeout=(fn,ms)=>schedule(fn,ms,false);
 globalThis.clearTimeout=globalThis.clearInterval=key=>timers.delete(key);
 globalThis.window={};globalThis.document={addEventListener(){},removeEventListener(){},visibilityState:'visible'};
 globalThis.fetch=async()=>({ok:false}); // No venue I/O or orders; REST failure must not invent WS evidence.
 class Socket {
  static OPEN=1;static CLOSING=2;static CLOSED=3;
  constructor(url){this.url=url;this.readyState=0;this.closes=0;sockets.push(this);}
  open(){this.readyState=1;this.onopen?.({});}
  sendFrame(data){return this.onmessage?.({data:typeof data==='string'?data:JSON.stringify(data)});}
  close(){this.closes++;this.readyState=3;this.onclose?.({});}
 }
 globalThis.WebSocket=Socket;
 const hub=new ProbeHub(market,symbol);hub.subscribe(()=>{});
 const advance=ms=>{const until=now+ms;while(true){const next=[...timers].filter(([,v])=>v.at<=until).sort((a,b)=>a[1].at-b[1].at)[0];if(!next)break;
  const [key,v]=next;now=v.at;if(v.repeat)v.at+=v.ms;else timers.delete(key);v.fn();}now=until;};
 return {hub,sockets,advance,state:()=>hub.getState(),now:()=>now};
}
const book=(symbol='btcusdt',data={b:'100',a:'102'})=>({stream:`${symbol}@bookTicker`,data});
const depth=(data={a:[['102','2']],b:[['100','3']]},symbol='btcusdt')=>({stream:`${symbol}@depth20@100ms`,data});

test('opening and silent reconnects never fabricate a market-data receipt',t=>{
 const f=fixture(t),s=f.sockets[0];s.open();f.advance(1000);
 assert.equal(f.state().lastMessageAt,null);assert.equal(f.state().priceAt,null);
 f.advance(8000);assert.equal(f.state().stale,true);
 f.advance(17000);assert.equal(s.closes,1);assert.equal(f.state().status,'reconnecting');
 f.advance(1000);assert.equal(f.sockets.length,2);f.sockets[1].open();f.advance(1000);
 assert.equal(f.state().lastMessageAt,null);assert.equal(f.state().depthAt,null);
});
for(const [label,frame] of [
 ['invalid JSON','{'],['heartbeat',{ping:1}],['unknown channel',{stream:'btcusdt@aggTrade',data:{p:'101'}}],
 ['wrong symbol',book('ethusdt')],['wrong payload symbol',book('btcusdt',{s:'ETHUSDT',b:'100',a:'102'})],
 ['invalid quote',book('btcusdt',{b:'bad',a:'102'})],['numeric prefix',book('btcusdt',{b:'100oops',a:'102'})],
 ['negative quote',book('btcusdt',{b:'-2',a:'-1'})],['crossed quote',book('btcusdt',{b:'103',a:'102'})],
 ['overflowing quote midpoint',book('btcusdt',{b:1e308,a:1.1e308})],
 ['missing depth',depth({a:[]})],['malformed depth row',depth({a:[null],b:[]})],
 ['invalid depth price',depth({a:[['102junk','2']],b:[]})],['negative depth quantity',depth({a:[['102','-2']],b:[]})],
]) test(`unusable frame cannot keep a dead socket fresh: ${label}`,t=>{
 const f=fixture(t),s=f.sockets[0];s.open();s.sendFrame(book());f.advance(1000);const receipt=f.state().lastMessageAt;
 for(let n=0;n<25;n++){assert.doesNotThrow(()=>s.sendFrame(frame));f.advance(1000);}
 assert.equal(f.state().lastMessageAt,receipt);assert.equal(f.state().lastPrice,101);
 assert.equal(f.state().depthAt,null);assert.equal(s.closes,1);
});
for(const market of ['SPOT','USDM']) test(`${market}: accepted depth/quote carry separate times and never become trades`,t=>{
 const f=fixture(t,market),s=f.sockets[0];s.open();s.sendFrame(book());f.advance(1000);
 const first=f.state().priceAt;assert.equal(f.state().lastMessageAt,first);assert.equal(f.state().lastPrice,101);
 assert.equal(f.state().depthAt,null);assert.equal(f.state().lastPriceKind,'QUOTE_MID');assert.deepEqual(f.state().trades,[]);
 f.advance(8000);assert.equal(f.state().stale,true);
 s.sendFrame(depth(market==='SPOT'?{asks:[['102','2']],bids:[['100','3']]}:undefined));
 f.advance(1000);assert.equal(f.state().stale,false);assert.equal(f.state().priceAt,first);
 assert.equal(f.state().depthAt,first+9000);assert.equal(f.state().lastMessageAt,first+9000);
 assert.deepEqual(f.state().asks,[{price:102,qty:2}]);assert.equal(s.closes,0);
});
test('late messages from a replaced socket cannot mutate the new session',t=>{
 const f=fixture(t),old=f.sockets[0];old.open();old.sendFrame(book());const late=old.onmessage;
 old.close();f.advance(1000);const next=f.sockets[1];next.open();next.sendFrame(book('btcusdt',{b:'200',a:'202'}));
 late({data:JSON.stringify(book())});f.advance(1000);assert.equal(f.state().lastPrice,201);
 assert.equal(f.state().lastMessageAt,f.now()-1000);assert.equal(next.closes,0);
});
