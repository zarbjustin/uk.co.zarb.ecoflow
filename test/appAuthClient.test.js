'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { EcoFlowAppAuthClient, EcoFlowAppAuthError } = require('../.homeybuild/lib/EcoFlowAppAuthClient.js');
const { encryptCertificationForTest } = require('../.homeybuild/lib/appAuthCrypto.js');

// Obviously-fake credentials — nothing here touches a real EcoFlow account.
const EMAIL = 'tester@example.invalid';
const PASSWORD = 'not-a-real-password';
const TOKEN = 'fake.jwt.token';
const USER_ID = '9876543210';

function ok(data) {
  return { status: 200, body: { code: '0', message: 'Success', data } };
}

function fail(code, message, status = 200) {
  return { status, body: { code, message } };
}

function loginOk() {
  return ok({ token: TOKEN, user: { userId: USER_ID } });
}

/** Records every request so assertions can inspect what was actually sent. */
function recorder(handler) {
  const calls = [];
  const transport = async (req) => {
    calls.push(req);
    return handler(req, calls.length);
  };
  return { calls, transport };
}

test('login posts the documented app-auth payload and stores the session', async () => {
  const { calls, transport } = recorder(() => loginOk());
  const client = new EcoFlowAppAuthClient({ email: EMAIL, password: PASSWORD, transport });

  const session = await client.getSession();
  assert.strictEqual(session.token, TOKEN);
  assert.strictEqual(session.userId, USER_ID);
  assert.strictEqual(session.host, 'https://api.ecoflow.com');
  assert.strictEqual(client.userId, USER_ID);

  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].method, 'POST');
  assert.strictEqual(calls[0].url, 'https://api.ecoflow.com/auth/login');
  const body = JSON.parse(calls[0].body);
  assert.strictEqual(body.email, EMAIL);
  assert.strictEqual(body.scene, 'IOT_APP');
  assert.strictEqual(body.userType, 'ECOFLOW');
  // The password is base64-encoded on the wire, never sent in the clear.
  assert.strictEqual(body.password, Buffer.from(PASSWORD, 'utf8').toString('base64'));
  assert.notStrictEqual(body.password, PASSWORD);

  // A second call reuses the cached token instead of logging in again.
  await client.getSession();
  assert.strictEqual(calls.length, 1);
});

test('login honours the preferred region and falls back to the other one', async () => {
  const { calls, transport } = recorder((req) => {
    if (req.url.startsWith('https://api-e.')) throw new Error('socket hang up');
    return loginOk();
  });
  const client = new EcoFlowAppAuthClient({
    email: EMAIL, password: PASSWORD, host: 'https://api-e.ecoflow.com', transport,
  });

  const session = await client.getSession();
  assert.strictEqual(session.host, 'https://api.ecoflow.com');
  assert.deepStrictEqual(calls.map((c) => c.url), [
    'https://api-e.ecoflow.com/auth/login',
    'https://api.ecoflow.com/auth/login',
  ]);
});

test('a preferred-host rejection still tries the other region', async () => {
  // Accounts are region-bound: the wrong region answers exactly like a wrong
  // password would, so a rejection there must not end the login attempt.
  const { calls, transport } = recorder((req) => {
    if (req.url.startsWith('https://api-e.')) return fail('1002', 'Email or password incorrect');
    return loginOk();
  });
  const client = new EcoFlowAppAuthClient({
    email: EMAIL, password: PASSWORD, host: 'https://api-e.ecoflow.com', transport,
  });

  const session = await client.getSession();
  assert.strictEqual(session.host, 'https://api.ecoflow.com');
  assert.strictEqual(session.token, TOKEN);
  assert.deepStrictEqual(calls.map((c) => c.url), [
    'https://api-e.ecoflow.com/auth/login',
    'https://api.ecoflow.com/auth/login',
  ]);
});

test('a rejected account is only reported after every approved region refused it', async () => {
  const { calls, transport } = recorder(() => fail('1002', 'Email or password incorrect'));
  const client = new EcoFlowAppAuthClient({ email: EMAIL, password: PASSWORD, transport });

  await assert.rejects(() => client.getSession(), (e) => {
    assert.ok(e instanceof EcoFlowAppAuthError);
    assert.strictEqual(e.code, '1002');
    assert.strictEqual(e.authFailure, true);
    // Errors surface to the pairing UI — they must never echo secrets.
    assert.ok(!e.message.includes(PASSWORD));
    assert.ok(!e.message.includes(EMAIL));
    assert.ok(!e.message.includes(TOKEN));
    return true;
  });
  assert.deepStrictEqual(calls.map((c) => c.url), [
    'https://api.ecoflow.com/auth/login',
    'https://api-e.ecoflow.com/auth/login',
  ]);
});

test('a network failure on one region still surfaces the other region rejection', async () => {
  const { transport } = recorder((req) => {
    if (req.url.startsWith('https://api.')) throw new Error('socket hang up');
    return fail('1002', 'Email or password incorrect');
  });
  const client = new EcoFlowAppAuthClient({ email: EMAIL, password: PASSWORD, transport });
  await assert.rejects(() => client.getSession(), (e) => {
    assert.strictEqual(e.authFailure, true);
    assert.strictEqual(e.code, '1002');
    return true;
  });
});

test('login never logs the reason a region rejected the account', async () => {
  const logged = [];
  const { transport } = recorder(() => fail('1002', 'Email or password incorrect'));
  const client = new EcoFlowAppAuthClient({
    email: EMAIL, password: PASSWORD, transport, log: (...a) => logged.push(a.join(' ')),
  });
  await assert.rejects(() => client.getSession());
  const text = logged.join('\n');
  assert.ok(!text.includes(PASSWORD));
  assert.ok(!text.includes(EMAIL));
  assert.ok(!text.includes('Email or password incorrect'));
});

test('a login response without a token is treated as an auth failure', async () => {
  const { transport } = recorder(() => ok({ user: { userId: USER_ID } }));
  const client = new EcoFlowAppAuthClient({ email: EMAIL, password: PASSWORD, transport });
  await assert.rejects(() => client.getSession(), /did not contain a token/);
});

test('an unapproved region is refused before any credential is sent', async () => {
  const { calls, transport } = recorder(() => loginOk());
  const client = new EcoFlowAppAuthClient({
    email: EMAIL, password: PASSWORD, host: 'https://evil.example.com', transport,
  });
  await assert.rejects(() => client.getSession(), /Unsupported EcoFlow API region/);
  assert.strictEqual(calls.length, 0);
});

test('getDeviceList sends the bearer token and normalizes the response', async () => {
  const { calls, transport } = recorder((req) => {
    if (req.url.endsWith('/auth/login')) return loginOk();
    return ok({
      bound: {
        ES22ZEB1ABCD0001: { deviceName: '', productName: '', online: 1 },
        BK61ZK1B2H720041: { deviceName: 'STREAM Ultra X', online: 1 },
      },
      share: { group: [{ sn: 'ES22ZEB1ABCD0002', deviceName: 'Garage AC 5000', online: 0 }] },
    });
  });
  const client = new EcoFlowAppAuthClient({ email: EMAIL, password: PASSWORD, transport });

  const devices = await client.getDeviceList();
  assert.deepStrictEqual(devices.map((d) => d.sn), [
    'ES22ZEB1ABCD0001', 'BK61ZK1B2H720041', 'ES22ZEB1ABCD0002',
  ]);
  const listCall = calls[1];
  assert.strictEqual(listCall.method, 'GET');
  assert.strictEqual(listCall.url, 'https://api.ecoflow.com/iot-service/user/device');
  assert.strictEqual(listCall.headers.Authorization, `Bearer ${TOKEN}`);
});

test('an expired token triggers exactly one re-login and a retry', async () => {
  let deviceCalls = 0;
  const { calls, transport } = recorder((req) => {
    if (req.url.endsWith('/auth/login')) return loginOk();
    deviceCalls += 1;
    if (deviceCalls === 1) return fail('401', 'token expired', 401);
    return ok({ bound: { ES22ZEB1ABCD0001: { online: 1 } } });
  });
  const client = new EcoFlowAppAuthClient({ email: EMAIL, password: PASSWORD, transport });

  const devices = await client.getDeviceList();
  assert.deepStrictEqual(devices.map((d) => d.sn), ['ES22ZEB1ABCD0001']);
  assert.deepStrictEqual(calls.map((c) => c.url), [
    'https://api.ecoflow.com/auth/login',
    'https://api.ecoflow.com/iot-service/user/device',
    'https://api.ecoflow.com/auth/login',
    'https://api.ecoflow.com/iot-service/user/device',
  ]);
});

test('a persistently rejected token does not loop', async () => {
  let logins = 0;
  const { transport } = recorder((req) => {
    if (req.url.endsWith('/auth/login')) {
      logins += 1;
      return loginOk();
    }
    return fail('401', 'token expired', 401);
  });
  const client = new EcoFlowAppAuthClient({ email: EMAIL, password: PASSWORD, transport });
  await assert.rejects(() => client.getDeviceList(), /401/);
  assert.strictEqual(logins, 2);
});

test('getMqttCredentials decrypts the certification payload', async () => {
  const payload = {
    certificateAccount: 'fake-account',
    certificatePassword: 'fake-cert-password',
    url: 'mqtt-e.ecoflow.com',
    port: '8084',
  };
  const { calls, transport } = recorder((req) => {
    if (req.url.endsWith('/auth/login')) return loginOk();
    return ok(encryptCertificationForTest(TOKEN, payload));
  });
  const client = new EcoFlowAppAuthClient({ email: EMAIL, password: PASSWORD, transport });

  const creds = await client.getMqttCredentials();
  assert.deepStrictEqual(creds, {
    account: 'fake-account',
    password: 'fake-cert-password',
    url: 'mqtt-e.ecoflow.com',
  });
  assert.strictEqual(calls[1].url, 'https://api.ecoflow.com/iot-auth/enterprise-development/user/certification');
  assert.strictEqual(calls[1].headers.Authorization, `Bearer ${TOKEN}`);
});

test('getMqttCredentials rejects an incomplete certification payload', async () => {
  const { transport } = recorder((req) => {
    if (req.url.endsWith('/auth/login')) return loginOk();
    return ok(encryptCertificationForTest(TOKEN, { url: 'mqtt-e.ecoflow.com' }));
  });
  const client = new EcoFlowAppAuthClient({ email: EMAIL, password: PASSWORD, transport });
  await assert.rejects(() => client.getMqttCredentials(), /certification response was incomplete/);
});

test('invalidateSession forces the next call to log in again', async () => {
  const { calls, transport } = recorder(() => loginOk());
  const client = new EcoFlowAppAuthClient({ email: EMAIL, password: PASSWORD, transport });
  await client.getSession();
  client.invalidateSession();
  assert.strictEqual(client.userId, undefined);
  await client.getSession();
  assert.strictEqual(calls.length, 2);
});

test('the client refuses to be constructed without credentials', () => {
  assert.throws(() => new EcoFlowAppAuthClient({ email: '', password: '' }), /email and password are required/);
});

test('certification decrypts with its request token when another request refreshes the session', async () => {
  let release; let started; let logins = 0;
  const requested = new Promise(resolve => { started = resolve; });
  const pending = new Promise(resolve => { release = resolve; });
  const client = new EcoFlowAppAuthClient({ email: EMAIL, password: PASSWORD, transport: async req => {
    if (req.url.endsWith('/auth/login')) return ok({ token: ++logins === 1 ? TOKEN : 'new.synthetic.token', user: { userId: USER_ID } });
    started(); return pending;
  } });
  const credentials = client.getMqttCredentials();
  await requested;
  await client.getSession(true);
  release(ok(encryptCertificationForTest(TOKEN, { certificateAccount: 'synthetic', certificatePassword: 'synthetic', url: 'mqtt-e.ecoflow.com' })));
  assert.strictEqual((await credentials).account, 'synthetic');
});

test('late old-token rejection reuses the refreshed session instead of logging in a third time', async () => {
  let logins = 0; let release; let started;
  const requested = new Promise(resolve => { started = resolve; });
  const pending = new Promise(resolve => { release = resolve; });
  const client = new EcoFlowAppAuthClient({ email: EMAIL, password: PASSWORD, transport: async req => {
    if (req.url.endsWith('/auth/login')) return ok({ token: ++logins === 1 ? TOKEN : 'new.synthetic.token', user: { userId: USER_ID } });
    if (req.headers.Authorization === `Bearer ${TOKEN}`) { started(); return pending; }
    return ok([]);
  } });
  const inventory = client.getDeviceList();
  await requested; await client.getSession(true);
  release(fail('401', 'expired synthetic token', 401));
  await inventory;
  assert.strictEqual(logins, 2);
});

test('concurrent failed sign-ins share one bounded region attempt and later recover', async () => {
  let requests = 0; let failing = true;
  const client = new EcoFlowAppAuthClient({ email: EMAIL, password: PASSWORD, transport: async () => {
    requests++; if (failing) return fail('401', 'synthetic rejection', 401); return loginOk();
  } });
  const results = await Promise.allSettled(Array.from({ length: 20 }, () => client.getSession()));
  assert.ok(results.every(result => result.status === 'rejected'));
  assert.ok(requests <= 2, 'one login attempt per allowed region, not per consumer');
  const before = requests; failing = false;
  await Promise.all(Array.from({ length: 20 }, () => client.getSession()));
  assert.equal(requests, before + 1);
});

test('transport failure logs never include arbitrary upstream exception text', async () => {
  const logs = [];
  const client = new EcoFlowAppAuthClient({ email: EMAIL, password: PASSWORD,
    log: (...args) => logs.push(args), transport: async () => { throw Error('PRIVATE token household'); } });
  await assert.rejects(client.getSession());
  assert.doesNotMatch(JSON.stringify(logs), /PRIVATE|token|household/);
});

test('login requires both HTTP success and a bounded scalar success code', async () => {
  for (const [status, code] of [[401, '0'], [403, 0], [503, '0'], [302, '0'], [undefined, 0],
    [200, ['0']], [200, { toString: null }], [200, 'PRIVATE'], [200, '1001']]) {
    const transport = async () => ({ status, body: { ...loginOk().body, code, message: 'PRIVATE' } });
    const client = new EcoFlowAppAuthClient({ email: EMAIL, password: PASSWORD, transport });
    await assert.rejects(client.getSession(), (e) => {
      assert.ok(e instanceof EcoFlowAppAuthError);
      assert.strictEqual(e.authFailure, status === 401 || status === 403 || code === '1001');
      assert.doesNotMatch(e.message, /PRIVATE/);
      return true;
    });
    assert.strictEqual(client.host, undefined);
  }
});

for (const fault of ['close', 'aborted', 'error', 'overflow', 'incomplete', 'timeout', 'deadline', 'bad-json']) {
  test('bounded shared login recovers after ' + fault, async (t) => {
    const { EventEmitter } = require('node:events');
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let attempts = 0; let destroyed = 0;
    t.mock.method(require('node:https'), 'request', (_opts, callback) => {
      const req = new EventEmitter();
      req.write = () => {};
      req.destroy = () => { destroyed++; };
      req.end = () => {
        const res = new EventEmitter();
        res.statusCode = 200;
        if (++attempts <= 2 && fault === 'deadline') return;
        callback(res);
        if (attempts <= 2) {
          if (fault === 'overflow') res.emit('data', Buffer.alloc(4194305));
          else if (fault === 'timeout') req.emit('timeout');
          else if (fault === 'incomplete') res.complete = false;
          else if (fault === 'bad-json') res.emit('data', 'PRIVATE');
          else res.emit(fault, new Error('PRIVATE'));
        }
        res.emit('data', Buffer.from(JSON.stringify(loginOk().body)));
        res.emit('end');
        res.emit('close');
      };
      return req;
    });
    const client = new EcoFlowAppAuthClient({ email: EMAIL, password: PASSWORD });
    const pending = Promise.all([client.getSession(), client.getSession()].map((p) =>
      assert.rejects(p, (e) => !e.message.includes('PRIVATE'))));
    if (fault === 'deadline') {
      t.mock.timers.tick(15000);
      await new Promise(setImmediate);
      t.mock.timers.tick(15000);
    }
    await pending;
    assert.strictEqual(attempts, 2);
    assert.strictEqual(destroyed, 2);
    assert.strictEqual((await client.getSession()).token, TOKEN);
    assert.strictEqual(attempts, 3);
  });
}
