'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { StudyChannel } = require('../scripts/stream-5000-study-channel.cjs');
const { Study, FakePeer } = require('../scripts/stream-5000-fake-peer.cjs');

test('simulated request survives every split and never replays', async (t) => {
  for (let i = 1; i <= 11; i++) {
    await t.test(`split at ${i}`, (t) => {
      const s = new Study();
      t.after(() => s.journal.close());
      const c = new StudyChannel(s);
      const op = s.begin();
      c.stage(op, 0);
      c.append(op.ticket, op.frame.subarray(0, i), 1);
      c.append(op.ticket, op.frame.subarray(i), 2);
      const msg = c.commit(op.ticket, 3);
      assert.deepEqual(msg.echo, op.frame);
      assert.equal(c.receive(msg.ticket, msg.echo, 5).state, 'staged');
      assert.deepEqual(s.peer.events, ['target']);
      assert.equal(c.transmit(op, 6), undefined);
    });
  }
});

test('another valid target cannot replace a queued request', (t) => {
  const s = new Study();
  t.after(() => s.journal.close());
  const c = new StudyChannel(s);
  const op = s.begin();
  c.stage(op, 0);
  op.frame.writeInt16BE(200, 10);
  c.append(op.ticket, op.frame.subarray(0, 5), 1);
  c.append(op.ticket, op.frame.subarray(5), 2);
  assert.equal(c.commit(op.ticket, 3), undefined);
  assert.deepEqual(s.peer.events, []);
  assert.equal(s.pilot.status.state, 'review');
  assert.equal(s.journal.size, 1);
});

test('a partial 11-byte request never reaches the peer', (t) => {
  const s = new Study();
  t.after(() => s.journal.close());
  const c = new StudyChannel(s);
  const op = s.begin();
  c.stage(op, 0);
  c.append(op.ticket, op.frame.subarray(0, 11), 1);
  assert.equal(c.commit(op.ticket, 3), undefined);
  assert.deepEqual(s.peer.events, []);
  assert.equal(s.pilot.status.state, 'review');
  assert.equal(s.journal.size, 1);
});

test('replacement peer before commit', (t) => {
  const s = new Study();
  t.after(() => s.journal.close());
  const c = new StudyChannel(s);
  const op = s.begin();
  c.stage(op, 0);
  c.append(op.ticket, op.frame.subarray(0, 5), 1);
  c.append(op.ticket, op.frame.subarray(5), 2);
  const original = s.peer;
  s.peer = new FakePeer();
  assert.equal(c.commit(op.ticket, 3), undefined);
  assert.deepEqual(original.events, []);
  assert.deepEqual(s.peer.events, []);
  assert.equal(s.pilot.status.state, 'review');
  assert.equal(s.journal.size, 1);
});

const { RequestDecoder } = require('../scripts/stream-5000-request-decoder.cjs');
const { writeFrame } = require('../scripts/stream-5000-control-pilot.cjs');

test('FC06 allowlist is independent of the planner and the decoder is single-use', () => {
  for (const [key,value] of [['heartbeat',1],['point',0],['point',1],['target',500],['target',-500]]) {
    const expected = writeFrame(65535,key,value);
    const decoder = new RequestDecoder(expected);
    const bytes = Buffer.from(expected);
    expected.fill(0);
    decoder.push(bytes);
    bytes.fill(0);
    assert.deepEqual(decoder.end(),writeFrame(65535,key,value));
    assert.throws(()=>decoder.end(),/request-rejected/);
    assert.throws(()=>decoder.push(bytes),/request-rejected/);
  }
  for (const [offset,value] of [[0,0],[2,1],[4,5],[6,0x206],[6,0x103],[8,45648],[10,501],[10,-501],[10,0]]) {
    const bytes = writeFrame(1,'target',100);
    bytes.writeUInt16BE(value & 65535,offset);
    const decoder = new RequestDecoder(bytes);
    decoder.push(bytes);
    assert.throws(()=>decoder.end(),/request-rejected/);
    assert.throws(()=>decoder.push(bytes),/request-rejected/);
  }
  for (const chunk of ['',null,Buffer.alloc(0),Buffer.alloc(24)]) {
    const decoder = new RequestDecoder(writeFrame(1,'target',100));
    assert.throws(()=>decoder.push(chunk),/request-rejected/);
    assert.throws(()=>decoder.end(),/request-rejected/);
  }
});

function active(t) {
  const s = new Study();
  t.after(()=>s.journal.close());
  const c = new StudyChannel(s);
  for (const ms of [0,100,200]) {
    const msg = c.transmit(ms === 0 ? s.begin() : s.step(ms),ms);
    c.receive(msg.ticket,msg.echo,ms+1);
  }
  assert.equal(s.step(500).state,'observed');
  return { s, c };
}

test('stop revokes partial reductions and ignores stale callbacks without extending its deadline', t => {
  const {s,c} = active(t);
  const old = s.step(700,{}, {},false,50);
  assert.ok(c.stage(old,700));
  assert.ok(c.append(old.ticket,old.frame.subarray(0,11),701));
  assert.equal(c.emergencyStop(702).state,'stop-due');
  const stop = s.step(703);
  assert.ok(c.stage(stop,703));
  assert.equal(c.append(old.ticket,old.frame.subarray(11),710),false);
  assert.equal(c.commit(old.ticket,720),undefined);
  assert.equal(c.emergencyStop(750).state,'releasing');
  assert.ok(c.append(stop.ticket,stop.frame,800));
  const msg = c.commit(stop.ticket,900);
  assert.deepEqual(s.peer.events,['target','beat','select','stop']);
  assert.equal(c.receive(msg.ticket,msg.echo,2702).state,'review');
  assert.equal(s.journal.size,1);
});

test('stop cannot silently cancel a sent reduction with a missing reply or pass ownership on restart', t => {
  const {s,c}=active(t);
  const msg = c.transmit(s.step(800,{}, {}, false,50),800);
  assert.equal(s.peer.power,50);
  assert.equal(c.emergencyStop(900).action,'operator-stop-required');
  assert.equal(c.receive(msg.ticket,msg.echo,901).state,'review');
  assert.equal(new Study({},s.journal).begin().frame,undefined);
  assert.equal(s.journal.size,1);
  assert.deepEqual(s.peer.events,['target','beat','select','target']);
});

test('recheck ownership at final handoff, retain uncertainty if the response path throws or reconnects', t => {
  for (const mode of ['relink','read-error','write-error','reconnect','clock','timeout','false-time']) {
    const {s,c}=active(t);
    const op=s.step(900,{}, {}, true);
    c.stage(op,900);
    c.append(op.ticket,op.frame,910);
    const before=s.peer.observe.bind(s.peer);
    if(mode==='relink') s.peer.observe=at=>before(at,{members:['replacement']});
    if(mode==='read-error') s.peer.observe=()=>{throw Error('read');};
    const dispatch=s.peer.dispatch.bind(s.peer);
    if (mode==='write-error' || mode==='reconnect') s.peer.dispatch=(...args)=>{
      const ack=dispatch(...args);
      if (mode==='write-error') throw Error('late');
      s.peer.disconnect(); s.peer.connected=true;
      return ack;
    };
    const at=({clock:909,timeout:2900,'false-time':'1000'})[mode] ?? 1000;
    assert.equal(c.commit(op.ticket,at),undefined,mode);
    assert.equal(s.pilot.status.state,'review',mode);
    assert.equal(s.pilot.status.action,'operator-stop-required');
    assert.equal(s.peer.events.filter(e=>e==='stop').length,['write-error','reconnect'].includes(mode)?1:0,mode);
    assert.equal(s.journal.size,1);
    assert.equal(c.commit(op.ticket,1100),undefined);
  }
});

const { StudyFlowEvents } = require('../scripts/stream-5000-study-flows.cjs');
const { fixed } = require('../scripts/stream-5000-fake-peer.cjs');

test('proposed control events use measured response and handback, never just an echo', t => {
  for (const mode of ['charge','discharge']) {
    for (const retained of [true,false]) {
      const s = new Study({ retain: retained });
      t.after(() => s.journal.close());
      const c = new StudyChannel(s);
      const flow = new StudyFlowEvents(s);
      const watts = mode === 'charge' ? 100 : -100;
      const send = (op, at) => {
        const reply = c.transmit(op, at);
        c.receive(reply.ticket, reply.echo, at + 1);
      };
      assert.equal(flow.sample(), undefined);
      const start = s.begin({ ...fixed, mode, stopAt: mode === 'charge' ? 80 : 20 });
      assert.deepEqual(flow.sample(), { event: 'target-requested', watts });
      send(start, 0);
      assert.equal(flow.sample(), undefined);
      send(s.step(100), 100);
      send(s.step(200), 200);
      assert.equal(flow.sample(), undefined);
      s.step(500);
      const event = flow.sample();
      assert.deepEqual(event, { event: 'response-observed', watts });
      event.watts = 0;
      assert.equal(flow.sample(), undefined);
      send(s.step(600, {}, {}, false, 50), 600);
      assert.equal(flow.sample(), undefined);
      s.step(800);
      assert.deepEqual(flow.sample(), { event: 'response-observed', watts: watts / 2 });
      c.emergencyStop(900);
      assert.deepEqual(flow.sample(), { event: 'stop-pending' });
      send(s.step(950), 950);
      assert.equal(flow.sample(), undefined);
      s.step(1100);
      assert.deepEqual(flow.sample(), { event: retained ? 'intervention-required' : 'handback-confirmed' });
      assert.equal(flow.sample(), undefined);
      assert.equal(s.journal.size, retained ? 1 : 0);
    }
  }
});

test('refused, possibly delivered and safely restored sessions are distinguishable', t => {
  assert.throws(() => new StudyFlowEvents({}), /synthetic-only/);
  for (const blocked of [true,false]) {
    const s = new Study();
    t.after(() => s.journal.close());
    const f = new StudyFlowEvents(s);
    const c = new StudyChannel(s);
    const op = s.begin(fixed, { tasksClear: !blocked });
    if (!blocked) {
      c.transmit(op, 0);
      c.emergencyStop(100);
    }
    assert.deepEqual(f.sample(), { event: blocked ? 'request-blocked' : 'intervention-required' });
    assert.equal(f.sample(), undefined);
    assert.equal(s.journal.size, blocked ? 0 : 1);
  }
});
