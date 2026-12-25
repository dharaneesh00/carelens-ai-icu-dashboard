import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import WebSocket from 'ws';
import { fileURLToPath } from 'node:url';
import { fnv1a } from '../protocol.js';

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const dataDir=await mkdtemp(path.join(os.tmpdir(),'carelens-load-'));
const email='load-test@example.invalid',password='LoadTest!carelens2026';
let child, sockets=[];
function port() {return new Promise((resolve,reject)=>{const s=net.createServer();s.once('error',reject);s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>resolve(p));});});}
async function start() {
  const p=await port();
  const env={...process.env,PORT:String(p),CARELENS_DATA_DIR:dataDir,NODE_ENV:'production'};delete env.RENDER;delete env.VERCEL;
  child=spawn(process.execPath,['server.js'],{cwd:root,env,stdio:'ignore'});
  const base='http://127.0.0.1:'+p;
  for(let i=0;i<100;i++) {
    if(child.exitCode!==null) throw new Error('Server exited before startup.');
    try {const r=await fetch(base+'/login');if(r.ok)return {p,base};} catch {}
    await new Promise(r=>setTimeout(r,100));
  }
  throw new Error('Server did not start.');
}
function openSocket(p,id) {return new Promise((resolve,reject)=>{const ws=new WebSocket(`ws://127.0.0.1:${p}/device?deviceId=${id}`);ws.once('open',()=>resolve(ws));ws.once('error',reject);});}
function expectCapacityResponse(p,id,statusCode) {return new Promise((resolve,reject)=>{const ws=new WebSocket(`ws://127.0.0.1:${p}/device?deviceId=${id}`);ws.once('unexpected-response',(_req,res)=>{ws.terminate();if(res.statusCode===statusCode)resolve();else reject(new Error('Expected HTTP '+statusCode+' when capacity is full, received '+res.statusCode+'.'));});ws.once('open',()=>{ws.close();reject(new Error('Server accepted a device beyond configured capacity.'));});ws.once('error',e=>{if(!ws.listenerCount('unexpected-response'))reject(e);});});}
async function login(base,create=false) {
  const route=create?'/api/signup':'/api/login';
  const response=await fetch(base+route,{method:'POST',headers:{'Content-Type':'application/json',Origin:base},body:JSON.stringify({name:'Load test',email,password})});
  if(!response.ok) throw new Error('Local test account request failed: '+await response.text());
  return response.headers.get('set-cookie').split(';')[0];
}
async function state(base,cookie) {const r=await fetch(base+'/api/state',{headers:{Cookie:cookie}});if(!r.ok)throw new Error('State request failed: '+r.status+' '+await r.text());return r.json();}
function packet(jpeg,prediction) {
  const json=Buffer.from(JSON.stringify(prediction)),out=Buffer.alloc(16+jpeg.length+json.length);
  out.write('ICUP',0);out.writeUInt32LE(jpeg.length,4);jpeg.copy(out,8);out.writeUInt32LE(fnv1a(jpeg),8+jpeg.length);
  out.writeUInt32LE(json.length,12+jpeg.length);json.copy(out,16+jpeg.length);return out;
}
async function control(base,cookie,id,command) {
  const r=await fetch(base+'/api/control',{method:'POST',headers:{'Content-Type':'application/json',Origin:base,Cookie:cookie},body:JSON.stringify({id,command})});
  if(!r.ok) throw new Error('Control command '+command+' failed: '+await r.text());
}
function nextText(ws,expected) {return new Promise((resolve,reject)=>{const timeout=setTimeout(()=>reject(new Error('Timed out waiting for command '+expected+'.')),2000);const handler=(data,isBinary)=>{if(!isBinary&&String(data)===expected){clearTimeout(timeout);ws.off('message',handler);resolve();}};ws.on('message',handler);});}
try {
  let server=await start(),cookie=await login(server.base,true);
  const health=await fetch(server.base+'/healthz').then(r=>r.json());
  if(!health.ok||health.storage!=='local-file'||health.maxDeviceConnections!==10) throw new Error('Local production health configuration is incorrect.');
  sockets=await Promise.all(Array.from({length:10},(_,i)=>openSocket(server.p,'load-device-'+String(i+1).padStart(2,'0'))));
  await new Promise(r=>setTimeout(r,300));
  let snapshot=await state(server.base,cookie);
  if(snapshot.cameras.filter(c=>c.connected).length!==10) throw new Error('Expected 10 simultaneous connected cameras.');
  await expectCapacityResponse(server.p,'load-device-11',503);
  const target=snapshot.cameras.find(c=>c.deviceIdentity==='load-device-01');
  const targetId=target?.id;
  if(!targetId) throw new Error('Device ID was not registered.');
  for(const camera of snapshot.cameras.filter(c=>c.connected)) await control(server.base,cookie,camera.id,'R');
  const jpeg=Buffer.from([0xff,0xd8,0xff,0xd9]);
  for(const socket of sockets) socket.send(packet(jpeg,{camera_fps:12,inference_fps:0,latency:0}));
  await new Promise(r=>setTimeout(r,250));
  snapshot=await state(server.base,cookie);
  if(snapshot.cameras.filter(c=>c.connected&&c.running).length!==10) throw new Error('Not all ten cameras accepted start and frame traffic.');
  const frameResponse=await fetch(server.base+'/api/frame?id='+encodeURIComponent(snapshot.cameras[0].id)+'&after=-1',{headers:{Cookie:cookie}});
  if(frameResponse.status!==200) throw new Error('JPEG preview packet was not published.');
  for(let i=0;i<10;i++) sockets[i].send(packet(Buffer.alloc(0),{frame_id:1,inference_id:'load-inference-1',prediction_age_ms:0,face:true,pain:null,person_moving:null,left_eye:'OPEN',right_eye:'OPEN',eyes:'OPEN',mask:'PROPER'}));
  await new Promise(r=>setTimeout(r,250));
  snapshot=await state(server.base,cookie);
  if(snapshot.cameras.filter(c=>c.prediction?.inference_id==='load-inference-1').length!==10) throw new Error('Prediction-only packets were not accepted for all cameras.');
  if(snapshot.cameras.some(c=>c.camera_fps!==12)) throw new Error('Prediction-only packets erased the independent preview FPS value.');
  const second=await fetch(server.base+'/api/signup',{method:'POST',headers:{'Content-Type':'application/json',Origin:server.base},body:JSON.stringify({name:'Other researcher',email:'other-load-test@example.invalid',password})});
  if(!second.ok) throw new Error('Second test account could not be created.');
  const otherCookie=second.headers.get('set-cookie').split(';')[0];
  if((await state(server.base,otherCookie)).cameras.length!==0) throw new Error('A different account could see cameras it does not own.');
  const readiness=nextText(sockets[0],'P');
  await control(server.base,cookie,targetId,'P');
  await readiness;
  sockets[0].send(JSON.stringify({type:'ready',ready:true}));
  await new Promise(r=>setTimeout(r,100));
  snapshot=await state(server.base,cookie);
  if(snapshot.cameras[0].ready!=='ready') throw new Error('Readiness response was not recorded.');
  const assign=await fetch(server.base+'/api/assign',{method:'POST',headers:{'Content-Type':'application/json',Origin:server.base,Cookie:cookie},body:JSON.stringify({id:targetId,name:'Load camera 1',bed:'TEST-BED-01'})});
  if(!assign.ok) throw new Error('Bed assignment request failed.');
  sockets[0].close();sockets[0]=await openSocket(server.p,'load-device-01');
  await new Promise(r=>setTimeout(r,300));
  snapshot=await state(server.base,cookie);
  if(snapshot.cameras.filter(c=>c.deviceIdentity==='load-device-01').length!==1) throw new Error('Reconnect created a duplicate device.');
  child.kill();await new Promise(r=>child.once('exit',r));
  sockets.forEach(s=>s.close());sockets=[];
  server=await start();cookie=await login(server.base,false);snapshot=await state(server.base,cookie);
  const restored=snapshot.cameras.find(c=>c.deviceIdentity==='load-device-01');
  if(!restored||restored.id!==targetId||restored.bed!=='TEST-BED-01') throw new Error('Device registration or bed assignment did not survive restart.');
  console.log('PASS: 10-device capacity, local production storage, independent preview/inference telemetry, JPEG and prediction-only packets, R/P readiness, stable-ID reconnect, and persistent bed assignment after restart.');
} finally {
  sockets.forEach(s=>s.close());
  if(child&&child.exitCode===null) child.kill();
  await rm(dataDir,{recursive:true,force:true});
}
