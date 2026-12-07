import test from 'node:test';
import assert from 'node:assert/strict';

const base=new URL(process.env.ARCANE_URL||'http://127.0.0.1:5173/');
assert.ok(['127.0.0.1','localhost','[::1]'].includes(base.hostname),'Use an isolated local runtime only.');
const betaCode=process.env.ARCANE_BETA_CODE;
assert.ok(betaCode,'Set ARCANE_BETA_CODE to the synthetic secret in local .dev.vars.');
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWakAAAAASUVORK5CYII=','base64');
const api=(path,opts={})=>fetch(new URL(path,base),{signal:AbortSignal.timeout(9000),...opts});
const post=(path,v)=>api(path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(v)});
const bearer=token=>({Authorization:'Bearer '+token});
const mint=async (room,token)=> (await status(await api(room+'/invites',{method:'POST',headers:bearer(token)}),201)).json();
const upload=(path,token)=>api(path,{method:'POST',headers:{...bearer(token),'Content-Type':'image/png'},body:png});
async function status(r,expected){assert.equal(r.status,expected,expected===r.status?'':await r.text());return r;}
function peer(room,token) {
 const url=new URL(room+'/ws',base);url.protocol=url.protocol==='https:'?'wss:':'ws:';
 const ws=new WebSocket(url,['arcane-v1','auth.'+token]);
 const seen=[];let ended;
 ws.addEventListener('message',e=>seen.push(JSON.parse(e.data)));
 ws.addEventListener('close',e=>ended=e.code);
 const wait=async (predicate,label)=>{
  const expiry=Date.now()+7000;
  do {
   const x=predicate();
   if(x)return x;
   await new Promise(r=>setTimeout(r,40));
  }while(Date.now()<expiry);
  assert.fail(label+' timed out ('+seen.length+' events; close '+ended+')');
 };
 return {ws,send:x=>ws.send(JSON.stringify(x)),state:(p=()=>true)=>wait(()=>seen.find(x=>x.type==='snapshot'&&p(x.state))?.state,'snapshot'), code:()=>wait(()=>ended,'close'),close:()=>{if(ws.readyState===1)ws.close();}};
}
test('local beta: one-time invite, token movement, character, dice, chat and master controls', {timeout:40000}, async()=>{
 const health=await (await status(await api('/api/health'),200)).json();assert.equal(health.version,'0.3.0');
 await status(await post('/api/rooms',{name:'Synthetic table',host:'Guide'}),403);
 const master=await (await status(await post('/api/rooms',{name:'Synthetic table',host:'Guide',betaCode}),201)).json();
 const room='/api/rooms/'+master.roomId;
 await status(await post(room+'/join',{name:'Ranger'}),403);
 const invite=await mint(room,master.token);
 assert.match(invite.inviteToken,/^[a-f0-9]{64}$/);
 assert.ok(invite.expiresAt>Date.now());
 const player=await (await status(await post(room+'/join',{name:'Ranger',inviteToken:invite.inviteToken}),201)).json();
 await status(await post(room+'/join',{name:'Otra persona',inviteToken:invite.inviteToken}),403);
 await status(await api(room+'/invites',{method:'POST',headers:bearer(player.token)}),403);
 const cancellable=await mint(room,master.token);
 await status(await api(room+'/invites/'+cancellable.inviteId,{method:'DELETE',headers:bearer(master.token)}),204);
 await status(await post(room+'/join',{name:'Bardo',inviteToken:cancellable.inviteToken}),403);
 const saved=await (await status(await api(room+'/invites',{headers:bearer(master.token)}),200)).json();
 assert.ok(saved.invites.some(i=>i.inviteId===invite.inviteId&&i.status==='used'));
 assert.ok(saved.invites.some(i=>i.inviteId===cancellable.inviteId&&i.status==='revoked'));
 assert.doesNotMatch(JSON.stringify(saved),new RegExp(invite.inviteToken));
 assert.notEqual(master.token,player.token);
 await status(await api(room+'/state'),401);
 const m=peer(room,master.token),p=peer(room,player.token);
 try {
  const initial=await m.state(s=>s.members.length===2);
  await p.state(s=>s.me===player.memberId);
  assert.equal(initial.me,master.memberId);
  p.send({type:'move',targetId:player.memberId,x:34,y:52});
  await m.state(s=>s.members.some(x=>x.id===player.memberId&&x.x===34&&x.y===52));
  const char={name:'Ranger Corvo',ancestry:'Humano',className:'Patrulheiro',level:2,hp:13,maxHp:16,ac:14,attributes:{str:10,dex:15,con:12,int:10,wis:14,cha:9},story:'Ficha sintética.',photoId:null};
  p.send({type:'character',character:char});
  await m.state(s=>s.members.some(x=>x.character?.name===char.name&&x.character.hp===13));
  p.send({type:'chat',text:'Teste de sincronização.'});
  await m.state(s=>s.chat.some(x=>x.text==='Teste de sincronização.'));
  p.send({type:'roll',faces:20});
  await m.state(s=>s.chat.some(x=>/d20: (?:[1-9]|1\d|20)$/.test(x.text)));
  if(!health.mediaEnabled){
   await status(await upload(room+'/media?kind=map',master.token),503);
   assert.equal((await p.state()).mapId,null);
  } else {
  await status(await upload(room+'/media?kind=map',player.token),403);
  const {mediaId}=await (await status(await upload(room+'/media?kind=map',master.token),201)).json();
  await status(await api(room+'/media/'+mediaId,{headers:bearer(player.token)}),404);
  m.send({type:'map',mediaId});
  await p.state(s=>s.mapId===mediaId);
  const img=await status(await api(room+'/media/'+mediaId,{headers:bearer(player.token)}),200);
  assert.equal(img.headers.get('content-type'),'image/png');
  assert.deepEqual(Buffer.from(await img.arrayBuffer()),png);
  m.send({type:'map',mediaId:null});
  await p.state(s=>s.mapId===null&&s.chat.some(x=>x.text==='O mestre recolheu o mapa.'));
  await status(await api(room+'/media/'+mediaId,{headers:bearer(player.token)}),404);
  }
  const spare=await mint(room,master.token);
  m.send({type:'setJoinOpen',open:false});
  await p.state(s=>s.joinOpen===false);
  await status(await post(room+'/join',{name:'Bardo',inviteToken:spare.inviteToken}),403);
  m.send({type:'kick',targetId:player.memberId});
  assert.equal(await p.code(),4003);
  await status(await api(room+'/state',{headers:bearer(player.token)}),401);
  const state=await m.state(s=>s.members.length===1&&s.joinOpen===false);
  assert.equal(state.members[0].id,master.memberId);
 } finally {m.close();p.close();}
});
