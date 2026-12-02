import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { readSaleDetail, saleModalities } from './nonstop-webhook.js';

const storage = 'https://vkfiwzdeoilbizffraxw.supabase.co';
const hash = value => createHash('sha256').update(value).digest('hex');
const secureEqual = (a,b) => timingSafeEqual(Buffer.from(hash(a)),Buffer.from(hash(b)));

function evidence(outcome) {
  const detail = outcome.detail;
  const description = typeof detail?.description === 'string' ? detail.description.trim() : null;
  const imageCount = Array.isArray(detail?.media?.images) ? detail.media.images.length : 0;
  const descriptionClass = !description ? (description === '' ? 'ausente_na_origem' : 'nao_verificada') : 'recuperavel';
  let decision = descriptionClass;
  if (outcome.http === 404) decision = 'referencia_nao_encontrada';
  else if (outcome.reason === 'unavailable') decision = 'imovel_indisponivel';
  else if (outcome.reason === 'modality_mismatch') decision = 'modalidade_divergente';
  else if (outcome.reason === 'identity_mismatch') decision = 'revisao_conflitante';
  else if (outcome.reason === 'requires_review') decision = 'exige_revisao_comercial';
  else if (outcome.reason) decision = 'erro_temporario';
  else if (!imageCount && !detail?.image) decision = 'imagens_indisponiveis';
  return {
    decision, descriptionClass, http:outcome.http ?? null, reason:outcome.reason ?? null,
    sourceRevision:detail?.updatedAt ?? null, modalities:detail ? saleModalities(detail) : null,
    transactionStatus:detail?.transactionStatus ?? null, imageCount,
    descriptionHash:description ? hash(description) : null, descriptionChars:description?.length ?? null,
    checkedAt:new Date().toISOString()
  };
}

function checkpointRpc(storageKey) {
  return async (name,args) => {
    const response = await fetch(storage+'/rest/v1/rpc/nonstop_recovery_'+name,{
      method:'POST',redirect:'error',headers:{apikey:storageKey,authorization:'Bearer '+storageKey,'content-type':'application/json'},
      body:JSON.stringify(args),signal:AbortSignal.timeout(7000)
    });
    if (!response.ok) throw new Error('checkpoint_unavailable');
    return response.json();
  };
}

export async function verifyManifest(storageKey) {
  const expected = 'e21ccb58a5d10b2b4a6785eeb1dee464691c2ba6fe7f7c46a0bb8b4990f3dd0f';
  const status = await checkpointRpc(storageKey)('manifest_status', {});
  if (status?.version !== 1 || status.total !== 3082 || status.actual_total !== 3082 ||
      status.sha256 !== expected || status.actual_sha256 !== expected ||
      !Number.isInteger(status.processed) || status.processed < 0 || status.processed > 3082) {
    throw new Error('NONSTOP_MANIFEST_MISMATCH');
  }
  return status.processed;
}

// Shared by the existing Preview endpoint and the direct runner.
export async function processBatch({storageKey,sourceToken}) {
  const rpc = checkpointRpc(storageKey);
  const owner = randomUUID();
  let claimed = false;
  let pauseSeconds = 0;
  try {
    const claim = await rpc('claim',{p_owner:owner});
    if (claim.state === 'waiting') return {state:'waiting'};
    claimed = true;
    if (claim.state === 'complete') return {state:'complete'};
    let processed = 0;
    for (const row of claim.rows) {
      if (processed) await wait(500);
      let latestRetryAfter = 0;
      const outcome = await readSaleDetail({id:row.external_id.slice(8),base36Id:row.code},sourceToken,{
        request:async (url,options) => {
          const response = await fetch(url,options);
          const value = response.headers.get('retry-after');
          if (value) {
            const seconds = Number(value);
            const delay = Number.isFinite(seconds) ? seconds : Math.ceil((Date.parse(value)-Date.now())/1000);
            if (Number.isFinite(delay)) latestRetryAfter = Math.max(latestRetryAfter,delay);
          }
          return response;
        }
      });
      if (outcome.pause) {
        pauseSeconds = Math.max(60,latestRetryAfter);
        return {state:outcome.reason==='authorization_failed'?'provider_auth_required':'paused',processed,retryAfter:pauseSeconds};
      }
      const saved = await rpc('checkpoint',{p_owner:owner,p_uuid:row.uuid,p_result:evidence(outcome)});
      if (!saved) throw new Error('lease_expired');
      processed++;
    }
    return {state:'progress',processed};
  } catch {
    return {state:'worker_unavailable'};
  } finally {
    if (claimed) await rpc('release',{p_owner:owner,p_pause_seconds:pauseSeconds}).catch(()=>{});
  }
}

export default async function handler(req,res) {
  res.setHeader('Cache-Control','no-store');
  if (process.env.VERCEL_ENV !== 'preview') return res.status(404).end();
  if (req.method !== 'POST') return res.status(405).end();
  const workerToken = process.env.NONSTOP_RECOVERY_WORKER_TOKEN;
  const provided = req.headers.authorization;
  if (!workerToken || typeof provided !== 'string' || !secureEqual(provided,'Bearer '+workerToken)) return res.status(401).end();
  const storageKey = process.env.NONSTOP_RECOVERY_ISOLATED_SERVICE_KEY;
  const sourceToken = process.env.NONSTOP_API_TOKEN;
  if (!storageKey || !sourceToken) return res.status(503).json({state:'configuration_required'});
  const result = await processBatch({storageKey,sourceToken});
  return res.status(result.state === 'worker_unavailable' ? 503 : 200).json(result);
}

export function directConfiguration(env) {
  if (env.SUPABASE_URL !== storage && env.SUPABASE_URL !== storage+'/') {
    throw new Error('DIRECT_RUN_REQUIRES_ISOLATED_SUPABASE_URL');
  }
  if (!env.SUPABASE_SECRET_KEY || !env.NONSTOP_API_TOKEN) {
    throw new Error('DIRECT_RUN_REQUIRES_SERVER_CREDENTIALS');
  }
  return {storageKey:env.SUPABASE_SECRET_KEY,sourceToken:env.NONSTOP_API_TOKEN};
}
