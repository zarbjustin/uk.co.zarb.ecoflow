'use strict';

// Offline only. The input is a single authorised inventory. No device/API calls,
// evaluation of script code, labels, IDs, settings or arguments in the result.
const appId = 'uk.co.zarb.ecoflow';
const appOwner = 'homey:app:' + appId;
const isMap = value => !!value && typeof value === 'object' && !Array.isArray(value);
const modeCards = ['set_operating_mode','set_stream_operating_mode'];
function reviewSavedModes({devices,standard,advanced}) {
  if (![devices,standard,advanced].every(isMap)) throw Error('Incomplete inventory');
  const owned = new Set();
  for (const [id,device] of Object.entries(devices)) {
    if (!isMap(device) || !id || device.id !== id || typeof device.driverId !== 'string') {
      throw Error('Incomplete device identity');
    }
    if (device.driverId.startsWith(appOwner + ':')) owned.add(id);
  }
  const owners = new Set([appOwner,...Array.from(owned,id=>'homey:device:'+id)]);
  function summarise(map,advancedMode) {
    const result={ flows:0, actions:0, scheduled:0, timeOfUse:0, supported:0,
      unresolved:0, scriptsToInspect:0, scriptReferences:0 };
    for (const flow of Object.values(map)) {
      if (!isMap(flow) || !(advancedMode ? isMap(flow.cards) : Array.isArray(flow.actions))) {
        throw Error('Incomplete Flow definition');
      }
      result.flows++;
      const cards = advancedMode
        ? Object.values(flow.cards).filter(c=>c?.type==='action')
        : flow.actions;
      for (const c of cards) {
        result.actions++;
        if (!isMap(c) || typeof c.id !== 'string' || !c.id) {result.unresolved++; continue;}
        const owner = c.id.includes(':') ? c.id.slice(0,c.id.lastIndexOf(':')) : (c.uri ?? c.ownerUri);
        const id = c.id.split(':').pop();
        const code = c.args?.code;
        if (typeof code==='string' && (code.includes(appId) || [...owned].some(key=>code.includes(key)))) {
          result.scriptsToInspect++;
        } else if (owner==='homey:app:com.athom.homeyscript' && typeof code!=='string') {
          result.scriptReferences++;
        }
        if (!modeCards.includes(id)) continue;
        if (!owners.has(owner)) {
          if (typeof owner !== 'string' || !owner || (owner.startsWith('homey:device:')
            && !Object.hasOwn(devices,owner.slice('homey:device:'.length)))) result.unresolved++;
          continue;
        }
        const mode=c.args?.mode;
        if (mode==='scheduled') result.scheduled++;
        else if (mode==='tou') result.timeOfUse++;
        else if (mode==='self_powered'||mode==='ai') result.supported++;
        else result.unresolved++;
      }
    }
    return result;
  }
  return {standard:summarise(standard,false),advanced:summarise(advanced,true)};
}
module.exports = { reviewSavedModes };
