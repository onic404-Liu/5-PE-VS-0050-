// 用假的證交所與 KV 跑完整流程
const w=(await import('../src/worker.js')).default;
const kv={snapshots:JSON.stringify([{date:"2026-12-10",time:"09:48",prices:{3231:157,3689:93.5,8016:250.5,6279:96.2,6781:653},etf:91.25}])};
const env={TRACKER:{get:async k=>kv[k]?JSON.parse(kv[k]):null,put:async(k,v)=>{kv[k]=v}}};
let day,mod=()=>({}),urls=[];
globalThis.fetch=async u=>{urls.push(u);const ex=new URL(u).searchParams.get('ex_ch').split('|');return Response.json({msgArray:ex.map(x=>{const c=x.split('_')[1].slice(0,4);return{c,d:day.replaceAll('-',''),z:"100",b:"99_98_",a:"101_102_",y:"50",...mod(c)}})})};
const RN=Date.now;const log=console.log;
async function at(d,t){day=d;Date.now=()=>Date.parse(`${d}T${t}:00+08:00`);let p;const l=[];console.log=(...a)=>l.push(a.join(' '));console.error=console.log;w.scheduled({},env,{waitUntil:x=>p=x});await p;console.log=log;log(d,t,l.join());}
const api=async r=>(await w.fetch(new Request('https://x/api/data'+r),env)).json();
let d=await api('');log('R1 shares',d.holdings.map(h=>h.shares).join(),d.etf);
d=await api('?r=2');log('R2 empty',d.snapshots.length,d.etf,d.holdings.length);
await at('2026-12-25','09:30');
const c2=d.holdings.at(-1).code;
mod=c=>c===c2?{z:"-",a:"-"}:{};await at('2026-12-28','09:05'); // 沒成交也沒委賣：第二次不得進場
mod=c=>c===c2?{z:"-"}:{};await at('2026-12-28','09:10');        // 用委賣進場
await at('2026-12-28','09:15');await at('2026-12-28','09:30');
d=await api('?r=3');log('R3 empty',d.snapshots.length,d.holdings.length);
await at('2026-12-29','09:05');await at('2026-12-29','09:30');d=await api('?r=3');log('R3',JSON.stringify(d.snapshots[0]),d.snapshots.length,d.holdings.map(h=>h.shares).join(),d.etf);
await at('2027-01-11','10:00');await at('2027-01-29','10:00');
d=await api('?r=2');log(JSON.stringify(d.snapshots[0]),d.snapshots.length,d.etf);
log('R1 n',JSON.parse(kv.snapshots).length, 'last url codes',new URL(urls.at(-1)).searchParams.get('ex_ch'));
