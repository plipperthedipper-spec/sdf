const PORT=process.env.PORT||3111;const URL=`ws://127.0.0.1:${PORT}/ws`;
const mk=()=>new Promise(r=>{const w=new WebSocket(URL);w.inbox=[];w.onmessage=e=>w.inbox.push(JSON.parse(e.data));w.onopen=()=>r(w)});
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const send=(w,o)=>w.send(JSON.stringify(o));
const last=(w,t)=>[...w.inbox].reverse().find(m=>m.t===t);
let fails=0;const ok=(c,n)=>{console.log((c?'PASS':'FAIL')+' '+n);if(!c)fails++};
const A=await mk(),B=await mk(),C=await mk();
send(A,{t:'host',n:'Alice<>',c:'#ff0000'});await sleep(100);
const code=last(A,'hosted')?.code;ok(/^\d{4}$/.test(code),'host gets 4-digit code '+code);ok(last(A,'hosted').id===0,'host id 0');
send(B,{t:'join',code:'0000x',n:'Bob',c:'bad'});await sleep(50);ok(last(B,'err'),'bad code rejected');
send(B,{t:'join',code,n:'Bob',c:'bad'});await sleep(100);ok(last(B,'joined')?.id===1,'guest id 1');
ok(last(A,'roster').list.length===2&&last(A,'roster').list[0].n==='Alice','roster cleaned: '+JSON.stringify(last(A,'roster').list));
ok(last(B,'roster').list[1].c==='#e2d17d','bad colour defaulted');
send(B,{t:'start',seed:5,cfg:{},mode:'coop'});await sleep(50);ok(!last(A,'start'),'guest cannot start');
send(A,{t:'start',seed:123456,cfg:{mz:1,sz:2,gm:'coop',evil:{a:1}},mode:'coop'});await sleep(100);
ok(last(B,'start')?.seed===123456&&last(B,'start').cfg.evil===undefined,'start relayed+sanitised');ok(!last(A,'start'),'host not echoed');
send(B,{t:'p',x:1.5,y:2.5,r:.3,c:0,hp:100,pv:0,pm:0,ar:0});await sleep(50);ok(last(A,'p')?.id===1&&last(A,'p').x===1.5,'p relayed with id');ok(!last(B,'p'),'p not echoed');
send(A,{t:'shot',x:1,y:2,dx:.5,dz:.5,d:25,w:'Pistol'});await sleep(50);ok(last(B,'shot')?.id===0,'shot relayed');
send(B,{t:'ev',e:'dead',k:0,w:'Pistol'});await sleep(50);ok(last(A,'ev')?.k===0&&last(A,'ev').id===1,'ev kill relayed');
send(A,{t:'ms',f:99,g:0,m:[[1,2,3,100,0,0,1,0]]});await sleep(50);ok(last(B,'ms')?.f===0,'ms f forced to sender');
send(B,{t:'mh',f:7,to:0,i:1,d:30,st:1,r:0});await sleep(50);ok(last(A,'mh')?.f===1&&last(A,'mh').to===0,'mh routed to host');ok(!last(C,'mh'),'mh not leaked');
send(A,{t:'chat',m:'hello'});await sleep(50);ok(last(B,'chat')?.m==='hello','chat');
send(B,{t:'agive',to:0,what:'coins',n:5,gi:0,pw:'wrong'});await sleep(50);ok(!last(A,'agive'),'admin wrong pw ignored');
send(C,{t:'join',code,n:'Cy',c:'#00ff00'});await sleep(100);ok(last(C,'joined')?.id===2,'third joins');
B.close();await sleep(100);ok(last(A,'roster').list.length===2,'roster after leave');
const D=await mk();send(D,{t:'join',code,n:'D',c:'#111111'});await sleep(80);ok(last(D,'joined')?.id===1,'freed id reused');
// flood
for(let i=0;i<500;i++)send(A,{t:'chat',m:'x'+i});await sleep(150);
ok(D.inbox.filter(m=>m.t==='chat'&&m.m.startsWith('x')).length<200,'flood limited');
A.close();await sleep(150);ok(!!last(C,'closed'),'host leave -> closed');
const E=await mk();send(E,{t:'join',code,n:'E',c:'#111111'});await sleep(80);ok(last(E,'err'),'room gone');
// room full
const H=await mk();send(H,{t:'host',n:'H',c:'#fff000'});await sleep(80);const hc=last(H,'hosted').code;const gs=[];
for(let i=0;i<9;i++){const g=await mk();gs.push(g);send(g,{t:'join',code:hc,n:'g'+i,c:'#123456'});await sleep(30)}
const X=await mk();send(X,{t:'join',code:hc,n:'x',c:'#123456'});await sleep(80);ok(/full/.test(last(X,'err')?.m||''),'11th rejected');
const r=await fetch(`http://127.0.0.1:${PORT}/`);ok(r.status===200&&(await r.text()).includes('<title>Backrooms'),'serves game');
const r2=await fetch(`http://127.0.0.1:${PORT}/../server.js`);ok(r2.status!==200||!(await r2.text()).includes('createServer'),'no path traversal');
console.log(fails?fails+' FAILURES':'ALL PASS');process.exit(fails?1:0);
