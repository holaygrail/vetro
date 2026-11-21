'use strict';
const assert = require('assert').strict;
const fs = require('fs');
const os = require('os');
const path = require('path');
require('../service/compat.js').install();
const H = require('../service/home-banner.js');

function out(o) {
  return ['HELPER|' + (o.helper || []).join(' ') + ' ', 'ADAGENT|' + (o.adagent || []).join(' '), '__LOG__']
    .concat(o.log || []).join('\r\n') + '\n';
}

(async () => {
  // parse: CRLF, junk PIDs dropped, log lines kept.
  let cur = H.parse(out({helper: [123, 'x1'], adagent: [], log: ['12:00:00.000 start, host http://a:1', '']}));
  assert.deepEqual(cur.helper, [123]);
  assert.deepEqual(cur.adagent, []);
  assert.deepEqual(cur.log, ['12:00:00.000 start, host http://a:1']);
  assert.deepEqual(H.parse(''), {helper: [], adagent: [], log: []});

  // validServer: http(s) host[:port][/path], nothing a shell could use.
  assert.ok(H.validServer('http://banner-server:8790'));
  assert.ok(H.validServer('https://banner.example.org/x'));
  for (const bad of ['ftp://a', 'http://a b', "http://a'$(reboot)", 'http://a;rm', '', null, 'http://' + 'a'.repeat(300)])
    assert.ok(!H.validServer(bad), String(bad));

  // decide
  const on = {on: true, server: 'http://h:1'}, off = {on: false, server: 'http://h:1'};
  assert.equal(H.decide(on, {helper: [], adagent: []}), 'start');           // after a boot / helper died
  assert.equal(H.decide(on, {helper: [5], adagent: []}), 'none');           // healthy
  assert.equal(H.decide(on, {helper: [5], adagent: [9]}), 'start');         // Samsung's service came back
  assert.equal(H.decide(on, {helper: [5, 6], adagent: []}), 'start');       // two helpers fight over the port
  assert.equal(H.decide(off, {helper: [5], adagent: []}), 'stop');
  assert.equal(H.decide(off, {helper: [], adagent: [9]}), 'none');          // off never touches Samsung's service
  assert.equal(H.decide({on: true, server: ''}, {helper: [5], adagent: []}), 'stop');

  // start: stops the unit (kill alone would be restarted by systemd), quotes the server, never runs from /tmp.
  const sc = H.startCommand('http://h:1');
  assert.ok(sc.includes('systemctl stop adagent-service.service'));
  assert.ok(sc.includes("nohup /usr/bin/dotnet '" + H.HELPER + "' 'http://h:1' </dev/null"));
  assert.ok(/head -c 15 \$c 2>\/dev\/null\)" = \/usr\/bin\/dotnet/.test(sc), 'only real helpers are killed');
  assert.ok(H.stopCommand().includes('kill -9'));
  assert.ok(!H.stopCommand().includes('adagent'), 'stop leaves Samsung\'s service alone');

  // Banner with a fake TV (config file redirected to a temp dir).
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-'));
  const realFile = H.FILE;
  const B = H.Banner;
  const file = path.join(dir, 'cfg.json');
  const fsRead = fs.readFileSync, fsWrite = fs.writeFileSync, fsRename = fs.renameSync;
  const map = p => String(p).startsWith(realFile) ? file + String(p).slice(realFile.length) : p;
  fs.readFileSync = function (p) { return fsRead.apply(fs, [map(p)].concat([].slice.call(arguments, 1))); };
  fs.writeFileSync = function (p) { return fsWrite.apply(fs, [map(p)].concat([].slice.call(arguments, 1))); };
  fs.renameSync = function (a, b) { return fsRename.call(fs, map(a), map(b)); };
  try {
    const tv = {helper: [], adagent: [7], cmds: []};
    const exec = cmd => {
      tv.cmds.push(cmd);
      if (cmd.includes('__LOG__')) return Promise.resolve({stdout: out(tv), exit_code: 0});
      if (cmd.includes('nohup')) { tv.helper = [42]; tv.adagent = []; return Promise.resolve({stdout: 'started', exit_code: 0}); }
      if (cmd.includes('stopped')) { tv.helper = []; return Promise.resolve({stdout: 'stopped', exit_code: 0}); }
      return Promise.reject(new Error('unexpected ' + cmd));
    };
    const b = new B(exec);

    // Default: off, nothing happens.
    assert.deepEqual(b.load(), {on: false, server: ''});
    assert.deepEqual(await b.ensure(), {action: 'none'});
    assert.equal(tv.cmds.length, 1);

    await assert.rejects(b.set({on: true}), /picture server/);
    await assert.rejects(b.set({on: true, server: 'http://x;reboot'}), /server must be/);
    await assert.rejects(b.set({on: 'yes'}), /on must be/);

    let st = await b.set({on: true, server: 'http://h:1'});
    assert.equal(st.on, true); assert.equal(st.running, true); assert.equal(st.samsungAdService, false);
    assert.deepEqual(JSON.parse(fsRead(file, 'utf8')), {on: true, server: 'http://h:1'});
    assert.ok(/start \(stopped adagent-service\)/.test(st.events[0]));

    // Watchdog: helper died -> started again; healthy -> no command beyond the read.
    tv.helper = []; tv.cmds = [];
    assert.deepEqual(await b.ensure(), {action: 'start'});
    tv.cmds = [];
    assert.deepEqual(await b.ensure(), {action: 'none'});
    assert.equal(tv.cmds.length, 1);

    // New server while on: the running helper (old address) is stopped first, then started with the new one.
    tv.cmds = [];
    await b.set({on: true, server: 'http://h2:2'});
    assert.ok(tv.cmds.some(c => c.includes('stopped')));
    assert.ok(tv.cmds.some(c => c.includes("'http://h2:2'")));

    // Off: helper stopped, config keeps the server.
    st = await b.set({on: false});
    assert.equal(st.running, false);
    assert.deepEqual(JSON.parse(fsRead(file, 'utf8')), {on: false, server: 'http://h2:2'});

    // Concurrent passes don't double-start.
    await b.set({on: true});
    tv.helper = [];
    const r = await Promise.all([b.ensure(), b.ensure()]);
    assert.deepEqual(r.map(x => x.action || x.skipped).sort(), ['busy', 'start']);

    // A failed read reports instead of acting.
    const b2 = new B(() => Promise.resolve({timed_out: true}));
    await assert.rejects(b2.ensure(), /unavailable/);
    assert.equal(b2.busy, false);
  } finally {
    fs.readFileSync = fsRead; fs.writeFileSync = fsWrite; fs.renameSync = fsRename;
    fs.rmSync(dir, {recursive: true, force: true});
  }
  console.log('home-banner tests passed');
})().catch(e => { console.error(e); process.exit(1); });
