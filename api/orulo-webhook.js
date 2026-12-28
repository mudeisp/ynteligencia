import { createHmac, timingSafeEqual } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import coreHandler from '../lib/orulo-webhook-core.js';
import { withOruloFloorPlans } from '../orulo-floor-plans-runtime.js';

// Observation only. Never use this result to accept/reject legacy ingestion.
const CAP = 64 * 1024;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;

// Vercel's Node request helpers keep an independent req.body parser and
// replay the original bytes via data/end listeners. Never replace req.body.
function captureRaw(req, timeoutMs = 250) {
  if (Buffer.isBuffer(req.rawBody)) return Promise.resolve(req.rawBody.length <= CAP ? req.rawBody : null);
  if (typeof req.on !== 'function') return Promise.resolve(null);
  return new Promise(resolve => {
    let chunks = [], count = 0, done = false;
    const timer = setTimeout(() => finish(null), timeoutMs);
    function finish(value) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      chunks = [];
      resolve(value);
    }
    try {
      req.on('data', chunk => {
        if (done) return;
        try {
          const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          count += bytes.length;
          if (count > CAP) { finish(null); return; }
          chunks.push(bytes);
        } catch { finish(null); }
      });
      req.on('end', () => { if (!done) finish(Buffer.concat(chunks, count)); });
      req.on('error', () => finish(null));
    } catch { finish(null); }
  });
}

function headerValues(headers, now) {
  const ts = headers?.['x-orulo-timestamp'];
  const signature = headers?.['x-orulo-signature'];
  const eventId = headers?.['x-orulo-event-id'];
  if (typeof ts !== 'string' || !/^\d{10}$/.test(ts) ||
      Math.abs(now - Number(ts)*1000) > 300_000 ||
      typeof signature !== 'string' || !/^v1=[0-9a-f]{64}$/i.test(signature) ||
      typeof eventId !== 'string' || !UUID.test(eventId)) return null;
  return { ts, signature, eventId: eventId.toLowerCase() };
}

export function verifyObservation({ raw, headers, body, key, now = Date.now() }) {
  if (!key) return { state: 'key_missing' };
  const values = headerValues(headers, now);
  if (!values) return { state: 'signature_invalid_or_missing' };
  if (!Buffer.isBuffer(raw) || raw.length > CAP) return { state: 'raw_unavailable' };
  const expected = createHmac('sha256', key).update(values.ts + '.').update(raw).digest();
  if (!timingSafeEqual(expected, Buffer.from(values.signature.slice(3), 'hex'))) {
    return { state: 'signature_invalid_or_missing' };
  }
  let parsed;
  try { parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)); }
  catch { return { state: 'invalid_event' }; }
  if (!isDeepStrictEqual(parsed, body)) return { state: 'body_mismatch' };
  const building = parsed?.properties?.building_id;
  const status = parsed?.properties?.status;
  if (parsed?.name !== 'BUILDING_UPDATE' ||
      !(Number.isSafeInteger(building) || (typeof building === 'string' && SAFE_ID.test(building))) ||
      !['active', 'removed'].includes(status)) return { state: 'out_of_scope' };
  return { state: 'verified', eventId: values.eventId, buildingId: String(building), status };
}

export async function observe(req, { key = process.env.ORULO_WEBHOOK_SIGNING_SECRET, now = Date.now(), capture = captureRaw } = {}) {
  if (req.method !== 'POST') return null;
  try {
    if (!key) return { state: 'key_missing' };
    if (!headerValues(req.headers, now)) return { state: 'signature_invalid_or_missing' };
    // The old handler already accesses this getter; it remains untouched.
    const body = req.body;
    const raw = await capture(req);
    return verifyObservation({ raw, headers: req.headers, body, key, now });
  } catch {
    return { state: 'observation_error' };
  }
}

export async function runObserved(req, res, run, options = {}) {
  if (req.method === 'POST') {
    try {
      const observation = await observe(req, options);
      if (observation) (options.log || console.info)('ORULO_HMAC_OBSERVATION', JSON.stringify(observation));
    } catch { /* Never block or change legacy processing because of observation. */ }
  }
  return run(req, res);
}

export default async function handler(req, res) {
  // No test routes, queue writes, new database credentials or target changes.
  if (process.env.VERCEL_ENV !== 'production') {
    return withOruloFloorPlans(() => coreHandler(req, res));
  }
  return runObserved(req, res, (request, response) =>
    withOruloFloorPlans(() => coreHandler(request, response)));
}
