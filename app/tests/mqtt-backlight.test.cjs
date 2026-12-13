'use strict';
// Panel brightness sync: echo, newest-wins writes, event hints from the avocd signal helper, fallbacks.
const assert=require('assert').strict,net=require('net'),path=require('path');
const {BacklightSync,HINT}=require('../service/backlight-sync.js');
const wait=ms=>new Promise(r=>setTimeout(r,ms));
function fake(){
 const tv={value:20,keep:true,reads:0,writes:[],delay:20};
 tv.store={readOne:async()=>{tv.reads++;return tv.value;},
  writeLatest:async(id,v)=>{await wait(tv.delay);tv.writes.push(v);const before=tv.value;if(tv.keep){tv.value=v;return {previous:before,value:v};}throw Error('Readback does not match');}};
 return tv;
}
(async()=>{
 // 1. Requests: echoed at once, newest wins, matching readback adds nothing, a refused value is corrected.
 {const tv=fake(),pub=[],ev=[];const s=new BacklightSync({store:tv.store,execute:async()=>({exit_code:0}),publish:v=>pub.push(v),event:(t,m)=>ev.push(m)});
  s.request('35');assert.deepEqual(pub,[35],'echo before the write finishes');await wait(60);assert.deepEqual(tv.writes,[35]);assert.deepEqual(pub,[35]);
  pub.length=0;tv.writes.length=0;s.request('10');s.request('11');s.request('12.0');await wait(120);
  assert.deepEqual(pub,[10,11,12],'every request echoed in order, nothing older follows');assert.deepEqual(tv.writes,[10,12],'only the newest waiting value is written');
  pub.length=0;tv.keep=false;s.request('40');await wait(60);assert.deepEqual(pub,[40,12],'value the TV does not keep is corrected');tv.keep=true;
  pub.length=0;for(const bad of ['51','-1','abc','','5;reboot'])assert.equal(s.request(bad),false);assert.equal(pub.length,0);assert.ok(ev.some(m=>/invalid value/.test(m)));}
 // 2. Hints: debounced to one read, published only on change, deferred while a write runs.
 {const tv=fake(),pub=[];const s=new BacklightSync({store:tv.store,execute:async()=>({exit_code:0}),publish:v=>pub.push(v),debounceMs:15});
  s.last=20;tv.value=0;s.hint();s.hint();s.hint();await wait(40);assert.equal(tv.reads,1,'burst of signals = one read');assert.deepEqual(pub,[0]);
  s.hint();await wait(40);assert.deepEqual(pub,[0],'unchanged value is not republished');
  pub.length=0;tv.delay=80;const reads=tv.reads;s.request('30');s.hint();await wait(40);assert.equal(tv.reads,reads,'no read while the write runs');
  tv.store.writeLatest=async(id,v)=>{await wait(10);tv.value=7;return {previous:30,value:v};};s.request('31');s.hint();await wait(150);
  assert.ok(tv.reads>=reads+1,'deferred signal is read after the write');assert.deepEqual(pub,[30,31,7],'value changed meanwhile (picture mode) is published after the write');}
 assert.ok(HINT.test('/org/tizen/tv/avoc: org.tizen.tv.avoc.AvOutputControl.PictureModeChanged (65538,)'));
 assert.ok(HINT.test('/org/tizen/tv/avoc: org.tizen.tv.avoc.AvOutputControl.BacklightChanged ()'));
 assert.ok(!HINT.test('/org/tizen/tv/avoc: org.tizen.tv.avoc.AvOutputControl.ContrastChanged ()'));
 // 3. Helper: real loopback socket; signal lines trigger a read, a lost helper is relaunched, stop ends it.
 {const tv=fake(),pub=[],cmds=[];let port=null;
  const s=new BacklightSync({store:tv.store,publish:v=>pub.push(v),debounceMs:10,backoffMs:30,
   execute:async c=>{cmds.push(c);const m=/dev\/tcp\/127\.0\.0\.1\/(\d+)/.exec(c);if(m)port=+m[1];return {exit_code:0};}});
  try{s.start();await wait(50);
  assert.ok(port,'helper command names the loopback port');const cmd=cmds.find(c=>c.includes('gdbus monitor'));
  assert.match(cmd,/gdbus monitor --system --dest org\.tizen\.tv\.avoc --object-path \/org\/tizen\/tv\/avoc/);assert.match(cmd,/grep -q "gdbus monitor"; then kill \$old/,'old helper ended only if it is a gdbus monitor');
  let sock=net.connect(port,'127.0.0.1');await wait(40);assert.equal(s.status().helperConnected,true);
  pub.length=0;tv.reads=0;tv.value=15;sock.write('Monitoring signals on object /org/tizen/tv/avoc owned by org.tizen.tv.avoc\n/org/tizen/tv/avoc: org.tizen.tv.avoc.AvOutputControl.PictureModeChanged (65538,)\n');await wait(40);
  assert.deepEqual(pub,[15],'picture mode change reaches MQTT');
  const launches=cmds.filter(c=>c.includes('gdbus monitor')).length;port=null;sock.destroy();await wait(120);
  assert.ok(cmds.filter(c=>c.includes('gdbus monitor')).length>launches&&port,'helper relaunched after it ended');
  sock=net.connect(port,'127.0.0.1');await wait(30);assert.equal(s.status().helperConnected,true);
  s.stop();await wait(20);assert.ok(cmds[cmds.length-1].includes('rm -f /tmp/vetro-avoc-monitor.pid'));assert.equal(s.status().running,false);sock.destroy();}finally{s.stop();}}
 // 3b. Picture mode: read with every refresh, published on change, null when unreadable; no reads without a callback.
 {const tv=fake(),modes=[],ids=[];tv.store.readOne=async id=>{ids.push(id);if(id==='pictureMode'){if(tv.mode===null)throw Error('off');return tv.mode;}return tv.value;};tv.mode=655360;
  const s=new BacklightSync({store:tv.store,execute:async()=>({exit_code:0}),publish:()=>{},publishMode:v=>modes.push(v),debounceMs:10});
  await s.refresh(true);await wait(10);assert.deepEqual(modes,[655360]);
  s.hint();await wait(30);assert.deepEqual(modes,[655360],'unchanged mode is not republished');
  tv.mode=65538;s.hint();await wait(30);assert.deepEqual(modes,[655360,65538],'PictureModeChanged hint publishes the new mode');
  tv.mode=null;s.hint();await wait(30);assert.deepEqual(modes,[655360,65538,null],'unreadable mode is published as null');
  assert.equal(s.status().pictureMode,null);
  const plain=fake(),pids=[];plain.store.readOne=async id=>{pids.push(id);return 1;};const p=new BacklightSync({store:plain.store,execute:async()=>({exit_code:0}),publish:()=>{}});await p.refresh(true);assert.deepEqual(pids,['backlight'],'no picture mode read without publishMode');}
 // 3c. PictureModeChanged carries the mode: published straight from the signal line, before any read.
 {const tv=fake(),modes=[];let reads=0;tv.store.readOne=async id=>{reads++;await wait(30);return id==='pictureMode'?65538:tv.value;};
  const s=new BacklightSync({store:tv.store,execute:async()=>({exit_code:0}),publish:()=>{},publishMode:v=>modes.push(v),debounceMs:10});
  s.line('/org/tizen/tv/avoc: org.tizen.tv.avoc.AvOutputControl.PictureModeChanged (65538,)');
  assert.deepEqual(modes,[65538],'mode from the signal, no read yet');assert.equal(reads,0);
  await wait(80);assert.deepEqual(modes,[65538],'confirming read of the same mode is not republished');assert.ok(reads>=1,'brightness/mode re-read after the signal');
  s.line('/org/tizen/tv/avoc: org.tizen.tv.avoc.AvOutputControl.BacklightChanged ()');assert.deepEqual(modes,[65538]);}
 // 3d. HDR on/off within the same mode keeps the brightness (TV-side, before anything is published).
 {const tv=fake(),pub=[],cmds=[];tv.mode=655360;tv.store.readOne=async id=>id==='pictureMode'?tv.mode:tv.value;
  const s=new BacklightSync({store:tv.store,publish:v=>pub.push(v),publishMode:()=>{},debounceMs:10,
   execute:async c=>{cmds.push(c);const m=/SetBacklight ii (\d+) 1/.exec(c);if(m)tv.value=+m[1];return {exit_code:0,stdout:'ii '+tv.value+' 0\n'};}});
  s.lastMode=655360;s.last=27;tv.value=0;tv.mode=655361; // TV switched to HDR and loaded its stored 0
  s.line('/org/tizen/tv/avoc: org.tizen.tv.avoc.AvOutputControl.PictureModeChanged (655361,)');
  assert.equal(cmds.length,1,'one keep command');assert.match(cmds[0],/SetBacklight ii 27 1/);assert.match(cmds[0],/S\(\)\{ \$B SetBacklight ii 27 1.*OK\(\)\{ \[ "\$\(\$B GetBacklight i 0\)" = "ii 27 0" \].*S; sleep 0\.3; OK \|\| S; sleep 0\.7; OK \|\| S/);
  assert.equal(s.status().writing,true,'reads held back while keeping');s.hint();await wait(40);
  assert.ok(!pub.includes(0),'the HDR version\'s stored value is never published');assert.equal(s.last,27);
  cmds.length=0;tv.mode=655360;s.line('/org/tizen/tv/avoc: org.tizen.tv.avoc.AvOutputControl.PictureModeChanged (655360,)');await wait(30);assert.equal(cmds.length,1,'back to SDR keeps too');
  cmds.length=0;tv.mode=65552;s.line('/org/tizen/tv/avoc: org.tizen.tv.avoc.AvOutputControl.PictureModeChanged (65552,)');await wait(30);assert.equal(cmds.length,0,'a real mode switch is left to the TV/HA');
  cmds.length=0;tv.mode=327705;s.line('/org/tizen/tv/avoc: org.tizen.tv.avoc.AvOutputControl.PictureModeChanged (327705,)');await wait(30);assert.equal(cmds.length,0,'Home screen mode is not a twin');
  const off=new BacklightSync({store:tv.store,publish:()=>{},publishMode:()=>{},keepAcrossHdr:false,execute:async c=>{cmds.push(c);return {exit_code:0}}});off.lastMode=655360;off.last=27;
  off.line('x.PictureModeChanged (655361,)');await wait(20);assert.equal(cmds.length,0,'can be switched off');}
 // 3e. Presets on a real mode switch (not after start, not via Home's temporary mode, not for HDR on/off).
 {const {validatePresets}=require('../service/backlight-sync.js');
  const presets={enabled:true,modes:{Eco:{backlight:0,peak:0},Movie:{backlight:25,peak:1},Filmmaker:{backlight:50,peak:2}}};
  const tv=fake(),cmds=[];tv.mode=655360;tv.store.readOne=async id=>id==='pictureMode'?tv.mode:tv.value;
  const s=new BacklightSync({store:tv.store,publish:()=>{},publishMode:()=>{},presets,debounceMs:10,
   execute:async c=>{cmds.push(c);await wait(15);const m=/SetBacklight ii (\d+) 1/.exec(c);if(m)tv.value=+m[1];return {exit_code:0,stdout:'ii '+tv.value+' 0\n'};}});
  // this TV sends the signal without the mode: Vetro must read it
  const sig=async code=>{tv.mode=code;s.line('/org/tizen/tv/avoc: org.tizen.tv.avoc.AvOutputControl.PictureModeChanged ()');await wait(60);};
  await sig(655360);assert.equal(cmds.length,0,'first mode after start only sets the reference');
  await sig(65552);assert.equal(cmds.length,1);assert.match(cmds[0],/SetBacklight ii 0 1.*SetPeakBrightness ii 0 1/);assert.match(cmds[0],/GetPeakBrightness i 0\)" = "ii 0 0"/);
  cmds.length=0;await sig(327705);await sig(65552);assert.equal(cmds.length,0,'Home and back to the same mode: no preset');
  cmds.length=0;await sig(65538);assert.match(cmds[0],/SetBacklight ii 25 1.*SetPeakBrightness ii 1 1/,'Film preset');
  cmds.length=0;s.last=20;await sig(393217);assert.equal(cmds.length,1);assert.match(cmds[0],/SetBacklight ii 20 1/);assert.doesNotMatch(cmds[0],/Peak/,'HDR on: brightness kept, no preset');
  cmds.length=0;await sig(655361);assert.match(cmds[0],/SetBacklight ii 50 1.*SetPeakBrightness ii 2 1/,'switch straight into Filmmaker HDR applies its preset');
  cmds.length=0;s.busy=true;await sig(65552);assert.equal(cmds.length,0);s.busy=false;s.pendingPreset&&await s._preset(s.pendingPreset);assert.match(cmds[0]||'',/SetBacklight ii 0 1/,'preset during a write runs afterwards');
  const off=new BacklightSync({store:tv.store,publish:()=>{},publishMode:()=>{},execute:async c=>{cmds.push(c);return {exit_code:0}}});
  cmds.length=0;off.line('x.PictureModeChanged (655360,)');off.line('x.PictureModeChanged (65552,)');await wait(20);assert.equal(cmds.length,0,'no presets configured: nothing');
  assert.deepEqual(validatePresets(presets),presets);assert.deepEqual(validatePresets({}),{enabled:false,modes:{}});
  for(const bad of [{modes:{Foo:{backlight:1}}},{modes:{Eco:{backlight:51}}},{modes:{Eco:{backlight:1,peak:3}}},{modes:{Eco:{backlight:'1;reboot'}}},{modes:[]}])assert.throws(()=>validatePresets(bad),undefined,JSON.stringify(bad));}
 // 4. Service wiring: the command topic reaches the sync, the 10-second state timer no longer polls brightness.
 {const platform=require('../service/platform.js');const cmds=[];platform.execute=c=>{cmds.push(c);return Promise.resolve({exit_code:0,stdout:'ii 9 0\n'});};
  const {context}=require('./service-harness.cjs')(path.resolve(__dirname,'..'),{setInterval:()=>1});
  const got=[];context.backlight.request=p=>got.push(p);context.bridge.backlightCommandTopic='vetro/tv/backlight/set';
  context.bridge.onMessage({topic:'vetro/tv/backlight/set',payload:Buffer.from('22')});assert.deepEqual(got,['22']);}
 console.log('PASS panel brightness sync: echo, newest-wins writes, correction, debounced signal hints, deferred reads, helper relaunch and stop, picture mode (incl. from the signal), brightness kept across HDR on/off, presets on a real mode switch');
})().catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>setTimeout(()=>process.exit(),50));
