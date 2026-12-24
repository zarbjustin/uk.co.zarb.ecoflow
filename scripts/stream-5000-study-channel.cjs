'use strict';

// Only a synthetic loopback. No connector, timers, network or retries. One
// connection and one in-flight operation. Tickets belong to the receiving
// callback, never to the wire protocol. The peer can act before its echo.
const { RequestDecoder } = require('./stream-5000-request-decoder.cjs');
const { Study } = require('./stream-5000-fake-peer.cjs');

class StudyChannel {
  #study;
  #peer;
  #generation;
  #pending;
  #queued;
  #closed = false;
  constructor(study) {
    if (!(study instanceof Study)) throw Error('synthetic-only');
    this.#study = study;
    this.#peer = study.peer;
    this.#generation = this.#peer.generation;
  }
  #connected() {
    return !this.#closed && this.#study.peer === this.#peer && this.#peer.connected
      && this.#peer.generation === this.#generation;
  }

  // Until commit the bytes are only in our queue. No peer can observe them.
  // The opaque ticket stays outside the simulated protocol.
  stage(operation, ms) {
    if (this.#pending || this.#queued || !this.#study.pilot.queued(operation?.ticket)) return false;
    this.tick(ms);
    if (!this.#connected() || !this.#study.pilot.queued(operation.ticket)) return false;
    try {
      this.#queued = { ticket: operation.ticket, decoder: new RequestDecoder(operation.frame) };
      return true;
    } catch { this.close(); return false; }
  }

  append(ticket, bytes, ms) {
    if (!this.#queued || ticket !== this.#queued.ticket) return false;
    this.tick(ms);
    if (!this.#queued) return false;
    try {
      this.#queued.decoder.push(bytes);
      return true;
    } catch { this.close(); return false; }
  }

  commit(ticket, ms) {
    if (!this.#queued || ticket !== this.#queued.ticket) return;
    this.tick(ms);
    if (!this.#queued) return;
    const { decoder } = this.#queued;
    this.#queued = undefined;
    const { pilot, peer, start } = this.#study;
    let frame;
    try { frame = decoder.end(); } catch { this.close(); return; }
    // Recheck time, session, linked ownership, selector, target, bounds and
    // journal at the actual handoff, not just when the first bytes arrived.
    try {
      const sent = pilot.take({frame, ticket}, start + ms, peer.observe(start + ms));
      if (!sent) return;
      if (!this.#connected()) { this.close(); return; }
      // Only a simulated release revokes the old read generation. A competing
      // reconnect during dispatch must never inherit an acknowledgement.
      const release = frame.readUInt16BE(8) === 45649 && frame.readUInt16BE(10) === 0;
      const expected = this.#generation + (release ? 1 : 0);
      const result = peer.dispatch(sent, start + ms);
      if (!result || peer !== this.#study.peer || !peer.connected || peer.generation !== expected) {
        this.close();
        return;
      }
      this.#generation = expected;
      this.#pending = {ticket: sent.ticket, received: Buffer.alloc(0)};
      return result;
    } catch {
      // The peer may have applied the request before reporting failure.
      this.close();
      return undefined;
    }
  }
  transmit(operation, ms) {
    if (!this.stage(operation, ms) || !this.append(operation.ticket, operation.frame, ms)) return;
    return this.commit(operation.ticket, ms);
  }

  // Stop revokes unsent renewals and reductions. It cannot recall an
  // in-flight frame. Only a fresh observation can create the release request.
  emergencyStop(ms) {
    if (!Number.isSafeInteger(ms) || ms < 0 || !this.#connected()) return this.close();
    const { pilot, start } = this.#study;
    const status = pilot.stop(start + ms);
    if (status.state === 'review') return this.close();
    if (status.state === 'stop-due') this.#queued = undefined;
    return status;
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
    if (!Number.isSafeInteger(ms) || ms < 0 || !this.#connected()) return this.close();
    const status = pilot.tick(start + ms);
    if (this.#queued && !pilot.queued(this.#queued.ticket)) this.#queued = undefined;
    return status.state === 'review' ? this.close() : status;
  }
  close() {
    const { pilot } = this.#study;
    if (this.#connected()) this.#peer.disconnect();
    this.#closed = true;
    this.#queued = undefined;
    this.#pending = undefined;
    return pilot.channelLost();
  }
}
module.exports = { StudyChannel };
