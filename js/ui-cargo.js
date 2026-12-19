import { state, sbRest, canManageRoute, getToday } from './state.js';
import { esc } from './utils.js';

export function cargoLoads(visits, driverId, day) {
  const loads = new Map();
  const add = (ids, wh, name) => {
    const warehouse = Number(wh);
    if (!Number.isSafeInteger(warehouse) || warehouse <= 0 || !Array.isArray(ids)) return;
    for (const raw of ids) {
      const id = Number(raw);
      if (!Number.isSafeInteger(id) || id <= 0) continue;
      if (!loads.has(id)) loads.set(id, new Map());
      loads.get(id).set(warehouse, name || loads.get(id).get(warehouse));
    }
  };
  for (const v of visits || []) if (v.kind === 'warehouse' && v.visit_date === day && Number(v.driver_id) === Number(driverId)) add(v.order_ids, v.warehouse_id, v.warehouse_name);
  if (state.activeRouteDate === day && Number(state.routeOwnerId) === Number(driverId)) {
    for (const s of state.builtRouteSteps || []) if (s.done && s.type === 'warehouse') add(s.orderIds || [s.orderId], s.warehouseId);
  }
  return loads;
}
export function cargoRows(loads, orders) {
  const byId = new Map((orders || []).map(o => [Number(o.id), o]));
  const names = new Map((state.warehouses || []).map(w => [Number(w.id), w.name]));
  const rows = [];
  for (const [id, loaded] of loads) {
    const o = byId.get(id);
    const pickup = o && (o.address === '__WAREHOUSE_PICKUP__' || String(o.address || '').startsWith('📦 Забор со склада'));
    const required = [...new Set((o?.warehouse_ids || []).map(Number))];
    const warehouses = [...loaded].map(([wh, name]) => ({ id: wh, name: names.get(wh) || name || 'Склад №' + wh }));
    const missing = required.filter(wh => !loaded.has(wh));
    let check = '';
    if (!o) check = 'Задача недоступна';
    else if (o.status === 'cancelled' || o.problem === 'refused') check = 'Отказ клиента';
    else if (o.archived_at) check = 'Задача в архиве';
    else if (o.postponed_until && String(o.postponed_until) > String(getToday())) check = 'Доставка перенесена';
    else if (warehouses.some(w => !required.includes(w.id))) check = 'Изменились склады';
    rows.push({ id, warehouses, check, note: o?.note || '', type: pickup && !o.np_send ? 'На завтра' : pickup ? 'Новая почта' : 'Доставка', destination: pickup ? '' : [o?.client_name, o?.address].filter(Boolean).join(' · '), missing: missing.map(wh => names.get(wh) || 'Склад №' + wh) });
  }
  return rows;
}
export function cargoHtml(rows, byWarehouse) {
  const onboard = rows.filter(r => !r.check);
  const review = rows.filter(r => r.check);
  const groups = new Map();
  for (const row of onboard) for (const w of row.warehouses) {
    if (!groups.has(w.id)) groups.set(w.id, { name: w.name, orders: [] });
    groups.get(w.id).orders.push(row);
  }
  const summary = '<div class="card cargo-counts">' + [[onboard.length,'Заказов'],[groups.size,'Складов'],[review.length,'Проверить']].map(([n,l]) => '<div><strong>'+n+'</strong>'+l+'</div>').join('') + '</div>';
  const card = r => '<div class="card"><article class="cargo-order"><strong>Заказ №'+esc(r.id)+'</strong>'+ (r.note ? esc(r.note) : '') + r.warehouses.map(w => esc(w.name)).join('') + '</article></div>';
  return summary + (review.length ? '<h2>Проверить · '+review.length+'</h2>'+review.map(card).join('') : '') + (onboard.length ? '<h2>В машине · '+onboard.length+'</h2>'+onboard.map(card).join('') : '<div class="card empty-state">Нет подтверждённых заказов в машине</div>');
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
  if (node) { node.textContent = text; node.classList?.toggle?.('error', error); }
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
  if (!id) { ++requestSeq; cargoSnapshot = []; render([]); return; }
  if (!el('screen-cargo')?.classList.contains('active')) return;
  const seq = ++requestSeq;
  setStatus('Загрузка…');
  try {
    const rows = await sbRest(cargoQuery(id));
    if (seq !== requestSeq) return;
    cargoSnapshot = rows || [];
    render();
    setStatus('Синхронизировано');
    if (el('cargo-log')?.open) refreshLog();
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
    if (el("cargo-product-search").value.trim() !== q) return;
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
    document.dispatchEvent(new CustomEvent('cargo-toast',{detail:'Товар создан'}));
  } catch (error) { setStatus('Товар уже существует или недоступен: ' + error.message, true); }
}

function chooseProduct(product) {
  if (!product) return;
  el('cargo-product-id').value = product.id;
  el('cargo-name').value = product.name || '';
  el('cargo-sku').value = product.sku || '';
  el('cargo-product-results').innerHTML = '';
}

let pendingLoad, loading = false;
async function addCargo() {
  if (loading) return;
  const id = activeDriver();
  const productId = Number(el('cargo-product-id')?.value);
  const quantity = Number(el('cargo-quantity')?.value || 1);
  if (!id || !productId || !Number.isFinite(quantity) || quantity <= 0) return setStatus('Выберите товар и положительное количество', true);
  const args = {p_driver:id,p_product:productId,p_qty:quantity,p_order:Number(el('cargo-order').value)||null,p_warehouse:Number(el('cargo-warehouse').value)||null};
  const signature = JSON.stringify(args);
  if (pendingLoad?.signature !== signature) pendingLoad = {signature,key:crypto.randomUUID()};
  loading = true;
  el('cargo-add-btn').disabled = true;
  try {
    await sbRest('rpc/load_cargo_once',{method:'POST',body:JSON.stringify({...args,p_key:pendingLoad.key})});
    pendingLoad = null;
    for (const field of ['product-id','product-search','sku','name']) el('cargo-'+field).value = '';
     el('cargo-quantity').value = 1; document.dispatchEvent(new CustomEvent('cargo-toast',{detail:'Товар добавлен в машину'})); await refreshCargo();
  } catch (error) { setStatus('Не удалось добавить товар: ' + error.message, true); }
  finally { loading = false; el('cargo-add-btn').disabled = false; }
}

async function changeCargo(id, operation) {
  const row = cargoSnapshot.find(r => Number(r.id) === Number(id));
  if (!row || row._busy) return;
  row._busy = true;
  const next = operation === 'minus' ? Number(row.quantity) - 1 : null;
  if (next !== null && next < 0) { row._busy = false; return; }
  const rpcOperation = operation === 'minus' ? 'adjust' : operation;
  try {
    await sbRest('rpc/apply_cargo_operation', {
      method: 'POST',
      body: JSON.stringify({
        p_idempotency_key: crypto.randomUUID(),
        p_cargo_id: Number(id),
        p_operation: rpcOperation,
        p_quantity: next,
        p_reason: operation === 'minus' ? 'Ручная корректировка' : null
      })
    });
    await refreshCargo();
  } catch (error) {
    setStatus('Операция не выполнена: ' + error.message, true);
    row._busy = false;
  }
}

export function setCargoView(value) { mode = value; render(); }
async function refreshLog() {
  const body = el('cargo-log-body');
  const driver = activeDriver();
  if (!body || !driver || !el('cargo-log').open) return;
  const labels = {load:'Загрузка',deliver:'Доставка',return:'Возврат',adjust:'Корректировка',remove:'Списание'};
  body.textContent = 'Загрузка…';
  try {
    const entries = await sbRest('cargo_movements?select=created_at,operation,actor_id,quantity_before,quantity_after,products(name,sku)&driver_id=eq.'+driver+'&order=created_at.desc&limit=50');
    if (driver !== activeDriver()) return;
    body.replaceChildren(...entries.map(m => {
      const line = document.createElement('p');
      line.textContent = [new Date(m.created_at).toLocaleString('ru-RU'),labels[m.operation] || m.operation,m.products?.name,m.products?.sku,m.quantity_before+' → '+m.quantity_after,'Исполнитель '+(m.actor_id || 'не указан')].filter(Boolean).join(' · ');
      return line;
    }));
    if (!entries.length) body.textContent = 'Операций пока нет';
  } catch { body.textContent = 'Не удалось получить историю. Откройте её повторно.'; }
}

export function initCargoMemory() {
  el('cargo-log')?.addEventListener('toggle', refreshLog);
  for (const field of ['cargo-sku','cargo-name']) el(field)?.addEventListener('input', () => {
    el('cargo-product-id').value = '';
  });
  const input = el('cargo-product-search');
  input?.addEventListener('input', () => { if(el('cargo-product-id').value) for(const f of ['product-id','sku','name']) el('cargo-'+f).value=''; clearTimeout(queryTimer); queryTimer = setTimeout(() => searchProducts(input.value), 350); });
  el('cargo-add-btn')?.addEventListener('click', addCargo);
  el('cargo-list')?.addEventListener('click', e => { const b = e.target.closest('[data-cargo-act]'); if (b) changeCargo(b.dataset.id, b.dataset.cargoAct); });
}
