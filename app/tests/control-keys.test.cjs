'use strict';
// Keys the HA dashboard remote sends through /control: injected with input_keyevent, nothing else accepted.
const assert=require('assert').strict;
const control=require('../service/control.js');
for(const k of ['XF86RaiseChannel','XF86LowerChannel','XF86Red','XF86Green','XF86Yellow','XF86Blue','XF86PlayBack','Up','Return','XF86Back','XF86Home','XF86Exit','XF86AudioMute','XF86ChannelList','XF86ChannelGuide'])
  assert.equal(control.injectCommand(k),'/usr/bin/input_keyevent '+k,k);
for(const bad of ['KEY_HOME','XF86PowerOff;reboot','$(id)','XF86More','']) assert.equal(control.injectCommand(bad),null,'rejects '+bad);
console.log('PASS control keys: dashboard keys injectable, unknown or unsafe names rejected');
