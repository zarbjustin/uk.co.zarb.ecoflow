'use strict';

const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {DatabaseSync}=require('node:sqlite');
const {StudyJournal,binding}=require('../scripts/stream-5000-study-journal.cjs');
const {Study,epoch,fixed}=require('../scripts/stream-5000-fake-peer.cjs');

function open(t){
  const folder=fs.mkdtempSync(path.join(os.tmpdir(),'stream-study-check-'));
  const file=path.join(folder,'main.sqlite');
  const db=new StudyJournal(file,true);
  const peer=new StudyJournal(file);
  t.after(()=>{db.close();peer.close();fs.rmSync(folder,{recursive:true,force:true})});
  const s=new Study({},db);
  return {file,db,peer,s};
}
function inject(file,action){
  const sql=new DatabaseSync(file);
  try{ action(sql); }finally{ sql.close(); }
}
for(const kind of ['group','main','member','extra','substitute','wrong-owner','watts','version']){
  test('a damaged '+kind+' record blocks dispatch, competing claims and reopening', t=>{
    const {file,s,peer}=open(t);
    const op=s.begin();
    const locks=binding(s.peer.observe(epoch)).locks;
    inject(file, sql=>{
      if(kind==='extra')sql.exec("INSERT INTO claims SELECT 'extra',token FROM trials");
      else if(kind==='substitute')sql.prepare("UPDATE claims SET resource=? WHERE resource=?").run('a'.repeat(64),locks[1]);
      else if(kind==='wrong-owner'){
        sql.exec("PRAGMA foreign_keys=OFF; UPDATE claims SET token='other'");
      }else if(kind==='watts')sql.exec('UPDATE trials SET watts=300');
      else if(kind==='version')sql.exec('PRAGMA user_version=20');
      else sql.prepare('DELETE FROM claims WHERE resource=?').run(locks[['group','main','member'].indexOf(kind)]);
    });
    assert.equal(new Study({},peer).begin(fixed,{group:'other',main:'synthetic-member',members:[]}).frame,undefined);
    assert.equal(s.send(op,5),undefined);
    assert.equal(s.pilot.status.action,'operator-stop-required');
    assert.throws(()=>new StudyJournal(file),/invalid-study/);
  });
}

test('lost ownership during handback never releases a claim', t=>{
  const {file,s}=open(t);
  s.select();s.step(500);
  s.deliver(s.step(1000,{},{},true),1000);
  inject(file,sql=>sql.exec('DELETE FROM claims'));
  assert.equal(s.step(1050).state,'review');
  inject(file,sql=>assert.equal(sql.prepare('SELECT count(*) AS n FROM trials').get().n,1));
});

test('database replacement and restoration of an old snapshot fail closed', t=>{
  for (const sameInode of [true,false]) {
    const {file,s}=open(t);
    const original=fs.readFileSync(file);
    const request=s.begin();
    if (!sameInode) fs.renameSync(file,file+'.previous');
    fs.writeFileSync(file,original);
    assert.equal(s.send(request,1),undefined);
    assert.throws(()=>new StudyJournal(file),/invalid-study/);
  }
});

test('a locked journal cannot hand a ticket to the channel',t=>{
  const {file,s}=open(t);
  const req=s.begin();
  inject(file,sql=>{
    sql.exec('BEGIN IMMEDIATE');
    assert.equal(s.send(req,1),undefined);
    sql.exec('ROLLBACK');
  });
  assert.equal(s.send(req,2),undefined);
  assert.equal(s.journal.size,1);
});

test('differently cased group and unit aliases cannot split a claim',t=>{
  const {s,peer}=open(t);
  assert.ok(s.begin().frame);
  for (const edit of [
    {main:'SYNTHETIC-MAIN',group:'other',members:[]},
    {main:'SYNTHETIC-MEMBER',group:'other',members:[]},
    {main:'other',group:'STUDY-GROUP',members:[]},
    {main:'other',group:'new',members:['OTHER']},
  ])assert.equal(new Study({},peer).begin(fixed,edit).frame,undefined);
});

test('rebuilding a claims table without constraints cannot allow duplicate member ownership',t=>{
  const {file,s,peer}=open(t);
  const op=s.begin();
  inject(file,sql=>sql.exec('CREATE TABLE rebuilt AS SELECT resource,token FROM claims; DROP TABLE claims; ALTER TABLE rebuilt RENAME TO claims;'));
  assert.throws(()=>new StudyJournal(file),/invalid-study/);
  assert.equal(new Study({},peer).begin(fixed,{group:'other',main:'synthetic-member',members:[]}).frame,undefined);
  assert.equal(s.send(op,1),undefined);
  assert.equal(s.pilot.status.action,'operator-stop-required');
});
for (const path of ['tick','sample']) test('missing claims invalidate observed state at next '+path,t=>{
  const {file,s}=open(t);
  s.select();
  assert.equal(s.step(500).state,'observed');
  inject(file,sql=>sql.exec('DELETE FROM claims'));
  const next = path==='tick' ? s.pilot.tick(epoch+1000) : s.step(1000);
  assert.equal(next.action,'operator-stop-required');
  assert.equal(next.state,'review');
  assert.equal(s.step(1100).state,'review');
});

test('restart cannot replay an uncertain stop or free a relinked member after signal loss', t => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(),'stream-handback-'));
  t.after(() => fs.rmSync(folder,{recursive:true,force:true}));
  for (const mode of ['charge','discharge']) {
    for (const fault of ['lostBefore','lostReply','late','retained','native','relink','clear']) {
      const file = path.join(folder,mode+'-'+fault+'.sqlite');
      const initial = new StudyJournal(file,true);
      const s = new Study({retain:fault==='retained',nativeResumeWatts:fault==='native'?60:0},initial);
      try {
        s.select({...fixed,mode,stopAt:mode==='charge'?80:20});
        assert.equal(s.step(500).state,'observed');
        s.peer.enqueue('widget');
        const pending = s.peer.beginRead();
        const stop = s.step(900,{}, {}, true);
        assert.equal(stop.state,'releasing');
        if (fault === 'lostBefore') {
          s.peer.disconnect();
          assert.equal(s.send(stop,901),undefined);
        } else if (fault === 'relink') {
          const original = s.peer.observe.bind(s.peer);
          s.peer.observe = at => original(at,{members:[]});
          assert.equal(s.send(stop,901),undefined);
        } else {
          const delayed = s.send(stop,901);
          delayed(fault==='late'?2900:902, fault==='lostReply');
          assert.equal(pending(),undefined);
          if (!['late','lostReply'].includes(fault)) s.step(1100);
        }
        assert.equal(s.peer.events.filter(x=>x==='stop').length,['lostBefore','relink'].includes(fault)?0:1);
        assert.equal(s.pilot.status.state==='released',fault==='clear');
        assert.equal(s.send(stop,3100),undefined);
      } finally { initial.close(); }

      const restart = new StudyJournal(file);
      try {
        const unresolved = restart.unresolved;
        if (fault === 'clear') { assert.deepEqual(unresolved,[]); continue; }
        assert.equal(unresolved.length,1);
        assert.equal(unresolved[0].action,'operator-stop-required');
        for (const topology of [{},{group:'other',main:'synthetic-member',members:[]}]) {
          const next = new Study({},restart,epoch+90000);
          assert.equal(next.begin(fixed,topology).frame,undefined);
          assert.deepEqual(next.peer.events,[]);
        }
        assert.deepEqual(restart.unresolved,unresolved);
      } finally { restart.close(); }
    }
  }
});
