const $=id=>document.getElementById(id);
const show=(id,on=true)=>$(id).classList.toggle('hidden',!on);
const text=(id,v)=>$(id).textContent=v;
let signup=false, user=null, data={cameras:[],events:[]}, selected='1', page='monitor';
let busy=false, pollBusy=false, frameId=-1, frameCamera='', frameURL=null, seenEvents=null, toastTimer;
async function api(route,body) {
  const r=await fetch('/api/'+route,body===undefined?{cache:'no-store'}:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  const result=await r.json();
  if(!r.ok) throw new Error(result.error||'Request failed');
  return result;
}
function toast(message) {
  text('toast',message);show('toast');clearTimeout(toastTimer);
  toastTimer=setTimeout(()=>show('toast',false),4500);
}
function authMode(create) {
  signup=create;
  $('loginTab').classList.toggle('selected',!create);$('signupTab').classList.toggle('selected',create);
  text('authTitle',create?'Create account':'Welcome back');
  text('authSubtitle',create?'Register a local research account.':'Sign in to your ICU research workspace.');
  text('authSubmit',create?'Create account →':'Sign in →');
  $('password').autocomplete=create?'new-password':'current-password';
  $('password').placeholder=create?'At least 10 characters':'Enter password';
  show('confirmLabel',create); $('confirmPassword').required=create;show('nameLabel',create);show('authForm');show('forgotLink',!create);show('recovery',false);
  $('password').type='password'; text('reveal','Show');
  text('authError','');
}
function authRoute(create) {
  authMode(create); history.pushState({},'',create?'/signup':'/login');
}
$('loginTab').onclick=e=>{e.preventDefault();authRoute(false);};
$('signupTab').onclick=e=>{e.preventDefault();authRoute(true);};
$('reveal').onclick=()=>{
  const visible=$('password').type==='password';
  $('password').type=visible?'text':'password';text('reveal',visible?'Hide':'Show');
  $('reveal').setAttribute('aria-label',visible?'Hide password':'Show password');
};
window.addEventListener('popstate',()=>{if(!user)authMode(location.pathname==='/signup');});
authMode(location.pathname==='/signup');
function enter(name) {
  user=name;history.replaceState({},'','/workspace');show('auth',false);show('app');text('userName',name);
  $('password').value='';seenEvents=null;poll();
}
function leave() {
  user=null;history.replaceState({},'','/login');show('app',false);show('auth');$('password').value='';authMode(false);
  data={cameras:[],events:[]};resetFrame();
}
$('authForm').onsubmit=async e=>{
  e.preventDefault();
  if(signup && $('password').value!==$('confirmPassword').value){text('authError','Passwords do not match.');return;}
  $('authSubmit').disabled=true;
  try {const r=await api(signup?'signup':'login',{email:$('email').value,name:$('displayName').value,password:$('password').value});enter(r.user);}
  catch(e){text('authError',e.message);}
  finally{$('authSubmit').disabled=false;}
};
$('forgotLink').onclick=()=>{
  show('authForm',false);show('forgotLink',false);show('recovery');$('recoveryEmail').value=$('email').value;
};
$('backLogin').onclick=()=>{show('recovery',false);show('authForm');show('forgotLink');};
$('sendOtp').onclick=async()=>{
  text('recoveryMessage','');
  try{await api('forgot-password',{email:$('recoveryEmail').value});show('otpFields');text('recoveryMessage','If an account exists, a code has been sent. Check your Gmail inbox.');}
  catch(e){text('recoveryMessage',e.message);}
};
$('resetPassword').onclick=async()=>{
  try{await api('reset-password',{email:$('recoveryEmail').value,otp:$('otp').value,password:$('newPassword').value});text('recoveryMessage','Password reset. Sign in with your new password.');show('otpFields',false);}
  catch(e){text('recoveryMessage',e.message);}
};
$('logout').onclick=async()=>{try{await api('logout',{});leave();}catch(e){toast(e.message);}};
function navigate(p) {
  page=p;
  document.querySelectorAll('.page').forEach(el=>el.classList.toggle('hidden',el.id!==p));
  document.querySelectorAll('.nav').forEach(el=>el.classList.toggle('active',el.dataset.page===p));
  text('crumb',({monitor:'ICU monitor',devices:'Camera modules',notifications:'Notifications',logs:'Prediction logs'})[p]);
  if(p==='devices') renderDevices();
  if(p==='logs') renderLogs();
}
document.querySelectorAll('.nav').forEach(b=>b.onclick=()=>navigate(b.dataset.page));
$('manage').onclick=()=>navigate('devices');$('bell').onclick=()=>navigate('notifications');
function camera(){return data.cameras.find(c=>c.id===selected && c.connected);}
function resetFrame() {
  frameId=-1;frameCamera='';
  $('frame').removeAttribute('src');show('frame',false);show('empty');
  if(frameURL){URL.revokeObjectURL(frameURL);frameURL=null;}
  text('previewLabel','NO SIGNAL');
}
function choose(id) {
  if(selected!==id){selected=id;resetFrame();}
  renderMonitor();
}
function element(tag,cls,content) {
  const el=document.createElement(tag);if(cls)el.className=cls;
  if(content!==undefined)el.textContent=content;return el;
}
function renderTabs() {
  const root=$('cameraTabs');root.replaceChildren();
  const available=data.cameras.filter(c=>c.connected);
  const select=$('monitorCameraSelect');
  select.replaceChildren();
  if(!available.length) {
    const option=element('option','','No camera connected');option.value='';select.append(option);select.disabled=true;
  } else {
    select.disabled=false;
    available.forEach(c=>{const option=element('option','',c.name);option.value=c.id;select.append(option);});
    select.value=selected;
  }
  available.forEach(c=>{
    const b=element('button','cam-tab'+(c.id===selected?' selected':''));
    b.append(element('i','dot'+(c.connected?' on':'')),document.createTextNode(c.name));
    b.onclick=()=>choose(c.id);root.append(b);
  });
}
$('monitorCameraSelect').onchange=e=>choose(e.target.value);
function renderMonitor() {
  const available=data.cameras.filter(x=>x.connected);
  if(!available.some(x=>x.id===selected)){selected=available[0]?.id||'';resetFrame();}
  const c=camera();
  renderTabs();
  show('noDevices',!c);show('monitorGrid',!!c);show('telemetry',!!c);
  if(!c){show('inlineAlert',false);}
  const connected=available.length;
  const active=data.cameras.filter(x=>x.running).length;
  text('connectedCount',connected+' / '+data.cameras.length);text('runningCount',active);
  const conditions=data.cameras.reduce((sum,c)=>sum+(c.activeConditions||0),0);
  text('conditionCount',conditions);
  text('overall',connected?'● Online':'○ Offline');
  if(!c)return;
  text('cameraTitle',c.name+(c.study?' · '+c.study:''));text('cameraStatus',c.connected?(c.running?'Monitoring':'Connected'):'Disconnected');
  $('cameraStatus').classList.toggle('on',c.connected);
  $('start').disabled=!c.connected||c.running;$('stop').disabled=!c.connected||!c.running;
  $('reconnect').disabled=false;
  const p=c.prediction, stale=!!p && c.now-p.timestamp>(data.staleTimeoutMs||15000)/1000;
  const usable=c.connected&&c.running&&p&&!stale&&p.face===true;
  text('fresh','Inference · '+(!c.running?'Inactive':stale?'Stale':p?'Current':'Waiting'));
  text('face',!c.running?'—':stale?'Stale':p?.face===true?'Detected':p?.face===false?'Missing':'—');
  text('pain',usable?(p.pain===true?'Flagged':p.pain===false?'Unflagged':'Unknown'):'—');
  text('score',usable&&typeof p.pain_score==='number'?p.pain_score.toFixed(3):'—');
  $('meter').style.width=(usable&&typeof p.pain_score==='number'?p.pain_score*100:0)+'%';
  for(const [id,k] of [['left','left_eye'],['right','right_eye'],['eyes','eyes']]) text(id,usable?p[k]:'—');
  text('mask',usable?p.mask:'UNKNOWN');
  const live=c.connected&&c.running&&!stale&&!!p;
  text('fps',live?c.camera_fps:'—');text('aiFps',live?c.inference_fps:'—');text('latency',live?c.latency+' ms':'—');
  const frameFresh=c.frame_age_ms!==null&&c.frame_age_ms<=(data.staleTimeoutMs||15000);
  if(frameURL) text('previewLabel',frameFresh?'FRESH FRAME':'LAST FRAME · STALE');
  else text('previewLabel','NO SIGNAL');
  const message=c.error||(c.activeAlerts||[]).join(' · ')||(stale?'Prediction stream is stale.':p?.face===false&&c.running?'Face missing. Predictions are unavailable.':'');
  text('inlineAlert',message);show('inlineAlert',!!message);
}
async function act(command,id=selected) {
  try{await api('control',{id,command});await poll();toast(({R:'Start',S:'Stop',P:'Readiness'})[command]+' command sent.');}
  catch(e){toast(e.message);}
}
$('start').onclick=()=>act('R');$('stop').onclick=()=>act('S');
$('reconnect').onclick=async()=>{
  const c=camera();if(!c)return;
  await poll();toast(c.connected?'Connection status refreshed.':'Waiting for ESP32 to reconnect.');
};
$('fullscreen').onclick=async()=>{
  try {if(document.fullscreenElement) await document.exitFullscreen(); else await document.querySelector('.preview-card').requestFullscreen();}
  catch {toast('Full-screen view is unavailable in this browser.');}
};
let editing=null;
function moduleDialog(c=null) {
  editing=c?.id||null;
  text('moduleHeading',c?'Edit camera assignment':'Add camera module');
  const nextNumber=Math.max(3,...data.cameras.map(x=>Number(x.id)||0))+1;
  $('moduleName').value=c?.name||'Camera '+nextNumber;
  $('studyId').value=c?.study||'';
  $('moduleDialog').showModal();
}
$('cancelModule').onclick=()=>$('moduleDialog').close();
$('moduleForm').onsubmit=async e=>{
  e.preventDefault();
  const fields={name:$('moduleName').value,study:$('studyId').value};
  try{
    if(editing) await api('assign',{id:editing,...fields});
    else await api('cameras',fields);
    $('moduleDialog').close();await poll();navigate('devices');
    toast('Camera assignment saved.');
  }catch(e){toast(e.message);}
};
$('addCamera').onclick=()=>moduleDialog();
$('addDevice').onclick=()=>moduleDialog();
$('setup').onclick=()=>navigate('devices');
function renderDevices() {
  const root=$('deviceCards');
  const tabs=$('deviceTabs');
  const cameras=[...data.cameras];
  // Keep the three offline setup slots visible while the workspace state is loading.
  for(let i=1;i<=3;i++) if(!cameras.some(c=>String(c.id)===String(i))) cameras.push({id:String(i),name:'Camera '+i,connected:false,running:false,error:''});
  tabs.replaceChildren();
  for(const c of cameras) {
    const tab=element('button','cam-tab device-tab');
    tab.type='button';
    tab.append(element('i','dot'+(c.connected?' on':'')),document.createTextNode(c.name));
    tab.setAttribute('aria-label',c.name+(c.connected?', connected':', waiting for Wi-Fi'));
    tab.onclick=()=>root.querySelector('[data-id="'+c.id+'"]').scrollIntoView({behavior:'smooth',block:'center'});
    tabs.append(tab);
  }
  // Keep module cards stable while camera connection states update.
  for(const c of cameras) {
    let card=root.querySelector('[data-id="'+c.id+'"]');
    if(!card) {
      card=element('article','card device-card');card.dataset.id=c.id;
      const head=element('div','card-head');head.append(element('h2','',c.name),element('span','badge',''));card.append(head);
      
      const identity=element('p','device-identity');
      const actions=element('div','actions');
      const start=element('button','primary','▶ Start'), stop=element('button','outline','■ Stop'), ping=element('button','outline','Check P');
      start.type=stop.type=ping.type='button';
      start.onclick=()=>act('R',c.id);stop.onclick=()=>act('S',c.id);ping.onclick=()=>act('P',c.id);
      const edit=element('button','outline','Edit assignment');
      edit.type='button';
      edit.onclick=()=>moduleDialog(data.cameras.find(x=>x.id===c.id)||c);
      actions.append(start,stop,ping,edit);card.append(identity,actions);root.append(card);
    }
    const badge=card.querySelector('.badge');
    if(badge){badge.textContent=c.connected?(c.health==='degraded'?'Connection degraded':'Connected'):'Waiting for Wi-Fi';badge.classList.toggle('on',c.connected&&c.health!=='degraded');}
    const actions=card.querySelector('.actions');
    if(actions){
      const buttons=actions.querySelectorAll('button');
      if(buttons[0])buttons[0].disabled=!c.connected||c.running;
      if(buttons[1])buttons[1].disabled=!c.connected||!c.running;
      if(buttons[2])buttons[2].disabled=!c.connected;
      if(buttons[3])buttons[3].textContent='Edit assignment';
    }
    const identity=card.querySelector('.device-identity');
    if(identity){identity.textContent='Bed: '+(c.bed||'Unassigned')+' · Device ID: '+(c.deviceIdentity||'Waiting for device');identity.classList.toggle('offline',!c.connected);}
    if(badge&&c.connected&&c.ready==='ready')badge.textContent=c.running?'Monitoring · ready':'Connected · ready';
    else if(badge&&c.connected&&c.ready==='not-ready')badge.textContent='Connected · not ready';
    const err=card.querySelector('.device-error');
    if(!err){const p=element('p','device-error');card.append(p);}
    const errorNode=card.querySelector('.device-error');
    if(errorNode){errorNode.textContent=c.error||'';errorNode.hidden=!c.error;}
  }
}
function renderEvents() {
  const root=$('events');root.replaceChildren();
  if(!data.events.length)root.append(element('p','event','No notifications yet.'));
  for(const ev of data.events) {
    const item=element('div','event'+(ev.severity==='warning'?' warn':''));
    item.append(element('b','',ev.name+' · '+ev.kind),element('p','',ev.message),element('small','',new Date(ev.timestamp*1000).toLocaleString()));
    root.append(item);
  }
    const warnings=data.events.filter(e=>e.severity==='warning').length;
  text('bellCount',warnings||'');text('navCount',warnings||'');
  if(seenEvents!==null) {
    const newest=data.events.find(e=>e.severity==='warning'&&!seenEvents.has(e.id));
    if(newest){toast(newest.name+' · '+newest.message);if(soundEnabled && Date.now()-lastBeep>2000)beep();}
  }
  seenEvents=new Set(data.events.map(e=>e.id));
}
function renderLogs() {
  const select=$('logCamera'), old=select.value||selected;
  select.replaceChildren();
  data.cameras.forEach(c=>{const o=element('option','',c.name);o.value=c.id;select.append(o);});
  select.value=data.cameras.some(c=>c.id===old)?old:selected;
  const c=data.cameras.find(x=>x.id===select.value), rows=$('rows');rows.replaceChildren();
  const list=[...(c?.history||[])].reverse();
  if(!list.length){const tr=element('tr'),td=element('td','','No predictions recorded.');td.colSpan=5;tr.append(td);rows.append(tr);}
  for(const p of list) {
    const tr=element('tr');
    [new Date(p.timestamp*1000).toLocaleString(),p.face===true?'Detected':p.face===false?'Missing':'Unknown',p.pain_score?.toFixed(3)??'—',p.eyes,p.mask].forEach(v=>tr.append(element('td','',v)));
    rows.append(tr);
  }
}
$('logCamera').onchange=renderLogs;$('export').onclick=()=>location.href='/api/export?id='+encodeURIComponent($('logCamera').value);
async function poll() {
  if(!user||pollBusy)return;
  pollBusy=true;
  try {
    data=await api('state');
    if($('wifiEndpoint')&&data.deviceEndpoint) text('wifiEndpoint','ESP32 endpoint: '+data.deviceEndpoint+'?deviceId=<unique-chip-id> · connections '+(data.activeDeviceConnections||0)+'/'+(data.maxDeviceConnections||10)+' · stale timeout '+Math.round((data.staleTimeoutMs||15000)/1000)+'s · device authentication '+(data.deviceAuthenticationEnabled?'enabled':'not configured'));
    renderMonitor();renderEvents();
    if(page==='devices')renderDevices();
    if(page==='logs')renderLogs();
  } catch(e) {
    text('inlineAlert','Workspace connection unavailable.');show('inlineAlert');
    if(e.message==='Sign in required')leave();
  } finally{pollBusy=false;}
}
async function updateFrame() {
  if(busy||!user||!camera()?.connected)return;
  busy=true;
  const id=selected;
  if(frameCamera!==id){resetFrame();frameCamera=id;}
  try {
    const r=await fetch('/api/frame?id='+encodeURIComponent(id)+'&after='+frameId,{cache:'no-store'});
    // 204 means no newer frame yet. Keep the last decoded JPEG visible.
    if(r.status!==200)return;
    const blob=await r.blob();
    if(!blob.size)return;
    // Decode off-screen first so a bad or partial JPEG never replaces the visible frame.
    const candidate=URL.createObjectURL(blob), probe=new Image();
    probe.src=candidate;
    try { await probe.decode(); } catch { URL.revokeObjectURL(candidate); return; }
    if(selected!==id||!user||!camera()?.connected){URL.revokeObjectURL(candidate);return;}
    const old=frameURL;frameURL=candidate;
    const image=$('frame');image.src=candidate;show('frame');show('empty',false);
    frameId=Number(r.headers.get('X-Frame-ID'));text('previewLabel','LIVE WI-FI');
    if(old) setTimeout(()=>URL.revokeObjectURL(old),1000);
  }catch{}finally{busy=false;}
}
function clock(){text('clock',new Date().toLocaleTimeString([], {hour12:false}));}
clock();setInterval(clock,1000);setInterval(poll,650);setInterval(updateFrame,100);
(async()=>{try{const s=await api('session');if(s.user)enter(s.user);}catch{}})();
// Browser Web Audio API alarm. A user gesture is required to enable playback.
let alarmEnabled=false, alarmContext=null, lastAlarm=0;
function emergencyTone(){
  if(!alarmEnabled||!alarmContext||alarmContext.state!=='running')return;
  const t=alarmContext.currentTime;
  [880,660,880].forEach((hz,i)=>{
    const start=t+i*.23,osc=alarmContext.createOscillator(),gain=alarmContext.createGain();
    osc.type='sine';osc.frequency.value=hz;
    gain.gain.setValueAtTime(.0001,start);
    gain.gain.exponentialRampToValueAtTime(.16,start+.025);
    gain.gain.exponentialRampToValueAtTime(.0001,start+.17);
    osc.connect(gain);gain.connect(alarmContext.destination);osc.start(start);osc.stop(start+.18);
  });
  lastAlarm=Date.now();
}
$('sound').onclick=async()=>{
  if(alarmEnabled){alarmEnabled=false;text('sound','♬ Alarm muted');$('sound').setAttribute('aria-pressed','false');return;}
  try{
    const Audio=window.AudioContext||window.webkitAudioContext;
    if(!Audio)throw new Error();
    alarmContext ||= new Audio();await alarmContext.resume();alarmEnabled=true;
    text('sound','♬ Alarm on');$('sound').setAttribute('aria-pressed','true');
    if(data.cameras.some(c=>c.connected&&c.activeAlarmConditions>0))emergencyTone();
  }catch{toast('Browser audio could not start. Check this tab sound permission.');}
};
setInterval(()=>{
  const active=!!user&&data.cameras.some(c=>c.connected&&c.activeAlarmConditions>0);
  $('sound').classList.toggle('alarm-live',active&&alarmEnabled);
  if(active&&alarmEnabled&&Date.now()-lastAlarm>1500)emergencyTone();
},300);

window.setTimeout(()=>document.getElementById('intro')?.remove(),3000);
