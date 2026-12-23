import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { test } from 'node:test';
import {
  answer, checkToken, createJobs, signToken, staleDelta, DELTA_TAG,
  createLimiter, decide, deltaRef, isSupervisor, parseRef, prometheus, respond, tokenState,
} from './lib.mjs';

const D = 'sha256:' + 'a'.repeat(64);

test('parseRef', () => {
  assert.deepEqual(parseRef(`registry2.ob.example/v2/abc123@${D}`), {
    registry: 'registry2.ob.example', repo: 'v2/abc123', tag: undefined, digest: D,
  });
  assert.equal(parseRef('registry2.ob.example/v2/abc:latest').tag, 'latest');
  assert.equal(parseRef('localhost:5000/x/y').registry, 'localhost:5000');
  assert.equal(parseRef('noregistry'), null);
  assert.equal(parseRef('r.example/UPPER'), null);
  assert.equal(parseRef(undefined), null);
});

test('deltaRef lives in the destination repo and is stable', () => {
  const src = `r.example/v2/aaa@${D}`;
  const dest = `r.example/v2/bbb@${D}`;
  const ref = deltaRef(src, dest);
  assert.match(ref, /^r\.example\/v2\/bbb:delta-[0-9a-f]{16}$/);
  assert.equal(ref, deltaRef(src, dest));
  assert.notEqual(ref, deltaRef(`r.example/v2/ccc@${D}`, dest));
});

const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
const sign = (payload, alg = 'ES256', key = privateKey) => {
  const h = Buffer.from(JSON.stringify({ alg, typ: 'JWT' })).toString('base64url');
  const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const s = crypto.sign('sha256', Buffer.from(`${h}.${p}`), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url');
  return `${h}.${p}.${s}`;
};
const access = [
  { type: 'repository', name: 'v2/src', actions: ['pull'] },
  { type: 'repository', name: 'v2/dst', actions: ['pull'] },
];
const now = 1_800_000_000;

test('checkToken accepts the api registry token with pull on both repos', () => {
  assert.equal(checkToken(sign({ exp: now + 60, access }), publicKey, ['v2/src', 'v2/dst'], now), null);
});

test('checkToken rejects bad tokens', () => {
  const other = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey;
  assert.equal(checkToken(sign({ access }, 'ES256', other), publicKey, ['v2/src'], now), 'bad signature');
  assert.equal(checkToken(sign({ exp: now - 1, access }), publicKey, ['v2/src'], now), 'token expired');
  assert.equal(checkToken(sign({ access }), publicKey, ['v2/other'], now), 'no pull access to v2/other');
  assert.equal(checkToken(sign({ access }, 'HS256'), publicKey, ['v2/src'], now), 'unsupported alg HS256');
  assert.equal(checkToken('x.y', publicKey, [], now), 'malformed token');
  assert.equal(checkToken(undefined, publicKey, [], now), 'malformed token');
  const noPull = [{ type: 'repository', name: 'v2/src', actions: ['push'] }];
  assert.equal(checkToken(sign({ access: noPull }), publicKey, ['v2/src'], now), 'no pull access to v2/src');
});

test('Supervisor gets the full protocol, other clients always 200', () => {
  assert.equal(isSupervisor('Supervisor/18.2.2 (Linux; balenaOS 6.10.24; prod)'), true);
  assert.equal(isSupervisor('curl/8.5.0'), false);
  assert.equal(isSupervisor(undefined), false);
  for (const sup of [true, false]) assert.deepEqual(answer(sup, 'ready', 'n'), { status: 200, body: { name: 'n' } });
  assert.equal(answer(true, 'building').status, 504);
  assert.equal(answer(true, 'failed').status, 400);
  assert.equal(answer(true, 'invalid').status, 400);
  assert.equal(answer(true, 'denied').status, 403);
  assert.equal(answer(true, 'unauthorized').status, 401);
  for (const s of ['building', 'failed', 'invalid', 'denied', 'unauthorized'])
    assert.deepEqual(answer(false, s), { status: 200, body: { name: '' } });
});

test('checkToken checks the audience when one is given', () => {
  const t = sign({ exp: now + 60, aud: 'registry2.ob.example', access });
  assert.equal(checkToken(t, publicKey, ['v2/src'], now, 'registry2.ob.example'), null);
  assert.equal(checkToken(t, publicKey, ['v2/src'], now, 'registry2.other.example'), 'wrong audience');
  assert.equal(checkToken(t, publicKey, ['v2/src'], now), null);
});

test('tokenState: only a missing or expired token is retried (401)', () => {
  assert.equal(tokenState(null), null);
  for (const r of ['no token', 'token expired']) assert.equal(tokenState(r), 'unauthorized');
  for (const r of ['token not yet valid', 'bad signature', 'malformed token', 'wrong audience', 'no pull access to v2/x', 'unsupported alg HS256'])
    assert.equal(tokenState(r), 'denied');
});

// ---- the response contract, one test per row of the table in README.md ----

const R = 'registry2.ob.example';
const SRC = `${R}/v2/src@${D}`;
const DEST = `${R}/v2/dst@${D}`;
const SUP = 'Supervisor/20.1.2 (Linux; balenaOS 9.4.1; prod)';
const bearer = (payload) => `Bearer ${sign({ aud: R, ...payload })}`;
const good = () => bearer({ exp: now + 60, access });
const tick = () => new Promise((r) => setImmediate(r));

/** A server-like harness: real decide/respond/createJobs, fake engine (run) and registry (exists). */
const harness = ({ run = () => new Promise(() => {}), inRegistry = false, buildTimeoutMs = 60_000, failureTtlMs = 60_000, maxQueue, maxPerHour } = {}) => {
  const h = { clock: now * 1000, started: [], inRegistry };
  const jobs = createJobs({
    run: (job, signal) => (h.started.push(job.ref), run(job, signal, h)),
    buildTimeoutMs,
    failureTtlMs,
    maxQueue,
    now: () => h.clock,
  });
  const limiter = maxPerHour && createLimiter({ max: maxPerHour, windowMs: 3600_000, now: () => h.clock });
  h.get = (authorization, { src = SRC, dest = DEST, userAgent = SUP, exists } = {}) =>
    respond(isSupervisor(userAgent), () =>
      decide({
        src, dest, authorization, registry: R, publicKey: () => publicKey, jobs, limiter, now: h.clock / 1000,
        exists: exists ?? (async () => h.inRegistry),
      }),
    );
  return h;
};

test('contract: delta is ready -> 200 with its name, no build', async () => {
  const h = harness({ inRegistry: true });
  const a = await h.get(good());
  assert.equal(a.status, 200);
  assert.deepEqual(a.body, { name: deltaRef(SRC, DEST) });
  assert.equal(h.started.length, 0);
});

test('contract: build queued or running -> 504, and only one build per delta', async () => {
  const h = harness();
  assert.equal((await h.get(good())).status, 504);
  assert.equal((await h.get(good())).status, 504);
  await tick();
  assert.deepEqual(h.started, [deltaRef(SRC, DEST)]);
});

test('contract: requests that arrive at the same time start one build', async () => {
  const h = harness();
  const answers = await Promise.all(Array.from({ length: 20 }, () => h.get(good())));
  assert.deepEqual([...new Set(answers.map((a) => a.status))], [504]);
  await tick();
  assert.deepEqual(h.started, [deltaRef(SRC, DEST)]);
});

test('contract: token not yet valid (this server\'s clock is behind) -> 403, not an endless 401', async () => {
  const h = harness();
  assert.equal((await h.get(bearer({ exp: now + 14400, nbf: now + 120, access }))).status, 403);
  assert.equal((await h.get(bearer({ exp: now + 14400, nbf: now + 30, access }))).status, 504);
});

test('contract: token missing or expired -> 401, no build', async () => {
  const h = harness();
  assert.equal((await h.get(undefined)).status, 401);
  assert.equal((await h.get('Basic abc')).status, 401);
  assert.equal((await h.get(bearer({ exp: now - 1, access }))).status, 401);
  await tick();
  assert.equal(h.started.length, 0);
});

test('contract: token cannot pull src or dest -> 403, no build', async () => {
  const h = harness();
  const onlySrc = [{ type: 'repository', name: 'v2/src', actions: ['pull'] }];
  const onlyDst = [{ type: 'repository', name: 'v2/dst', actions: ['pull'] }];
  const otherFleet = [{ type: 'repository', name: 'v2/theirs', actions: ['pull'] }];
  for (const acc of [onlySrc, onlyDst, otherFleet, []])
    assert.equal((await h.get(bearer({ exp: now + 60, access: acc }))).status, 403);
  // a token that can never work must not make the device retry forever
  const other = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey;
  assert.equal((await h.get(`Bearer ${sign({ aud: R, exp: now + 60, access }, 'ES256', other)}`)).status, 403);
  assert.equal((await h.get(`Bearer ${sign({ aud: 'registry2.other.example', exp: now + 60, access })}`)).status, 403);
  await tick();
  assert.equal(h.started.length, 0);
});

test('contract: build failed -> 400 until the failure TTL expires, then it is built again', async () => {
  const h = harness({ run: async () => { throw new Error('pull failed'); }, failureTtlMs: 1000 });
  assert.equal((await h.get(good())).status, 504);
  await tick();
  const a = await h.get(good());
  assert.equal(a.status, 400);
  assert.equal(a.why, 'pull failed');
  assert.equal(h.started.length, 1);
  h.clock += 1001;
  assert.equal((await h.get(good())).status, 504);
  await tick();
  assert.equal(h.started.length, 2);
});

test('contract: a build that succeeds is served from the registry afterwards', async () => {
  const h = harness({ run: async (_job, _signal, hh) => void (hh.inRegistry = true) });
  assert.equal((await h.get(good())).status, 504);
  await tick();
  assert.equal((await h.get(good())).status, 200);
  assert.equal(h.started.length, 1);
});

test('contract: a stuck build ends at the timeout, then 400 until the failure TTL expires', async () => {
  let aborted = false;
  const h = harness({
    run: (_job, signal) => new Promise(() => signal.addEventListener('abort', () => (aborted = true))), // never settles
    buildTimeoutMs: 20,
    failureTtlMs: 1000,
  });
  assert.equal((await h.get(good())).status, 504);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(aborted, true);
  const a = await h.get(good());
  assert.equal(a.status, 400);
  assert.equal(a.why, 'timeout after 0.02s');
  // the queue is free again: another delta is built while the first one is still 'failed'
  const other = `${R}/v2/src2@${D}`;
  const acc2 = [...access, { type: 'repository', name: 'v2/src2', actions: ['pull'] }];
  assert.equal((await h.get(bearer({ exp: now + 60, access: acc2 }), { src: other })).status, 504);
  await tick();
  assert.equal(h.started.length, 2);
});

test('contract: any unexpected error -> 400, never 5xx', async () => {
  const h = harness();
  const boom = async () => { throw new Error('registry exploded'); };
  const a = await h.get(good(), { exists: boom });
  assert.equal(a.status, 400);
  assert.equal(a.state, 'failed');
  assert.equal((await respond(true, () => { throw new TypeError('sync'); })).status, 400);
  assert.equal((await respond(true, () => Promise.reject('not an Error'))).status, 400);
});

test('contract: invalid requests -> 400 for the Supervisor', async () => {
  const h = harness();
  assert.equal((await h.get(good(), { src: null })).status, 400);
  assert.equal((await h.get(good(), { dest: 'not an image' })).status, 400);
  assert.equal((await h.get(good(), { src: `evil.example/v2/src@${D}` })).status, 400);
});

test('contract: no status is 5xx except the 504 for a running build', () => {
  for (const sup of [true, false])
    for (const s of ['ready', 'building', 'failed', 'invalid', 'unauthorized', 'denied', 'something new']) {
      const { status } = answer(sup, s, 'n');
      assert.ok(status < 500 || (sup && s === 'building' && status === 504), `${s}: ${status}`);
    }
});

test('contract: other clients (host OS updater) always get 200, empty name when there is no delta', async () => {
  const h = harness();
  const curl = { userAgent: 'curl/8.5.0' };
  assert.deepEqual((await h.get(undefined, curl)).body, { name: '' });
  assert.deepEqual((await h.get(good(), curl)).body, { name: '' });
  assert.equal((await h.get(good(), curl)).status, 200);
});

const pair = (i) => ({ dest: `${R}/v2/dst:t${i}` });

test('limits: the queue stops at maxQueue, further pairs get 400 and are not remembered', async () => {
  const h = harness({ maxQueue: 2 });
  // 1 running + 2 waiting
  for (let i = 0; i < 3; i++) {
    assert.equal((await h.get(good(), pair(i))).status, 504);
    await tick();
  }
  for (let i = 3; i < 20; i++) assert.equal((await h.get(good(), pair(i))).status, 400);
  assert.equal((await h.get(good(), pair(0))).status, 504); // known builds are still answered
  assert.equal(h.started.length, 1);
  assert.equal((await h.get(good(), { ...pair(3), userAgent: 'curl' })).status, 200);
});

test('limits: one token subject starts at most maxPerHour builds, then 400 until the hour has passed', async () => {
  const h = harness({ run: async () => {}, maxPerHour: 3 });
  const device = (sub) => bearer({ sub, aud: R, exp: now + 86400, access });
  for (let i = 0; i < 3; i++) assert.equal((await h.get(device('d_one'), pair(i))).status, 504);
  assert.equal((await h.get(device('d_one'), pair(3))).status, 400);
  assert.equal((await h.get(device('d_two'), pair(3))).status, 504); // another device is not affected
  h.clock += 3600_000;
  assert.equal((await h.get(device('d_one'), pair(4))).status, 504);
});

test('metrics: onBuild reports each build, prometheus() renders plain and labelled values', async () => {
  const seen = [];
  let fail = false;
  const jobs = createJobs({
    run: async () => { if (fail) throw new Error('boom'); return { bytes: 7 }; },
    buildTimeoutMs: 1000, failureTtlMs: 1000, onBuild: (b) => seen.push(b),
  });
  jobs.enqueue({ src: 'a', dest: 'b', ref: 'r1' });
  await tick();
  fail = true;
  jobs.enqueue({ src: 'a', dest: 'c', ref: 'r2' });
  await tick();
  assert.deepEqual(seen.map((b) => [b.ref, b.ok, b.bytes, b.error]), [['r1', true, 7, undefined], ['r2', false, undefined, 'boom']]);
  assert.equal(jobs.waiting(), 0);
  assert.equal(
    prometheus({ a_total: { help: 'A.', type: 'counter', value: 2 }, b: { help: 'B.', type: 'gauge', values: [['x="1"', 3]] } }),
    '# HELP a_total A.\n# TYPE a_total counter\na_total 2\n# HELP b B.\n# TYPE b gauge\nb{x="1"} 3\n',
  );
});

// ---- cleanup of old deltas ----

test('cleanup: signToken makes a token that checkToken accepts, for the repos it names only', () => {
  const t = signToken({
    key: privateKey, kid: 'k', issuer: 'api.ob.example', audience: R, now,
    access: [{ type: 'repository', name: 'v2/src', actions: ['pull', 'delete'] }],
  });
  assert.equal(checkToken(t, publicKey, ['v2/src'], now, R), null);
  assert.equal(checkToken(t, publicKey, ['v2/dst'], now, R), 'no pull access to v2/dst');
  assert.equal(checkToken(t, publicKey, ['v2/src'], now + 301, R), 'token expired');
  assert.equal(JSON.parse(Buffer.from(t.split('.')[0], 'base64url')).kid, 'k');
});

test('cleanup: only a delta older than the limit is stale; release images never are', () => {
  const day = 86_400_000;
  const at = Date.parse('2026-12-01T00:00:00Z');
  const delta = { created: '2026-11-01T00:00:00.000000000Z', config: { Labels: { 'io.resin.delta.base': 'sha256:abc' } } };
  const tag = 'delta-0123456789abcdef';
  assert.equal(staleDelta(tag, delta, 30 * day - 1, at), true);
  assert.equal(staleDelta(tag, delta, 30 * day, at), false); // exactly the limit: kept
  assert.equal(staleDelta(tag, delta, 31 * day, at), false);
  // not a delta: wrong tag, or no delta label (a release image someone tagged delta-...)
  for (const other of ['latest', 'delta-test', 'delta-0123456789abcdeg', 'xdelta-0123456789abcdef'])
    assert.equal(staleDelta(other, delta, 0, at), false, other);
  assert.equal(staleDelta(tag, { created: delta.created, config: { Labels: null } }, 0, at), false);
  assert.equal(staleDelta(tag, { created: delta.created }, 0, at), false);
  // no readable date: kept
  assert.equal(staleDelta(tag, { config: delta.config }, 0, at), false);
  assert.equal(staleDelta(tag, null, 0, at), false);
  // every tag deltaRef makes is one the cleanup looks at
  assert.match(deltaRef(SRC, DEST).split(':').pop(), DELTA_TAG);
});
