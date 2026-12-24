'use strict';

// Only a synthetic loopback. No connector, timers, network or retries. One
// connection and one in-flight operation. Tickets belong to the receiving
// callback, never to the wire protocol. The peer can act before its echo.
const { Study } = require('./stream-5000-fake-peer.cjs');

class StudyChannel {
  #study;
  #peer;
  #generation;
  #pending;
  #closed = false;
  constructor(study) {
    if (!(study instanceof Study)) throw Error('synthetic-only');
    this.#study = study;
    this.#peer = study.peer;
    this.#generation = this.#peer.generation;
  }
  transmit(operation, ms) {
    if (this.#closed || this.#pending) return;
    const { pilot, peer, start } = this.#study;
    if (peer !== this.#peer || peer.generation !== this.#generation) { this.close(); return; }
    const sent = pilot.take(operation, start + ms, peer.observe(start + ms));
    if (!sent) return;
    const result = peer.dispatch(sent, start + ms);
    // An accepted stop advances the peer generation before its echo.
    this.#generation = peer.generation;
    this.#pending = {ticket: sent.ticket, received: Buffer.alloc(0)};
    return result;
  }
  receive(ticket, chunk, ms) {
    const { pilot, start } = this.#study;
    if (this.#closed) return pilot.status;
    const p = this.#pending;
    if (!p || this.#study.peer !== this.#peer || this.#peer.generation !== this.#generation
      || p.ticket !== ticket || !Buffer.isBuffer(chunk)
      || !chunk.length || p.received.length + chunk.length > 12) return this.close();
    if (this.tick(ms).state === 'review') return pilot.status;
    const bytes = p.received = Buffer.concat([p.received, chunk]);
    if (bytes.length >= 6 && (bytes.readUInt16BE(2) !== 0 || bytes.readUInt16BE(4) !== 6)) return this.close();
    if (bytes.length < 12) return pilot.status;
    this.#pending = undefined;
    const result = pilot.acknowledge(bytes, start + ms, ticket);
    if (result.state === 'review') return this.close();
    return result;
  }
  tick(ms) {
    const { pilot, start } = this.#study;
    if (this.#closed) return pilot.status;
    const status = pilot.tick(start + ms);
    return status.state === 'review' ? this.close() : status;
  }
  close() {
    const { pilot } = this.#study;
    if (!this.#closed && this.#peer.generation === this.#generation) this.#peer.disconnect();
    this.#closed = true;
    this.#pending = undefined;
    return pilot.channelLost();
  }
}
module.exports = { StudyChannel };
