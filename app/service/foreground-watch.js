'use strict';
// Foreground app for MQTT, driven by the window manager instead of a 5-second poll.
//
// Measured on the S90C (Tizen 9, 2026-12-13): every app switch makes enlightenment broadcast
// org.tizen.resourced.process.ProcStatus (status, pid) on the system bus about 0.1 s after the change; status 3 =
// that app's window came to the front (4/6/7 = the previous one went back). `gdbus monitor --dest org.enlightenment.wm`
// receives exactly these lines. A line is only a hint: the caller then reads the app list (aul_test, ~30 ms) and keeps
// a slow poll as fallback. Same helper pattern as backlight-sync.js: a root helper runs the monitor and streams its
// lines to a loopback socket of this service; nothing in a line is trusted beyond "something changed".

var net = require('net');

var LINE = /\.ProcStatus \((\d+),\s*(\d+)\)/;
var FRONT = 3;
var PID_FILE = '/tmp/vetro-wm-monitor.pid';

function ForegroundWatch(o) {
    this.execute = o.execute;             // agent command runner
    this.onHint = o.onHint;               // onHint(pid): an app window came to the front
    this.event = o.event || function () {};
    this.firstBackoff = o.backoffMs || 5000;
    this.timers = o.timers || {setTimeout: setTimeout, clearTimeout: clearTimeout};
    this.running = false; this.server = null; this.socket = null; this.restartTimer = null;
    this.backoff = this.firstBackoff; this.hints = 0;
}

ForegroundWatch.prototype.line = function (text) {
    var m = LINE.exec(text);
    if (!m || +m[1] !== FRONT) return false;
    this.hints++;
    try { this.onHint(+m[2]); } catch (e) { /* caller errors must not end the helper */ }
    return true;
};

ForegroundWatch.prototype.helperCommand = function (port) {
    // Ends an older helper (by PID file, only if it is still this gdbus monitor), then connects to the loopback port
    // and replaces itself with the monitor, so the PID file names the gdbus process.
    var inner = 'exec 3<>/dev/tcp/127.0.0.1/' + port + ' || exit 1; echo $$ > ' + PID_FILE + '; ' +
        'exec gdbus monitor --system --dest org.enlightenment.wm --object-path /Org/Tizen/ResourceD/Process >&3 2>/dev/null';
    return 'old=$(cat ' + PID_FILE + ' 2>/dev/null); ' +
        'if [ -n "$old" ] && tr "\\0" " " < /proc/$old/cmdline 2>/dev/null | grep -q "gdbus monitor"; then kill $old; fi; ' +
        "nohup bash -c '" + inner + "' </dev/null >/dev/null 2>&1 &";
};

ForegroundWatch.prototype._launch = function () {
    var self = this;
    if (!this.running) return;
    var server = net.createServer(function (socket) {
        if (self.socket || server !== self.server) { socket.destroy(); return; }
        self.socket = socket; self.backoff = self.firstBackoff; var buffer = '';
        self.event('connected', 'App events: helper connected');
        socket.on('data', function (chunk) {
            buffer += chunk.toString('utf8');
            if (buffer.length > 65536) buffer = buffer.slice(-4096);
            var i; while ((i = buffer.indexOf('\n')) >= 0) { var l = buffer.slice(0, i); buffer = buffer.slice(i + 1); self.line(l); }
        });
        socket.on('error', function () {});
        socket.on('close', function () {
            if (self.socket !== socket) return;
            self.socket = null; self.event('error', 'App events: helper ended; restarting');
            self._restart();
        });
    });
    this.server = server;
    server.on('error', function () { self._restart(); });
    server.listen(0, '127.0.0.1', function () {
        if (server !== self.server) return;
        self.execute(self.helperCommand(server.address().port), 5000).then(function (r) { if (r.exit_code || r.timed_out) throw Error('launch failed'); })
            .catch(function () { self.event('error', 'App events: helper launch failed'); self._restart(); });
        self.timers.setTimeout(function () { if (self.server === server && !self.socket) self._restart(); }, 10000);
    });
};
ForegroundWatch.prototype._close = function () {
    if (this.socket) { var s = this.socket; this.socket = null; s.destroy(); }
    if (this.server) { var srv = this.server; this.server = null; try { srv.close(); } catch (e) {} }
};
ForegroundWatch.prototype._restart = function () {
    var self = this;
    this._close();
    if (!this.running || this.restartTimer) return;
    this.restartTimer = this.timers.setTimeout(function () { self.restartTimer = null; self._launch(); }, this.backoff);
    this.backoff = Math.min(this.backoff * 2, 300000);
};

ForegroundWatch.prototype.start = function () {
    if (this.running) return;
    this.running = true; this.backoff = this.firstBackoff;
    this._launch();
};
ForegroundWatch.prototype.stop = function () {
    this.running = false;
    if (this.restartTimer) this.timers.clearTimeout(this.restartTimer);
    this.restartTimer = null;
    this._close();
    this.execute('old=$(cat ' + PID_FILE + ' 2>/dev/null); if [ -n "$old" ] && tr "\\0" " " < /proc/$old/cmdline 2>/dev/null | grep -q "gdbus monitor"; then kill $old; fi; rm -f ' + PID_FILE, 5000).catch(function () {});
};
ForegroundWatch.prototype.status = function () {
    return {running: this.running, helperConnected: !!this.socket, hints: this.hints};
};

module.exports = {ForegroundWatch: ForegroundWatch, LINE: LINE};
