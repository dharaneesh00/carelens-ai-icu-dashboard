import http from 'node:http';
import https from 'node:https';
import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import os from 'node:os';
import { randomBytes, randomInt, createHash, scrypt as derive, timingSafeEqual } from 'node:crypto';
import nodemailer from 'nodemailer';
import { promisify } from 'node:util';
import { PacketParser } from './protocol.js';
import { WebSocketServer } from 'ws';

const scrypt = promisify(derive);
const base = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(base,'static'), dataDir = process.env.CARELENS_DATA_DIR||path.join(base,'.data');
const usersFile = path.join(dataDir,'users.json');
const registryFile = path.join(dataDir,'device-registry.json');
const registryKey='carelens:device-registry';
const staleTimeoutMs=Math.max(1000,Number(process.env.PREDICTION_STALE_MS)||15000);
let users = {};
try { users=JSON.parse(await readFile(usersFile,'utf8')); } catch(e) { if(e.code!=='ENOENT') throw e; }
const sessions = new Map(), cameras = new Map(), events = [], otpChallenges = new Map();
const kvUrl=process.env.KV_REST_API_URL||process.env.UPSTASH_REDIS_REST_URL||'';
const kvToken=process.env.KV_REST_API_TOKEN||process.env.UPSTASH_REDIS_REST_TOKEN||'';
const hasKV=!!(kvUrl&&kvToken);
const deviceAuthToken=process.env.DEVICE_AUTH_TOKEN||'';
const requireDeviceAuth=String(process.env.REQUIRE_DEVICE_AUTH||'false').toLowerCase()==='true';
const maxDeviceConnections=Math.max(1,Math.min(128,Number(process.env.MAX_DEVICE_CONNECTIONS)||10));
let nextId=1, registration = Promise.resolve(), registryWrite=Promise.resolve(), stopping=false;
const now = () => Date.now()/1000;
function requireAccountStorage() {
  if((process.env.RENDER==='true'||process.env.VERCEL)&&!hasKV) throw new Error('Account storage is not configured. Add KV_REST_API_URL and KV_REST_API_TOKEN in the deployment environment, then redeploy.');
  if((kvUrl&&!kvToken)||(!kvUrl&&kvToken)) throw new Error('Both KV_REST_API_URL and KV_REST_API_TOKEN are required.');
}
if((kvUrl&&!kvToken)||(!kvUrl&&kvToken)) throw new Error('Both KV_REST_API_URL and KV_REST_API_TOKEN are required.');
if((process.env.RENDER==='true'||process.env.VERCEL)&&!hasKV) throw new Error('Cloud deployments require persistent account storage. Add KV_REST_API_URL and KV_REST_API_TOKEN before deploying.');
if(requireDeviceAuth&&!deviceAuthToken) throw new Error('REQUIRE_DEVICE_AUTH is true but DEVICE_AUTH_TOKEN is empty.');
async function kv(command,...args) {
  let response;
  try {
    response=await fetch(kvUrl,{method:'POST',headers:{Authorization:'Bearer '+kvToken,'Content-Type':'application/json'},body:JSON.stringify([command,...args])});
  } catch(e) {
    console.error('Account storage transport failed:',e?.cause?.code||e?.name||'network error');
    throw new Error('Persistent account storage is unreachable. Check the REST URL and try again.');
  }
  let result;
  try {result=await response.json();} catch {
    console.error('Account storage returned a non-JSON response; HTTP status:',response.status);
    throw new Error('Persistent account storage returned an invalid response. Check the REST URL.');
  }
  if(!response.ok||result.error) {
    const providerMessage=String(result?.error||'').replaceAll(kvToken,'[redacted]').slice(0,180);
    console.error('Account storage rejected a request; HTTP status:',response.status,'provider message:',providerMessage||'(none)');
    throw new Error('Persistent account storage rejected the request. Check the REST URL and read-write token.');
  }
  return result.result;
}
const accountKey=email=>'carelens:account:'+createHash('sha256').update(email).digest('hex');
const sessionKey=value=>'carelens:session:'+value;
const challengeKey=email=>'carelens:otp:'+createHash('sha256').update(email).digest('hex');
async function findAccount(email) {
  requireAccountStorage();
  if(hasKV) {const value=await kv('GET',accountKey(email));return value?JSON.parse(value):null;}
  return users[email]||null;
}
async function saveAccount(account,onlyNew=false) {
  requireAccountStorage();
  if(hasKV) return await kv('SET',accountKey(account.email),JSON.stringify(account),...(onlyNew?['NX']:[]))==='OK';
  if(onlyNew&&Object.hasOwn(users,account.email)) return false;
  const updated={...users,[account.email]:account};
  await mkdir(dataDir,{recursive:true,mode:0o700});
  await writeFile(usersFile+'.tmp',JSON.stringify(updated),{mode:0o600});
  await rename(usersFile+'.tmp',usersFile);users=updated;return true;
}
async function saveSession(value,user) {
  const session={user,expires:Date.now()+28800000};
  if(hasKV) await kv('SET',sessionKey(value),JSON.stringify(session),'EX','28800');
  else sessions.set(value,session);
}
async function clearSession(value) {
  if(hasKV) await kv('DEL',sessionKey(value));
  sessions.delete(value);
}
async function findChallenge(email) {
  if(hasKV) {const value=await kv('GET',challengeKey(email));return value?JSON.parse(value):null;}
  return otpChallenges.get(email)||null;
}
async function saveChallenge(email,challenge) {
  if(hasKV) await kv('SET',challengeKey(email),JSON.stringify(challenge),'EX',String(Math.max(1,Math.ceil((challenge.expires-Date.now())/1000))));
  else otpChallenges.set(email,challenge);
}
async function deleteChallenge(email) {
  if(hasKV) await kv('DEL',challengeKey(email));
  otpChallenges.delete(email);
}
function event(c, kind, message, severity='warning') {
  events.unshift({id:randomBytes(8).toString('hex'),camera:c.id, name:c.name, kind,message,severity,timestamp:now()});
  if(events.length>1000) events.pop();
}
function transition(c, key, active, message) {
  if(active && !c.conditions[key]) event(c,key,message);
  c.conditions[key]=active;
}
function publicCamera(c) {
  const prediction=c.prediction?{...c.prediction,prediction_age_ms:Math.max(0,Math.floor((now()-c.prediction.timestamp)*1000))}:null;
  const health=c.connected?(Date.now()-c.lastPongAt>30000?'degraded':'healthy'):'offline';
  return {id:c.id,name:c.name,study:c.study,bed:c.bed||c.study,deviceIdentity:c.deviceIdentity,transport:'wifi',connected:c.connected,health,ready:c.ready,running:c.running,error:c.error,
    activeConditions:Object.values(c.conditions).filter(Boolean).length,activeAlarmConditions:(Number(!!c.conditions.movement)+Number(!!c.conditions['mask-alarm'])),
    activeAlerts:events.filter(e=>e.camera===c.id && c.conditions[e.kind]).filter((e,i,a)=>a.findIndex(x=>x.kind===e.kind)===i).map(e=>e.message),prediction,frame_id:c.deviceFrameId??c.frameId,frame_seq:c.frameId,camera_fps:c.camera_fps,inference_fps:c.inference_fps,
    latency:c.latency,frame_age_ms:c.frameReceivedAt?Math.max(0,Math.floor((now()-c.frameReceivedAt)*1000)):null,history:c.history.slice(-120),now:now()};
}
function addCamera(name,record={}) {
  const id=String(record.id||nextId++); nextId=Math.max(nextId,Number(id)+1||nextId);
  const c={id,name:name||record.name||'Camera '+id,study:record.study||record.bed||'',bed:record.bed||record.study||'',deviceIdentity:record.deviceIdentity||'',owner:record.owner||'',connected:false,ready:'unknown',running:false,error:'',prediction:null,
    frame:null,frameId:0,frameReceivedAt:0,deviceFrameId:null,lastInferenceId:null,readyCheckId:0,camera_fps:0,inference_fps:0,latency:0,history:[],conditions:{},device:null,transport:'wifi',generation:0,lastPongAt:0,lastMessageAt:0,isAlive:false};
  cameras.set(id,c); return c;
}
function registrySnapshot() {
  return JSON.stringify([...cameras.values()].map(c=>({id:c.id,name:c.name,study:c.study,bed:c.bed||c.study,deviceIdentity:c.deviceIdentity,owner:c.owner||''})));
}
function persistRegistry() {
  const snapshot=registrySnapshot();
  registryWrite=registryWrite.catch(()=>{}).then(async()=>{
    if(hasKV) await kv('SET',registryKey,snapshot);
    else {await mkdir(dataDir,{recursive:true,mode:0o700});await writeFile(registryFile+'.tmp',snapshot,{mode:0o600});await rename(registryFile+'.tmp',registryFile);}
  }).catch(e=>{console.error('Device registry persistence failed:',e?.message||'storage error');throw e;});
  return registryWrite;
}
async function loadRegistry() {
  let raw=null;
  try {
    if(hasKV) raw=await kv('GET',registryKey);
    else raw=await readFile(registryFile,'utf8');
  } catch(e) {
    if(e.code!=='ENOENT') console.error('Device registry could not be loaded:',e?.message||'storage error');
  }
  let records=[];
  try {if(raw) records=JSON.parse(raw);} catch {console.error('Device registry data was invalid; starting with empty registry.');}
  if(Array.isArray(records)) for(const item of records) if(item&&String(item.id||'')&&!cameras.has(String(item.id))) addCamera(item.name,item);
  if(!cameras.size) {for(let i=1;i<=3;i++) addCamera('Camera '+i,{id:String(i)});await persistRegistry();}
}
await loadRegistry();
function accept(c,jpeg,p) {
  if(jpeg) {
    c.frame=jpeg;c.frameId++;c.frameReceivedAt=now();
    if(Number.isSafeInteger(p.frame_id)&&p.frame_id>=0) c.deviceFrameId=p.frame_id;
  }
  for(const k of ['camera_fps','inference_fps','latency']) if(Object.hasOwn(p,k))
    c[k]=typeof p[k]==='number' && Number.isFinite(p[k]) && p[k]>=0 ? p[k] : 0;
  c.error=''; transition(c,'packet',false);
  if(!c.running) return;
  const predictionFields=['face','pain','pain_score','left_eye','right_eye','eyes','mask','person_moving','motion_detected'];
  if(!predictionFields.some(k=>Object.hasOwn(p,k))) return;
  const inferenceId=p.inference_id===undefined||p.inference_id===null?'':String(p.inference_id);
  if(inferenceId && inferenceId===c.lastInferenceId) return;
  if(inferenceId) c.lastInferenceId=inferenceId;
  const receivedAt=now(), ageMs=typeof p.prediction_age_ms==='number'&&Number.isFinite(p.prediction_age_ms)&&p.prediction_age_ms>=0?p.prediction_age_ms:0;
  const combinedEyes=['OPEN','CLOSED','MIXED','UNKNOWN'].includes(p.eyes)?p.eyes:'UNKNOWN';
  const pred={timestamp:receivedAt-ageMs/1000,frame_id:Number.isSafeInteger(p.frame_id)&&p.frame_id>=0?p.frame_id:c.deviceFrameId,
    inference_id:inferenceId||null,prediction_age_ms:ageMs,face:typeof p.face==='boolean'?p.face:null,
    pain_score:typeof p.pain_score==='number' && Number.isFinite(p.pain_score) && p.pain_score>=0 && p.pain_score<=1?p.pain_score:null,
    pain:typeof p.pain==='boolean'?p.pain:null,person_moving:typeof p.person_moving==='boolean'?p.person_moving:(typeof p.motion_detected==='boolean'?p.motion_detected:null)};
  for(const k of ['left_eye','right_eye']) pred[k]=['OPEN','CLOSED','UNKNOWN'].includes(p[k])?p[k]:'UNKNOWN';
  pred.eyes=combinedEyes;
  pred.mask=['PROPER','DISPLACED','ABSENT','UNKNOWN'].includes(p.mask)?p.mask:'UNKNOWN';
  c.prediction=pred; c.history.push(pred);
  if(c.history.length>5000) c.history.shift();
  transition(c,'face',pred.face===false,'Face not detected.');
  transition(c,'pain',pred.face===true && pred.pain===true,'Pain classifier flagged a pattern for research review.');
  transition(c,'eyes',pred.face===true && [pred.left_eye,pred.right_eye,pred.eyes].includes('CLOSED'),'Eye closure reported by the model.');
  transition(c,'eyes-open',pred.face===true && [pred.left_eye,pred.right_eye,pred.eyes].includes('OPEN'),'Open eye state reported by the model.');
  transition(c,'movement',pred.person_moving===true,'Person movement detected by the camera.');
  transition(c,'mask-alarm',pred.mask==='DISPLACED'||pred.mask==='ABSENT','Oxygen mask classified as '+pred.mask+'.');
  transition(c,'stale',false);
}
setInterval(()=>{
  for(const c of cameras.values()) {
    const stale=c.connected && c.running && now()-(c.prediction?.timestamp||c.started||now())>staleTimeoutMs/1000;
    transition(c,'stale',stale,'Prediction stream is stale.');
  }
},1000);
async function closeDevice(c) {
  c.generation++;
  const dev=c.device; c.device=null; c.pairingToken='';
  c.connected=false; c.running=false; c.frame=null; c.prediction=null;c.deviceFrameId=null;c.lastInferenceId=null;
  c.camera_fps=0; c.inference_fps=0; c.latency=0; c.conditions={};
  if(dev?.readyState===1) { try {dev.send('S');dev.close();} catch {} }
}
async function prepareWifi(c) {
  c.transport='wifi';
  c.error='';
  return {connected:c.connected,deviceIdentity:c.deviceIdentity};
}
async function command(c,cmd) {
  if(!['R','S','P'].includes(cmd)) throw new Error('Invalid command');
  if(!c.connected || !c.device) throw new Error('Camera is disconnected');
  if(c.device.readyState!==1) throw new Error('ESP32 Wi-Fi stream is disconnected');
  c.device.send(cmd);
  if(cmd==='R') { c.running=true; c.prediction=null; c.started=now(); c.conditions={}; }
  if(cmd==='S') { c.running=false; c.prediction=null; c.conditions={}; }
  if(cmd==='P') {
    c.ready='checking';
    const device=c.device;
    const checkId=++c.readyCheckId;
    const timeout=setTimeout(()=>{if(c.device===device&&c.readyCheckId===checkId&&c.ready==='checking'){c.ready='unknown';event(c,'readiness','ESP32 did not answer the readiness check.');}},5000);
    timeout.unref();
  }
  event(c,'command',({R:'Start',S:'Stop',P:'Readiness check'})[cmd]+' command sent.','info');
}
function token(req) {
  return (req.headers.cookie||'').split(';').map(x=>x.trim()).find(x=>x.startsWith('icu_session='))?.slice(12)||'';
}
async function authorized(req) {
  const value=token(req);
  let session;
  if(hasKV&&value) {const stored=await kv('GET',sessionKey(value));session=stored?JSON.parse(stored):null;}
  else session=sessions.get(value);
  return session && session.expires>Date.now() ? session.user : null;
}
function sameRequestOrigin(req) {
  const origin=req.headers.origin;
  if(!origin) return true;
  try {
    const first=value=>String(value||'').split(',')[0].trim();
    const host=(first(req.headers['x-forwarded-host'])||first(req.headers.host)).toLowerCase();
    const protocol=(first(req.headers['x-forwarded-proto'])||(req.socket.encrypted?'https':'http')).toLowerCase();
    const parsed=new URL(origin);
    return ['http:','https:'].includes(parsed.protocol)&&!parsed.username&&!parsed.password&&parsed.origin===protocol+'://'+host;
  } catch {return false;}
}
function send(res,body,status=200,type='application/json',headers={}) {
  if(type==='application/json') body=JSON.stringify(body);
  res.writeHead(status,{'Content-Type':type,'Cache-Control':'no-store','X-Content-Type-Options':'nosniff',...headers});
  res.end(body);
}
async function readBody(req) {
  let size=0,chunks=[];
  for await(const chunk of req) {
    size+=chunk.length; if(size>8192) throw new Error('Request too large'); chunks.push(chunk);
  }
  const data=JSON.parse(Buffer.concat(chunks).toString()||'{}');
  if(!data || typeof data!=='object' || Array.isArray(data)) throw new Error('Invalid request');
  return data;
}
function normalizedEmail(value) { return String(value||'').trim().toLowerCase(); }
async function register(data) {
  const email=normalizedEmail(data.email), name=String(data.name||'').trim().slice(0,80), password=String(data.password||'');
  if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length>254) throw new Error('Enter a valid email address.');
  if(!name) throw new Error('Enter your name.');
  if(password.length<10 || password.length>128) throw new Error('Use a password between 10 and 128 characters.');
  if(await findAccount(email)) throw new Error('An account already exists for this email.');
  const salt=randomBytes(16).toString('hex'), hash=(await scrypt(password,salt,64)).toString('hex');
  if(!await saveAccount({email,name,salt,hash},true)) throw new Error('An account already exists for this email.');
  return email;
}
async function login(data) {
  const email=normalizedEmail(data.email), password=String(data.password||'');
  const record=await findAccount(email);
  const hash=await scrypt(password.slice(0,128),record?.salt||'invalid-account',64);
  if(!record || password.length>128 || !timingSafeEqual(hash,Buffer.from(record.hash,'hex')))
    throw new Error('Incorrect email or password.');
  return email;
}
async function sendRecoveryOtp(email) {
  const account=await findAccount(email);
  if(!account) return;
  const gmail=process.env.GMAIL_USER, appPassword=process.env.GMAIL_APP_PASSWORD;
  if(!gmail||!appPassword) throw new Error('Gmail recovery is not configured. Set GMAIL_USER and GMAIL_APP_PASSWORD.');
  const last=await findChallenge(email);
  if(last?.sentAt && Date.now()-last.sentAt<60000) throw new Error('Wait one minute before requesting another code.');
  const otp=String(randomInt(0,1000000)).padStart(6,'0');
  const salt=randomBytes(16).toString('hex');
  const digest=createHash('sha256').update(salt+otp).digest('hex');
  const mailer=nodemailer.createTransport({service:'gmail',auth:{user:gmail,pass:appPassword}});
  await mailer.sendMail({from:gmail,to:email,subject:'CareLens AI password recovery code',
    text:'Your CareLens AI recovery code is '+otp+'. It expires in five minutes. If you did not request this code, ignore this email.'});
  await saveChallenge(email,{salt,digest,expires:Date.now()+300000,sentAt:Date.now(),attempts:0});
}
async function resetPassword(data) {
  const email=normalizedEmail(data.email), otp=String(data.otp||''), password=String(data.password||'');
  const challenge=await findChallenge(email);
  if(!challenge||Date.now()>challenge.expires||challenge.attempts>=5) {await deleteChallenge(email);throw new Error('Code expired. Request a new one.');}
  if(!/^[0-9]{6}$/.test(otp)||createHash('sha256').update(challenge.salt+otp).digest('hex')!==challenge.digest) {
    challenge.attempts++;await saveChallenge(email,challenge);throw new Error('The code is incorrect.');
  }
  if(password.length<10||password.length>128) throw new Error('Use a password between 10 and 128 characters.');
  const account=await findAccount(email);if(!account) throw new Error('Account not found.');
  const salt=randomBytes(16).toString('hex'),hash=(await scrypt(password,salt,64)).toString('hex');
  await saveAccount({...account,salt,hash});
  await deleteChallenge(email);return email;
}
const files={'/login':['index.html','text/html; charset=utf-8'],'/signup':['index.html','text/html; charset=utf-8'],'/workspace':['index.html','text/html; charset=utf-8'],'/':['index.html','text/html; charset=utf-8'],'/style.css':['style.css','text/css'],'/app.js':['app.js','text/javascript'],'/deck-shield.png':['deck-shield.png','image/png'],'/deck-plus.png':['deck-plus.png','image/png'],'/deck-camera-lens.png':['deck-camera-lens.png','image/png'],};
const handleRequest=async(req,res)=>{
  try {
    const url=new URL(req.url,'http://127.0.0.1'), route=url.pathname;
    if(req.method==='GET' && route==='/healthz') return send(res,{ok:!stopping,service:'carelens-ai',storage:hasKV?'upstash':'local-file',activeDeviceConnections:deviceSockets.clients.size,maxDeviceConnections,deviceAuthenticationEnabled:!!deviceAuthToken,staleTimeoutMs},stopping?503:200);
    if(req.method==='GET' && files[route]) {
      const [file,type]=files[route]; return send(res,await readFile(path.join(root,file)),200,type);
    }
    if(req.method==='POST' && !sameRequestOrigin(req))
      return send(res,{error:'Invalid origin'},403);
    if(req.method==='GET' && route==='/api/session') return send(res,{user:await authorized(req)});
    if(req.method==='POST' && route==='/api/forgot-password') {
      const data=await readBody(req),email=normalizedEmail(data.email);
      await sendRecoveryOtp(email);
      return send(res,{ok:true,message:'If the account exists, a recovery code has been sent.'});
    }
    if(req.method==='POST' && route==='/api/reset-password') {
      const data=await readBody(req),email=await resetPassword(data);
      return send(res,{ok:true,email});
    }
    if(req.method==='POST' && ['/api/login','/api/signup'].includes(route)) {
      const data=await readBody(req);
      let user;
      if(route==='/api/signup') {
        const task=registration.then(()=>register(data)); registration=task.catch(()=>{}); user=await task;
      } else user=await login(data);
      const t=randomBytes(32).toString('hex'); await saveSession(t,user);
      const secure=String(req.headers['x-forwarded-proto']||'').split(',')[0].trim().toLowerCase()==='https'||!!req.socket.encrypted;
      return send(res,{user},200,'application/json',{'Set-Cookie':'icu_session='+t+'; HttpOnly; SameSite=Strict; Path=/'+(secure?'; Secure':'')});
    }
    const user=await authorized(req);
    if(!user) return send(res,{error:'Sign in required'},401);
    let ownerAssigned=false;
    for(const c of cameras.values()) if(!c.owner) {c.owner=user;ownerAssigned=true;}
    if(ownerAssigned) await persistRegistry();
    const ownsCamera=c=>!!c&&c.owner===user;
    if(req.method==='GET' && route==='/api/state') {
      const scheme=String(req.headers['x-forwarded-proto']||'').split(',')[0].trim()==='https'||!!req.socket.encrypted?'wss':'ws';
      const host=process.env.DEVICE_WS_HOST||String(req.headers['x-forwarded-host']||req.headers.host||'127.0.0.1:8080').split(',')[0].trim();
      const deviceEndpoint=process.env.DEVICE_WS_URL||scheme+'://'+host+'/device';
      return send(res,{lanHosts:Object.values(os.networkInterfaces()).flat().filter(n=>n?.family==='IPv4'&&!n.internal).map(n=>n.address),deviceEndpoint,deviceAuthenticationEnabled:!!deviceAuthToken,deviceAuthenticationRequired:requireDeviceAuth,activeDeviceConnections:deviceSockets.clients.size,maxDeviceConnections,staleTimeoutMs,cameras:[...cameras.values()].filter(ownsCamera).map(publicCamera),events:events.filter(e=>ownsCamera(cameras.get(String(e.camera)))).slice(0,200),user});
    }
    if(req.method==='GET' && route==='/api/frame') {
      const c=cameras.get(url.searchParams.get('id'));
      if(!ownsCamera(c)||!c.connected||!c.frame) return send(res,{},404);
      const after=Number(url.searchParams.get('after')||-1);
      if(c.frameId===after) return send(res,{},204);
      return send(res,c.frame,200,'image/jpeg',{'X-Frame-ID':String(c.frameId)});
    }
    if(req.method==='GET' && route==='/api/export') {
      const c=cameras.get(url.searchParams.get('id')); if(!ownsCamera(c)) return send(res,{},404);
      const keys=['timestamp','frame_id','inference_id','prediction_age_ms','face','pain_score','pain','person_moving','left_eye','right_eye','eyes','mask'];
      const esc=v=>'"'+String(v??'').replaceAll('"','""')+'"';
      const csv=[keys.join(','),...c.history.map(p=>keys.map(k=>esc(p[k])).join(','))].join('\n');
      return send(res,csv,200,'text/csv',{'Content-Disposition':'attachment; filename="camera-'+c.id+'.csv"'});
    }
    if(req.method==='POST') {
      const data=await readBody(req);
      if(route==='/api/logout') {await clearSession(token(req)); return send(res,{ok:true},200,'application/json',{'Set-Cookie':'icu_session=; Max-Age=0; HttpOnly; SameSite=Strict; Path=/'});}
      if(route==='/api/cameras') {
        if(cameras.size>=32) throw new Error('Camera limit reached.');
        const name=String(data.name||'').trim().slice(0,40);
        const c=addCamera(name,{owner:user}); c.study=String(data.study||'').trim().slice(0,40);c.bed=c.study;await persistRegistry();return send(res,c.id);
      }
      const c=cameras.get(String(data.id));
      if(!ownsCamera(c)) return send(res,{error:'Camera not found'},404);
      if(route==='/api/assign') {
        c.name=String(data.name||c.name).trim().slice(0,40)||c.name;
        c.study=String(data.bed||data.study||'').trim().slice(0,40);c.bed=c.study;await persistRegistry();
      } else if(route==='/api/connect') {
        try {const connection=await prepareWifi(c); return send(res,{ok:true,pairingToken:connection.pairingToken,host:req.headers.host});}
        catch(e) {c.error=e.message; c.connected=false; event(c,'connection',e.message); throw e;}
      } else if(route==='/api/disconnect') {
        await closeDevice(c); c.error=''; event(c,'disconnected','Camera disconnected.','info');
      } else if(route==='/api/control') await command(c,data.command);
      else return send(res,{},404);
      return send(res,{ok:true});
    }
    return send(res,{},404);
  } catch(e) {if(!res.headersSent) send(res,{error:e.message||'Request failed'},400);}
};
const tlsCertFile=process.env.TLS_CERT_FILE||'',tlsKeyFile=process.env.TLS_KEY_FILE||'';
if(Boolean(tlsCertFile)!==Boolean(tlsKeyFile)) throw new Error('Set both TLS_CERT_FILE and TLS_KEY_FILE to enable local HTTPS/WSS.');
const server=tlsCertFile
  ?https.createServer({cert:await readFile(tlsCertFile),key:await readFile(tlsKeyFile)},handleRequest)
  :http.createServer(handleRequest);
const deviceSockets=new WebSocketServer({noServer:true,maxPayload:4_300_000,perMessageDeflate:false});
server.on('upgrade',async(req,socket,head)=>{
  if(stopping){socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');socket.destroy();return;}
  const u=new URL(req.url,'http://localhost');
  if(u.pathname!=='/device'){socket.destroy();return;}
  const suppliedId=u.searchParams.get('deviceId')||'';
  if(!/^[a-z0-9-]{6,40}$/i.test(suppliedId)) {socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');socket.destroy();return;}
  const identity=suppliedId.toLowerCase();
  if(deviceAuthToken) {
    const supplied=String(req.headers.authorization||'').replace(/^Bearer\s+/i,'');
    const expected=Buffer.from(deviceAuthToken),actual=Buffer.from(supplied);
    if(actual.length!==expected.length||!timingSafeEqual(actual,expected)) {socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');socket.destroy();return;}
  }
  let c=[...cameras.values()].find(x=>x.deviceIdentity===identity);
  if(!c&&deviceSockets.clients.size>=maxDeviceConnections) {socket.write('HTTP/1.1 503 Service Unavailable\r\nRetry-After: 5\r\nConnection: close\r\n\r\n');socket.destroy();return;}
  if(!c) {
    c=[...cameras.values()].find(x=>!x.deviceIdentity&&!x.connected);
    if(!c)c=addCamera(undefined,{owner:[...cameras.values()].find(item=>item.owner)?.owner||''});
    c.deviceIdentity=identity;
    c.name='Camera '+c.id;
    try {await persistRegistry();} catch {socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');socket.destroy();return;}
  }
  if(socket.destroyed)return;
  deviceSockets.handleUpgrade(req,socket,head,ws=>deviceSockets.emit('connection',ws,req,c));
});
deviceSockets.on('connection',(ws,req,c)=>{
  if(c.device?.readyState===1)c.device.close();
  c.device=ws;c.connected=true;c.ready='unknown';c.transport='wifi';c.error='';c.conditions={};c.deviceFrameId=null;c.lastInferenceId=null;c.lastPongAt=Date.now();c.lastMessageAt=Date.now();ws.isAlive=true;
  ws.on('pong',()=>{ws.isAlive=true;c.lastPongAt=Date.now();});
  const parser=new PacketParser((jpeg,p)=>accept(c,jpeg,p),error=>{c.error=error;transition(c,'packet',true,error);});
  ws.on('message',(msg,isBinary)=>{
    c.lastMessageAt=Date.now();
    if(isBinary){parser.push(Buffer.from(msg));return;}
    const value=Buffer.from(msg).toString('utf8').trim();
    if(value==='READY'||value==='PONG') {c.ready='ready';c.readyCheckId++;event(c,'readiness','ESP32 reports ready.','info');return;}
    if(value==='NOT_READY') {c.ready='not-ready';c.readyCheckId++;event(c,'readiness','ESP32 reports not ready.');return;}
    try {const response=JSON.parse(value);if(typeof response?.ready==='boolean') {c.ready=response.ready?'ready':'not-ready';c.readyCheckId++;event(c,'readiness',response.ready?'ESP32 reports ready.':'ESP32 reports not ready.',response.ready?'info':'warning');}} catch {}
  });
  ws.on('close',()=>{if(c.device===ws){c.device=null;c.connected=false;c.ready='unknown';c.running=false;c.frame=null;c.prediction=null;c.error='ESP32 Wi-Fi connection lost';event(c,'connection',c.error);}});
  ws.on('error',()=>{c.error='ESP32 Wi-Fi connection error';});
  event(c,'connected','ESP32 connected over Wi-Fi.','info');
});
const heartbeat=setInterval(()=>{
  for(const ws of deviceSockets.clients) {
    if(ws.isAlive===false) {ws.terminate();continue;}
    ws.isAlive=false;
    try {ws.ping();} catch {ws.terminate();}
  }
},10000);
heartbeat.unref();
if(!deviceAuthToken) console.warn('DEVICE_AUTH_TOKEN is not configured; ESP32 connections are not authenticated. Do not use this mode for real patient data.');
function gracefulShutdown(signal) {
  if(stopping)return;
  stopping=true;
  console.log('CareLens AI shutting down after '+signal+'.');
  clearInterval(heartbeat);
  for(const ws of deviceSockets.clients) if(ws.readyState===1) {
    try {ws.close(1012,'Service restart');} catch {ws.terminate();}
  }
  const forceExit=setTimeout(()=>process.exit(0),10000);forceExit.unref();
  server.close(()=>{clearTimeout(forceExit);process.exit(0);});
}
process.once('SIGTERM',()=>gracefulShutdown('SIGTERM'));
process.once('SIGINT',()=>gracefulShutdown('SIGINT'));
server.listen(Number(process.env.PORT||8080),'0.0.0.0',()=>console.log('CareLens AI: http://127.0.0.1:'+server.address().port));
