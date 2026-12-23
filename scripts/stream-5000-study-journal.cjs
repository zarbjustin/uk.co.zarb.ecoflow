'use strict';

// Offline studies only. A study must reopen its original private database.
// Initialisation is explicit and exclusive. Never rebuild a missing study on restart.
const { DatabaseSync } = require('node:sqlite');
const { createHash, randomUUID } = require('node:crypto');
const { openSync, closeSync, existsSync, lstatSync, readFileSync, writeFileSync, renameSync } = require('node:fs');
const digest = keys => createHash('sha256').update(JSON.stringify(keys)).digest('hex');
const keys = ['main', 'group', 'version', 'model', 'session', 'owner', 'link', 'accountRevision', 'role', 'meterId', 'meterKind'];
const allowed = {
  reserved: ['intent-target'],
  'intent-target': ['staged', 'awaiting-power', 'stop-due'],
  staged: ['intent-heartbeat'],
  'intent-heartbeat': ['primed', 'observed', 'stop-due'],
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
  const ids = [sample.main, ...sample.members];
  if ([sample.group, ...ids].some(id => typeof id !== 'string' || !/^[A-Za-z0-9_-]+$/.test(id))) return null;
  const units = ids.map(id => id.toUpperCase());
  if (new Set(units).size !== units.length || sample.meterKind !== 'battery'
    || units.includes(sample.meterId.toUpperCase())) return null;
  return {
    pin: digest([...keys.map(k => sample[k]), [...sample.members].sort()]),
    locks: [digest(['group', sample.group.toUpperCase()]), ...units.map(id => digest(['unit', id]))],
  };
}

// Separate crash witness for disk studies. A restored database alone is unsafe.
// Simultaneous rollback of the database AND its witness is outside this model.
function identity(file) {
  const info = lstatSync(file, { bigint: true });
  if (!info.isFile() || info.nlink !== 1n) throw Error('study-file');
  return [info.dev,info.ino].join('/');
}

const schema = `CREATE TABLE trials (
        token TEXT PRIMARY KEY, pin TEXT NOT NULL, deadline INTEGER NOT NULL,
        seq INTEGER NOT NULL, phase TEXT NOT NULL, watts INTEGER NOT NULL, intent TEXT NOT NULL,
        resources TEXT NOT NULL
      ) STRICT;
      CREATE TABLE claims (
        resource TEXT PRIMARY KEY, token TEXT NOT NULL REFERENCES trials(token) ON DELETE CASCADE
      ) STRICT;
      CREATE TABLE revision (id INTEGER PRIMARY KEY CHECK(id=1), stamp TEXT NOT NULL) STRICT;`;
const expectedTables = schema.split(";").map(sql => sql.trim()).filter(Boolean).sort();

class StudyJournal {
  #db;
  #path;
  #identity;
  #witness;
  constructor(path, create = false) {
    if (!path || typeof path !== 'string') throw Error('missing-study');
    if (path !== ':memory:') {
      this.#path = require('node:path').resolve(path);
      this.#witness = this.#path + '.witness';
      if (create && existsSync(this.#witness)) throw Error('existing-study');
      closeSync(openSync(this.#path, create ? 'wx' : 'r+', 0o600));
      this.#identity = identity(this.#path);
    } else if (!create) throw Error('missing-study');
    try {
      this.#db = new DatabaseSync(this.#path ?? path);
      this.#db.exec('PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL; PRAGMA busy_timeout=0');
      if (create) this.#db.exec(`
      BEGIN IMMEDIATE;
      ${schema}
      INSERT INTO revision VALUES (1, lower(hex(randomblob(16))));
      PRAGMA user_version=2;
      COMMIT;`);
      if (create && this.#path) this.#publish(true);
      this.#locked(() => {});
    } catch {
      this.#db?.close();
      throw Error('invalid-study');
    }
  }

  #snapshot() {
    if (identity(this.#path) !== this.#identity
      || this.#db.prepare('PRAGMA user_version').get().user_version !== 2) throw Error('study-identity');
    const tables = this.#db.prepare('SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL').all()
      .map(row => row.sql).sort();
    if (digest(tables) !== digest(expectedTables)) throw Error('study-schema');
    const trials = this.#db.prepare('SELECT * FROM trials ORDER BY token').all();
    const claims = this.#db.prepare('SELECT resource,token FROM claims ORDER BY resource').all();
    const rows = new Map(trials.map(t => [t.token, []]));
    const held = new Set();
    for (const c of claims) {
      if (held.has(c.resource)) throw Error('duplicate-owner');
      held.add(c.resource);
      if (!rows.has(c.token)) throw Error('orphan');
      rows.get(c.token).push(c.resource);
    }
    for (const trial of trials) {
      if (digest(rows.get(trial.token)) !== trial.resources) throw Error('lost-claim');
    }
    const revision = this.#db.prepare('SELECT stamp FROM revision WHERE id=1').get().stamp;
    return digest([this.#identity, revision, trials, claims]);
  }

  #publish(create) {
    const contents = this.#snapshot();
    const name = create ? this.#witness : this.#witness + '.' + randomUUID();
    writeFileSync(name, contents, {flag:'wx',mode:0o600,flush:true});
    if (!create) renameSync(name, this.#witness);
  }

  // Serialize verification with claims, transitions and the synchronous queue
  // handoff. A crash between witness and commit quarantines the whole study.
  #locked(fn, change = false) {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      if (this.#path && (identity(this.#witness) === this.#identity
        || this.#snapshot() !== readFileSync(this.#witness,'utf8'))) throw Error('lost-study');
      const result = fn();
      if (this.#path && change) {
        this.#db.prepare('UPDATE revision SET stamp=? WHERE id=1').run(randomUUID());
        this.#publish(false);
      }
      this.#db.exec('COMMIT');
      return result;
    } catch (error) {
      if (this.#db.isTransaction !== false) this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  get size() { return this.#locked(() => this.#db.prepare('SELECT COUNT(*) AS n FROM trials').get().n); }

  #owned(key) {
    const trial = this.#db.prepare('SELECT resources FROM trials WHERE token=? AND pin=? AND seq=? AND phase=?')
      .get(key.token, key.pin, key.seq, key.phase);
    if (!trial || trial.resources !== key.resources) throw Error('lost-study');
    const held = this.#db.prepare('SELECT resource FROM claims WHERE token=? ORDER BY resource').all(key.token);
    if (digest(held.map(c=>c.resource)) !== trial.resources) throw Error('lost-claim');
  }

  handoff(key, accept) {
    return this.#locked(() => {
      this.#owned(key);
      return accept();
    });
  }

  current(key) {
    try { return this.handoff(key, () => true); } catch { return false; }
  }

  get unresolved() {
    return this.#locked(() => this.#db.prepare('SELECT token, deadline, seq, phase, watts, intent FROM trials').all()
      .map(({ token, ...row }) => ({ ...row, reference: digest([token]).slice(0, 12), action: 'operator-stop-required' })));
  }

  claim(scope, deadline, watts) {
    if (!Array.isArray(scope?.locks) || scope.locks.length < 2
      || !scope.locks.every(k=>/^[a-f0-9]{64}$/.test(k))) throw Error('invalid-claims');
    const token = randomUUID();
    const resources = digest([...scope.locks].sort());
    return this.#locked(() => {
      this.#db.prepare('INSERT INTO trials VALUES (?, ?, ?, 0, ?, ?, ?, ?)').run(token, scope.pin, deadline, 'reserved', watts, 'none', resources);
      const insert = this.#db.prepare('INSERT INTO claims VALUES (?, ?)');
      for (const lock of scope.locks) insert.run(lock, token);
      return { token, pin: scope.pin, seq: 0, phase: 'reserved', resources };
    },true);
  }

  advance(key, phase, watts) {
    if (phase !== 'review' && !allowed[key.phase]?.includes(phase)) throw Error('invalid-transition');
    this.#locked(() => {
      this.#owned(key);
      const match = ' WHERE token=? AND pin=? AND seq=? AND phase=?';
      const args = [key.token, key.pin, key.seq, key.phase];
      const intent = phase.startsWith('intent-') ? phase.slice(7) : null;
      const result = phase === 'released'
        ? this.#db.prepare('DELETE FROM trials' + match).run(...args)
        : this.#db.prepare('UPDATE trials SET phase=?, watts=?, intent=coalesce(?, intent), seq=seq+1' + match)
          .run(phase, watts, intent, ...args);
      if (result.changes !== 1) throw Error('lost-study');
    },true);
    key.seq++;
    key.phase = phase;
  }
  close() { this.#db.close(); }
}
module.exports = { StudyJournal, binding };
