import {setTimeout as wait} from 'node:timers/promises';
import {directConfiguration,processBatch,verifyManifest} from '../api/nonstop-recovery-dry-run.js';

async function main() {
  const credentials = directConfiguration(process.env);
  const checkpointCount = await verifyManifest(credentials.storageKey);
  console.log('Sealed manifest verified. Existing checkpoints:',checkpointCount);
  let processed = 0;
  let failures = 0;
  while (true) {
    const result = await processBatch(credentials);
    if (result.state === 'worker_unavailable') {
      if (++failures >= 10) throw new Error('CHECKPOINT_STORAGE_UNAVAILABLE');
      await wait(Math.min(120000,5000*2**failures));
      continue;
    }
    failures = 0;
    if (result.processed) {
      processed += result.processed;
      if (processed % 50 === 0) console.log('Checkpoints persisted in this invocation:',processed);
    }
    if (result.state === 'complete') {
      console.log('Sealed manifest complete. New checkpoints:',processed);
      return;
    }
    if (result.state === 'provider_auth_required') throw new Error('NONSTOP_PROVIDER_AUTH_REQUIRED');
    if (result.state === 'paused') await wait(Math.max(60000,result.retryAfter*1000));
    else if (result.state === 'waiting') await wait(5000);
    else if (result.state === 'progress') await wait(500);
    else throw new Error('UNEXPECTED_RUNNER_STATE');
  }
}

await main().catch(error=>{
  const safe = new Set(['DIRECT_RUN_REQUIRES_ISOLATED_SUPABASE_URL','DIRECT_RUN_REQUIRES_SERVER_CREDENTIALS',
    'CHECKPOINT_STORAGE_UNAVAILABLE','NONSTOP_MANIFEST_MISMATCH','checkpoint_unavailable','NONSTOP_PROVIDER_AUTH_REQUIRED','UNEXPECTED_RUNNER_STATE']);
  console.error(safe.has(error.message) ? error.message : 'NONSTOP_DIRECT_RUN_FAILED');
  process.exitCode = 1;
});
