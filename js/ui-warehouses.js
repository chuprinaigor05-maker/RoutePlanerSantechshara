import { state, sbRest, haptic, canManageWarehouses } from './state.js';
import { esc, toNumber, isValidLatLng, normalizeUaPhone } from './utils.js';
import { renderWarehousesOnMap } from './ui-map.js';
import { renderOrderWarehouseChips } from './ui-orders.js';
import { CONFIG } from './config.js';

export function populateStartSelect() {
  const sel = document.getElementById('start-point-select');
  if (!sel) return;
  const currentVal = sel.value;
  sel.innerHTML = `
    <option value="gps">📡 Моя текущая геопозиция (GPS)</option>
    <option value="default">🏠 ${esc(CONFIG.DEFAULT_START.label)}</option>
    ${state.warehouses.map(w => `<option value="wh_${Number(w.id)}">🏭 Старт со склада: ${esc(w.name)}</option>`).join('')}
  `;
  if ([...sel.options].some(o => o.value === currentVal)) sel.value = currentVal;
}

export async function loadWarehouses() {
  const data = await sbRest('warehouses?select=*&order=id.asc');
  state.warehouses = data || [];
  const countEl = document.getElementById('wh-count-tab');
  if (countEl) countEl.textContent = state.warehouses.length;
  renderWarehousesList();
  renderWarehousesOnMap();
  renderOrderWarehouseChips();
  populateStartSelect();
}

export function renderWarehousesList() {
  const query = (document.getElementById('wh-search')?.value || '').toLowerCase().trim();
  const listEl = document.getElementById('warehouses-list');
  if (!listEl) return;

  const isAdmin = canManageWarehouses();

  const filtered = state.warehouses.filter(w =>
    (w.name || '').toLowerCase().includes(query) ||
    (w.phone || '').toLowerCase().includes(query) ||
    (w.note || '').toLowerCase().includes(query)
  );

  const readOnlyNotice = !isAdmin
    ? '<div style="font-size:12px; color:#6b7280; background:rgba(128,128,128,0.08); padding:8px 12px; border-radius:8px; margin-bottom:10px;">🔒 База складов в режиме просмотра (редактирование доступно только администратору)</div>'
    : '';

  if (filtered.length === 0) {
    listEl.innerHTML = readOnlyNotice + '<div style="text-align:center; color:#888; font-size:13px; padding:20px;">Склады не найдены.</div>';
    return;
  }

  listEl.innerHTML = readOnlyNotice + filtered.map(w => {
    const id = Number(w.id);
    const phone = normalizeUaPhone(w.phone);
    const adminBtns = isAdmin
      ? `<button type="button" class="wh-btn wh-btn-edit" data-act="editWh" data-id="${id}">✏️ Изм.</button>
         <button type="button" class="wh-btn wh-btn-del" data-act="deleteWh" data-id="${id}">🗑️</button>`
      : '';

    let npLabel = '🏭 ';
    if (w.is_np) npLabel = w.is_np_cargo === true ? '📮 Новая почта (крупногабарит): ' : '📮 Новая почта: ';

    return `
      <div class="wh-item">
        <div class="wh-name">${npLabel}${esc(w.name)}</div>
        ${w.note ? `<div class="wh-note-badge">🔑 ${esc(w.note)}</div>` : ''}
        ${w.phone ? `
          <div class="wh-phone-row">
            <span class="wh-phone-text">📞 ${esc(w.phone)}</span>
            <button type="button" class="wh-copy-btn" data-act="copy" data-text="${esc(phone || w.phone)}">📋 Копировать</button>
          </div>` : ''}
        <div class="wh-meta">🌐 ${esc(w.lat)}, ${esc(w.lng)}</div>
        <div class="wh-actions">
          <button type="button" class="wh-btn wh-btn-map" data-act="focus" data-lat="${esc(w.lat)}" data-lng="${esc(w.lng)}">📍 Карта</button>
          <button type="button" class="wh-btn wh-btn-nav" data-act="openNav" data-lat="${esc(w.lat)}" data-lng="${esc(w.lng)}">🧭 Ехать</button>
          ${adminBtns}
        </div>
      </div>`;
  }).join('');
}

const UA_BOUNDS = { latMin: 44, latMax: 53, lngMin: 22, lngMax: 41 };

export async function saveWarehouse() {
  if (!canManageWarehouses()) {
    alert('Недостаточно прав: изменять список складов может только администратор.');
    return;
  }

  const editId = document.getElementById('wh-edit-id').value;
  const name = document.getElementById('wh-name').value.trim();
  const phone = document.getElementById('wh-phone').value.trim();
  const coordsRaw = document.getElementById('wh-coords').value.trim();
  const note = document.getElementById('wh-note').value.trim();
  const isNp = document.getElementById('wh-is-np')?.checked === true;
  const isNpCargo = isNp && document.getElementById('wh-is-np-cargo')?.checked === true;

  if (!name || !coordsRaw) {
    alert('Укажи название склада и координаты!');
    return;
  }
  const parts = coordsRaw.split(',').map(s => toNumber(s));
  if (parts.length !== 2 || !isValidLatLng(parts[0], parts[1])) {
    alert('Неверный формат координат. Пример: 50.4501, 30.5234 (сначала широта, потом долгота).');
    return;
  }
  const [lat, lng] = parts;
  const outsideUa = lat < UA_BOUNDS.latMin || lat > UA_BOUNDS.latMax || lng < UA_BOUNDS.lngMin || lng > UA_BOUNDS.lngMax;
  if (outsideUa && !confirm(`Координаты ${lat}, ${lng} похожи на ошибку (не Украина). Сохранить всё равно?`)) {
    return;
  }

  const body = JSON.stringify({ name, phone, lat, lng, note, is_np: isNp, is_np_cargo: isNpCargo });
  try {
    if (editId) {
      await sbRest(`warehouses?id=eq.${Number(editId)}`, { method: 'PATCH', body });
    } else {
      await sbRest('warehouses', { method: 'POST', body: JSON.stringify([{ name, phone, lat, lng, note, is_np: isNp, is_np_cargo: isNpCargo }]) });
    }
    resetWhForm();
    haptic('success');
    await loadWarehouses();
  } catch (err) {
    alert('Ошибка сохранения склада: ' + err.message);
  }
}

export function editWarehouse(id) {
  if (!canManageWarehouses()) return;
  const w = state.warehouses.find(item => Number(item.id) === Number(id));
  if (!w) return;
  document.getElementById('wh-edit-id').value = w.id;
  document.getElementById('wh-name').value = w.name || '';
  document.getElementById('wh-phone').value = w.phone || '';
  document.getElementById('wh-coords').value = `${w.lat}, ${w.lng}`;
  document.getElementById('wh-note').value = w.note || '';
  document.getElementById('wh-is-np').checked = w.is_np === true;
  document.getElementById('wh-is-np-cargo').checked = w.is_np_cargo === true;
  document.getElementById('form-title').textContent = `✏️ Редактировать: ${w.name}`;
  document.getElementById('save-wh-btn').textContent = 'Сохранить изменения';
  document.getElementById('cancel-edit-btn').style.display = 'inline-flex';
  toggleAddForm(true);
  document.getElementById('warehouses-scroll')?.scrollTo({ top: 0, behavior: 'smooth' });
}

export async function deleteWarehouse(id) {
  if (!canManageWarehouses()) {
    alert('Недостаточно прав: удалять склады может только администратор.');
    return;
  }
  const linkedOrders = state.orders.filter(o => (o.warehouse_ids || []).map(Number).includes(Number(id)));
  const question = linkedOrders.length
    ? `На этом складе ${linkedOrders.length} задач(и). Склад будет убран из них. Удалить склад?`
    : 'Удалить этот склад из общей базы?';
  if (!confirm(question)) return;

  try {
    // Сначала чистим ссылки в задачах, потом удаляем склад — не остаётся «висячих» id.
    for (const o of linkedOrders) {
      const next = (o.warehouse_ids || []).filter(x => Number(x) !== Number(id));
      await sbRest(`orders?id=eq.${Number(o.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ warehouse_ids: next })
      });
      o.warehouse_ids = next;
    }
    await sbRest(`warehouses?id=eq.${Number(id)}`, { method: 'DELETE' });
    await loadWarehouses();
  } catch (err) {
    alert('Ошибка удаления склада: ' + err.message);
  }
}

export function toggleAddForm(forceOpen = null) {
  if (!canManageWarehouses()) return;
  const body = document.getElementById('add-form-body');
  const arrow = document.getElementById('form-arrow');
  const shouldOpen = forceOpen !== null ? forceOpen : !body.classList.contains('open');
  body.classList.toggle('open', shouldOpen);
  arrow.textContent = shouldOpen ? '▲' : '▼';
}

export function resetWhForm() {
  document.getElementById('wh-edit-id').value = '';
  document.getElementById('wh-name').value = '';
  document.getElementById('wh-phone').value = '';
  document.getElementById('wh-coords').value = '';
  document.getElementById('wh-note').value = '';
  document.getElementById('wh-is-np').checked = false;
  document.getElementById('wh-is-np-cargo').checked = false;
  document.getElementById('form-title').textContent = '➕ Добавить новый склад';
  document.getElementById('save-wh-btn').textContent = 'Сохранить в облако';
  document.getElementById('cancel-edit-btn').style.display = 'none';
  toggleAddForm(false);
}
