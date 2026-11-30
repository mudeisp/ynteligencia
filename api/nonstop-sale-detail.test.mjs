import assert from 'node:assert/strict';
import test from 'node:test';
import { hydrateSalePage, normalizeProperty } from './nonstop-webhook.js';

const card = { id: 'source-id', base36Id: 'A1', title: 'Título resumido' };
const detail = {
  id: card.id,
  title: 'Título do detalhe',
  description: 'Descrição original do fornecedor',
  availableFor: ['VENDA'],
  updatedAt: '2026-11-30T13:30:00Z',
};
const respond = data => async () => ({ ok: true, json: async () => data });

test('normaliza descrição e revisão do detalhe em vez do cartão', async () => {
  const [property] = await hydrateSalePage([card], 'fixture', async (url, options) => {
    assert.equal(url.href, 'https://www.usenonstop.com/api/unstable/imoveis/A1');
    assert.equal(options.redirect, 'error');
    return { ok: true, json: async () => detail };
  });
  const row = normalizeProperty(property);
  assert.equal(row.external_id, 'nonstop:source-id');
  assert.equal(row.raw_data.description, detail.description);
  assert.equal(row.raw_data.provider_updated_at, detail.updatedAt);
  assert.deepEqual(row.raw_data.available_for, ['VENDA']);
});

test('rejeita detalhe de outro imóvel', async () => {
  await assert.rejects(
    hydrateSalePage([card], 'fixture', respond({ ...detail, id: 'other-id' })),
    /identidade de venda divergente/,
  );
});

test('rejeita cartão ou resposta parcial sem descrição', async () => {
  await assert.rejects(
    hydrateSalePage([card], 'fixture', respond({ ...detail, description: undefined })),
    /detalhe de venda incompleto/,
  );
});

test('não usa o cartão quando o detalhe falha', async () => {
  await assert.rejects(
    hydrateSalePage([card], 'fixture', async () => ({ ok: false, status: 503 })),
    /503/,
  );
});

test('aceita uma descrição explicitamente vazia em detalhe válido', async () => {
  const [property] = await hydrateSalePage([card], 'fixture', respond({ ...detail, description: '' }));
  assert.equal(property.description, '');
});
