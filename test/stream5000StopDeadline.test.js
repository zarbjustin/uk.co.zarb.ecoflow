'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { epoch, Study } = require('../scripts/stream-5000-fake-peer.cjs');

function running(t) {
  const s = new Study();
  t.after(() => s.journal.close());
  s.select();
  assert.equal(s.step(500).state, 'observed');
  return s;
}

test('one absolute stop window covers observation, dispatch and acknowledgement', t => {
  for (const delay of [1999, 2000, 2001, 3997, 3998]) {
    const s = running(t);
    assert.equal(s.pilot.stop(epoch + 1000).state, 'stop-due');
    const release = s.step(2999);
    assert.equal(release.state, 'releasing');
    const inTime = delay < 2000;
    const send = s.send(release, 1000 + delay);
    assert.equal(!!send, inTime);
    if (send) send(1000 + delay); // fake reply at +1 ms reaches the exclusive deadline
    assert.equal(s.pilot.status.state, 'review');
    assert.equal(s.journal.size, 1);
    assert.equal(s.peer.events.filter(x => x === 'stop').length, Number(inTime));
  }
  const s = running(t);
  s.pilot.stop(epoch + 1000);
  const release = s.step(1500);
  s.pilot.stop(epoch + 2500);
  assert.equal(s.deliver(release, 2998).state,'verifying-release');
  assert.equal(s.step(3100).state,'released');
});

test('stop alarms expire even with no dispatch or acknowledgement, and handback has a separate deadline', t => {
  for (const sent of [true,false]) {
    const s = running(t);
    s.pilot.stop(epoch + 1000);
    const release = s.step(2900);
    if (sent) s.send(release, 2901);
    assert.equal(s.pilot.tick(epoch+3000).action, 'operator-stop-required');
    assert.equal(s.send(release, 3001), undefined);
  }
  const s = running(t);
  s.deliver(s.step(1000, {}, {}, true), 1000);
  assert.equal(s.pilot.tick(epoch+11001).state, 'review');
  assert.equal(s.step(11002).state, 'review');
});

for (const kind of ['heartbeat','reduction']) {
  function pending(t) {
    const s = running(t);
    const at = kind === 'heartbeat' ? 20100 : 1000;
    if (kind === 'heartbeat') for (const ms of [5000,10000,15000]) s.step(ms);
    const op = s.step(at, {}, {}, false, kind === 'reduction' ? 50 : undefined);
    assert.ok(op.frame);
    return {s,at,op};
  }
  test('stop revokes a queued '+kind+' and releases only the original observed target', t => {
    for (const tickFirst of [true,false]) {
      const {s,at,op} = pending(t);
      if (tickFirst) assert.equal(s.pilot.stop(epoch+at+1).state,'stop-due');
      const release = s.step(at+2, {}, {}, !tickFirst);
      assert.equal(release.state,'releasing');
      assert.equal(s.send(op,at+2), undefined);
      assert.equal(s.peer.power,100);
      assert.equal(s.deliver(release,at+3).state,'verifying-release');
      assert.equal(s.step(at+100).state,'released');
      assert.equal(s.peer.events.filter(x=>x==='stop').length,1);
    }
    const {s,at}=pending(t);
    s.pilot.stop(epoch+at+1);
    assert.equal(s.step(at+2,{target:50,targetAfter:50}).state,'review');
    assert.equal(s.journal.size,1);
  });
  test('stop never assumes cancellation of an in-flight '+kind, t => {
    const {s,at,op}=pending(t);
    const arrival=s.send(op,at);
    assert.equal(s.pilot.stop(epoch+at+1).state,'review');
    assert.equal(arrival(at+2).state,'review');
    assert.equal(s.step(at+3).frame,undefined);
    assert.equal(s.journal.size,1);
  });
}

test('a stop arriving inside dispatch invalidates the original immutable intent',t=>{
  let interrupt=false;
  const s=new Study({},undefined,epoch,now=>{
    if (interrupt) {
      interrupt=false;
      assert.equal(s.pilot.stop(now).state,'stop-due');
    }
    return now;
  });
  t.after(()=>s.journal.close());
  s.select();s.step(500);
  const reduction=s.step(900,{}, {},false,50);
  interrupt=true;
  assert.equal(s.send(reduction,910),undefined);
  assert.equal(s.peer.power,100);
  assert.equal(s.step(920).state,'releasing');
});

test('a queued, unsent change can be cancelled on timeout or fresh conflict', t=>{
  for(const cause of ['timeout','task','manual']) {
    const s=running(t);
    const op=s.step(1000, {}, {}, false, 50);
    const at=cause==='task'?1001:3000;
    if(cause!=='task')assert.equal(s.pilot.tick(epoch+at,cause==='manual').state,'stop-due');
    const release=s.step(at+1,{tasksClear:cause!=='task'});
    assert.equal(release.state,'releasing');
    assert.equal(s.send(op,at+2),undefined);
    assert.equal(s.deliver(release,at+3).state,'verifying-release');
    assert.equal(s.step(at+100).state,'released');
  }
});

test('nested take cannot dispatch the same ticket twice',t=>{
  let interrupt=false,request;
  const s=new Study({},undefined,epoch,now=>{
    if (interrupt) {
      interrupt=false;
      assert.equal(s.pilot.take(request,now),undefined);
    }
    return now;
  });
  t.after(()=>s.journal.close());
  request=s.begin();interrupt=true;
  assert.ok(s.send(request,1));
  assert.equal(s.send(request,1),undefined);
});

test('the fixed end never grants a second reply budget', t=>{
  for(const first of [59900,60000]){
    const s=running(t);
    for (let ms=5000;ms<=55000;ms+=5000){
      const op=s.step(ms);
      if(op.frame)s.deliver(op,ms);
    }
    const release=s.step(first);
    if(first===60000)assert.equal(release.frame,undefined);
    else assert.equal(s.send(release,first)(60000).state,'review');
    assert.equal(s.pilot.status.action,'operator-stop-required');
    assert.equal(s.journal.size,1);
  }
});

test('dispatch first in the stop-only interval cancels the queued reduction', t=>{
  const s=running(t);
  for(let ms=5000;ms<=55000;ms+=5000) {
    const op=s.step(ms);
    if(op.frame)s.deliver(op,ms);
  }
  const op=s.step(57999,{},{},false,50);
  assert.ok(op.frame);
  assert.equal(s.send(op,58000),undefined);
  assert.equal(s.pilot.status.state,'stop-due');
  assert.equal(s.deliver(s.step(58010),58010).state,'verifying-release');
  assert.equal(s.step(58100).state,'released');
});
