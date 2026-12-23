// Delta server for openBalena: balena-engine (v3) deltas, as balenaCloud's delta.<tld>.
//
// GET /api/v3/delta?src=<image>&dest=<image>, Authorization: Bearer <registry token of the device>
//   ready    -> 200 {"name": "<registry>/<dest repo>:delta-<hash>"}  (the device pulls that image)
//   no token, or it expired -> Supervisor: 401 (asks again); other bad tokens: 403 (regular pull)
//   missing  -> generation starts in the background; Supervisor: 504 (retries later),
//               others (host OS updater): 200 {"name": ""} = no delta, regular pull
//   failed   -> Supervisor: 400 (regular pull); retried after FAILURE_TTL
// Generation: pull src + dest from the registry as "builder", balena-engine /images/delta, push the
// delta into the dest repository, remove the local images. One build at a time.
import fs from 'node:fs';
import http from 'node:http';
import crypto from 'node:crypto';
import { answer, createJobs, createLimiter, decide, isSupervisor, parseRef, prometheus, respond, signToken, staleDelta, DELTA_TAG } from './lib.mjs';

const env = (name, fallback) => {
  const v = process.env[name] ?? fallback;
  if (v == null || v === '') {
    console.error(`delta: ${name} is required`);
    process.exit(1);
  }
  return v;
};
const TLD = env('BALENA_TLD');
const REGISTRY = env('REGISTRY_HOST', `registry2.${TLD}`);
const BUILDER_TOKEN = env('TOKEN_AUTH_BUILDER_TOKEN');
const PUBKEY_FILE = env('TOKEN_AUTH_PUB_FILE', `/certs/private/api.${TLD}.pem`);
const ENGINE_SOCKET = env('ENGINE_SOCKET', '/var/run/balena-engine.sock');
/** A number setting. NaN would quietly switch a limit off, or fail every build: stop at startup. */
const num = (name, fallback) => {
  const n = Number(env(name, fallback));
  if (Number.isNaN(n)) {
    console.error(`delta: ${name} must be a number`);
    process.exit(1);
  }
  return n;
};
const PORT = num('PORT', '8080');
const BUILD_TIMEOUT_MS = num('BUILD_TIMEOUT_SECONDS', '1800') * 1000;
const FAILURE_TTL_MS = num('FAILURE_TTL_SECONDS', '3600') * 1000;
const MAX_QUEUE = num('MAX_QUEUE', '50');
const MAX_BUILDS_PER_HOUR = num('MAX_BUILDS_PER_HOUR', '60'); // new builds per device
const ENGINE_DATA = '/var/lib/balena-engine'; // the --data-root in entrypoint.sh
const MIN_FREE_BYTES = num('MIN_FREE_GB', '2') * 2 ** 30;
const MAX_AGE_MS = num('DELTA_MAX_AGE_DAYS', '30') * 86_400_000; // 0: old deltas are never deleted
// the api's token-auth private key and key id, next to its certificate
const KEY_FILE = env('TOKEN_AUTH_KEY_FILE', PUBKEY_FILE.replace(/\.pem$/, '.key'));
const KID_FILE = env('TOKEN_AUTH_KID_FILE', PUBKEY_FILE.replace(/\.pem$/, '.kid'));
const CLEANUP_EVERY_MS = 86_400_000;
// off without the api's key; a certificate not named *.pem leaves KEY_FILE equal to it, which is no key
const CLEANUP_ON = MAX_AGE_MS > 0 && KEY_FILE !== PUBKEY_FILE && fs.existsSync(KEY_FILE) && fs.existsSync(KID_FILE);

const log = (...a) => console.log(new Date().toISOString(), ...a);
const registryAuth = Buffer.from(
  JSON.stringify({ username: 'builder', password: BUILDER_TOKEN, serveraddress: REGISTRY }),
)
  .toString('base64')
  .replace(/\+/g, '-')
  .replace(/\//g, '_'); // URL-safe WITH padding, as the docker CLI (Go base64.URLEncoding) sends it

// ---- balena-engine API over the unix socket ----

/** Request the engine; resolves {status, body}. JSON-lines streams (pull/push/delta) are checked for errors. */
const engine = (method, path, { auth = false, stream = false, signal } = {}) =>
  new Promise((resolve, reject) => {
    const req = http.request(
      {
        socketPath: ENGINE_SOCKET,
        method,
        path,
        signal,
        headers: auth ? { 'X-Registry-Auth': registryAuth } : {},
      },
      (res) => {
        let buf = '';
        let last = null;
        let error = null;
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          if (!stream) return void (buf += chunk);
          buf += chunk;
          let nl;
          while ((nl = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line) continue;
            try {
              const msg = JSON.parse(line);
              last = msg;
              if (msg.error || msg.errorDetail) error = msg.errorDetail?.message ?? msg.error;
            } catch {
              /* partial or non-JSON line */
            }
          }
        });
        res.on('end', () => {
          if (res.statusCode >= 400) return reject(new Error(`${method} ${path}: ${res.statusCode} ${buf.trim()}`));
          if (error) return reject(new Error(`${method} ${path}: ${error}`));
          resolve({ status: res.statusCode, body: stream ? last : buf });
        });
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    req.end();
  });

const q = encodeURIComponent;

/** Pull like the docker CLI: repository in fromImage, digest or tag separately (a full ref there gives 404). */
const pull = (ref, signal) => {
  const r = parseRef(ref);
  const tag = r.digest ?? r.tag ?? 'latest';
  return engine('POST', `/images/create?fromImage=${q(`${r.registry}/${r.repo}`)}&tag=${q(tag)}`, {
    auth: true,
    stream: true,
    signal,
  });
};
const removeImage = (ref) => engine('DELETE', `/images/${q(ref)}?force=true`).catch(() => {});
const existsInRegistry = (ref) =>
  engine('GET', `/distribution/${q(ref)}/json`, { auth: true }).then(
    () => true,
    () => false,
  );

// ---- build queue ----

/** One build: pull both images, create the delta, push it. Local images are always removed. */
const runBuild = async ({ src, dest, ref }, signal) => {
  const { tag } = parseRef(ref);
  // a build on a nearly full disk would fail half way: fail now, the device gets 400 and pulls normally
  const { bavail, bsize } = fs.statfsSync(ENGINE_DATA);
  if (bavail * bsize < MIN_FREE_BYTES) {
    throw new Error(`low disk: ${(bavail * bsize / 2 ** 30).toFixed(1)} GB free in ${ENGINE_DATA}, MIN_FREE_GB=${MIN_FREE_BYTES / 2 ** 30}`);
  }
  try {
    log(`build ${ref}: pull ${src}`);
    await pull(src, signal);
    log(`build ${ref}: pull ${dest}`);
    await pull(dest, signal);
    log(`build ${ref}: delta`);
    await engine('POST', `/images/delta?src=${q(src)}&dest=${q(dest)}&t=${q(ref)}`, { stream: true, signal });
    log(`build ${ref}: push`);
    const name = ref.slice(0, ref.length - tag.length - 1);
    await engine('POST', `/images/${q(name)}/push?tag=${q(tag)}`, { auth: true, stream: true, signal });
    const image = await engine('GET', `/images/${q(ref)}/json`).catch(() => null);
    return { bytes: image ? JSON.parse(image.body).Size : undefined };
  } finally {
    // no local cache: the next delta pulls again (fast, same cluster), disk stays bounded
    await Promise.all([removeImage(ref), removeImage(src), removeImage(dest)]);
    // layers of an interrupted pull are not attached to any image: prune them too
    await engine('POST', `/images/prune?filters=${q('{"dangling":{"false":true}}')}`).catch(() => {});
  }
};

// ---- metrics ----

const counts = { builds: 0, failures: 0, seconds: 0, bytes: 0, cleaned: 0, requests: new Map() };
const freeBytes = () => {
  const { bavail, bsize } = fs.statfsSync(ENGINE_DATA);
  return bavail * bsize;
};
/** one JSON line per request and per build, for log pipelines */
const event = (o) => console.log(JSON.stringify({ time: new Date().toISOString(), ...o }));
const onBuild = ({ ok, seconds, bytes, src, dest, ref, error }) => {
  counts.builds++;
  if (!ok) counts.failures++;
  counts.seconds += seconds;
  counts.bytes += bytes ?? 0;
  event({ event: 'build', result: ok ? 'ok' : 'failed', src, dest, delta: ref, seconds, bytes, error });
};
const metrics = () =>
  prometheus({
    delta_builds_total: { help: 'Delta builds finished, failed ones included.', type: 'counter', value: counts.builds },
    delta_build_failures_total: { help: 'Delta builds that failed or timed out.', type: 'counter', value: counts.failures },
    delta_build_seconds_total: { help: 'Time spent in delta builds.', type: 'counter', value: counts.seconds },
    delta_built_bytes_total: { help: 'Size of the delta images built.', type: 'counter', value: counts.bytes },
    delta_cleanup_deleted_total: { help: 'Old deltas deleted from the registry (DELTA_MAX_AGE_DAYS).', type: 'counter', value: counts.cleaned },
    delta_queue_length: { help: 'Builds waiting behind the running one.', type: 'gauge', value: jobs.waiting() },
    delta_engine_free_bytes: { help: 'Free space in the engine data directory.', type: 'gauge', value: freeBytes() },
    delta_min_free_bytes: { help: 'Builds are refused below this free space (MIN_FREE_GB).', type: 'gauge', value: MIN_FREE_BYTES },
    delta_requests_total: {
      help: 'Delta requests by HTTP status and state.',
      type: 'counter',
      values: [...counts.requests].map(([k, v]) => [k, v]),
    },
  });

const jobs = createJobs({
  run: runBuild,
  buildTimeoutMs: BUILD_TIMEOUT_MS,
  failureTtlMs: FAILURE_TTL_MS,
  maxQueue: MAX_QUEUE,
  log,
  onBuild,
});
const limiter = createLimiter({ max: MAX_BUILDS_PER_HOUR, windowMs: 3600_000 });

// ---- cleanup of old deltas in the registry ----

/** delta ref -> when it was last handed to a device: a delta devices still ask for is kept */
const served = new Map();

/** Registry API call with a token this service signs itself (see signToken). */
const registry = async (path, access, method = 'GET') => {
  const token = signToken({
    key: fs.readFileSync(KEY_FILE),
    kid: fs.readFileSync(KID_FILE, 'utf8').trim(),
    issuer: `api.${TLD}`,
    audience: REGISTRY,
    access,
  });
  const res = await fetch(`https://${REGISTRY}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.docker.distribution.manifest.v2+json, application/vnd.oci.image.manifest.v1+json',
    },
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status}`);
  return res;
};

/**
 * Delete deltas older than DELTA_MAX_AGE_DAYS that no device was given since the last run. A deleted
 * delta that is asked for again is simply built again. The registry frees the storage only when its
 * garbage collection runs (docs/delta-updates.md).
 */
const cleanup = async () => {
  const started = Date.now();
  const recent = started - CLEANUP_EVERY_MS;
  let deleted = 0;
  let kept = 0;
  let errors = 0;
  let next = '/v2/_catalog?n=1000';
  while (next) {
    const page = await registry(next, [{ type: 'registry', name: 'catalog', actions: ['*'] }]);
    next = /<([^>]+)>/.exec(page.headers.get('link') ?? '')?.[1];
    for (const repo of (await page.json()).repositories ?? []) {
      const access = [{ type: 'repository', name: repo, actions: ['pull', 'delete'] }];
      try {
        const { tags } = await (await registry(`/v2/${repo}/tags/list`, access)).json();
        for (const tag of (tags ?? []).filter((t) => DELTA_TAG.test(t))) {
          const manifest = await registry(`/v2/${repo}/manifests/${tag}`, access);
          const digest = (await manifest.json()).config?.digest;
          const config = await (await registry(`/v2/${repo}/blobs/${digest}`, access)).json();
          if (!staleDelta(tag, config, MAX_AGE_MS) || served.get(`${REGISTRY}/${repo}:${tag}`) > recent) {
            kept++;
            continue;
          }
          await registry(`/v2/${repo}/manifests/${manifest.headers.get('docker-content-digest')}`, access, 'DELETE');
          log(`cleanup: deleted ${repo}:${tag} (built ${config.created})`);
          deleted++;
        }
      } catch (e) {
        // one repository that cannot be read (the catalog also lists deleted ones) must not stop the run
        if (!/: 404$/.test(e.message)) errors++, log(`cleanup: ${repo}: ${e.message}`);
      }
    }
  }
  for (const [ref, at] of served) if (at <= recent) served.delete(ref);
  counts.cleaned += deleted;
  event({ event: 'cleanup', deleted, kept, errors, seconds: (Date.now() - started) / 1000 });
};

if (CLEANUP_ON) {
  const run = () => cleanup().catch((e) => log(`cleanup failed: ${e.message}`));
  // shortcut: the first run comes a minute after start, when `served` is still empty, so a delta in
  // use past its age is deleted once after a restart and built again on the next request. Persist
  // `served` if such rebuilds ever cost too much.
  setTimeout(run, 60_000).unref();
  setInterval(run, CLEANUP_EVERY_MS).unref();
} else if (MAX_AGE_MS > 0) {
  log(`cleanup of old deltas is off: no token key at ${KEY_FILE}, or no key id at ${KID_FILE}`);
}

// ---- HTTP ----

const readPublicKey = () => crypto.createPublicKey(fs.readFileSync(PUBKEY_FILE));
try {
  readPublicKey(); // fail at startup, not on the first request
} catch (e) {
  console.error(`delta: cannot read the API token-auth certificate ${PUBKEY_FILE}: ${e.message}`);
  process.exit(1);
}

const send = (res, status, body) => {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://delta');
  if (url.pathname === '/ping') {
    return engine('GET', '/_ping').then(
      () => res.end('OK'),
      (e) => send(res, 503, { message: `engine: ${e.message}` }),
    );
  }
  // for a scraper on the internal network only: haproxy adds X-Forwarded-For to what it passes on
  if (url.pathname === '/metrics' && !req.headers['x-forwarded-for']) {
    res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4' });
    return res.end(metrics());
  }
  const started = Date.now();
  const supervisor = isSupervisor(req.headers['user-agent']);
  const client = supervisor ? 'supervisor' : req.headers['user-agent'];
  try {
    if (req.method !== 'GET' || !/^\/api\/v\d+\/delta$/.test(url.pathname)) return send(res, 404, { message: 'not found' });
    const src = url.searchParams.get('src');
    const dest = url.searchParams.get('dest');
    if (url.pathname !== '/api/v3/delta') {
      log(`v2 delta requested (${client}): only v3 is supported, set BALENA_SUPERVISOR_DELTA_VERSION=3`);
      const a = answer(supervisor, 'invalid');
      return send(res, a.status, a.body);
    }
    const a = await respond(
      supervisor,
      () =>
        decide({
          src,
          dest,
          authorization: req.headers.authorization,
          registry: REGISTRY,
          publicKey: readPublicKey,
          jobs,
          limiter,
          exists: existsInRegistry,
        }),
      log,
    );
    const key = `status="${a.status}",state="${a.state}"`;
    counts.requests.set(key, (counts.requests.get(key) ?? 0) + 1);
    if (CLEANUP_ON && a.state === 'ready') served.set(a.body.name, Date.now()); // only the cleanup empties it
    event({ event: 'request', status: a.status, result: a.state, why: a.why, src, dest, client, seconds: (Date.now() - started) / 1000 });
    send(res, a.status, a.body);
  } catch (e) {
    // last resort (respond() already maps errors): never 5xx, the Supervisor would retry forever
    log(`error: ${e.message}`);
    if (res.headersSent) return res.end();
    const a = answer(supervisor, 'failed');
    send(res, a.status, a.body);
  }
});

server.listen(PORT, () =>
  log(`delta server on :${PORT}, registry ${REGISTRY}, engine ${ENGINE_SOCKET}`),
);
// a stray rejection must not take the server down mid-build
process.on('unhandledRejection', (e) => log(`unhandled rejection: ${e?.message ?? e}`));
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => server.close(() => process.exit(0)));
