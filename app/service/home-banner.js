'use strict';
// Home banner: run our own replacement for Samsung's ad service (adagent-service) so the top banner of Samsung's new
// Home shows a clock and weather instead of ads or the default text.
//
// Why a replacement: Home's ad client (Tizen.TV.Service.AdAgent.Ex.Coba, CompAdvertise) takes campaigns from a local
// service over a WebSocket on 127.0.0.1:19201 (PISA IPC: register/v2, fn_RequestAd -> fn_LoadAd, fn_ExpireAd). Samsung's
// adagent-service skips fn_ExpireAd at some expiries when campaigns change every minute, and Home then keeps a stale
// banner for good. payload/AdBannerService.dll (source next to it) speaks the same protocol with its own timing:
// at :30 it sends the next minute (Home queues it), at :00 it expires the current one (Home switches at once, no empty
// queue, so no default banner). Pictures: source "tv" = the helper draws them itself (white text on black: time, date,
// weather from Open-Meteo for the stored lat/lon, letters from payload/AdBannerService.glyphs) and serves them on
// 127.0.0.1:19202, so nothing outside the TV is needed; source "server" = an HTTP picture server the user runs
// (GET <server>/ensure?minute=<epoch>&clock=1 -> image URL). Location and server address live in the config file.
//
// On: stop adagent-service, start the helper; a watchdog starts it again after a boot or when it died, and stops
// adagent-service if something started it. Off: stop the helper (Home then shows Samsung's default banner).
var fs = require('fs');
var path = require('path');

var FILE = '/opt/usr/home/owner/share/vetro-home-banner.json';
var HELPER = path.join(__dirname, '..', 'payload', 'AdBannerService.dll');
var OUT = '/tmp/vetro-adservice.out';     // helper stdout/stderr (the helper's own log is /tmp/vetro-adservice.log)
var LOG = '/tmp/vetro-adservice.log';
var SERVER = /^https?:\/\/[A-Za-z0-9.-]+(:[0-9]{1,5})?(\/[A-Za-z0-9._~\/-]*)?$/;
var LOG_KEEP = 20;

function quote(s) { return "'" + String(s).replace(/'/g, "'\\''") + "'"; }

// PIDs of running helpers: the cmdline must start with the dotnet binary, so the shell and grep running this command
// (whose command lines contain the same words) are skipped.
var FIND = 'for c in $(grep -lsF AdBannerService.dll /proc/[0-9]*/cmdline 2>/dev/null); do ' +
    '[ "$(head -c 15 $c 2>/dev/null)" = /usr/bin/dotnet ] && { d=${c%/cmdline}; echo ${d#/proc/}; }; done';

var READ = [
    'echo "HELPER|$(' + FIND + ' | tr "\\n" " ")"',
    'echo "ADAGENT|$(pidof adagent-service)"',
    'echo "__LOG__"', 'tail -n ' + LOG_KEEP + ' ' + LOG + ' 2>/dev/null'
].join('\n');

function parse(out) {
    var r = {helper: [], adagent: [], log: []}, inLog = false;
    String(out || '').split('\n').forEach(function (raw) {
        var line = raw.replace(/\r$/, '');
        if (line.trim() === '__LOG__') { inLog = true; return; }
        if (inLog) { if (line.trim()) r.log.push(line.slice(0, 300)); return; }
        var f = line.trim().split('|');
        var pids = (f[1] || '').trim().split(/\s+/).filter(function (p) { return /^[0-9]+$/.test(p); }).map(Number);
        if (f[0] === 'HELPER') r.helper = pids;
        else if (f[0] === 'ADAGENT') r.adagent = pids;
    });
    return r;
}

function validServer(s) { return typeof s === 'string' && s.length <= 200 && SERVER.test(s); }
function validCoord(v, max) { return typeof v === 'number' && isFinite(v) && Math.abs(v) <= max; }
function round2(v) { return Math.round(v * 100) / 100; }   // ~1 km: enough for weather, no more location than needed

// Helper arguments for a config, or null when it is incomplete.
function helperArgs(cfg) {
    if (cfg.source === 'tv') return validCoord(cfg.lat, 90) && validCoord(cfg.lon, 180) ? ['local', String(cfg.lat), String(cfg.lon)] : null;
    return validServer(cfg.server) ? [cfg.server] : null;
}

// cfg {on, source, server, lat, lon}, cur (parse) -> 'start' | 'stop' | 'none'
function decide(cfg, cur) {
    if (!cfg.on || !helperArgs(cfg)) return cur.helper.length ? 'stop' : 'none';
    if (cur.helper.length !== 1 || cur.adagent.length) return 'start';
    return 'none';
}

function startCommand(args) {
    return [
        // a unit with Restart=on-failure: kill would make systemd start it again; stop lasts until the next boot
        'systemctl stop adagent-service.service 2>/dev/null',
        'for p in $(pidof adagent-service); do kill -9 $p; done',
        'for p in $(' + FIND + '); do kill -9 $p; done',
        '[ "$(stat -c %s ' + OUT + ' 2>/dev/null || echo 0)" -gt 262144 ] && mv -f ' + OUT + ' ' + OUT + '.1',
        '[ "$(stat -c %s ' + LOG + ' 2>/dev/null || echo 0)" -gt 1048576 ] && mv -f ' + LOG + ' ' + LOG + '.1',
        'echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) launch" >> ' + OUT,
        'nohup /usr/bin/dotnet ' + quote(HELPER) + ' ' + args.map(quote).join(' ') + ' </dev/null >>' + OUT + ' 2>&1 &',
        'echo started'
    ].join('\n');
}

function stopCommand() { return 'for p in $(' + FIND + '); do kill -9 $p; done; echo stopped'; }

function Banner(execute) {
    this.execute = execute;
    this.busy = false;
    this.events = [];   // last actions (what the watchdog did)
}

Banner.prototype.load = function () {
    try {
        var c = JSON.parse(fs.readFileSync(FILE, 'utf8'));
        return {on: c.on === true, source: c.source === 'tv' ? 'tv' : 'server', server: validServer(c.server) ? c.server : '',
            lat: validCoord(c.lat, 90) ? c.lat : null, lon: validCoord(c.lon, 180) ? c.lon : null};
    } catch (e) { return {on: false, source: 'server', server: '', lat: null, lon: null}; }
};

Banner.prototype.save = function (cfg) {
    fs.writeFileSync(FILE + '.tmp', JSON.stringify({on: cfg.on, source: cfg.source, server: cfg.server, lat: cfg.lat, lon: cfg.lon}));
    fs.renameSync(FILE + '.tmp', FILE);
};

Banner.prototype.note = function (text) {
    this.events.push(new Date().toISOString() + ' ' + text);
    if (this.events.length > LOG_KEEP) this.events.shift();
};

Banner.prototype.read = function () {
    var self = this;
    return self.execute(READ, 8000).then(function (r) {
        if (r.timed_out) throw new Error('Home banner status unavailable');
        var cur = parse(r.stdout), cfg = self.load();
        return {on: cfg.on, source: cfg.source, server: cfg.server, lat: cfg.lat, lon: cfg.lon, running: cur.helper.length > 0, helperPids: cur.helper,
            samsungAdService: cur.adagent.length > 0, helperLog: cur.log, events: self.events.slice()};
    });
};

// One watchdog pass (also used after set): bring the TV in line with the config.
Banner.prototype.ensure = function () {
    var self = this;
    if (self.busy) return Promise.resolve({skipped: 'busy'});
    self.busy = true;
    return self.execute(READ, 8000).then(function (r) {
        if (r.timed_out) throw new Error('Home banner status unavailable');
        var cfg = self.load(), cur = parse(r.stdout), act = decide(cfg, cur);
        if (act === 'none') return {action: 'none'};
        var cmd = act === 'start' ? startCommand(helperArgs(cfg)) : stopCommand();
        return self.execute(cmd, 10000).then(function (x) {
            if (x.exit_code || x.timed_out) throw new Error('Home banner ' + act + ' failed');
            self.note(act + (act === 'start' ? (cur.adagent.length ? ' (stopped adagent-service)' : '') +
                (cur.helper.length ? ' (replaced ' + cur.helper.length + ' helper)' : '') : ''));
            return {action: act};
        });
    }).then(function (res) { self.busy = false; return res; }, function (e) { self.busy = false; throw e; });
};

// p: {on: boolean, source?: 'tv'|'server', server?: string, lat?: number, lon?: number}
Banner.prototype.set = function (p) {
    var self = this;
    if (!p || typeof p.on !== 'boolean') return Promise.reject(new Error('on must be true or false'));
    var cfg = self.load(), before = JSON.stringify(helperArgs(cfg)), wasOn = cfg.on;
    if (p.source !== undefined) {
        if (p.source !== 'tv' && p.source !== 'server') return Promise.reject(new Error('source must be "tv" or "server"'));
        cfg.source = p.source;
    }
    if (p.server !== undefined) {
        if (!validServer(p.server)) return Promise.reject(new Error('server must be an http(s) URL like http://banner-server:8790'));
        cfg.server = p.server;
    }
    if (p.lat !== undefined || p.lon !== undefined) {
        if (!validCoord(p.lat, 90) || !validCoord(p.lon, 180)) return Promise.reject(new Error('lat and lon must be numbers (degrees)'));
        cfg.lat = round2(p.lat); cfg.lon = round2(p.lon);
    }
    if (p.on && !helperArgs(cfg))
        return Promise.reject(new Error(cfg.source === 'tv' ? 'set lat and lon first' : 'set the picture server first'));
    cfg.on = p.on;
    self.save(cfg);
    // a running helper has the old arguments: stop it, ensure() starts it with the new ones
    var restart = wasOn && cfg.on && JSON.stringify(helperArgs(cfg)) !== before;
    var first = restart ? self.execute(stopCommand(), 10000) : Promise.resolve();
    return first.then(function () { return self.ensure(); }).then(function () { return self.read(); });
};

module.exports = {Banner: Banner, parse: parse, decide: decide, validServer: validServer, helperArgs: helperArgs,
    startCommand: startCommand, stopCommand: stopCommand, FILE: FILE, HELPER: HELPER};
