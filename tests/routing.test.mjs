import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  haversineDist, isPickupOnlyTask, normalizeUaPhone, escapeHtml,
  isDriverStale, findOrphanOrders, splitIntoLinkedChunks, PICKUP_MARKER
} from '../js/routing.js';

test('haversine: ~0 for same point, plausible for Kyiv–Obolon', () => {
  assert.equal(haversineDist(50.45, 30.52, 50.45, 30.52), 0);
  const d = haversineDist(50.5205, 30.4675, 50.4501, 30.5234);
  assert.ok(d > 5 && d < 10, `got ${d}`);
});

test('pickup detection by marker and by legacy prefix', () => {
  assert.equal(isPickupOnlyTask({ address: PICKUP_MARKER }), true);
  assert.equal(isPickupOnlyTask({ address: '📦 Забор со склада (на завтра)' }), true);
  assert.equal(isPickupOnlyTask({ address: 'Героїв Сталінграда, 12' }), false);
  assert.equal(isPickupOnlyTask(null), false);
});

test('phone normalization', () => {
  assert.equal(normalizeUaPhone('067 123 45 67'), '+380671234567');
  assert.equal(normalizeUaPhone('380671234567'), '+380671234567');
  assert.equal(normalizeUaPhone('671234567'), '+380671234567');
  assert.equal(normalizeUaPhone(''), '');
});

test('escapeHtml blocks injected markup from DB fields', () => {
  const out = escapeHtml('<img src=x onerror="alert(1)">');
  assert.ok(!out.includes('<img'));
  assert.ok(!out.includes('"alert'));
  assert.equal(escapeHtml(null), '');
  assert.equal(escapeHtml("O'Brien & Co"), 'O&#39;Brien &amp; Co');
});

test('stale driver detection', () => {
  const now = Date.parse('2026-12-06T10:00:00Z');
  assert.equal(isDriverStale({ updated_at: '2026-12-06T09:59:30Z' }, now), false);
  assert.equal(isDriverStale({ updated_at: '2026-12-06T09:50:00Z' }, now), true);
  assert.equal(isDriverStale({ updated_at: 'garbage' }, now), true);
});

test('orphan orders: warehouse was deleted', () => {
  const warehouses = [{ id: 1 }, { id: 2 }];
  const orders = [
    { id: 10, warehouse_ids: [1] },
    { id: 11, warehouse_ids: [1, 99] }, // склад 99 удалён
    { id: 12, warehouse_ids: [] },
  ];
  assert.deepEqual(findOrphanOrders(orders, warehouses).map(o => o.id), [11]);
});

test('google links: consecutive chunks share one point', () => {
  const steps = Array.from({ length: 20 }, (_, i) => ({ i }));
  const chunks = splitIntoLinkedChunks(steps, 9);
  for (let c = 0; c < chunks.length - 1; c++) {
    assert.equal(chunks[c].at(-1), chunks[c + 1][0], `chunk ${c} must end where ${c + 1} starts`);
  }
  assert.equal(chunks.at(-1).at(-1), steps.at(-1));
  assert.ok(chunks.every(ch => ch.length <= 9));
});

test('google links: small and empty inputs', () => {
  assert.deepEqual(splitIntoLinkedChunks([], 9), []);
  assert.equal(splitIntoLinkedChunks([{ i: 0 }], 9).length, 1);
  assert.equal(splitIntoLinkedChunks(Array.from({ length: 9 }, (_, i) => i), 9).length, 1);
});
