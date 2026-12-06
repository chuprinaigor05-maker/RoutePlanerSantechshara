import { CONFIG } from './config.js';
import {
  state, tg, PICKUP_MARKER, todayStr, sbRest,
  isPickupOnlyTask, getManagerDisplayName, normalizeUaPhone
} from './state.js';
import { geocodeClientAddress } from './geo.js';
import { syncRouteToCloud } from './route.js';

let clearMapOverlaysCallback = null;

export function registerOrderCallbacks({ onClearMapOverlays }) {
  clearMapOverlaysCallback = onClearMapOverlays;
}

export function populateOrderManagerSelect() {
  const sel = document.getElementById('ord-manager-select');
  if (!sel) return;

  const prevValue = sel.value;
  const managersPool = state.appUsers.filter(u => u.role === 'manager' || u.role === 'admin');

  sel.innerHTML = [
    `<option value="">— Не выбран —</option>`,
    ...managersPool.map(u => {
      const icon = u.role === 'admin' ? '👑' : '💼';
      return `<option value="${u.telegram_id}">${icon} ${u.full_name}</option>`;
    })
  ].join('');

  if (prevValue && [...sel.options].some(o => o.value === prevValue)) {
    sel.value = prevValue;
  } else if (state.currentUser && (state.currentUser.role === 'manager' || state.currentUser.role === 'admin')) {
    const selfId = String(state.currentUser.telegram_id);
    if ([...sel.options].some(o => o.value === selfId)) {
      sel.value = selfId;
    }
  }
}

export function setTaskMode(mode) {
  state.currentTaskMode = mode === 'pickup' ? 'pickup' : 'delivery';
  const delBtn = document.getElementById('mode-delivery-btn');
  const pickBtn = document.getElementById('mode-pickup-btn');
  const addrGroup = document.getElementById('client-address-group');
  const phoneGroup = document.getElementById('client-phone-group');
  const noteLabel = document.getElementById('ord-note-label');
  const noteInput = document.getElementById('ord-note');
  const whLabel = document.getElementById('ord-wh-label');
  const submitBtn = document.getElementById('add-order-submit-btn');

  if (state.currentTaskMode === 'pickup') {
    delBtn.className = 'btn btn-outline';
    pickBtn.className = 'btn btn-primary';
    addrGroup.style.display = 'none';
    if (phoneGroup) phoneGroup.style.display = 'none';
    noteLabel.textContent = 'Примечание (на какой заказ / накладная № / куда везти)';
    noteInput.placeholder = 'Например: На завтра для Ирпеня, накл. №541';
    whLabel.textContent = 'Выберите склады поставщиков для забора:';
    submitBtn.textContent = 'Добавить забор со склада в маршрут';
  } else {
    delBtn.className = 'btn btn-primary';
    pickBtn.className = 'btn btn-outline';
    addrGroup.style.display = 'block';
    if (phoneGroup) phoneGroup.style.display = 'block';
    noteLabel.textContent = 'Комментарий / № заказа / сумма';
    noteInput.placeholder = 'Заказ №4521, сумма 4200 грн, этаж, код';
    whLabel.textContent = 'С каких складов нужно собрать товар?';
    submitBtn.textContent = 'Добавить заказ в базу';
  }
}

export function renderOrderWarehouseChips() {
  const filter = (document.getElementById('ord-wh-filter')?.value || '').toLowerCase().trim();
  const container = document.getElementById('ord-wh-chips');
  if (!container) return;
  const filtered = state.warehouses.filter(w => w.name.toLowerCase().includes(filter));

  if (filtered.length === 0) {
    container.innerHTML = '<div style="font-size:12px; color:#888; padding:4px;">Список складов пуст</div>';
    return;
  }

  container.innerHTML = filtered.map(w => {
    const isSel = state.selectedWhForOrder.has(Number(w.id));
    return `<div class="wh-chip ${isSel ? 'selected' : ''}" onclick="window.toggleOrderWarehouse(${w.id})">${isSel ? '✓ ' : ''}${w.name}</div>`;
  }).join('');
}

export function toggleOrderWarehouse(whId) {
  const numId = Number(whId);
  if (state.selectedWhForOrder.has(numId)) state.selectedWhForOrder.delete(numId);
  else state.selectedWhForOrder.add(numId);
  if (tg.HapticFeedback) tg.HapticFeedback.selectionChanged();
  renderOrderWarehouseChips();
}

export async function loadOrders() {
  const data = await sbRest(`orders?delivery_date=eq.${todayStr}&select=*&order=created_at.asc`);
  state.orders = data || [];
  document.getElementById('orders-count').textContent = `Задач: ${state.orders.length}`;
  document.getElementById('ord-list-count').textContent = state.orders.length;
  document.getElementById('clear-orders-btn').style.display = state.orders.length > 0 ? 'inline-flex' : 'none';
  document.getElementById('build-route-block').style.display = state.orders.length > 0 ? 'block' : 'none';

  const listEl = document.getElementById('orders-list');
  if (state.orders.length === 0) {
    listEl.innerHTML = '<div style="text-align:center; color:#888; font-size:13px; padding:16px;">Задач на сегодня пока нет. Добавь заказ или забор со склада выше.</div>';
    return;
  }

  listEl.innerHTML = state.orders.map((o, idx) => {
    const whObjects = (o.warehouse_ids || [])
      .map(whId => state.warehouses.find(w => Number(w.id) === Number(whId)))
      .filter(Boolean);

    const whTags = whObjects.map(wh => `<span class="order-wh-tag">🏭 ${wh.name}</span>`).join('');
    const isPickup = isPickupOnlyTask(o);
    const isDelivered = o.status === 'delivered';
    const normPhone = normalizeUaPhone(o.client_phone);
    const safePhone = normPhone.replace(/'/g, "\\'");
    const managerName = getManagerDisplayName(o.manager_id);

    const titleText = isPickup
      ? `📦 Забор со склада (на завтра)${whObjects.length === 1 ? `: ${whObjects[0].name}` : ''}`
      : o.address;

    const managerBadgeHtml = managerName
      ? `<div style="font-size:11px; color:#2563eb; font-weight:600; margin-top:3px;">💼 Менеджер: ${managerName}</div>`
      : '';

    const phoneActionsHtml = (!isPickup && normPhone)
      ? `
        <div style="display:flex; gap:6px; flex-wrap:wrap; margin-top:6px;">
          <button type="button" class="wh-btn wh-btn-map" style="padding:4px 8px; font-size:11px;" onclick="window.openTelegramChat('${safePhone}')">✈️ Telegram (${normPhone})</button>
          <button type="button" class="wh-btn wh-btn-edit" style="padding:4px 8px; font-size:11px;" onclick="window.openRequisitesModal('${safePhone}')">💳 Реквизиты</button>
        </div>
      `
      : '';

    return `
      <div class="order-item ${isDelivered ? 'delivered' : ''}">
        <div class="order-top">
          <div class="order-title">${idx + 1}. ${titleText}</div>
          <div style="display:flex; gap:4px;">
            <button type="button" class="wh-btn ${isDelivered ? 'wh-btn-edit' : 'wh-btn-map'}" style="padding:4px 8px;" onclick="window.toggleOrderDelivered(${o.id}, '${o.status}')">${isDelivered ? '↩️' : '✅'}</button>
            <button type="button" class="wh-btn wh-btn-del" style="padding:4px 8px;" onclick="window.deleteOrder(${o.id})">✕</button>
          </div>
        </div>
        ${managerBadgeHtml}
        ${o.note ? `<div style="font-size:12px; color:#6b7280; margin-top:3px;">💬 ${o.note}</div>` : ''}
        ${phoneActionsHtml}
        <div class="order-wh-tags">
          ${whTags || '<span class="order-wh-tag ready">✅ Товар уже в машине</span>'}
        </div>
      </div>
    `;
  }).join('');
}

export async function addOrder() {
  const note = document.getElementById('ord-note').value.trim();
  const managerRaw = document.getElementById('ord-manager-select')?.value || '';
  const managerId = managerRaw ? parseInt(managerRaw, 10) : null;

  if (state.currentTaskMode === 'pickup') {
    if (state.selectedWhForOrder.size === 0) {
      alert('Выбери хотя бы один склад из списка выше!');
      return;
    }

    const firstWhId = Array.from(state.selectedWhForOrder)[0];
    const firstWh = state.warehouses.find(w => Number(w.id) === Number(firstWhId));

    await sbRest('orders', {
      method: 'POST',
      body: JSON.stringify([{
        delivery_date: todayStr,
        address: PICKUP_MARKER,
        client_phone: '',
        lat: firstWh ? firstWh.lat : CONFIG.DEFAULT_START.lat,
        lng: firstWh ? firstWh.lng : CONFIG.DEFAULT_START.lng,
        note: note || 'Забор товара на другой день',
        warehouse_ids: Array.from(state.selectedWhForOrder),
        status: 'new',
        manager_id: managerId,
        created_by: state.currentUser?.telegram_id || null
      }])
    });

    document.getElementById('ord-note').value = '';
    document.getElementById('ord-wh-filter').value = '';
    state.selectedWhForOrder.clear();

    if (tg.HapticFeedback) tg.HapticFeedback.notificationOccurred('success');
    renderOrderWarehouseChips();
    await loadOrders();
    return;
  }

  const address = document.getElementById('ord-address').value.trim();
  const rawPhone = document.getElementById('ord-phone').value.trim();
  let lat = parseFloat(document.getElementById('ord-lat').value);
  let lng = parseFloat(document.getElementById('ord-lng').value);

  if (!address) {
    alert('Укажи адрес клиента!');
    return;
  }

  if (isNaN(lat) || isNaN(lng)) {
    await geocodeClientAddress(true);
    lat = parseFloat(document.getElementById('ord-lat').value);
    lng = parseFloat(document.getElementById('ord-lng').value);
    if (isNaN(lat) || isNaN(lng)) {
      alert('Не удалось определить координаты адреса. Нажми кнопку 📍 и укажи точку на карте.');
      return;
    }
  }

  const finalAddress = document.getElementById('ord-address').value.trim();
  const normalizedPhone = normalizeUaPhone(rawPhone);

  await sbRest('orders', {
    method: 'POST',
    body: JSON.stringify([{
      delivery_date: todayStr,
      address: finalAddress,
      client_phone: normalizedPhone,
      lat,
      lng,
      note,
      warehouse_ids: Array.from(state.selectedWhForOrder),
      status: 'new',
      manager_id: managerId,
      created_by: state.currentUser?.telegram_id || null
    }])
  });

  document.getElementById('ord-address').value = '';
  document.getElementById('ord-phone').value = '';
  document.getElementById('ord-note').value = '';
  document.getElementById('ord-lat').value = '';
  document.getElementById('ord-lng').value = '';
  document.getElementById('ord-wh-filter').value = '';
  document.getElementById('geo-suggestions').classList.remove('open');
  document.getElementById('ord-coords-status').textContent = 'Введи минимум 3 буквы улицы (например: Старо..., Воло..., Героїв...)';
  state.selectedWhForOrder.clear();

  if (tg.HapticFeedback) tg.HapticFeedback.notificationOccurred('success');
  renderOrderWarehouseChips();
  await loadOrders();
}

export async function toggleOrderDelivered(id, currentStatus) {
  const nextStatus = currentStatus === 'delivered' ? 'new' : 'delivered';
  await sbRest(`orders?id=eq.${id}`, {
    method: 'PATCH',
    body: JSON.stringify({ status: nextStatus })
  });
  await loadOrders();
}

export async function deleteOrder(id) {
  await sbRest(`orders?id=eq.${id}`, { method: 'DELETE' });
  await loadOrders();
}

export async function clearAllOrders() {
  if (!confirm('Удалить все задачи за сегодня и очистить маршрут?')) return;
  await sbRest(`orders?delivery_date=eq.${todayStr}`, { method: 'DELETE' });
  state.builtRouteSteps = [];
  state.activeRouteStart = null;
  state.activeRouteStats = '';
  clearMapOverlaysCallback?.();
  document.getElementById('route-result-container').style.display = 'none';
  document.getElementById('route-summary-bar').classList.remove('active');
  await syncRouteToCloud();
  await loadOrders();
}

export function openRequisitesModal(clientPhone = '') {
  state.activeChatPhoneForModal = clientPhone || '';
  const modal = document.getElementById('req-modal');
  const listEl = document.getElementById('req-modal-list');
  const hintEl = document.getElementById('req-modal-hint');

  if (state.requisites.length === 0) {
    listEl.innerHTML = '<div style="padding:14px; text-align:center; color:#6b7280; font-size:13px;">Реквизиты ФОП ещё не заполнены. Администратор может добавить их во вкладке «👑 Админ».</div>';
  } else {
    hintEl.textContent = state.activeChatPhoneForModal
      ? `Нажми на нужный ФОП — реквизиты скопируются и откроется чат Telegram (${normalizeUaPhone(state.activeChatPhoneForModal)}):`
      : 'Нажми на нужный ФОП, чтобы скопировать реквизиты в буфер обмена:';

    listEl.innerHTML = state.requisites.map(r => `
      <div onclick="window.selectAndCopyRequisite(${r.id})" style="padding:10px 12px; border:1px solid #d1d5db; border-radius:12px; margin-bottom:8px; cursor:pointer; background:rgba(37,99,235,0.04);">
        <div style="font-weight:700; font-size:14px; color:#2563eb; margin-bottom:4px;">💳 ${r.fop_name}</div>
        <pre style="margin:0; font-family:inherit; font-size:12px; white-space:pre-wrap; line-height:1.35;">${r.details}</pre>
      </div>
    `).join('');
  }

  modal.style.display = 'flex';
}

export function closeRequisitesModal() {
  document.getElementById('req-modal').style.display = 'none';
}

export function selectAndCopyRequisite(reqId) {
  const req = state.requisites.find(r => Number(r.id) === Number(reqId));
  if (!req) return;

  const afterCopy = () => {
    if (tg.HapticFeedback) tg.HapticFeedback.notificationOccurred('success');
    const phoneToOpen = state.activeChatPhoneForModal;
    closeRequisitesModal();
    if (phoneToOpen) {
      window.openTelegramChat(phoneToOpen);
    } else {
      alert(`Реквизиты «${req.fop_name}» скопированы!`);
    }
  };

  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(req.details).then(afterCopy).catch(afterCopy);
  } else {
    afterCopy();
  }
}
