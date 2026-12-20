import {
  state, sbRest, haptic, isPickupOnlyTask, getManagerDisplayName,
  canManageRoute, copyToClipboard, openTelegramChat, showToast, isPostponed
} from './state.js';
import { esc, normalizeUaPhone, toNumber, isValidLatLng } from './utils.js';
import {
  beginCompletion, endCompletion,
  pruneRouteToOrders, commitRouteChange, clearAllRoutes, syncStepsWithOrder,
  isOwnRoute, buildOptimalRoute, renderRouteUI, recordOrderVisitOutsideRoute, orderEtaMap
} from './route.js';
import { notify } from './notify.js';
import { etaText } from './eta.js';
import { clearOrderPhoneHistory } from './ui-history.js';

// Выбирать менеджера задачи может только администратор
const canPickManager = () => state.currentUser?.role === 'admin' || state.currentUser?.is_admin === true;

export function setTaskMode(mode) {
  state.currentTaskMode = mode;
  const isPickup = mode === 'pickup';
  if (isPickup) clearOrderPhoneHistory();

  const delBtn = document.getElementById('mode-delivery-btn');
  const pickBtn = document.getElementById('mode-pickup-btn');
  if (delBtn && pickBtn) {
    delBtn.classList.toggle('on', !isPickup);
    pickBtn.classList.toggle('on', isPickup);
  }

  const addrGroup = document.getElementById('client-address-group');
  const phoneGroup = document.getElementById('client-phone-group');
  const noteLabel = document.getElementById('ord-note-label');
  const noteInput = document.getElementById('ord-note');
  const whLabel = document.getElementById('ord-wh-label');
  const submitBtn = document.getElementById('add-order-submit-btn');
  const npGroup = document.getElementById('np-send-group');

  if (addrGroup) addrGroup.style.display = isPickup ? 'none' : 'block';
  if (phoneGroup) phoneGroup.style.display = isPickup ? 'none' : 'block';
  if (npGroup) npGroup.style.display = isPickup ? 'block' : 'none';
  if (!isPickup) resetNpFields();

  if (noteLabel) noteLabel.textContent = isPickup ? 'Что забираем' : 'Комментарий';
  if (noteInput) noteInput.placeholder = isPickup ? '2 инсталляции Geberit + сифоны' : '№ заказа, сумма, этаж, код';
  if (whLabel) whLabel.textContent = isPickup ? 'С какого склада забрать' : 'Склады, где забрать товар';
  if (submitBtn) submitBtn.textContent = submitLabel(isPickup);

  haptic('select');
}

const submitLabel = (isPickup) => (isPickup ? 'Добавить забор' : 'Добавить доставку');

/** Имя клиента: без лишних пробелов, не длиннее 80 символов. */
const cleanClientName = (v) => String(v || '').replace(/\s+/g, ' ').trim().slice(0, 80);

/** Показывает выбор размера посылки, только если стоит галочка «Для отправки Новой почтой». */
export function toggleNpSizeGroup() {
  const on = document.getElementById('ord-np-send')?.checked === true;
  const sizeGroup = document.getElementById('np-size-group');
  if (sizeGroup) sizeGroup.style.display = on ? 'block' : 'none';
}

function resetNpFields() {
  const cb = document.getElementById('ord-np-send');
  if (cb) cb.checked = false;
  const sz = document.getElementById('ord-np-size');
  if (sz) sz.value = 'small';
  toggleNpSizeGroup();
}

export function renderManagerSelect() {
  const select = document.getElementById('ord-manager-select');
  if (!select) return;
  const me = state.currentUser;

  if (!canPickManager()) {
    // Менеджер и водитель создают задачи только от своего имени
    select.innerHTML = me
      ? `<option value="${esc(me.telegram_id)}">${esc(me.full_name)} (вы)</option>`
      : '<option value="">—</option>';
    select.value = me ? String(me.telegram_id) : '';
    select.disabled = true;
    return;
  }

  select.disabled = false;
  const managers = state.appUsers.filter(u => u.is_active !== false);
  const currentSelected = select.value || (me ? String(me.telegram_id) : '');

  if (managers.length === 0) {
    select.innerHTML = '<option value="">— Без менеджера —</option>';
    return;
  }

  const roleLabel = { admin: 'Админ', driver: 'Водитель', manager: 'Менеджер' };
  select.innerHTML = managers.map(m =>
    `<option value="${esc(m.telegram_id)}">${esc(m.full_name)} (${roleLabel[m.role] || 'Менеджер'})</option>`
  ).join('');

  if (currentSelected && Array.from(select.options).some(o => o.value === String(currentSelected))) {
    select.value = String(currentSelected);
  } else if (me) {
    select.value = String(me.telegram_id);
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
    container.innerHTML = '<div class="small muted">Склады не найдены</div>';
    return;
  }

  container.innerHTML = filtered.map(w => {
    const idNum = Number(w.id);
    const active = state.selectedWhForOrder.has(idNum);
    return `
      <button type="button" class="wh-chip ${active ? 'selected' : ''}" data-act="toggleWh" data-id="${idNum}">
        ${active ? '✓' : (w.is_np ? '📮' : '🏭')} ${esc(w.name)}
      </button>`;
  }).join('');
}

export function toggleOrderWarehouse(whId) {
  const num = Number(whId);
  if (state.selectedWhForOrder.has(num)) state.selectedWhForOrder.delete(num);
  else state.selectedWhForOrder.add(num);
  renderOrderWarehouseChips();
  haptic('select');
}

export async function loadOrders() {
  // Только активные задачи: архив (история) не грузим каждые 20 секунд — бережём трафик.
  const data = await sbRest('orders?select=*&archived_at=is.null&order=created_at.asc');
  state.orders = data || [];
  state.ordersLoaded = true;
  // Если в маршруте остались задачи, которых уже нет (удалены на другом устройстве) — убираем их.
  if (pruneRouteToOrders()) await commitRouteChange().catch(() => {});
  renderOrdersList();
}

function routeMessage(result, id, saved, success) {
  if (!result.ok) return `⚠️ ${saved}. Не удалось обновить маршрут`;
  if (!result.includedIds.includes(Number(id))) return `⚠️ ${saved}. В маршрут попали не все нужные точки`;
  return success;
}

export async function addOrder() {
  const isPickup = state.currentTaskMode === 'pickup';
  const note = document.getElementById('ord-note').value.trim();
  const whIds = Array.from(state.selectedWhForOrder).filter(id =>
    state.warehouses.some(w => Number(w.id) === Number(id))
  );
  const selectedManagerId = canPickManager()
    ? (document.getElementById('ord-manager-select')?.value || state.currentUser?.telegram_id || null)
    : (state.currentUser?.telegram_id || null);

  let address = '';
  let lat = null;
  let lng = null;
  let phone = '';
  let clientName = '';

  if (isPickup) {
    if (whIds.length === 0) {
      alert('Выбери хотя бы один склад, с которого нужно забрать товар на завтра.');
      return;
    }
    const whNames = whIds.map(id => state.warehouses.find(w => Number(w.id) === Number(id)).name);
    address = `📦 Забор со склада: ${whNames.join(', ')}`;
    const firstWh = state.warehouses.find(w => Number(w.id) === Number(whIds[0]));
    lat = firstWh.lat;
    lng = firstWh.lng;
  } else {
    address = document.getElementById('ord-address').value.trim();
    phone = document.getElementById('ord-phone').value.trim();
    clientName = cleanClientName(document.getElementById('ord-client-name')?.value);
    lat = toNumber(document.getElementById('ord-lat').value);
    lng = toNumber(document.getElementById('ord-lng').value);

    if (!address) {
      alert('Введи адрес клиента.');
      return;
    }
    if (!isValidLatLng(lat, lng)) {
      alert('Сначала нажми «🔍 Найти» и выбери адрес из списка или укажи точку на карте «📍».');
      return;
    }
  }

  const npSend = isPickup && document.getElementById('ord-np-send')?.checked === true;
  const npSize = document.getElementById('ord-np-size')?.value === 'large' ? 'large' : 'small';

  const urgentEl = document.getElementById('ord-urgent');
  const isUrgent = urgentEl?.checked === true;

  const btn = document.getElementById('add-order-submit-btn');
  btn.disabled = true;
  btn.textContent = 'Сохранение...';

  try {
    const inserted = await sbRest('orders', {
      method: 'POST',
      headers: { 'Prefer': 'return=representation' },
      body: JSON.stringify([{
        address,
        client_phone: normalizeUaPhone(phone) || null,
        client_name: clientName || null,
        note: note || (isPickup ? 'Забрать на завтра' : null),
        lat,
        lng,
        warehouse_ids: whIds,
        status: 'new',
        manager_id: selectedManagerId ? Number(selectedManagerId) : null,
        np_send: npSend,
        np_size: npSize
      }])
    });

    if (inserted && inserted[0]) {
      state.orders.push(inserted[0]);
      renderOrdersList();
    }
    // Срочное уведомление отправляем сразу и ждём ответа, чтобы было видно, дошло ли оно.
    const urgentPromise = (isUrgent && inserted && inserted[0])
      ? notify('urgent', inserted[0].id, state.currentUser?.telegram_id)
      : null;
    if (urgentEl) urgentEl.checked = false;

    document.getElementById('ord-address').value = '';
    document.getElementById('ord-phone').value = '';
    const nameEl = document.getElementById('ord-client-name');
    if (nameEl) nameEl.value = '';
    clearOrderPhoneHistory();
    document.getElementById('ord-note').value = '';
    document.getElementById('ord-lat').value = '';
    document.getElementById('ord-lng').value = '';
    document.getElementById('ord-coords-status').textContent = 'Начни вводить улицу — появятся подсказки';
    state.selectedWhForOrder.clear();
    renderOrderWarehouseChips();
    resetNpFields();
    window.closeOrderForm?.();
    haptic('success');

    // Маршрут уже идёт — сразу встраиваем новую задачу. Выполненные точки остаются на местах.
    let msg = 'Задача добавлена';
    if (inserted && inserted[0] && isOwnRoute()) {
      const result = await buildOptimalRoute({ auto: true });
      msg = routeMessage(result, inserted[0].id, msg, 'Задача добавлена в маршрут');
    }
    if (urgentPromise) {
      const res = await urgentPromise;
      if (res.ok) {
        msg += ' · 🔥 водитель уведомлён';
      } else {
        msg += ' · ⚠️ Уведомление не ушло: ' + res.error;
        haptic('error');
      }
    }
    showToast(msg, urgentPromise ? 4000 : 2200);
  } catch (err) {
    alert('Ошибка добавления задачи: ' + err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = submitLabel(isPickup);
  }
}

/** Метка «что пошло не так» у невыполненной задачи. */
function problemTag(o) {
  if (!o.problem || o.status === 'delivered') return '';
  const when = o.problem_at ? new Date(o.problem_at) : null;
  if (o.problem === 'postponed') {
    if (isPostponed(o)) return '<span class="tag tag-amber">📅 Перенесено на завтра</span>';
    const from = when ? when.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' }) : '';
    return `<span class="tag tag-amber">📅 Перенесено${from ? ` с ${esc(from)}` : ''}</span>`;
  }
  if (o.problem === 'no_answer') {
    const t = when ? when.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' }) : '';
    return `<span class="tag tag-red">📵 Не дозвонились${t ? ` в ${esc(t)}` : ''}</span>`;
  }
  return '';
}

/** Карточка одной задачи. */
function taskCardHtml(o, etaMap = null) {
  const canRoute = canManageRoute();
  const eta = o.status !== 'delivered' ? etaMap?.get(Number(o.id)) : null;
  const isPickup = isPickupOnlyTask(o);
  const isNpSend = isPickup && o.np_send === true;
  const whNames = (o.warehouse_ids || [])
    .map(id => state.warehouses.find(w => Number(w.id) === Number(id))?.name)
    .filter(Boolean);
  const isDone = o.status === 'delivered';
  const phone = normalizeUaPhone(o.client_phone);
  const mgrName = getManagerDisplayName(o.manager_id);
  const id = Number(o.id);

  // Для забора главное — склад и что забираем. Для доставки — адрес клиента.
  const title = isPickup ? (whNames.join(', ') || 'Склад') : (o.address || '');
  const icon = isNpSend ? '📮' : (isPickup ? '🏭' : '🏠');
  const iconClass = isNpSend ? 'np' : (isPickup ? 'pickup' : '');

  const tags = [
    isPickup
      ? (isNpSend
        ? `<span class="tag tag-red">📮 Новая почта · ${o.np_size === 'large' ? 'крупная' : 'мелкая'}</span>`
        : '<span class="tag tag-amber">Забор на завтра</span>')
      : '',
    eta ? `<span class="tag tag-green">${esc(etaText(eta))}</span>` : '',
    problemTag(o),
    mgrName ? `<span class="tag tag-blue">💼 ${esc(mgrName)}</span>` : ''
  ].filter(Boolean).join('');
  const postponed = isPostponed(o);

  const actions = [
    (!isPickup && phone) ? `<button type="button" class="act-btn blue" data-act="openChat" data-phone="${esc(phone)}" title="Чат в Telegram" aria-label="Чат">✈️</button>` : '',
    (!isPickup && phone) ? `<button type="button" class="act-btn" data-act="copy" data-text="${esc(phone)}" title="Скопировать номер" aria-label="Скопировать номер">📞</button>` : '',
    !isPickup ? `<button type="button" class="act-btn" data-act="openReq" data-phone="${esc(phone)}" title="Реквизиты" aria-label="Реквизиты">💳</button>` : '',
    (canRoute && !isPickup && !isDone && !postponed) ? `<button type="button" class="act-btn amber" data-act="openProblem" data-ids="${id}" title="Не получилось доставить" aria-label="Не получилось доставить">⚠️</button>` : '',
    canRoute ? `<button type="button" class="act-btn" onclick="window.editOrder(${id})" title="Изменить" aria-label="Изменить">✏️</button>` : '',
    `<button type="button" class="act-btn danger" data-act="deleteOrder" data-id="${id}" title="Удалить" aria-label="Удалить">🗑️</button>`
  ].join('');

  return `
    <div class="task-card ${isDone ? 'done' : ''}">
      <div class="task-top">
        <div class="task-icon ${iconClass}">${icon}</div>
        <div class="task-main">
          <div class="task-title">${esc(title)}</div>
          ${(!isPickup && (o.client_name || phone)) ? `<div class="task-meta">👤 ${esc([o.client_name, phone].filter(Boolean).join(' · '))}</div>` : ''}
          ${tags ? `<div class="tags">${tags}</div>` : ''}
          ${o.note ? `<div class="task-note">${esc(o.note)}</div>` : ''}
          ${(o.problem_note && !isDone) ? `<div class="task-note">⚠️ ${esc(o.problem_note)}</div>` : ''}
          ${(!isPickup && whNames.length) ? `<div class="task-meta">🏭 ${esc(whNames.join(', '))}</div>` : ''}
        </div>
      </div>
      <div class="task-actions">
        ${postponed
          ? `<button type="button" class="wh-btn wh-btn-edit done-btn" style="padding:11px;" data-act="returnToday" data-id="${id}">↩️ Вернуть на сегодня</button>`
          : canRoute
          // Отмечать выполнение может только водитель или админ
          ? `<button type="button" class="wh-btn ${isDone ? 'wh-btn-edit' : 'wh-btn-map'} done-btn" style="padding:11px;" data-act="toggleOrder" data-id="${id}" data-next="${isDone ? '0' : '1'}">${isDone ? '↩️ Вернуть' : '✅ Готово'}</button>`
          : `<span class="tag ${isDone ? 'tag-green' : ''} done-btn" style="justify-content:center; padding:11px;">${isDone ? '✓ Выполнено' : '⏳ В работе'}</span>`}
        ${actions}
      </div>
    </div>`;
}

export function renderOrdersList() {
  const listEl = document.getElementById('orders-list');
  const listCount = document.getElementById('ord-list-count');
  const canRoute = canManageRoute();
  const buildBlock = document.getElementById('build-route-block');
  const clearBtn = document.getElementById('clear-orders-btn');

  const active = state.orders.filter(o => o.status !== 'delivered' && !isPostponed(o));
  const done = state.orders.filter(o => o.status === 'delivered');
  const later = state.orders.filter(o => o.status !== 'delivered' && isPostponed(o));
  const etaMap = active.length ? orderEtaMap() : null;

  if (listCount) listCount.textContent = active.length;
  if (clearBtn) clearBtn.style.display = (canRoute && state.orders.length > 0) ? 'inline-block' : 'none';
  if (buildBlock) buildBlock.style.display = (canRoute && state.orders.length > 0) ? 'block' : 'none';

  if (listEl) {
    if (state.orders.length === 0) {
      listEl.innerHTML = `
        <div class="empty-state">
          <span class="empty-icon">📦</span>
          Задач пока нет.<br>Нажми «＋ Задача», чтобы добавить доставку или забор со склада.
        </div>`;
    } else {
      // Активные сверху, выполненные свёрнуты внизу — список не превращается в кашу.
      listEl.innerHTML = (active.length
        ? active.map(o => taskCardHtml(o, etaMap)).join('')
        : '<div class="empty-state"><span class="empty-icon">🎉</span>Все задачи выполнены</div>')
        + (later.length
          ? `<details class="done-group"><summary>📅 Перенесено на завтра · ${later.length}</summary>${later.map(o => taskCardHtml(o)).join('')}</details>`
          : '')
        + (done.length
          ? `<details class="done-group"><summary>✓ Выполненные · ${done.length}</summary>${done.map(o => taskCardHtml(o)).join('')}</details>`
          : '');
    }
  }

  // Подсказка «новые задачи не в маршруте» зависит от списка задач.
  renderRouteUI();
}

// ---------- Окно редактирования задачи ----------

let editDraft = null; // { id, isPickup, whIds: Set<number> }

function setEditStatus(text, color = 'var(--hint)') {
  const el = document.getElementById('edit-ord-status');
  if (el) {
    el.textContent = text;
    el.style.color = color;
  }
}

function renderEditWarehouseChips() {
  const box = document.getElementById('edit-ord-wh-chips');
  if (!box || !editDraft) return;
  if (state.warehouses.length === 0) {
    box.innerHTML = '<div class="small muted">Складов нет</div>';
    return;
  }
  box.innerHTML = state.warehouses.map(w => {
    const id = Number(w.id);
    const on = editDraft.whIds.has(id);
    return `<button type="button" class="wh-chip ${on ? 'selected' : ''}" onclick="window.toggleEditOrderWh(${id})">${on ? '✓' : (w.is_np ? '📮' : '🏭')} ${esc(w.name)}</button>`;
  }).join('');
}

export function toggleEditOrderWh(whId) {
  if (!editDraft) return;
  const id = Number(whId);
  if (editDraft.whIds.has(id)) editDraft.whIds.delete(id);
  else editDraft.whIds.add(id);
  renderEditWarehouseChips();
}

export function openEditOrder(orderId) {
  if (!canManageRoute()) return;
  const order = state.orders.find(o => Number(o.id) === Number(orderId));
  if (!order) return;

  const isPickup = isPickupOnlyTask(order);
  editDraft = {
    id: Number(order.id),
    isPickup,
    whIds: new Set((order.warehouse_ids || []).map(Number))
  };

  document.getElementById('edit-ord-title').textContent = isPickup ? '✏️ Забор на завтра' : '✏️ Доставка';
  document.getElementById('edit-ord-address-group').style.display = isPickup ? 'none' : 'block';
  document.getElementById('edit-ord-address').value = order.address || '';
  document.getElementById('edit-ord-coords').value = isValidLatLng(order.lat, order.lng)
    ? `${order.lat}, ${order.lng}`
    : '';
  document.getElementById('edit-ord-phone').value = order.client_phone || '';
  const editNameEl = document.getElementById('edit-ord-client-name');
  if (editNameEl) editNameEl.value = order.client_name || '';
  document.getElementById('edit-ord-note').value = order.note || '';
  setEditStatus('');

  const mgrGroup = document.getElementById('edit-ord-manager-group');
  const mgrSel = document.getElementById('edit-ord-manager');
  if (mgrGroup) mgrGroup.style.display = canPickManager() ? 'block' : 'none';
  if (mgrSel && canPickManager()) {
    const managers = state.appUsers.filter(u => u.is_active !== false);
    mgrSel.innerHTML = managers.map(m =>
      `<option value="${esc(m.telegram_id)}">${esc(m.full_name)}</option>`
    ).join('');
    if (order.manager_id) mgrSel.value = String(order.manager_id);
  }

  renderEditWarehouseChips();
  document.getElementById('edit-order-modal').style.display = 'flex';
}

export function closeEditOrder() {
  const modal = document.getElementById('edit-order-modal');
  if (modal) modal.style.display = 'none';
  editDraft = null;
}

/** Ищет адрес в Google и подставляет координаты в поле. */
export function findEditOrderAddress() {
  const text = document.getElementById('edit-ord-address').value.trim();
  if (text.length < 3) {
    setEditStatus('Введи минимум 3 буквы адреса', '#dc2626');
    return;
  }
  if (!state.geocoder) {
    setEditStatus('Карта ещё не загрузилась, попробуй через секунду', '#d97706');
    return;
  }

  setEditStatus('Ищу адрес...');
  const lower = text.toLowerCase();
  const hasCity = ['київ', 'киев', 'ірпінь', 'ирпень', 'буча', 'бровари', 'вишневе', 'бориспіль',
    'софіївська', 'петропавлівська', 'гатне', 'боярка'].some(c => lower.includes(c));
  const query = hasCity ? text : `Київ, ${text}`;

  const kyivBounds = new google.maps.LatLngBounds(
    new google.maps.LatLng(50.25, 30.20),
    new google.maps.LatLng(50.65, 30.85)
  );

  state.geocoder.geocode({
    address: query,
    bounds: kyivBounds,
    componentRestrictions: { country: 'UA' },
    language: 'uk'
  }, (results, status) => {
    if (status === 'OK' && results && results.length > 0) {
      const r = results[0];
      const lat = r.geometry.location.lat();
      const lng = r.geometry.location.lng();
      document.getElementById('edit-ord-coords').value = `${lat.toFixed(6)}, ${lng.toFixed(6)}`;
      document.getElementById('edit-ord-address').value = r.formatted_address.replace(/,\s*(Україна|Ukraine)$/i, '');
      setEditStatus('✅ Координаты найдены. Проверь адрес и нажми «Сохранить».', '#059669');
    } else {
      setEditStatus('⚠️ Не найдено. Укажи координаты вручную в формате «широта, долгота».', '#d97706');
    }
  });
}

export async function saveEditOrder() {
  if (!editDraft) return;
  const id = editDraft.id;
  const order = state.orders.find(o => Number(o.id) === id);
  if (!order) {
    closeEditOrder();
    return;
  }

  const note = document.getElementById('edit-ord-note').value.trim() || null;
  const whIds = [...editDraft.whIds];
  const patch = { note, warehouse_ids: whIds };

  if (canPickManager()) {
    const mgr = document.getElementById('edit-ord-manager')?.value;
    if (mgr) patch.manager_id = Number(mgr);
  }

  if (editDraft.isPickup) {
    if (whIds.length === 0) {
      alert('Выбери хотя бы один склад.');
      return;
    }
    const whs = whIds
      .map(wid => state.warehouses.find(w => Number(w.id) === wid))
      .filter(Boolean);
    if (whs.length === 0) {
      alert('Выбранные склады не найдены в базе.');
      return;
    }
    patch.address = `📦 Забор со склада: ${whs.map(w => w.name).join(', ')}`;
    patch.lat = whs[0].lat;
    patch.lng = whs[0].lng;
  } else {
    const address = document.getElementById('edit-ord-address').value.trim();
    if (!address) {
      alert('Адрес не может быть пустым.');
      return;
    }
    const parts = document.getElementById('edit-ord-coords').value
      .split(',')
      .map(s => toNumber(s.trim()));
    if (parts.length !== 2 || !isValidLatLng(parts[0], parts[1])) {
      alert('Координаты неверные. Нажми «🔍 Найти» или укажи в формате «широта, долгота».');
      return;
    }
    const phoneRaw = document.getElementById('edit-ord-phone').value.trim();
    let phone = null;
    if (phoneRaw) {
      phone = normalizeUaPhone(phoneRaw);
      if (!phone) {
        alert('Телефон некорректен. Пример: +380501234567');
        return;
      }
    }
    patch.address = address;
    patch.lat = parts[0];
    patch.lng = parts[1];
    patch.client_phone = phone;
    patch.client_name = cleanClientName(document.getElementById('edit-ord-client-name')?.value) || null;
  }

  try {
    await sbRest(`orders?id=eq.${id}`, {
      method: 'PATCH',
      body: JSON.stringify(patch)
    });
    Object.assign(order, patch);
    closeEditOrder();
    renderOrdersList();
    haptic('success');

    const inRoute = state.builtRouteSteps.some(st =>
      Number(st.orderId) === id || (st.orderIds || []).map(Number).includes(id)
    );
    if (inRoute && isOwnRoute()) {
      const result = await buildOptimalRoute({ auto: true });
      showToast(routeMessage(result, id, 'Задача изменена', 'Задача изменена, маршрут обновлён'));
    } else {
      showToast('Задача изменена');
    }
  } catch (err) {
    alert('Ошибка сохранения задачи: ' + err.message);
  }
}

export async function toggleOrderDelivered(orderId, markDelivered, event) {
  if (!canManageRoute()) {
    showToast('Отмечать выполнение может только водитель');
    return;
  }
  if (!beginCompletion(event)) return;
  try {
    const deliveredAt = markDelivered ? new Date().toISOString() : null;
    await sbRest(`orders?id=eq.${Number(orderId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ status: markDelivered ? 'delivered' : 'new', delivered_at: deliveredAt })
    });
    const target = state.orders.find(o => Number(o.id) === Number(orderId));
    if (target) {
      target.status = markDelivered ? 'delivered' : 'new';
      target.delivered_at = deliveredAt;
    }
    renderOrdersList();
    haptic('light');
    // Ошибка синхронизации возможна уже после записи или удаления визита.
    // Вне маршрута меняем историю только при явном ответе false.
    let inRoute;
    try {
      inRoute = await syncStepsWithOrder(orderId, markDelivered);
    } catch (err) {
      console.warn('route sync:', err);
      alert('Статус задачи сохранён, но не удалось синхронизировать маршрут. Проверь маршрут после восстановления связи.');
      return;
    }
    if (inRoute === false) await recordOrderVisitOutsideRoute(target, markDelivered);
  } catch (err) {
    alert('Ошибка обновления статуса: ' + err.message);
  } finally {
    endCompletion();
  }
}

export async function deleteOrder(orderId) {
  const order = state.orders.find(o => Number(o.id) === Number(orderId));
  const isDone = order?.status === 'delivered';
  // Выполненная задача — это уже история: убираем в архив. Невыполненная — обычно ошибка, удаляем насовсем.
  if (!confirm(isDone ? 'Убрать задачу из списка? Она сохранится в истории.' : 'Удалить эту задачу?')) return;
  try {
    if (isDone) {
      await sbRest(`orders?id=eq.${Number(orderId)}`, {
        method: 'PATCH',
        body: JSON.stringify({ archived_at: new Date().toISOString() })
      });
    } else {
      await sbRest(`orders?id=eq.${Number(orderId)}`, { method: 'DELETE' });
    }
    state.orders = state.orders.filter(o => Number(o.id) !== Number(orderId));
    renderOrdersList();
    if (pruneRouteToOrders()) await commitRouteChange();
    showToast(isDone ? 'Задача убрана в историю' : 'Задача удалена');
    haptic('medium');
  } catch (err) {
    alert('Ошибка удаления задачи: ' + err.message);
  }
}

export async function clearAllOrders() {
  if (!canManageRoute()) return;
  if (!confirm('Убрать все задачи из списка и сбросить маршрут у всех водителей? Задачи сохранятся в истории.')) return;
  try {
    // Не удаляем, а убираем в архив — из него строится история клиентов.
    await sbRest('orders?archived_at=is.null', {
      method: 'PATCH',
      body: JSON.stringify({ archived_at: new Date().toISOString() })
    });
    state.orders = [];
    await clearAllRoutes();
    renderOrdersList();
  } catch (err) {
    alert('Ошибка очистки задач: ' + err.message);
  }
}

// Функции, которые вызываются из onclick в HTML
window.editOrder = openEditOrder;
window.closeEditOrder = closeEditOrder;
window.findEditOrderAddress = findEditOrderAddress;
window.saveEditOrder = saveEditOrder;
window.toggleEditOrderWh = toggleEditOrderWh;
window.toggleNpSizeGroup = toggleNpSizeGroup;

// ---------- Реквизиты ФОП ----------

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
    listEl.innerHTML = '<div class="empty-state">Реквизиты ФОП пока не добавлены.<br>Их добавляет администратор во вкладке «Админ».</div>';
  } else {
    listEl.innerHTML = state.requisites.map((r, idx) => `
      <div class="card" data-act="pickReq" data-idx="${idx}" style="background:var(--bg); box-shadow:none; cursor:pointer;">
        <div style="font-weight:700; margin-bottom:4px;">💳 ${esc(r.fop_name)}</div>
        <div class="small muted" style="white-space:pre-line;">${esc(r.details)}</div>
      </div>`).join('');
  }

  modal.style.display = 'flex';
}

export function closeRequisitesModal() {
  const modal = document.getElementById('req-modal');
  if (modal) modal.style.display = 'none';
  state.activeChatPhoneForModal = '';
}

export async function selectAndCopyRequisite(idx) {
  const item = state.requisites[idx];
  if (!item) return;
  const phone = state.activeChatPhoneForModal;
  const ok = await copyToClipboard(item.details || item.fop_name || '');
  if (ok) haptic('success');
  closeRequisitesModal();
  if (phone) openTelegramChat(phone);
  else showToast(ok ? 'Реквизиты скопированы' : 'Не удалось скопировать — выдели текст вручную');
}
