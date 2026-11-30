import assert from 'node:assert/strict';
import test from 'node:test';
import { hydrateSalePage, normalizeProperty, readSaleDetail } from './nonstop-webhook.js';

const card = { id: 'source-id', base36Id: 'A1' };
const other = { id: 'other-id', base36Id: 'B2' };
const detail = {
  id: card.id, description: 'Descrição da origem', availableFor: ['VENDA'],
  transactionStatus: 'SEM_OBSERVACOES', updatedAt: '2026-11-30T13:30:00Z',
};
const ok = value => ({ ok: true, status: 200, json: async () => value });
const wait = async () => {};

test('preserva descrição, modalidade e revisão da ficha', async () => {
  const result = await readSaleDetail(card, 'fixture', {
    request: async (url, options) => {
      assert.equal(url.pathname, '/api/unstable/imoveis/A1');
      assert.equal(options.redirect, 'error');
      return ok(detail);
    },
  });
  const row = normalizeProperty(result.property);
  assert.equal(row.external_id, 'nonstop:source-id');
  assert.equal(row.raw_data.description, detail.description);
  assert.equal(row.raw_data.provider_updated_at, detail.updatedAt);
  assert.deepEqual(row.raw_data.available_for, ['VENDA']);
});

test('isola identidade divergente e mantém o vizinho da mesma página', async () => {
  const results = await hydrateSalePage([other, card], 'fixture', { request: async () => ok(detail), wait });
  assert.equal(results[0].reason, 'identity_mismatch');
  assert.equal(results[1].property.id, card.id);
});

test('distingue descrição ausente no payload de texto explicitamente vazio', async () => {
  const missing = await readSaleDetail(card, 'fixture', { request: async () => ok({ ...detail, description: undefined }) });
  const empty = await readSaleDetail(card, 'fixture', { request: async () => ok({ ...detail, description: '' }) });
  assert.equal(missing.reason, 'incomplete_detail');
  assert.equal(empty.property.description, '');
});

test('aguarda Retry-After antes da nova tentativa', async () => {
  const waits = [];
  let attempts = 0;
  const result = await readSaleDetail(card, 'fixture', {
    wait: async ms => { waits.push(ms); },
    request: async () => ++attempts === 1
      ? { ok: false, status: 429, headers: new Headers({ 'Retry-After': '2' }) }
      : ok(detail),
  });
  assert.deepEqual(waits, [2000]);
  assert.ok(result.property);
});

test('interrompe novos detalhes após pausa exigida pelo provedor', async () => {
  let attempts = 0;
  const results = await hydrateSalePage([card, other, { id: 'third', base36Id: 'C3' }], 'fixture', {
    wait,
    request: async () => {
      attempts += 1;
      return { ok: false, status: 429, headers: new Headers({ 'Retry-After': '60' }) };
    },
  });
  assert.equal(attempts, 2);
  assert.equal(results[2].reason, 'deferred_provider_pause');
});

test('separa indisponibilidade e divergência de modalidade', async () => {
  const status = async availableFor => (await readSaleDetail(card, 'fixture', {
    request: async () => ok({ ...detail, availableFor }),
  })).reason;
  assert.equal(await status(['INDISPONIVEL']), 'unavailable');
  assert.equal(await status(['LOCACAO']), 'modality_mismatch');
});

test('usa a presença observada no feed de venda quando o detalhe omite modalidades', async () => {
  const request = async () => ok({ ...detail, availableFor: undefined });
  assert.equal((await readSaleDetail(card, 'fixture', { request })).reason, 'requires_review');
  const result = await readSaleDetail(card, 'fixture', { request, saleListed: true });
  assert.deepEqual(result.property.availableFor, ['VENDA']);
  assert.equal(result.detail.availableFor, undefined);
});

test('lê as modalidades no objeto available fornecido pela API real', async () => {
  const read = async available => await readSaleDetail(card, 'fixture', {
    saleListed: true,
    request: async () => ok({ ...detail, availableFor: undefined, available }),
  });
  assert.deepEqual((await read({ sale: true, longStay: true })).property.availableFor, ['VENDA', 'LOCACAO']);
  assert.equal((await read({ sale: false, longStay: true })).reason, 'modality_mismatch');
  assert.equal((await read({ sale: false, longStay: false })).reason, 'unavailable');
  assert.equal((await read({ sale: true })).reason, 'requires_review');
});
