import { createHash } from 'node:crypto';
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { readSaleDetail, saleModalities } from '../api/nonstop-webhook.js';

const [manifest, directory, maxRowsArg = '100'] = process.argv.slice(2);
const maxRows = Number(maxRowsArg);
if (!manifest || !directory || !Number.isSafeInteger(maxRows) || maxRows < 1) {
  throw new Error('Uso: node scripts/nonstop-description-dry-run.mjs manifest.json checkpoint-dir [max-rows]');
}
const token = process.env.NONSTOP_API_TOKEN;
if (!token) throw new Error('NONSTOP_API_TOKEN indisponível no runtime');
const input = await readFile(manifest);
const rows = JSON.parse(input);
if (!Array.isArray(rows) || rows.some(row =>
  !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(row?.uuid) ||
  !/^nonstop:[a-f0-9]{24}$/.test(row?.external_id) ||
  !/^[A-Z0-9]+$/i.test(row?.code))) throw new Error('Manifesto inválido');
if (new Set(rows.map(row => row.uuid)).size !== rows.length ||
    new Set(rows.map(row => row.external_id)).size !== rows.length) throw new Error('Manifesto com identidades duplicadas');

const hash = value => createHash('sha256').update(value).digest('hex');
const root = resolve(directory);
await mkdir(root, { recursive: true, mode: 0o700 });
const lockPath = resolve(root, 'run.lock');
const lock = await open(lockPath, 'wx', 0o600);
const write = async (path, data) => {
  const temporary = path + '.tmp';
  const handle = await open(temporary, 'w', 0o600);
  try {
    await handle.writeFile(JSON.stringify(data) + '\n');
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temporary, path);
};
const readIfExists = path => readFile(path, 'utf8').then(JSON.parse).catch(error => {
  if (error.code === 'ENOENT') return null;
  throw error;
});

try {
  const manifestPath = resolve(root, 'manifest.json');
  const fingerprint = hash(input);
  const previous = await readIfExists(manifestPath);
  if (previous && previous.fingerprint !== fingerprint) throw new Error('O checkpoint pertence a outro manifesto');
  if (!previous) await write(manifestPath, { fingerprint, total: rows.length, schema: 1 });

  let processed = 0;
  let paused = false;
  const summary = {};
  for (const row of rows) {
    const path = resolve(root, row.uuid + '.json');
    let entry = await readIfExists(path);
    if (!entry && processed < maxRows && !paused) {
      if (processed) await wait(500);
      const started = Date.now();
      const outcome = await readSaleDetail({ id: row.external_id.slice(8), base36Id: row.code }, token);
      const detail = outcome.detail;
      const description = typeof detail?.description === 'string' ? detail.description.trim() : null;
      const descriptionClass = description === null ? 'nao_verificada'
        : description ? 'recuperavel' : 'ausente_na_origem';
      const decision = ({
        unavailable: 'imovel_indisponivel', modality_mismatch: 'modalidade_divergente',
        requires_review: 'exige_revisao', identity_mismatch: 'exige_revisao', incomplete_detail: 'exige_revisao',
      })[outcome.reason] ?? (outcome.reason ? 'falha_de_consulta' : descriptionClass);
      entry = {
        uuid: row.uuid, external_id: row.external_id, code: row.code, decision, descriptionClass,
        http: outcome.http ?? null, reason: outcome.reason ?? null, sourceRevision: detail?.updatedAt ?? null,
        modalities: detail ? saleModalities(detail) : null,
        transactionStatus: detail?.transactionStatus ?? null,
        imageCount: Array.isArray(detail?.media?.images) ? detail.media.images.length : null,
        featureCount: Array.isArray(detail?.features) ? detail.features.length : null,
        descriptionChars: description?.length ?? null, descriptionHash: description ? hash(description) : null,
        checkedAt: new Date().toISOString(), elapsedMs: Date.now() - started,
      };
      paused = Boolean(outcome.pause);
      if (!paused) await write(path, entry);
      processed += 1;
    }
    const state = entry?.decision ?? 'pendente';
    summary[state] = (summary[state] ?? 0) + 1;
    if (entry?.descriptionClass) {
      const key = 'descricao_' + entry.descriptionClass;
      summary[key] = (summary[key] ?? 0) + 1;
    }
  }
  console.log(JSON.stringify({ fingerprint, processed, paused, summary }));
} finally {
  await lock.close();
  await rm(lockPath);
}
