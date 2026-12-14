'use strict';
// Read-only Q80A audio/source state, independent of the foreground widget.
var path = require('path');
function decode(text) {
    var d = JSON.parse(String(text).trim());
    var type = Number.isInteger(d.sourceType) ? d.sourceType : null;
    var source = type === 0 ? 'TV' : type >= 13 && type <= 16 ? 'HDMI' + (type - 12) : null;
    return {volume: Number.isInteger(d.volume) && d.volume >= 0 && d.volume <= 100 ? d.volume : null,
        muted: typeof d.muted === 'boolean' ? d.muted : null, source: source, sourceType: type};
}
function Store(execute) { this.execute = execute; this.pending = null; }
Store.prototype.read = function () {
    if (this.pending) return this.pending;
    var self = this;
    var file = path.join(__dirname, '..', 'native', 'TvState.dll');
    var command = '/usr/bin/dotnet ' + "'" + file.replace(/'/g, "'\\''") + "'";
    this.pending = this.execute(command, 8000).then(function (r) {
        if (r.exit_code || r.timed_out) throw Error('TV audio/source state unavailable');
        return decode(r.stdout);
    }).finally(function () { self.pending = null; });
    return this.pending;
};
// Sets the master volume (sound_manager_set_tv_master_volume, like Samsung's own Audio.SoundManagerSetMasterVolume)
// and returns the state read right after it. Rejects values outside 0-100 and a non-zero return code.
Store.prototype.set = function (volume) {
    if (!Number.isInteger(volume) || volume < 0 || volume > 100) return Promise.reject(Error('volume must be 0-100'));
    var file = path.join(__dirname, '..', 'native', 'TvState.dll');
    var command = '/usr/bin/dotnet ' + "'" + file.replace(/'/g, "'\\''") + "' set " + volume;
    return this.execute(command, 8000).then(function (r) {
        if (r.exit_code || r.timed_out) throw Error('TV volume could not be set');
        var raw = JSON.parse(String(r.stdout).trim());
        if (raw.set !== 0) throw Error('TV refused the volume (code ' + raw.set + ')');
        return decode(r.stdout);
    });
};
module.exports = {Store: Store, decode: decode};
