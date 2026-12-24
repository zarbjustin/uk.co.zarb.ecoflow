'use strict';
// Offline only. A list of online devices, watts or a matching pack count
// cannot replace explicit membership and evidence of participation.
const id = s => typeof s === 'string' && /^[a-zA-Z0-9_-]{1,48}$/.test(s);
const positive = n => Number.isSafeInteger(n) && n > 0;
const families = new Map([['ES21',2],['ES22',2],['UltraX',1],['ACPro',1]]);
function inspect(o) {
  if (!o || !id(o.system) || !id(o.main) || !positive(o.at) || !positive(o.revision)
    || o.complete !== true || !Array.isArray(o.members) || !o.members.length || o.members.length>32) return 'incomplete';
  const seen = new Set(), generations = new Set(), keys = [];
  let main = 0, participants = 0;
  for (let i=0; i<o.members.length; i++) {
    const m=o.members[i];
    if (!Object.hasOwn(o.members,i) || !id(m?.id) || !id(m.system) || !families.has(m.family)
      || !['member','main'].includes(m.role) || typeof m.participates!=='boolean') return 'incomplete';
    if (seen.has(m.id.toUpperCase()) || m.system!==o.system) return 'conflict';
    seen.add(m.id.toUpperCase());
    if (m.role==='main') {
      if (m.id!==o.main || families.get(m.family)!==2 || !m.participates) return 'conflict';
      main++;
    }
    if (m.participates) { participants++; generations.add(families.get(m.family)); }
    keys.push(JSON.stringify([m.id,m.role,m.family,m.participates]));
  }
  if (main!==1) return 'conflict';
  return { signature:JSON.stringify([o.system,o.revision,o.main,keys.sort()]), participants, generations:generations.size };
}

function scopeStudy(before,after) {
  const a=inspect(before), b=inspect(after);
  const hold=status=>({ status, generations:null, participants:null });
  if (a==='conflict' || b==='conflict') return hold('conflict');
  if (a==='incomplete' || b==='incomplete') return hold('incomplete');
  if (a.signature!==b.signature || after.at<=before.at || after.at-before.at>5000) return hold('conflict');
  return { status:'consistent', participants:b.participants, generations:b.generations };
}

// Judge the same synthetic system twice. Never release or take a claim on
// someone else's behalf. Even a successful screen is simulation-only.
function ownershipStudy(before,after) {
  const scope=scopeStudy(before,after);
  const result = reason => ({scope,reason,simulationOnly:true});
  if (scope.status!=='consistent') return result('scope');
  if (before.session!==after.session || !id(before.session)) return result('session');
  if (!id(before.mode) || before.mode!==after.mode || !positive(before.tasksRevision)
    || before.tasksRevision!==after.tasksRevision) return result('native-change');
  for (const item of [before,after]) {
    if (item.nativeTaskClear!==true || item.coordinatorIdle!==true) return result('schedule');
    if (item.exclusive!==true || item.externalOwner!==false || item.pending!==false
      || item.point!==0 || item.target!==0) return result('ownership');
    if (item.localFresh!==true || item.independentStop!==true) return result('unverified');
  }
  return result('rehearsal');
}
module.exports={scopeStudy,ownershipStudy};
