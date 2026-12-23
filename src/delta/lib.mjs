// Pure parts of the delta server (tested in lib.test.mjs).
import crypto from 'node:crypto';

/** registry/repo[:tag][@sha256:digest] -> parts; null if it is not an image reference. */
export const parseRef = (ref) => {
  const m = /^([a-z0-9.-]+(?::[0-9]+)?)\/([a-z0-9._\/-]+?)(?::([\w][\w.-]{0,127}))?(?:@(sha256:[0-9a-f]{64}))?$/.exec(
    ref ?? '',
  );
  if (!m) return null;
  return { registry: m[1], repo: m[2], tag: m[3], digest: m[4] };
};

/** Where the delta src -> dest is stored: a tag in the destination's repository (devices may pull it). */
export const deltaRef = (src, dest) => {
  const d = parseRef(dest);
  const hash = crypto.createHash('sha256').update(`${src}\n${dest}`).digest('hex').slice(0, 16);
  return `${d.registry}/${d.repo}:delta-${hash}`;
};

const b64url = (s) => Buffer.from(s, 'base64url');

/**
 * Verify a registry token issued by the openBalena api (/auth/v1/token, ES256) and that it may pull
 * every repo in `repos`. With `audience` (the registry host) the token must be issued for it.
 * Returns null when valid, else the reason.
 */
export const checkToken = (token, publicKey, repos, now = Date.now() / 1000, audience) => {
  const parts = (token ?? '').split('.');
  if (parts.length !== 3) return 'malformed token';
  let header, payload;
  try {
    header = JSON.parse(b64url(parts[0]));
    payload = JSON.parse(b64url(parts[1]));
  } catch {
    return 'malformed token';
  }
  if (header.alg !== 'ES256') return `unsupported alg ${header.alg}`;
  const ok = crypto.verify(
    'sha256',
    Buffer.from(`${parts[0]}.${parts[1]}`),
    { key: publicKey, dsaEncoding: 'ieee-p1363' },
    b64url(parts[2]),
  );
  if (!ok) return 'bad signature';
  if (typeof payload.exp === 'number' && payload.exp < now) return 'token expired';
  if (typeof payload.nbf === 'number' && payload.nbf > now + 60) return 'token not yet valid';
  if (audience != null && ![payload.aud].flat().includes(audience)) return 'wrong audience';
  const access = Array.isArray(payload.access) ? payload.access : [];
  for (const repo of repos) {
    const grant = access.find((a) => a?.type === 'repository' && a?.name === repo);
    if (!grant?.actions?.includes('pull')) return `no pull access to ${repo}`;
  }
  return null;
};

/**
 * The Supervisor (User-Agent "Supervisor/...") understands the full protocol: 504 = still building, retry
 * later; other 4xx except 401 = fall back to a regular pull at once. Everyone else (balenaOS' host OS
 * updater: curl --fail under errexit) must get 200 {"name": ...}, an empty name meaning "no delta".
 */
export const isSupervisor = (userAgent) => /^Supervisor\//.test(userAgent ?? '');

/**
 * Delta state for a checkToken reason. A missing or expired token is 'unauthorized' (401: the Supervisor
 * asks again with a fresh token). Every other reason is 'denied' (403: regular pull): a token that can
 * never work, such as a bad signature or no pull access, must not keep a device retrying forever.
 * 'token not yet valid' is denied too: it means this server's clock is behind the api's, and a new
 * token would be refused the same way.
 */
export const tokenState = (reason) =>
  reason == null ? null : /^(no token|token expired)$/.test(reason) ? 'unauthorized' : 'denied';

/**
 * HTTP answer for a delta state: {status, body}.
 * state: ready | building | failed | invalid | unauthorized | denied.
 *
 * What the Supervisor does with each status (balena-supervisor src/lib/docker-utils.ts):
 *   200 pulls the delta; 502/504 waits and asks again; 401 retries the request; any other 4xx
 *   falls back to a regular pull; any other 5xx is retried forever. So apart from the 504 for
 *   "building", this server never answers 5xx on the delta API.
 */
export const answer = (supervisor, state, name) => {
  if (state === 'ready') return { status: 200, body: { name } };
  if (!supervisor) return { status: 200, body: { name: '' } };
  if (state === 'building') return { status: 504, body: { message: 'delta is being generated, retry later' } };
  if (state === 'unauthorized') return { status: 401, body: { message: 'token missing or expired' } };
  if (state === 'denied') return { status: 403, body: { message: 'access denied' } };
  return { status: 400, body: { message: state === 'failed' ? 'delta generation failed' : 'no delta possible' } };
};

/**
 * Build queue: one build at a time. `run(job, signal)` does the work for job {src, dest, ref}; it must
 * stop when `signal` aborts. A build that throws, or runs past buildTimeoutMs, is 'failed' for
 * failureTtlMs, then it may be queued again. At most maxQueue builds wait behind the running one.
 */
export const createJobs = ({ run, buildTimeoutMs, failureTtlMs, maxQueue = Infinity, log = () => {}, onBuild = () => {}, now = Date.now }) => {
  /** ref -> {state: 'building'|'failed', at, error} (ready deltas are looked up in the registry) */
  const jobs = new Map();
  const queue = [];
  let running = false;

  const build = async (job) => {
    const started = now();
    const ac = new AbortController();
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        ac.abort();
        reject(new Error(`timeout after ${buildTimeoutMs / 1000}s`));
      }, buildTimeoutMs);
      timer.unref?.(); // the HTTP server keeps the process alive, not a waiting build
    });
    try {
      // the race ends the build at the timeout even if run() ignores the abort signal
      const result = await Promise.race([run(job, ac.signal), timeout]);
      jobs.delete(job.ref);
      log(`build ${job.ref}: done in ${Math.round((now() - started) / 1000)}s`);
      onBuild({ ...job, ok: true, seconds: (now() - started) / 1000, ...result });
    } catch (e) {
      const error = ac.signal.aborted ? `timeout after ${buildTimeoutMs / 1000}s` : (e?.message ?? String(e));
      jobs.set(job.ref, { state: 'failed', at: now(), error });
      log(`build ${job.ref}: FAILED: ${error}`);
      onBuild({ ...job, ok: false, seconds: (now() - started) / 1000, error });
    } finally {
      clearTimeout(timer);
    }
  };

  const runQueue = async () => {
    if (running) return;
    running = true;
    while (queue.length) await build(queue.shift());
    running = false;
  };

  return {
    /** {state: 'building'} | {state: 'failed', error} | null (unknown, or its failure has expired) */
    state: (ref) => {
      const job = jobs.get(ref);
      if (job?.state === 'building') return { state: 'building' };
      if (job?.state === 'failed' && now() - job.at < failureTtlMs) return { state: 'failed', error: job.error };
      return null;
    },
    /** false when the queue is full: the job is not queued */
    enqueue: (job) => {
      // requests that arrive while decide() awaits the registry lookup all get here: build once
      if (jobs.get(job.ref)?.state === 'building') return true;
      if (queue.length >= maxQueue) return false;
      jobs.set(job.ref, { state: 'building', at: now() });
      queue.push(job);
      log(`queued ${job.ref} (${job.src} -> ${job.dest}), ${queue.length} waiting`);
      runQueue();
      return true;
    },
    full: () => queue.length >= maxQueue,
    waiting: () => queue.length,
  };
};

/**
 * Sliding window limit: allow(key) is true for the first `max` calls per key within windowMs.
 * Used per token subject (the device), so one device cannot fill the queue with builds.
 */
export const createLimiter = ({ max, windowMs, now = Date.now }) => {
  const hits = new Map();
  return (key) => {
    const recent = (hits.get(key) ?? []).filter((t) => now() - t < windowMs);
    const ok = recent.length < max;
    if (ok) recent.push(now());
    hits.set(key, recent);
    return ok;
  };
};

/** `sub` of a token that checkToken accepted (the api sets "d_<device uuid>"); the token itself if absent. */
const subject = (token) => JSON.parse(b64url(token.split('.')[1])).sub ?? token;

/**
 * State of the delta src -> dest for one request: {state, ref?, why?}. Starts a build when the delta
 * is neither in the registry nor being built, unless the queue is full or `limiter(subject)` refuses
 * (both 'invalid': the Supervisor does a regular pull). `publicKey()` returns the api's token-auth key,
 * `exists(ref)` resolves whether the delta image is in the registry.
 */
export const decide = async ({ src, dest, authorization, registry, publicKey, jobs, exists, now, limiter }) => {
  const s = parseRef(src);
  const d = parseRef(dest);
  if (!s || !d || s.registry !== registry || d.registry !== registry) return { state: 'invalid', why: 'not our registry' };
  const token = /^Bearer\s+(\S+)$/i.exec(authorization ?? '')?.[1];
  const reason = token ? checkToken(token, publicKey(), [s.repo, d.repo], now, registry) : 'no token';
  if (reason) return { state: tokenState(reason), why: reason };

  const ref = deltaRef(src, dest);
  const job = jobs.state(ref);
  if (job) return { state: job.state, ref, why: job.error };
  if (await exists(ref)) return { state: 'ready', ref };
  // queued meanwhile by a request that arrived at the same time: not counted against the limits
  if (jobs.state(ref)?.state === 'building') return { state: 'building', ref };
  // over a limit: 400 now (regular pull), nothing is remembered, a later request may be queued
  if (jobs.full?.()) return { state: 'invalid', ref, why: 'build queue full' };
  if (limiter && !limiter(subject(token))) return { state: 'invalid', ref, why: 'too many builds for this token' };
  if (jobs.enqueue({ src, dest, ref }) === false) return { state: 'invalid', ref, why: 'build queue full' };
  return { state: 'building', ref };
};

/**
 * Answer for one delta request: run `decideFn` and map its state. Anything it throws becomes 'failed'
 * (400 for the Supervisor), never a 5xx.
 */
export const respond = async (supervisor, decideFn, log = () => {}) => {
  let r;
  try {
    r = await decideFn();
  } catch (e) {
    log(`error: ${e?.message ?? e}`);
    r = { state: 'failed', why: 'internal error' };
  }
  return { ...answer(supervisor, r.state, r.ref), state: r.state, why: r.why };
};

/** Prometheus text format for {name: {help, type, value | values: [[labels, value]]}}. */
export const prometheus = (metrics) =>
  Object.entries(metrics)
    .map(([name, m]) => {
      const lines = (m.values ?? [['', m.value]]).map(([labels, v]) => `${name}${labels ? `{${labels}}` : ''} ${v}`);
      return `# HELP ${name} ${m.help}\n# TYPE ${name} ${m.type}\n${lines.join('\n')}\n`;
    })
    .join('');

/**
 * A registry token as the openBalena api signs them (ES256, 5 minutes). `key` is the api's token-auth
 * private key and `kid` its key id; the registry trusts nothing else. Used by the cleanup only: the
 * builder token the service pulls and pushes with is never granted `delete`.
 */
export const signToken = ({ key, kid, issuer, audience, access, now = Date.now() / 1000 }) => {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const t = Math.floor(now);
  const payload = { iss: issuer, aud: audience, sub: 'delta', nbf: t - 10, exp: t + 300, jti: crypto.randomUUID(), access };
  const head = `${b64({ alg: 'ES256', typ: 'JWT', kid })}.${b64(payload)}`;
  return `${head}.${crypto.sign('sha256', Buffer.from(head), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
};

/** The tags deltaRef makes. The cleanup reads no other tag. */
export const DELTA_TAG = /^delta-[0-9a-f]{16}$/;

/**
 * True when the image tagged `tag` with image config `config` is a delta older than maxAgeMs.
 * Release images never match: they have no delta-<hash> tag and no io.resin.delta.base label (the
 * engine sets it on every delta). A config without a readable date is kept.
 */
export const staleDelta = (tag, config, maxAgeMs, now = Date.now()) =>
  DELTA_TAG.test(tag) &&
  config?.config?.Labels?.['io.resin.delta.base'] != null &&
  now - Date.parse(config.created) > maxAgeMs;
