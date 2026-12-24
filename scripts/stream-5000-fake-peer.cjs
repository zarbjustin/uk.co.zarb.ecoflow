'use strict';

// Synthetic observations only. No transport, credentials, Homey or meter sink.
// The peer applies an operation independently of delivery of the acknowledgement.
const { Pilot, StudyJournal } = require('./stream-5000-control-pilot.cjs');
const epoch = Date.UTC(2026, 11, 23, 23, 5);
const fixed = Object.freeze({ mode: 'charge', watts: 100, minutes: 1, stopAt: 80 });
// A scripted meter is independent of simulated target, plant and grid. Once
// supplied, no observation ever falls back to the ideal legacy fixture.
class MeterTrace {
  constructor(rows) {
    if (!Array.isArray(rows)) throw Error('meter-trace');
    this.rows = rows.map(({at,watts,delay=0,noise=0}) => {
      if (!Number.isSafeInteger(at) || !Number.isSafeInteger(delay) || delay < 0
        || !Number.isFinite(watts) || !Number.isFinite(noise)) throw Error('meter-trace');
      return { at, due:at+delay, watts:watts+noise };
    }).sort((a,b)=>a.due-b.due);
  }
  read(at) {
    const sample = this.rows.findLast(row=>row.due<=at);
    return {measuredAt:sample?.at, independentWatts:sample?.watts};
  }
}

class FakePeer {
  #session = 0;
  constructor({ timeoutClears = true, disconnectClears = false, retain = false, resume = true, meterTrace, nativeResumeWatts=0 } = {}) {
    Object.assign(this, { timeoutClears, disconnectClears, retain, resume });
    this.meter = meterTrace === undefined ? null : new MeterTrace(meterTrace);
    this.nativeResumeWatts = nativeResumeWatts;
    this.stopped = false;
    this.point = this.target = this.power = 0;
    this.native = this.connected = true;
    this.events = [];
    this.queue = new Set();
    this.generation = 0;
    this.transactions = new Set();
    this.duplicates = 0;
  }

  observe(at, extra = {}, values = {}) {
    if (!this.connected) return null;
    return {
      model: 'ES21', version: '1.2.3.4', qualified: 'ES21/1.2.3.4',
      role: 'main', main: 'synthetic-main', group: 'study-group', members: ['synthetic-member'],
      link: 'fake-link', session: this.#session ? 'study-channel-' + this.#session : 'study-channel',
      owner: 'study-owner', accountRevision: 'revision',
      permission: 'simulated-control', attended: true, exclusive: true, nativeStop: true,
      directionVerified: true, releaseVerified: true, reserveIdle: true, tasksClear: true, coordinatorIdle: true,
      at, last: at, authorisedUntil: this.authorisedUntil, meterKind: 'battery', meterId: 'independent-test-meter',
      batteryAt: extra.last ?? at,
      ...(this.meter ? this.meter.read(at) : { measuredAt:extra.last ?? at, independentWatts:this.power }),
      targetAfter: this.target, target: this.target, nativeRestored: this.native, restoredAt: at,
      physicalStop: this.stopped,
      values: {
        connection: 'onGrid', faults: 0, point: this.point, pointAfter: this.point,
        availableCharge: 750, availableDischarge: 600, chargeLimit: 600, dischargeLimit: 550,
        inverterInput: 800, inverterOutput: 800, portInput: 600, portOutput: 600,
        meterInput: 600, meterOutput: 600, soc: 50, reserve: 20, floor: 10, ceiling: 90,
        grid: -300, load: 300, pv: 650, battery: this.power, ...values,
      },
      ...extra,
      // The strict study must consume the independent timeline even when
      // other observations are overridden to rehearse faults.
      scriptedMeter: !!this.meter && !Object.hasOwn(extra, 'measuredAt')
        && !Object.hasOwn(extra, 'independentWatts'),
    };
  }

  enqueue(read) {
    if (!['widget', 'repair', 'flow'].includes(read)) throw Error('invalid-read');
    this.queue.add(read);
  }
  beginRead() {
    const [read] = this.queue;
    if (!read) return;
    this.queue.delete(read);
    const generation = this.generation;
    const watts = this.power;
    return () => this.connected && generation === this.generation ? { read, watts } : undefined;
  }
  // Stop owns a dedicated lane. Normal reads coalesce and can be discarded.
  dispatch(operation, now, drop = false) {
    if (!this.connected) return;
    if (!operation?.frame) {
      for (const read of this.queue) this.events.push(read);
      this.queue.clear();
      return;
    }
    const { frame, ticket } = operation;
    const id = frame.readUInt16BE(0);
    if (this.transactions.has(id)) { this.duplicates++; return; }
    this.transactions.add(id);
    const register = frame.readUInt16BE(8);
    const value = frame.readInt16BE(10);
    if (register === 45650) {
      this.events.push('target');
      this.target = value;
      if (this.point) this.power = value;
    } else if (register === 40608) {
      this.events.push('beat');
      this.beat = now;
    } else if (register === 45649 && value === 1) {
      this.events.push('select');
      this.native = false;
      this.stopped = false;
      this.point = 1;
      this.power = this.target;
    } else if (register === 45649 && value === 0) {
      this.events.push('stop');
      this.queue.clear();
      this.handback();
    } else throw Error('unexpected-operation');
    if (!drop) return { echo: Buffer.from(frame), ticket };
  }
  handback() {
    this.generation++;
    this.point = 0;
    this.stopped = true;
    this.power = this.resume ? this.nativeResumeWatts : 0;
    if (!this.retain) this.target = 0;
    this.native = this.resume;
  }
  disconnect() {
    ++this.#session;
    this.generation++;
    this.connected = false;
    if (this.disconnectClears) this.handback();
  }
  elapse(now) {
    if (this.point && this.timeoutClears && now - this.beat >= 60000) this.handback();
  }
}

class Study {
  #peer;
  #route = 0;
  get peer() { return this.#peer; }
  set peer(next) {
    if (this.#peer && next !== this.#peer) {
      ++this.#route;
      this.pilot.channelLost();
    }
    this.#peer = next;
  }

  constructor(options = {}, journal = new StudyJournal(':memory:', true), start = epoch, elapsed) {
    this.journal = journal;
    this.pilot = new Pilot(journal, elapsed, options.independentRecovery);
    this.peer = new FakePeer(options);
    this.peer.authorisedUntil = start + 60000;
    this.start = start;
  }
  begin(input = fixed, extra = {}) {
    if (this.pilot.status.state === 'idle' && Object.hasOwn(extra, 'authorisedUntil')) {
      this.peer.authorisedUntil = extra.authorisedUntil;
    }
    return this.pilot.start(this.peer.observe(this.start, extra), input, this.start);
  }
  step(ms, extra, values, stop = false, reduce) {
    const at = this.start + ms;
    return this.pilot.step(this.peer.observe(at, extra, values), at, stop, reduce);
  }
  send(operation, ms) {
    const peer = this.peer, route = this.#route, generation = peer.generation;
    const sent = this.pilot.take(operation, this.start + ms, peer.observe(this.start + ms));
    if (!sent) return;
    let delivered = false;
    return (arrival, drop = false) => {
      if (delivered) return this.pilot.status;
      delivered = true;
      // Cancellation cannot recall a packet. A replacement link cannot inherit it.
      if (route !== this.#route || generation !== peer.generation) return this.pilot.channelLost();
      const at = this.start + arrival;
      const msg = peer.dispatch(sent, at, drop);
      return msg ? this.pilot.acknowledge(msg.echo, at + 1, msg.ticket) : this.pilot.status;
    };
  }
  deliver(operation, ms, drop = false) {
    return this.send(operation, ms)?.(ms, drop) ?? this.pilot.status;
  }
  select(input = fixed) {
    this.deliver(this.begin(input), 0);
    this.deliver(this.step(100), 100);
    return this.deliver(this.step(200), 200);
  }
}
module.exports = { FakePeer, Study, fixed, epoch };
