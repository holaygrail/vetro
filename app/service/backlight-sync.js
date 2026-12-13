'use strict';
// Panel brightness for MQTT, kept in sync with the TV by events instead of polling.
//
// Measured on the S90C (Tizen 9, 2026-11-05):
// - The backlight is stored per picture mode. Switching the mode changes GetBacklight(0) at once but emits only
//   PictureModeChanged, no BacklightChanged; SetBacklight and the TV menu emit BacklightChanged.
// - `gdbus monitor --dest org.tizen.tv.avoc` subscribes to avocd's signals only (busctl monitor would see the
//   whole bus) and prints one line per signal.
// A root helper runs that monitor and streams its lines to a loopback socket of this service. A line is only a
// hint: the value itself is always read through the agent, so the socket needs no authentication; hints are
// debounced and rate limited. A slow poll covers a helper that died or a missed signal.

var net = require('net'), crypto = require('crypto');

var HINT = /\.(BacklightChanged|PictureModeChanged)\b/;
var PID_FILE = '/tmp/vetro-avoc-monitor.pid';

function BacklightSync(o) {
    this.store = o.store;                 // tv-settings Store: readOne(id), writeLatest(id, value)
    this.execute = o.execute;             // agent command runner
    this.publish = o.publish;             // publish(value|null)
    this.publishMode = o.publishMode || null; // publishMode(code|null): picture mode, read on the same signals and poll
    this.keepAcrossHdr = o.keepAcrossHdr !== false; // same brightness for a mode and its HDR version (see _keep)
    this.presets = validatePresets(o.presets || {});  // brightness/peak per picture mode on a real switch (see _preset)
    this.lastRealBase = undefined; this.pendingPreset = null;
    this.event = o.event || function () {};
    this.debounceMs = o.debounceMs == null ? 200 : o.debounceMs;
    this.pollMs = o.pollMs || 60000;
    this.firstBackoff = o.backoffMs || 5000;
    this.timers = o.timers || {setTimeout: setTimeout, clearTimeout: clearTimeout, setInterval: setInterval, clearInterval: clearInterval};
    this.running = false; this.server = null; this.socket = null; this.poller = null; this.restartTimer = null;
    this.debounce = null; this.backoff = this.firstBackoff; this.hints = 0;
    this.busy = false; this.next = null; this.wanted = null; this.last = undefined; this.readAfterWrite = false;
    this.lastMode = undefined;
}

// --- reads -------------------------------------------------------------------------------------------------
BacklightSync.prototype.show = function (value, force) {
    if (!force && value === this.last) return;
    this.last = value;
    try { this.publish(value); } catch (e) { /* MQTT down; the next connect republishes */ }
};
BacklightSync.prototype.showMode = function (code, force) {
    if (this.lastRealBase === undefined && realBase(code)) this.lastRealBase = realBase(code); // reference from a read
    if (!force && code === this.lastMode) return;
    this.lastMode = code;
    try { this.publishMode(code); } catch (e) { /* MQTT down; the next connect republishes */ }
};
BacklightSync.prototype.refresh = function (force) {
    var self = this;
    if (this.publishMode) this.store.readOne('pictureMode').then(function (v) { return v; }, function () { return null; })
        .then(function (v) { if (!self.modeReading) self.showMode(v, force); });
    if (this.busy) { this.readAfterWrite = true; return Promise.resolve(); }
    return this.store.readOne('backlight').then(function (v) { return v; }, function () { return null; })
        .then(function (v) { if (!self.busy) self.show(v, force); });
};
// PictureModeChanged carries the new mode ("(655360,)"): published at once, no read needed. Every hint still
// re-reads brightness (stored per picture mode) and the mode itself as a check.
var MODE_IN_SIGNAL = /\.PictureModeChanged \((\d+),?\)/;
// Mode and its HDR version ("Filmmaker" / "Filmmaker HDR"): same name without " HDR".
function twinBase(code) { var l = require('./tv-settings.js').pictureModeLabel(code); return l ? l.replace(/ HDR$/, '') : null; }
function realBase(code) { var b = twinBase(code); return b && !/^Mode \d+$/.test(b) ? b : null; } // not Home's temporary mode
// A real switch = a different mode than the last real one (Home's temporary mode and HDR on/off are not switches):
// apply that mode's preset. HDR on/off within the same mode: keep the brightness. The first mode seen after start
// only sets the reference.
// Measured 2026-12-13: this S90C sends PictureModeChanged WITHOUT the mode ("()"), so the mode is read at once
// (~20 ms); a mode in the signal ("(655360,)") is used directly. Brightness is read after the mode (held back while
// a preset or keep runs), so the other version's stored value is never published.
BacklightSync.prototype.line = function (line) {
    if (/\.PictureModeChanged\b/.test(line)) { var m = MODE_IN_SIGNAL.exec(line); this.hints++; return this.modeChanged(m ? +m[1] : null); }
    if (HINT.test(line)) this.hint();
};
BacklightSync.prototype.modeChanged = function (code) {
    var self = this;
    if (code !== null && !this.modeReading) { this.onMode(code); this.hint(); return Promise.resolve(); } // mode in the signal
    if (this.modeReading) { this.modeAgain = true; return Promise.resolve(); }
    this.modeReading = true;
    var get = code !== null ? Promise.resolve(code) : this.store.readOne('pictureMode').catch(function () { return null; });
    return get.then(function (v) {
        self.modeReading = false;
        if (v !== null && v !== undefined) self.onMode(v);
        if (self.modeAgain) { self.modeAgain = false; return self.modeChanged(null); }
        self.hint(); // brightness (and mode) re-read as for any other signal
    });
};
BacklightSync.prototype.onMode = function (code) {
    var prev = this.lastMode, nb = realBase(code);
    if (nb) {
        if (this.lastRealBase !== undefined && nb !== this.lastRealBase) this._preset(nb);
        else if (this.keepAcrossHdr && prev != null && prev !== code && twinBase(prev) === nb && Number.isInteger(this.last)) this._keep(this.last);
        this.lastRealBase = nb;
    }
    if (this.publishMode) this.showMode(code, false); else this.lastMode = code;
};

// The TV stores brightness separately for a picture mode and its HDR version and loads the other one when HDR
// content starts or stops. Keep the brightness the user had: set it again at once (the signal arrives when the TV
// has already switched), check at +0.3 s and +1 s and set it again if the TV overwrote it. Reads are held back
// meanwhile, so the other version's stored value is never published. A user write that arrives meanwhile follows.
var AVOC = 'B="busctl --system call org.tizen.tv.avoc /org/tizen/tv/avoc org.tizen.tv.avoc.AvOutputControl"; ';
// Sets brightness (and peak brightness) on the TV, re-checks at +0.3 s and +1 s and sets again if the TV overwrote
// it; reads are held back meanwhile. A user write or a preset that arrives meanwhile runs afterwards.
BacklightSync.prototype._apply = function (backlight, peak, what) {
    var self = this;
    this.busy = true; this.wanted = backlight;
    var set = '$B SetBacklight ii ' + backlight + ' 1 >/dev/null', ok = '[ "$($B GetBacklight i 0)" = "ii ' + backlight + ' 0" ]';
    if (peak !== undefined) {
        set += '; $B SetPeakBrightness ii ' + peak + ' 1 >/dev/null';
        ok += ' && [ "$($B GetPeakBrightness i 0)" = "ii ' + peak + ' 0" ]';
    }
    var cmd = AVOC + 'S(){ ' + set + '; }; OK(){ ' + ok + '; }; S; sleep 0.3; OK || S; sleep 0.7; OK || S; $B GetBacklight i 0';
    return this.execute(cmd, 5000).then(function (r) {
        var m = /ii (\d+) 0/.exec(String(r && r.stdout || ''));
        self.event('trigger', 'Panel brightness ' + backlight + (peak !== undefined ? ', peak ' + peak : '') + ' (' + what + ')');
        return m ? +m[1] : null;
    }, function () { return null; }).then(function (actual) {
        self.busy = false;
        if (self.pendingPreset) { var b = self.pendingPreset; self.pendingPreset = null; return self._preset(b); }
        if (self.next !== null) { self.busy = true; return self._write(); }
        if (actual !== null) self.show(actual, false);
        if (self.readAfterWrite) { self.readAfterWrite = false; return self.refresh(false); }
    });
};
// The TV stores brightness separately for a picture mode and its HDR version and loads the other one when HDR
// content starts or stops: set the brightness the user had again, so the other version's value is never seen.
BacklightSync.prototype._keep = function (value) {
    if (this.busy || !(value >= 0 && value <= 50)) return Promise.resolve();
    return this._apply(value, undefined, 'kept, HDR on/off');
};
// Real switch to a mode with a preset: its brightness and peak brightness, applied at once on the TV.
BacklightSync.prototype._preset = function (base) {
    var p = this.presets.enabled && this.presets.modes[base];
    if (!p) return Promise.resolve();
    if (this.busy) { this.pendingPreset = base; return Promise.resolve(); }
    this.next = null; this.readAfterWrite = false; // an older user value must not overwrite the preset
    return this._apply(p.backlight, p.peak, 'preset ' + base);
};

BacklightSync.prototype.hint = function () {
    var self = this;
    this.hints++;
    if (this.debounce) return;
    this.debounce = this.timers.setTimeout(function () { self.debounce = null; self.refresh(false); }, this.debounceMs);
};

// --- writes: echo at once, newest value wins, readback only when the TV ends elsewhere -----------------------
BacklightSync.prototype.request = function (payload) {
    var text = String(payload).trim(), value = /^\d{1,2}(\.0+)?$/.test(text) ? Math.round(+text) : NaN;
    if (!(value >= 0 && value <= 50)) { this.event('error', 'Panel brightness: invalid value'); return false; }
    this.wanted = value; this.show(value, true); this.next = value;
    if (!this.busy) { this.busy = true; this._write(); }
    return true;
};
BacklightSync.prototype._write = function () {
    var self = this, v = this.next; this.next = null;
    return this.store.writeLatest('backlight', v).then(function (d) {
        self.event('trigger', 'Panel brightness ' + d.previous + ' → ' + d.value + ' read back'); return d.value;
    }, function (e) {
        self.event('error', 'Panel brightness: ' + e.message);
        return self.store.readOne('backlight').catch(function () { return null; });
    }).then(function (actual) {
        if (self.next !== null) return self._write();
        self.busy = false;
        if (self.readAfterWrite) { self.readAfterWrite = false; return self.refresh(false); }
        if (actual !== self.wanted) self.show(actual, false); else self.last = actual;
    });
};

// --- signal helper -------------------------------------------------------------------------------------------
BacklightSync.prototype.helperCommand = function (port) {
    // Ends an older helper (by PID file, only if it is still a gdbus monitor), then connects to the loopback port
    // and replaces itself with the monitor, so the PID file names the gdbus process.
    var inner = 'exec 3<>/dev/tcp/127.0.0.1/' + port + ' || exit 1; echo $$ > ' + PID_FILE + '; ' +
        'exec gdbus monitor --system --dest org.tizen.tv.avoc --object-path /org/tizen/tv/avoc >&3 2>/dev/null';
    return 'old=$(cat ' + PID_FILE + ' 2>/dev/null); ' +
        'if [ -n "$old" ] && tr "\\0" " " < /proc/$old/cmdline 2>/dev/null | grep -q "gdbus monitor"; then kill $old; fi; ' +
        "nohup bash -c '" + inner + "' </dev/null >/dev/null 2>&1 &";
};
BacklightSync.prototype._launch = function () {
    var self = this;
    if (!this.running) return;
    var server = net.createServer(function (socket) {
        if (self.socket || server !== self.server) { socket.destroy(); return; }
        self.socket = socket; self.backoff = self.firstBackoff; var buffer = '';
        self.event('connected', 'Picture events: helper connected');
        self.refresh(true);
        socket.on('data', function (chunk) {
            buffer += chunk.toString('utf8');
            if (buffer.length > 65536) buffer = buffer.slice(-4096);
            var i; while ((i = buffer.indexOf('\n')) >= 0) { var line = buffer.slice(0, i); buffer = buffer.slice(i + 1); self.line(line); }
        });
        socket.on('error', function () {});
        socket.on('close', function () {
            if (self.socket !== socket) return;
            self.socket = null; self.event('error', 'Picture events: helper ended; restarting');
            self._restart();
        });
    });
    this.server = server;
    server.on('error', function () { self._restart(); });
    server.listen(0, '127.0.0.1', function () {
        if (server !== self.server) return;
        self.execute(self.helperCommand(server.address().port), 5000).then(function (r) { if (r.exit_code || r.timed_out) throw Error('launch failed'); })
            .catch(function () { self.event('error', 'Picture events: helper launch failed'); self._restart(); });
        // No connection within 10 s: the helper could not start (missing gdbus, agent down).
        self.timers.setTimeout(function () { if (self.server === server && !self.socket) self._restart(); }, 10000);
    });
};
BacklightSync.prototype._close = function () {
    if (this.socket) { var s = this.socket; this.socket = null; s.destroy(); }
    if (this.server) { var srv = this.server; this.server = null; try { srv.close(); } catch (e) {} }
};
BacklightSync.prototype._restart = function () {
    var self = this;
    this._close();
    if (!this.running || this.restartTimer) return;
    this.restartTimer = this.timers.setTimeout(function () { self.restartTimer = null; self._launch(); }, this.backoff);
    this.backoff = Math.min(this.backoff * 2, 300000);
};

// --- lifecycle -----------------------------------------------------------------------------------------------
BacklightSync.prototype.start = function () {
    var self = this;
    if (this.running) return;
    this.running = true; this.backoff = this.firstBackoff; this.last = undefined; this.lastMode = undefined;
    this.refresh(true);
    this.poller = this.timers.setInterval(function () { self.refresh(false); }, this.pollMs);
    this._launch();
};
BacklightSync.prototype.stop = function () {
    this.running = false;
    if (this.poller) this.timers.clearInterval(this.poller);
    if (this.restartTimer) this.timers.clearTimeout(this.restartTimer);
    if (this.debounce) this.timers.clearTimeout(this.debounce);
    this.poller = this.restartTimer = this.debounce = null;
    this._close();
    // The helper exits on its next write to the closed socket; ending it now keeps no stray monitor around.
    this.execute('old=$(cat ' + PID_FILE + ' 2>/dev/null); if [ -n "$old" ] && tr "\\0" " " < /proc/$old/cmdline 2>/dev/null | grep -q "gdbus monitor"; then kill $old; fi; rm -f ' + PID_FILE, 5000).catch(function () {});
};
BacklightSync.prototype.status = function () {
    return {running: this.running, helperConnected: !!this.socket, hints: this.hints, value: this.last === undefined ? null : this.last, pictureMode: this.lastMode === undefined ? null : this.lastMode, writing: this.busy};
};

// {enabled, modes: {<mode name>: {backlight 0-50, peak 0-2 (optional)}}}; mode names as published ("Eco", "Movie",
// "Filmmaker", ...; HDR versions share the entry). Throws on anything else.
var MODE_NAMES = (function () { var t = require('./tv-settings.js').PICTURE_MODES, n = {}; Object.keys(t).forEach(function (k) { n[t[k].replace(/ HDR$/, '')] = true; }); return n; })();
function validatePresets(p) {
    if (!p || typeof p !== 'object') throw Error('presets must be an object');
    var out = {enabled: p.enabled === true, modes: {}}, modes = p.modes || {};
    if (typeof modes !== 'object' || Array.isArray(modes)) throw Error('modes must be an object');
    Object.keys(modes).forEach(function (name) {
        var v = modes[name];
        if (!MODE_NAMES[name]) throw Error('unknown picture mode ' + name);
        if (!v || !Number.isInteger(v.backlight) || v.backlight < 0 || v.backlight > 50) throw Error(name + ': backlight must be 0-50');
        if (v.peak !== undefined && (!Number.isInteger(v.peak) || v.peak < 0 || v.peak > 2)) throw Error(name + ': peak must be 0-2');
        out.modes[name] = v.peak === undefined ? {backlight: v.backlight} : {backlight: v.backlight, peak: v.peak};
    });
    return out;
}
module.exports = {BacklightSync: BacklightSync, HINT: HINT, MODE_IN_SIGNAL: MODE_IN_SIGNAL, validatePresets: validatePresets};
