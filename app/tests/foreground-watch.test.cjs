'use strict';
// Foreground app events: ProcStatus lines from the window manager -> hint only for "window to the front" (status 3).
const assert=require('assert').strict,net=require('net');
const {ForegroundWatch,LINE}=require('../service/foreground-watch.js');
const wait=ms=>new Promise(r=>setTimeout(r,ms));
(async()=>{
 // 1. Line parsing: only status 3 is a hint, with the pid; other statuses and other signals are ignored.
 {const pids=[];const w=new ForegroundWatch({execute:async()=>({exit_code:0}),onHint:p=>pids.push(p)});
  assert.equal(w.line('/Org/Tizen/ResourceD/Process: org.tizen.resourced.process.ProcStatus (3, 457)'),true);
  for(const s of [4,5,6,7,0])w.line(`/Org/Tizen/ResourceD/Process: org.tizen.resourced.process.ProcStatus (${s}, 7977)`);
  w.line('Monitoring signals on object /Org/Tizen/ResourceD/Process owned by org.enlightenment.wm');
  w.line('/org/tizen/tv/avoc: org.tizen.tv.avoc.AvOutputControl.PictureModeChanged (65538,)');
  assert.deepEqual(pids,[457]);assert.equal(w.status().hints,1);
  const t=new ForegroundWatch({execute:async()=>({exit_code:0}),onHint:()=>{throw Error('caller bug')}});assert.equal(t.line('x: a.ProcStatus (3, 1)'),true,'a throwing caller does not break parsing');
  assert.ok(LINE.test('/Org/Tizen/ResourceD/Process: org.tizen.resourced.process.ProcStatus (3, 15936)'));}
 // 2. Helper: real loopback socket; lines arrive, a lost helper is relaunched, stop ends it.
 {const cmds=[],pids=[];let port=null;
  const w=new ForegroundWatch({onHint:p=>pids.push(p),backoffMs:30,execute:async c=>{cmds.push(c);const m=/dev\/tcp\/127\.0\.0\.1\/(\d+)/.exec(c);if(m)port=+m[1];return {exit_code:0};}});
  try{w.start();await wait(50);
   const cmd=cmds.find(c=>c.includes('gdbus monitor'));assert.ok(port,'helper names the loopback port');
   assert.match(cmd,/gdbus monitor --system --dest org\.enlightenment\.wm --object-path \/Org\/Tizen\/ResourceD\/Process/);
   assert.match(cmd,/grep -q "gdbus monitor"; then kill \$old/,'an old helper is ended only if it is a gdbus monitor');
   let sock=net.connect(port,'127.0.0.1');await wait(40);assert.equal(w.status().helperConnected,true);
   sock.write('Monitoring signals on object /Org/Tizen/ResourceD/Process owned by org.enlightenment.wm\n/Org/Tizen/ResourceD/Process: org.tizen.resourced.process.ProcStatus (3, 7977)\n/Org/Tizen/ResourceD/Process: org.tizen.resourced.process.ProcStatus (4, 457)\n');
   await wait(40);assert.deepEqual(pids,[7977],'front window reaches the caller');
   const launches=cmds.filter(c=>c.includes('gdbus monitor')).length;port=null;sock.destroy();await wait(120);
   assert.ok(cmds.filter(c=>c.includes('gdbus monitor')).length>launches&&port,'helper relaunched after it ended');
   sock=net.connect(port,'127.0.0.1');await wait(30);w.stop();await wait(20);
   assert.ok(cmds[cmds.length-1].includes('rm -f /tmp/vetro-wm-monitor.pid'));assert.equal(w.status().running,false);sock.destroy();
  }finally{w.stop();}}
 console.log('PASS foreground watch: ProcStatus front-window hints, ignores other statuses, helper relaunch and stop');
})().catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>setTimeout(()=>process.exit(),50));
