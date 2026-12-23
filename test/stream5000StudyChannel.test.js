'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Study, epoch } = require('../scripts/stream-5000-fake-peer.cjs');
const { StudyChannel } = require('../scripts/stream-5000-study-channel.cjs');
function fixture(t, options) {
  const s = new Study(options);
  t.after(() => s.journal.close());
  const c = new StudyChannel(s);
  return { s, c, ...c.transmit(s.begin(), 0) };
}

test('only the complete exact echo is accepted at all split positions', t => {
  for (let i=1; i<12; i++) {
    const { c, s, echo, ticket } = fixture(t);
    assert.equal(c.receive(ticket, echo.subarray(0,i), 1).evidence.acknowledged, false);
    assert.equal(c.receive(ticket, echo.subarray(i), 2).state, 'staged');
    assert.equal(c.receive(ticket, echo, 3).state, 'review');
    assert.deepEqual(s.peer.events, ['target']);
  }
});
test('combined, malformed or stalled echo is quarantined without replay', t => {
  for (const index of ['combined','stalled','late',...Array.from({length:12},(_,i)=>i)]) {
    const { c, s, echo, ticket } = fixture(t);
    const bytes = Buffer.from(echo);
    if (typeof index === 'number') bytes[index] ^= 1;
    if (index === 'stalled') {
      c.receive(ticket, bytes.subarray(0,7), 100);
      c.tick(2000);
    } else c.receive(ticket, index === 'combined' ? Buffer.concat([bytes,bytes]) : bytes, index==='late' ? 2000 : 1);
    assert.equal(c.receive(ticket, echo, 2001).state, 'review');
    assert.equal(s.pilot.status.evidence.acknowledged, false);
    assert.equal(s.journal.size, 1);
    assert.deepEqual(s.peer.events, ['target']);
  }
});
test('matching bytes from another session and a late duplicate cannot confirm new work', t => {
  const old = fixture(t);
  old.c.close();
  const {c,echo,ticket} = fixture(t);
  assert.deepEqual(echo,old.echo);
  assert.equal(c.receive(old.ticket, old.echo, 1).state,'review');
  assert.equal(c.receive(ticket,echo,2).state,'review');
  const other = fixture(t);
  other.c.receive(other.ticket, other.echo, 1);
  const beat = other.c.transmit(other.s.step(100), 100);
  assert.equal(other.c.receive(other.ticket, other.echo, 101).state,'review');
  assert.equal(other.c.receive(beat.ticket, beat.echo, 102).state,'review');
});
test('stop preempts competing reads and fences a stale widget response', t => {
  const {s,c,echo,ticket} = fixture(t);
  c.receive(ticket,echo,1);
  for (const time of [100,200]) {
    const msg = c.transmit(s.step(time), time);
    c.receive(msg.ticket, msg.echo, time+1);
  }
  s.step(500);
  s.peer.enqueue('widget');
  const pending = s.peer.beginRead();
  for (const task of ['repair','widget','flow']) s.peer.enqueue(task);
  const msg = c.transmit(s.step(600,{}, {},true),600);
  assert.equal(pending(), undefined);
  for (const [i,byte] of msg.echo.entries()) c.receive(msg.ticket, Buffer.from([byte]), 601+i);
  assert.equal(s.step(650).state,'released');
  assert.deepEqual(s.peer.events,['target','beat','select','stop']);
});
test('lost Homey remains unresolved whether timeout retains a target, clears it or continues power', t => {
  for (const timeoutClears of [false,true]) for (const retain of [false,true]) {
    const {s,c,echo,ticket} = fixture(t, {timeoutClears,retain});
    c.receive(ticket,echo,1);
    for (const ms of [100,200]) {
      const msg = c.transmit(s.step(ms), ms);
      c.receive(msg.ticket, msg.echo, ms+1);
    }
    assert.equal(s.step(500).state,'observed');
    assert.equal(c.close().action,'operator-stop-required');
    s.peer.elapse(epoch+60100);
    assert.equal(s.peer.power,timeoutClears ? 0 : 100);
    assert.equal(s.peer.target,timeoutClears && !retain ? 0 : 100);
    assert.equal(s.journal.size,1);
    assert.equal(c.tick(60100).state,'review');
  }
});
test('late fragments, repeated prefixes and duplicate sends cannot revive a closed or pending operation', t => {
  for (const mode of ['reversed','repeat','overrun','closed']) {
    const {c,s,echo,ticket} = fixture(t);
    assert.equal(c.transmit({frame:echo,ticket},0), undefined);
    if (mode === 'closed') c.close();
    else {
      c.receive(ticket,mode==='reversed' ? echo.subarray(6) : echo.subarray(0,6),1);
      c.receive(ticket,mode==='overrun' ? echo.subarray(5) : echo.subarray(0,6),2);
    }
    assert.equal(s.pilot.status.state,'review');
    assert.equal(c.receive(ticket,echo,3).evidence.acknowledged,false);
    assert.equal(c.transmit({frame:echo,ticket},4), undefined);
    assert.deepEqual(s.peer.events,['target']);
    assert.equal(s.journal.size,1);
  }
});
