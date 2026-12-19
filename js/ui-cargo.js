import { state, sbRest, canManageRoute, getToday, showToast } from './state.js';
import { esc } from './utils.js';

export function cargoLoads(visits, driverId, day) {
  const loads = new Map();
  for (const v of visits || []) {
    if (v.kind !== 'warehouse' || v.visit_date !== day || Number(v.driver_id) !== Number(driverId)) continue;
    for (const id of (v.order_ids || []).map(Number)) {
      if (!loads.has(id)) loads.set(id, new Map());
      loads.get(id).set(Number(v.warehouse_id), v.warehouse_name || '');
    }
  }
  return loads;
}
export function cargoRows(loads, orders) {
  const byId = new Map((orders || []).map(o => [Number(o.id), o]));
  return [...loads].map(([id, warehouses]) => ({
    id, warehouses: [...warehouses].map(([warehouseId, name]) => ({ id: warehouseId, name })),
    destination: byId.get(id)?.address || '', note: byId.get(id)?.note || '', check: ''
  }));
}
export function cargoHtml(rows) {
  if (!rows?.length) return '<div class="card empty-state">В машине пока нет товаров</div>';
  return rows.map(r => '<article class="cargo-order"><strong>Заказ №' + esc(r.id) + '</strong></article>').join('');
}

let mode = 'product';
let queryTimer;
let requestSeq = 0;
let cargoSnapshot = [];

const driverId = () => Number(state.currentUser?.telegram_id);
const activeDriver = () => driverId() > 0 && canManageRoute() ? driverId() : 0;

function el(id) { return document.getElementById(id); }
function setStatus(text, error = false) {
  const node = el('cargo-status');
  if (node) { node.textContent = text; node.classList.toggle('error', error); }
}

function cargoQuery(id) {
  return 'cargo_items?select=id,product_id,quantity,warehouse_id,order_id,status,loaded_at,products(id,sku,name),warehouses(id,name),orders(id,note,address)&driver_id=eq.' + id + '&status=eq.loaded&order=updated_at.desc';
}

function rowHtml(row) {
  const p = row.products || {};
  const warehouse = row.warehouses?.name || 'Без склада';
  const order = row.orders?.id ? 'Заказ №' + row.orders.id : 'Без заказа';
  return '<article class="cargo-product card" data-cargo-id="' + row.id + '">' +
    '<div class="cargo-line"><strong>' + esc(p.name || 'Без названия') + '</strong><span class="tag tag-blue">' + esc(p.sku || 'без артикула') + '</span></div>' +
    '<div class="cargo-meta">' + esc(String(row.quantity)) + ' шт · ' + esc(warehouse) + ' · ' + esc(order) + '</div>' +
    '<div class="cargo-meta muted">' + new Date(row.loaded_at).toLocaleString('ru-RU') + '</div>' +
    '<div class="cargo-actions"><button type="button" data-cargo-act="minus" data-id="' + row.id + '">−1</button><button type="button" data-cargo-act="deliver" data-id="' + row.id + '">Доставлено</button><button type="button" data-cargo-act="return" data-id="' + row.id + '">Вернуть</button></div>' +
    '</article>';
}

function render(rows = cargoSnapshot) {
  const list = el('cargo-list');
  if (!list) return;
  const total = rows.reduce((n, r) => n + Number(r.quantity || 0), 0);
  const products = new Set(rows.map(r => r.product_id)).size;
  list.innerHTML = '<div class="card cargo-counts"><div><strong>' + total + '</strong>единиц</div><div><strong>' + products + '</strong>позиций</div><div><strong>' + rows.length + '</strong>строк</div></div>' +
    (rows.length ? rows.map(rowHtml).join('') : '<div class="card empty-state">В машине пока нет товаров</div>');
}

export async function refreshCargo() {
  const id = activeDriver();
  if (!el('screen-cargo')?.classList.contains('active') || !id) { cargoSnapshot = []; render([]); return; }
  const seq = ++requestSeq;
  setStatus('Загрузка…');
  try {
    const rows = await sbRest(cargoQuery(id));
    if (seq !== requestSeq) return;
    cargoSnapshot = rows || [];
    render();
    setStatus('Синхронизировано');
  } catch (error) {
    if (seq !== requestSeq) return;
    setStatus('Не удалось загрузить груз: ' + error.message, true);
  }
}

async function searchProducts(value) {
  const q = value.trim();
  const box = el('cargo-product-results');
  if (!box) return;
  if (!q) { box.innerHTML = ''; return; }
  try {
    const encoded = encodeURIComponent('(sku.ilike.*' + q + '*,name.ilike.*' + q + '*)');
    const found = await sbRest('products?select=id,sku,name&is_active=eq.true&or=' + encoded + '&limit=8');
    box.innerHTML = (found || []).map(p => '<button type="button" class="cargo-suggestion" data-product-id="' + p.id + '">' + esc(p.sku || 'без артикула') + ' · ' + esc(p.name || 'без названия') + '</button>').join('') ||
      '<button type="button" class="cargo-suggestion cargo-create">＋ Создать товар «' + esc(q) + '»</button>';
    box.querySelectorAll('[data-product-id]').forEach(b => b.onclick = () => chooseProduct(found.find(p => String(p.id) === b.dataset.productId)));
    box.querySelector('.cargo-create')?.addEventListener('click', () => createProduct(q));
  } catch (error) { setStatus('Поиск недоступен: ' + error.message, true); }
}

async function createProduct(value) {
  const sku = el('cargo-sku')?.value.trim() || '';
  const name = el('cargo-name')?.value.trim() || value;
  if (!sku && !name) return setStatus('Укажите артикул или название', true);
  try {
    const rows = await sbRest('products', { method: 'POST', headers: { Prefer: 'return=representation' }, body: JSON.stringify([{ sku: sku || null, name: name || null, created_by: driverId() }]) });
    chooseProduct(rows?.[0]);
    showToast('Товар создан');
  } catch (error) { setStatus('Товар уже существует или недоступен: ' + error.message, true); }
}

function chooseProduct(product) {
  if (!product) return;
  el('cargo-product-id').value = product.id;
  el('cargo-name').value = product.name || '';
  el('cargo-sku').value = product.sku || '';
  el('cargo-product-results').innerHTML = '';
}

async function addCargo() {
  const id = activeDriver();
  const productId = Number(el('cargo-product-id')?.value);
  const quantity = Number(el('cargo-quantity')?.value || 1);
  if (!id || !productId || !Number.isFinite(quantity) || quantity <= 0) return setStatus('Выберите товар и положительное количество', true);
  const key = crypto.randomUUID();
  try {
    const payload = [{ driver_id: id, product_id: productId, quantity, warehouse_id: Number(el('cargo-warehouse')?.value) || null, order_id: Number(el('cargo-order')?.value) || null }];
    const rows = await sbRest('cargo_items', { method: 'POST', headers: { Prefer: 'return=representation' }, body: JSON.stringify(payload) });
    await sbRest('cargo_movements', { method: 'POST', body: JSON.stringify([{ idempotency_key: key, actor_id: id, driver_id: id, product_id: productId, operation: 'load', quantity_before: 0, quantity_after: quantity, quantity_delta: quantity, warehouse_id: payload[0].warehouse_id, order_id: payload[0].order_id }]) });
    chooseProduct(null); el('cargo-quantity').value = 1; showToast('Товар добавлен в машину'); await refreshCargo();
  } catch (error) { setStatus('Не удалось добавить товар: ' + error.message, true); }
}

async function changeCargo(id, operation) {
  const row = cargoSnapshot.find(r => Number(r.id) === Number(id));
  if (!row || row._busy) return;
  row._busy = true;
  const next = operation === 'minus' ? Number(row.quantity) - 1 : 0;
  if (next < 0) { row._busy = false; return; }
  const status = operation === 'deliver' ? 'delivered' : operation === 'return' ? 'returned' : next === 0 ? 'removed' : 'loaded';
  try {
    await sbRest('cargo_items?id=eq.' + id, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ quantity: next, status, updated_at: new Date().toISOString() }) });
    await sbRest('cargo_movements', { method: 'POST', body: JSON.stringify([{ idempotency_key: crypto.randomUUID(), actor_id: driverId(), driver_id: driverId(), product_id: row.product_id, operation: operation === 'deliver' ? 'deliver' : operation === 'return' ? 'return' : 'adjust', quantity_before: row.quantity, quantity_after: next, quantity_delta: next - row.quantity, order_id: row.order_id, warehouse_id: row.warehouse_id }]) });
    await refreshCargo();
  } catch (error) { setStatus('Операция не выполнена: ' + error.message, true); row._busy = false; }
}

export function setCargoView(value) { mode = value; render(); }
export function initCargoMemory() {
  const input = el('cargo-product-search');
  input?.addEventListener('input', () => { clearTimeout(queryTimer); queryTimer = setTimeout(() => searchProducts(input.value), 350); });
  el('cargo-add-btn')?.addEventListener('click', addCargo);
  el('cargo-list')?.addEventListener('click', e => { const b = e.target.closest('[data-cargo-act]'); if (b) changeCargo(b.dataset.id, b.dataset.cargoAct); });
}
