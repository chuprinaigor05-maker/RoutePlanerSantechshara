import { CONFIG } from './config.js';
import {
  state, tg, sbRest, PICKUP_MARKER,
  isPickupOnlyTask, getManagerDisplayName, normalizeUaPhone
} from './state.js';

let clearMapOverlaysCallback = null;

export function registerOrderCallbacks({ onClearMapOverlays }) {
  clearMapOverlaysCallback = onClearMapOverlays;
}

export function setTaskMode(mode) {
  state.currentTaskMode = mode;
  const isPickup = mode === 'pickup';

  const delBtn = document.getElementById('mode-delivery-btn');
  const pickBtn = document.getElementById('mode-pickup-btn');
  if (delBtn && pickBtn) {
    delBtn.className = isPickup ? 'btn btn-outline' : 'btn btn-primary';
    pickBtn.className = isPickup ? 'btn btn-primary' : 'btn btn-outline';
  }

  const addrGroup = document.getElementById('client-address-group');
  const phoneGroup = document.getElementById('client-phone-group');
  const noteLabel = document.getElementById('ord-note-label');
  const noteInput = document.getElementById('ord-note');
  const whLabel = document.getElementById('ord-wh-label');
  const submitBtn = document.getElementById('add-order-submit-btn');

  if (addrGroup) addrGroup.style.display = isPickup ? 'none' : 'block';
  if (phoneGroup) phoneGroup.style.display = isPickup ? 'none' : 'block';

  if (isPickup) {
    if (noteLabel) noteLabel.textContent = 'Что забираем / комментарий (на завтра)';
    if (noteInput) noteInput.placeholder = 'Например: 2 инсталляции Geberit + сифоны, забрать в машину на завтра';
    if (whLabel) whLabel.textContent = 'С какого склада забрать товар на завтра?';
    if (submitBtn) submitBtn.textContent = 'Добавить забор со склада (на завтра)';
  } else {
    if (noteLabel) noteLabel.textContent = 'Комментарий / № заказа / сумма';
    if (noteInput) noteInput.placeholder = 'Заказ №4521, сумма 4200 грн, этаж, код';
    if (whLabel) whLabel.textContent = 'С каких складов нужно собрать товар?';
    if (submitBtn) submitBtn.textContent = 'Добавить заказ в базу';
  }

  if (tg.HapticFeedback) tg.HapticFeedback.selectionChanged();
}

export function renderManagerSelect() {
  const select = document.getElementById('ord-manager-select');
  if (!select) return;
  const managers = state.appUsers.filter(u => u.is_active !== false);
  const currentSelected = select.value || (state.currentUser ? String(state.currentUser.telegram_id) : '');

  if (managers.length === 0) {
    select.innerHTML = `<option value="">— Без менеджера —</option>`;
    return;
  }

  select.innerHTML = managers.map(m =>
    `<option value="${m.telegram_id}">${m.full_name} (${m.role === 'admin' ? 'Админ' : m.role === 'driver' ? 'Водитель' : 'Менеджер'})</option>`
  ).join('');

  if (currentSelected && Array.from(select.options).some(o => o.value === String(currentSelected))) {
    select.value = String(currentSelected);
  } else if (state.currentUser) {
    select.value = String(state.currentUser.telegram_id);
  }
}

export const populateOrderManagerSelect = renderManagerSelect;

export function renderOrderWarehouseChips() {
  const container = document.getElementById('ord-wh-chips');
  if (!container) return;
  const filterVal = (document.getElementById('ord-wh-filter')?.value || '').trim().toLowerCase();

  const filtered = state.warehouses.filter(w =>
    !filterVal ||
    (w.name && w.name.toLowerCase().includes(filterVal)) ||
    (w.note && w.note.toLowerCase().includes(filterVal))
  );

  if (filtered.length === 0) {
    container.innerHTML = '<div style="font-size:12px; color:#6b7280;">Склады не найдены</div>';
    return;
  }

  container.innerHTML = filtered.map(w => {
    const idNum = Number(w.id);
    const active = state.selectedWhForOrder.has(idNum);
    return `
      <button type="button" class="wh-chip ${active ? 'selected' : ''}" onclick="window.toggleOrderWarehouse(${idNum})">
        ${active ? '✅' : '🏭'} ${w.name}
      </button>
    `;
  }).join('');
}

export function toggleOrderWarehouse(whId) {
  const num = Number(whId);
  if (state.selectedWhForOrder.has(num)) {
    state.selectedWhForOrder.delete(num);
  } else {
    state.selectedWhForOrder.add(num);
  }
  renderOrderWarehouseChips();
  if (tg.HapticFeedback) tg.HapticFeedback.selectionChanged();
}

export async function loadOrders() {
  const data = await sbRest('orders?select=*&order=created_at.asc');
  state.orders = data || [];
  renderOrdersList();
}

export async function addOrder() {
  const isPickup = state.currentTaskMode === 'pickup';
  const note = document.getElementById('ord-note').value.trim();
  const whIds = Array.from(state.selectedWhForOrder);
  const selectedManagerId = document.getElementById('ord-manager-select')?.value || state.currentUser?.telegram_id || null;

  let address = '';
  let lat = null;
  let lng = null;
  let phone = '';

  if (isPickup) {
    if (whIds.length === 0) {
      alert('Выбери хотя бы один склад, с которого нужно забрать товар на завтра.');
      return;
    }
    const whNames = whIds
      .map(id => state.warehouses.find(w => Number(w.id) === Number(id))?.name)
      .filter(Boolean);
    address = `📦 Забор со склада: ${whNames.join(', ')}`;
    const firstWh = state.warehouses.find(w => Number(w.id) === Number(whIds[0]));
    lat = firstWh ? firstWh.lat : CONFIG.DEFAULT_START.lat;
    lng = firstWh ? firstWh.lng : CONFIG.DEFAULT_START.lng;
    phone = '';
  } else {
    address = document.getElementById('ord-address').value.trim();
    phone = document.getElementById('ord-phone').value.trim();
    lat = parseFloat(document.getElementById('ord-lat').value);
    lng = parseFloat(document.getElementById('ord-lng').value);

    if (!address) {
      alert('Введи адрес клиента.');
      return;
    }
    if (isNaN(lat) || isNaN(lng)) {
      alert('Сначала нажми «🔍 Найти» и выбери адрес из списка или укажи точку на карте «📍».');
      return;
    }
  }

  const btn = document.getElementById('add-order-submit-btn');
  btn.disabled = true;
  btn.textContent = 'Сохранение...';

  try {
    const inserted = await sbRest('orders', {
      method: 'POST',
      headers: { 'Prefer': 'return=representation' },
      body: JSON.stringify([{
        address,
        client_phone: phone || null,
        note: note || (isPickup ? 'Забрать на завтра' : null),
        lat,
        lng,
        warehouse_ids: whIds,
        status: 'new',
        manager_id: selectedManagerId ? Number(selectedManagerId) : null
      }])
    });

    if (inserted && inserted[0]) {
      state.orders.push(inserted[0]);
      renderOrdersList();
    }

    document.getElementById('ord-address').value = '';
    document.getElementById('ord-phone').value = '';
    document.getElementById('ord-note').value = '';
    document.getElementById('ord-lat').value = '';
    document.getElementById('ord-lng').value = '';
    document.getElementById('ord-coords-status').textContent = 'Введи минимум 3 буквы улицы (например: Старо..., Воло..., Героїв...)';
    state.selectedWhForOrder.clear();
    renderOrderWarehouseChips();

    if (tg.HapticFeedback) tg.HapticFeedback.notificationOccurred('success');
  } catch (err) {
    alert('Ошибка добавления задачи: ' + err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = isPickup ? 'Добавить забор со склада (на завтра)' : 'Добавить заказ в базу';
  }
}

export function renderOrdersList() {
  const listEl = document.getElementById('orders-list');
  const countBadge = document.getElementById('orders-count');
  const listCount = document.getElementById('ord-list-count');
  const canRoute = window.canManageRoute ? window.canManageRoute() : true;
  const buildBlock = document.getElementById('build-route-block');
  const clearBtn = document.getElementById('clear-orders-btn');

  if (countBadge) countBadge.textContent = `Задач: ${state.orders.length}`;
  if (listCount) listCount.textContent = state.orders.length;
  if (clearBtn) {
    clearBtn.style.display = (canRoute && state.orders.length > 0) ? 'inline-block' : 'none';
  }
  if (buildBlock) {
    buildBlock.style.display = (canRoute && state.orders.length > 0) ? 'block' : 'none';
  }

  if (state.orders.length === 0) {
    listEl.innerHTML = '<div class="empty-state">Задач на сегодня пока нет.<br>Добавь доставку клиенту или забор со склада.</div>';
    return;
  }

  listEl.innerHTML = state.orders.map((o, idx) => {
    const isPickup = isPickupOnlyTask(o);
    const whNames = (o.warehouse_ids || [])
      .map(id => state.warehouses.find(w => Number(w.id) === Number(id))?.name)
      .filter(Boolean);
    const isDone = o.status === 'delivered';
    const normPhone = normalizeUaPhone(o.client_phone);
    const safePhone = normPhone.replace(/'/g, "\\'");
    const mgrName = getManagerDisplayName(o.manager_id);

    const managerBadge = mgrName
      ? `<span style="display:inline-block; background:#eff6ff; color:#1d4ed8; font-size:11px; font-weight:600; padding:2px 7px; border-radius:6px; margin-top:4px; margin-right:4px;">💼 ${mgrName}</span>`
      : '';

    const typeBadge = isPickup
      ? `<span style="display:inline-block; background:#fef3c7; color:#b45309; font-size:11px; font-weight:700; padding:2px 7px; border-radius:6px; margin-top:4px;">📦 Забор на завтра</span>`
      : `<span style="display:inline-block; background:#ecfdf5; color:#047857; font-size:11px; font-weight:700; padding:2px 7px; border-radius:6px; margin-top:4px;">🏠 Доставка</span>`;

    const displayTitle = isPickup
      ? `Забор со склада: ${whNames.join(', ') || 'Склад'}`
      : o.address;

    const clientActions = !isPickup
      ? `
        ${normPhone ? `<button type="button" class="wh-btn wh-btn-map" onclick="window.openTelegramChat('${safePhone}')">✈️ Чат (${normPhone})</button>` : ''}
        <button type="button" class="wh-btn wh-btn-edit" onclick="window.openRequisitesModal('${safePhone}')">💳 Реквизиты</button>
      `
      : '';

    return `
      <div class="order-card ${isDone ? 'done' : ''}">
        <div class="order-top">
          <div class="order-num">${idx + 1}</div>
          <div style="flex:1; min-width:0;">
            <div class="order-address">${displayTitle}</div>
            <div>${typeBadge}${managerBadge}</div>
            ${o.note ? `<div class="order-note">📝 ${o.note}</div>` : ''}
            ${whNames.length > 0 ? `<div class="order-whs">🏭 Склады: ${whNames.join(', ')}</div>` : ''}
            <div class="order-actions">
              <button type="button" class="wh-btn ${isDone ? 'wh-btn-edit' : 'wh-btn-map'}" onclick="window.toggleOrderDelivered(${o.id}, ${!isDone})">${isDone ? '↩️ В работу' : '✅ Выполнено'}</button>
              ${clientActions}
              <button type="button" class="wh-btn wh-btn-del" onclick="window.deleteOrder(${o.id})">🗑</button>
            </div>
          </div>
        </div>
      </div>
    `;
  }).join('');
}

export async function toggleOrderDelivered(orderId, markDelivered) {
  try {
    await sbRest(`orders?id=eq.${orderId}`, {
      method: 'PATCH',
      body: JSON.stringify({ status: markDelivered ? 'delivered' : 'new' })
    });
    const target = state.orders.find(o => Number(o.id) === Number(orderId));
    if (target) target.status = markDelivered ? 'delivered' : 'new';
    renderOrdersList();
    if (tg.HapticFeedback) tg.HapticFeedback.impactOccurred('light');
  } catch (err) {
    alert('Ошибка обновления статуса: ' + err.message);
  }
}

export async function deleteOrder(orderId) {
  try {
    await sbRest(`orders?id=eq.${orderId}`, { method: 'DELETE' });
    state.orders = state.orders.filter(o => Number(o.id) !== Number(orderId));
    renderOrdersList();
    if (tg.HapticFeedback) tg.HapticFeedback.impactOccurred('medium');
  } catch (err) {
    alert('Ошибка удаления задачи: ' + err.message);
  }
}

export async function clearAllOrders() {
  if (!confirm('Удалить все задачи на сегодня?')) return;
  try {
    await sbRest('orders?id=gt.0', { method: 'DELETE' });
    state.orders = [];
    state.builtRouteSteps = [];
    state.activeRouteStart = null;
    state.activeRouteStats = '';
    clearMapOverlaysCallback?.();
    document.getElementById('route-result-container').style.display = 'none';
    document.getElementById('route-summary-bar').classList.remove('active');
    renderOrdersList();
  } catch (err) {
    alert('Ошибка очистки задач: ' + err.message);
  }
}

export function openRequisitesModal(phone) {
  state.activeChatPhoneForModal = normalizeUaPhone(phone || '');
  const modal = document.getElementById('req-modal');
  const listEl = document.getElementById('req-modal-list');
  const hintEl = document.getElementById('req-modal-hint');

  if (!modal || !listEl) return;

  if (hintEl) {
    hintEl.textContent = state.activeChatPhoneForModal
      ? `Нажми на ФОП — реквизиты скопируются, и откроется чат с клиентом (${state.activeChatPhoneForModal}).`
      : 'Нажми на ФОП — реквизиты скопируются в буфер обмена.';
  }

  if (!state.requisites || state.requisites.length === 0) {
    listEl.innerHTML = '<div style="font-size:13px; color:#6b7280; padding:12px 0;">Реквизиты ФОП пока не добавлены. Добавь их во вкладке «👑 Админ».</div>';
  } else {
    listEl.innerHTML = state.requisites.map((r, idx) => `
      <div onclick="window.selectAndCopyRequisite(${idx})" style="border:1px solid #d1d5db; border-radius:12px; padding:12px; margin-bottom:10px; cursor:pointer;">
        <div style="font-weight:700; font-size:14px; margin-bottom:4px;">💳 ${r.fop_name}</div>
        <div style="font-size:12px; color:#4b5563; white-space:pre-line;">${r.details}</div>
      </div>
    `).join('');
  }

  modal.style.display = 'flex';
}

export function closeRequisitesModal() {
  const modal = document.getElementById('req-modal');
  if (modal) modal.style.display = 'none';
  state.activeChatPhoneForModal = '';
}

export function selectAndCopyRequisite(idx) {
  const item = state.requisites[idx];
  if (!item) return;
  const textToCopy = item.details || item.fop_name || '';
  const phone = state.activeChatPhoneForModal;

  const afterCopy = () => {
    if (tg.HapticFeedback) tg.HapticFeedback.notificationOccurred('success');
    closeRequisitesModal();
    if (phone) {
      window.openTelegramChat(phone);
    } else {
      alert('Реквизиты скопированы');
    }
  };

  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(textToCopy).then(afterCopy).catch(afterCopy);
  } else {
    afterCopy();
  }
}
