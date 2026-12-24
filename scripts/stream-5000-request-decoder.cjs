'use strict';

// In-memory rehearsal only. Accept exactly the operation already authorised
// by the pilot. No framing resync or second request after a partial transfer.
class RequestDecoder {
  #expected;
  #bytes = Buffer.alloc(12);
  #offset = 0;
  #closed = false;

  constructor(expected) {
    if (!Buffer.isBuffer(expected) || expected.length !== 12) this.#reject();
    this.#expected = Buffer.from(expected);
  }

  #reject() {
    this.#closed = true;
    throw Error('request-rejected');
  }

  push(chunk) {
    if (this.#closed || !Buffer.isBuffer(chunk) || !chunk.length || chunk.length > 12 - this.#offset) this.#reject();
    this.#bytes.set(chunk, this.#offset);
    this.#offset += chunk.length;
  }

  end() {
    if (this.#closed || this.#offset !== 12) this.#reject();
    this.#closed = true;
    const b = this.#bytes;
    if (!b.equals(this.#expected) || !b.readUInt16BE(0) || b.readUInt16BE(2) !== 0
      || b.readUInt16BE(4) !== 6 || b[6] !== 1 || b[7] !== 6) this.#reject();
    // Independently check the simulated allowlist, even for a matching frame.
    const address = b.readUInt16BE(8);
    const value = b.readInt16BE(10);
    if ((address === 40608 && value === 1) || (address === 45649 && [0, 1].includes(value))
      || (address === 45650 && value !== 0 && Math.abs(value) <= 500)) return Buffer.from(b);
    this.#reject();
  }
}

module.exports = { RequestDecoder };
