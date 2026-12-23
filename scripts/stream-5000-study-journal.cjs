'use strict';

// Offline studies only. A study must reopen its original private database.
// Initialisation is explicit and exclusive. Never rebuild a missing study on restart.
const { DatabaseSync } = require('node:sqlite');
const { createHash, randomUUID } = require('node:crypto');
const { openSync, closeSync } = require('node:fs');
const digest = keys => createHash('sha256').update(JSON.stringify(keys)).digest('hex');
const keys = ['main', 'group', 'version', 'model', 'session', 'owner', 'link', 'accountRevision', 'role'];
const allowed = {
  reserved: ['intent-target'],
  'intent-target': ['staged', 'awaiting-power'],
  staged: ['intent-heartbeat'],
  'intent-heartbeat': ['primed', 'observed'],
  primed: ['intent-point'],
  'intent-point': ['awaiting-power'],
  'awaiting-power': ['observed', 'stop-due', 'intent-stop'],
  observed: ['intent-heartbeat', 'intent-target', 'stop-due', 'intent-stop'],
  'stop-due': ['intent-stop'],
  'intent-stop': ['verifying-release'],
  'verifying-release': ['released'],
};

function binding(sample) {
  if (!sample || !keys.every(k => typeof sample[k] === 'string' && sample[k] && sample[k] === sample[k].trim())
    || !Array.isArray(sample.members)) return null;
  const units = [sample.main, ...sample.members];
  if (units.some(id => typeof id !== 'string' || !id || id !== id.trim()) || new Set(units).size !== units.length) return null;
  return {
    pin: digest([...keys.map(k => sample[k]), [...sample.members].sort()]),
    locks: [digest(['group', sample.group]), ...units.map(id => digest(['unit', id]))],
  };
}

class StudyJournal {
  #db;
  constructor(path, create = false) {
    if (!path || typeof path !== 'string') throw Error('missing-study');
    if (path !== ':memory:') {
      closeSync(openSync(path, create ? 'wx' : 'r+', 0o600));
    } else if (!create) throw Error('missing-study');
    try {
      this.#db = new DatabaseSync(path);
      this.#db.exec('PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL; PRAGMA busy_timeout=0');
      if (create) this.#db.exec(`
      BEGIN IMMEDIATE;
      CREATE TABLE trials (
        token TEXT PRIMARY KEY, pin TEXT NOT NULL, deadline INTEGER NOT NULL,
        seq INTEGER NOT NULL, phase TEXT NOT NULL, watts INTEGER NOT NULL, intent TEXT NOT NULL
      ) STRICT;
      CREATE TABLE claims (
        resource TEXT PRIMARY KEY, token TEXT NOT NULL REFERENCES trials(token) ON DELETE CASCADE
      ) STRICT;
      PRAGMA user_version=1;
      COMMIT;`);
      if (this.#db.prepare('PRAGMA user_version').get().user_version !== 1) throw Error('version');
      this.#db.prepare('SELECT phase, intent FROM trials LIMIT 1').get();
      this.#db.prepare('SELECT resource FROM claims LIMIT 1').get();
    } catch {
      this.#db?.close();
      throw Error('invalid-study');
    }
  }

  get size() { return this.#db.prepare('SELECT COUNT(*) AS n FROM trials').get().n; }
  current(key) {
    try {
      return !!this.#db.prepare('SELECT 1 FROM trials WHERE token=? AND pin=? AND seq=? AND phase=?')
        .get(key.token, key.pin, key.seq, key.phase);
    } catch { return false; }
  }
  get unresolved() {
    return this.#db.prepare('SELECT token, deadline, seq, phase, watts, intent FROM trials').all()
      .map(({ token, ...row }) => ({ ...row, reference: digest([token]).slice(0, 12), action: 'operator-stop-required' }));
  }

  claim(scope, deadline, watts) {
    const token = randomUUID();
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      this.#db.prepare('INSERT INTO trials VALUES (?, ?, ?, 0, ?, ?, ?)').run(token, scope.pin, deadline, 'reserved', watts, 'none');
      const insert = this.#db.prepare('INSERT INTO claims VALUES (?, ?)');
      for (const key of scope.locks) insert.run(key, token);
      this.#db.exec('COMMIT');
      return { token, pin: scope.pin, seq: 0, phase: 'reserved' };
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  // Compare-and-swap every transition, including the final verified handback.
  advance(key, phase, watts) {
    if (phase !== 'review' && !allowed[key.phase]?.includes(phase)) throw Error('invalid-transition');
    const match = ' WHERE token=? AND pin=? AND seq=? AND phase=?';
    const args = [key.token, key.pin, key.seq, key.phase];
    const intent = phase.startsWith('intent-') ? phase.slice(7) : null;
    const result = phase === 'released'
      ? this.#db.prepare('DELETE FROM trials' + match).run(...args)
      : this.#db.prepare('UPDATE trials SET phase=?, watts=?, intent=coalesce(?, intent), seq=seq+1' + match)
        .run(phase, watts, intent, ...args);
    if (result.changes !== 1) throw Error('lost-study');
    key.seq++;
    key.phase = phase;
  }
  close() { this.#db.close(); }
}
module.exports = { StudyJournal, binding };
