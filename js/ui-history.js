// Вкладка «История»: клиенты (по телефону) и склады (время на складе).
// Архив грузится только когда открыта вкладка или карточка — каждые 20 секунд его не тянем.
import {
  state, sbRest, haptic, canManageRoute, canManageWarehouses, getManagerDisplayName, showToast
} from './state.js';
import { esc, normalizeUaPhone, isValidLatLng } from './utils.js';

const CLIENTS_LIMIT = 300;  // последние задачи с телефоном для списка клиентов
const WH_VISITS_LIMIT = 1000;
const ONSITE_MAX_MIN = 120; // дольше — скорее всего забыли нажать «Готово», в среднее не берём

let mode = 'clients';
let query = '';
let searchTimer = null;
let loadSeq = 0;

// ── Общие помощники ──────────────────────────────────────────────────────────

const enc = (v) => encodeURIComponent(v);

/** Убирает из поиска символы, которые ломают фильтры PostgREST. */
function cleanQuery(q) {
  return String(q || '').replace(/[*%(),.:"\\]/g, ' ').trim();
}

function fmtDate(iso, withTime = false) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  const sameYear = d.getFullYear() === new Date().getFullYear();
  const date = d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short', ...(sameYear ? {} : { year: 'numeric' }) });
  if (!withTime) return date;
  return `${date}, ${d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}`;
}

function fmtMin(min) {
  const m = Math.round(min);
  if (m < 60) return `${m} мин`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h} ч ${m % 60} мин` : `${h} ч`;
}

function plural(n, one, few, many) {
  const a = Math.abs(n) % 100;
  const b = a % 10;
  if (a > 10 && a < 20) return many;
  if (b > 1 && b < 5) return few;
  if (b === 1) return one;
  return many;
}

function median(nums) {
  if (!nums.length) return null;
  const s = [...nums].sort((x, y) => x - y);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/** Время на месте из визитов — только правдоподобные значения. */
function onsiteValues(visits) {
  return visits
    .map(v => Number(v.onsite_min))
    .filter(n => Number.isFinite(n) && n >= 1 && n <= ONSITE_MAX_MIN);
}

function statBox(num, label) {
  return `<div class="stat-box"><div class="stat-num">${esc(num)}</div><div class="stat-label">${esc(label)}</div></div>`;
}

function emptyState(icon, text) {
  return `<div class="empty-state"><span class="empty-icon">${icon}</span>${esc(text)}</div>`;
}

function setList(html) {
  const el = document.getElementById('history-list');
  if (el) el.innerHTML = html;
}

// ── Режим и поиск ────────────────────────────────────────────────────────────

export function setHistoryMode(next) {
  mode = next === 'warehouses' ? 'warehouses' : 'clients';
  document.getElementById('hist-mode-clients')?.classList.toggle('on', mode === 'clients');
  document.getElementById('hist-mode-warehouses')?.classList.toggle('on', mode === 'warehouses');
  const input = document.getElementById('hist-search');
  if (input) {
    input.placeholder = mode === 'clients' ? '🔍 Телефон или адрес' : '🔍 Название склада';
    input.value = '';
  }
  query = '';
  haptic('select');
  loadHistory();
}

export function onHistorySearch(value) {
  query = value;
  clearTimeout(searchTimer);
  searchTimer = setTimeout(loadHistory, 350);
}

export async function loadHistory() {
  if (!state.currentUser) return;
  const seq = ++loadSeq;
  setList('<div class="empty-state">Загрузка…</div>');
  try {
    const html = mode === 'clients' ? await clientsListHtml() : await warehousesListHtml();
    if (seq === loadSeq) setList(html);
  } catch (err) {
    if (seq === loadSeq) setList(emptyState('⚠️', 'Не удалось загрузить историю: ' + err.message));
  }
}

// ── Клиенты ──────────────────────────────────────────────────────────────────

async function clientsListHtml() {
  const q = cleanQuery(query);
  let filter = '';
  if (q) {
    const digits = q.replace(/\D/g, '');
    // Буквы — ищем и по адресу, и по имени клиента
    if (/[a-zа-яіїєґ]/i.test(q)) filter = `&or=(address.ilike.*${enc(q)}*,client_name.ilike.*${enc(q)}*)`;
    else if (digits.length >= 3) filter = `&client_phone=like.*${enc(digits)}*`;
  }
  const rows = await sbRest(
    'orders?select=id,address,client_phone,client_name,note,status,created_at' +
    `&client_phone=not.is.null${filter}&order=created_at.desc&limit=${CLIENTS_LIMIT}`
  ) || [];

  const byPhone = new Map();
  rows.forEach(o => {
    const phone = normalizeUaPhone(o.client_phone) || o.client_phone;
    if (!phone) return;
    if (!byPhone.has(phone)) byPhone.set(phone, { phone, name: '', count: 0, last: o.created_at, addresses: new Set() });
    const c = byPhone.get(phone);
    c.count++;
    if (!c.name && o.client_name) c.name = o.client_name; // самое свежее имя (строки идут от новых к старым)
    if (o.address) c.addresses.add(o.address);
  });

  if (!byPhone.size) {
    return q
      ? emptyState('🔍', 'Никого не нашли. Ищи по имени, адресу или части номера: 067 123')
      : emptyState('👤', 'Клиентов пока нет — история копится с каждой доставкой');
  }

  const head = `<div class="section-head"><span class="section-title">${q ? 'Найдено' : 'Недавние клиенты'} · ${byPhone.size}</span></div>`;
  return head + [...byPhone.values()].map(c => {
    const addrs = [...c.addresses];
    return `
      <button type="button" class="task-card hist-item" data-act="openClient" data-phone="${esc(c.phone)}">
        <div class="task-top">
          <div class="task-icon">👤</div>
          <div class="task-main">
            <div class="task-title">${esc(c.name || c.phone)}</div>
            ${c.name ? `<div class="task-meta">📱 ${esc(c.phone)}</div>` : ''}
            <div class="task-meta">${esc(addrs[0] || '')}${addrs.length > 1 ? ` · ещё ${addrs.length - 1}` : ''}</div>
            <div class="tags">
              <span class="tag tag-blue">📦 ${c.count} ${plural(c.count, 'заказ', 'заказа', 'заказов')}</span>
              <span class="tag">последний ${esc(fmtDate(c.last))}</span>
            </div>
          </div>
          <span class="hist-chevron">›</span>
        </div>
      </button>`;
  }).join('');
}

export async function openClientCard(phone) {
  const p = normalizeUaPhone(phone) || phone;
  if (!p) return;
  openSheet(`👤 ${p}`, '<div class="empty-state">Загрузка…</div>');
  try {
    const [orders, visits] = await Promise.all([
      sbRest(`orders?select=*&client_phone=eq.${enc(p)}&order=created_at.desc&limit=100`),
      sbRest(`point_visits?select=onsite_min,total_min,done_at&client_phone=eq.${enc(p)}&order=done_at.desc&limit=50`)
    ]);
    const list = orders || [];
    const name = list.find(o => o.client_name)?.client_name;
    if (name) setSheetTitle(`👤 ${name}`);
    setSheetBody(clientCardHtml(p, list, visits || []));
  } catch (err) {
    setSheetBody(emptyState('⚠️', 'Не удалось загрузить: ' + err.message));
  }
}

const PROBLEM_HISTORY = {
  no_answer: '📵 Не дозвонились',
  postponed: '📅 Переносили',
  refused: '✖️ Отказ'
};

function statusTag(o) {
  if (o.status === 'delivered') return '<span class="tag tag-green">✓</span>';
  if (o.status === 'cancelled') return '<span class="tag tag-red">отказ</span>';
  return `<span class="tag">${o.archived_at ? '—' : 'в работе'}</span>`;
}

function warehouseNames(ids) {
  return (ids || [])
    .map(id => state.warehouses.find(w => Number(w.id) === Number(id))?.name)
    .filter(Boolean);
}

function clientCardHtml(phone, orders, visits) {
  const delivered = orders.filter(o => o.status === 'delivered').length;
  const first = orders.length ? orders[orders.length - 1].created_at : null;
  const last = orders.length ? orders[0].created_at : null;
  const onsite = median(onsiteValues(visits));

  // Адреса с количеством заказов и координатами последнего заказа на этот адрес
  const addrMap = new Map();
  orders.forEach(o => {
    if (!o.address) return;
    if (!addrMap.has(o.address)) addrMap.set(o.address, { address: o.address, count: 0, lat: o.lat, lng: o.lng });
    addrMap.get(o.address).count++;
  });
  const notes = [...new Set(orders.map(o => (o.note || '').trim()).filter(Boolean))].slice(0, 6);
  const names = [...new Set(orders.map(o => (o.client_name || '').trim()).filter(Boolean))];
  const isAdmin = canManageWarehouses();

  const who = `
    <div class="hint-text" style="margin:-4px 2px 10px;">📱 ${esc(phone)}${names.length > 1 ? ` · также записан как ${esc(names.slice(1).join(', '))}` : ''}</div>`;

  const actions = `
    <div class="act-row" style="margin-bottom:12px;">
      <button type="button" class="act-btn blue" data-act="openChat" data-phone="${esc(phone)}" aria-label="Чат">✈️</button>
      <button type="button" class="act-btn" data-act="copy" data-text="${esc(phone)}" aria-label="Скопировать номер">📞</button>
      <button type="button" class="act-btn" data-act="openReq" data-phone="${esc(phone)}" aria-label="Реквизиты">💳</button>
    </div>`;

  const stats = `
    <div class="hist-stats">
      ${statBox(orders.length, plural(orders.length, 'заказ', 'заказа', 'заказов'))}
      ${statBox(delivered, 'доставлено')}
      ${statBox(onsite !== null ? fmtMin(onsite) : '—', 'обычно у клиента')}
    </div>
    ${first ? `<div class="hint-text" style="margin:0 2px 12px;">Первый заказ ${esc(fmtDate(first))}, последний ${esc(fmtDate(last))}</div>` : ''}`;

  const addrs = addrMap.size ? `
    <div class="field-label">Адреса</div>
    ${[...addrMap.values()].map(a => {
      const lat = Number(a.lat);
      const lng = Number(a.lng);
      return `
      <div class="hist-row">
        <div class="hist-row-main">
          <div>${esc(a.address)}</div>
          <div class="small muted">${a.count} ${plural(a.count, 'раз', 'раза', 'раз')}</div>
        </div>
        ${isValidLatLng(lat, lng) ? `<button type="button" class="act-btn blue sm" data-act="openNav" data-lat="${esc(lat)}" data-lng="${esc(lng)}" aria-label="Навигатор">🧭</button>` : ''}
      </div>`;
    }).join('')}` : '';

  const notesHtml = notes.length ? `
    <div class="field-label" style="margin-top:14px;">Комментарии к заказам</div>
    ${notes.map(n => `<div class="hist-note">💬 ${esc(n)}</div>`).join('')}` : '';

  const list = orders.length ? `
    <div class="field-label" style="margin-top:14px;">Заказы</div>
    ${orders.map(o => {
      const whs = warehouseNames(o.warehouse_ids);
      const mgr = getManagerDisplayName(o.manager_id);
      // Удалять из истории можно только архивные задачи: активные живут в списке задач и маршруте.
      const canDel = isAdmin && o.archived_at;
      return `
      <div class="hist-row">
        <div class="hist-row-main">
          <div><b>${esc(fmtDate(o.created_at))}</b> · ${esc(o.address || '')}</div>
          <div class="small muted">${[whs.length ? '🏭 ' + whs.join(', ') : '', mgr ? '💼 ' + mgr : ''].filter(Boolean).map(esc).join(' · ')}</div>
          ${o.problem ? `<div class="small" style="color:var(--amber); margin-top:2px;">${esc(PROBLEM_HISTORY[o.problem] || '')}${o.problem_note ? ': ' + esc(o.problem_note) : ''}</div>` : ''}
        </div>
        ${statusTag(o)}
        ${canDel ? `<button type="button" class="act-btn danger sm" data-act="histDelOrder" data-id="${esc(o.id)}" data-phone="${esc(phone)}" aria-label="Удалить заказ из истории">🗑️</button>` : ''}
      </div>`;
    }).join('')}` : emptyState('📦', 'Заказов с этим номером нет');

  const active = orders.filter(o => !o.archived_at).length;
  const danger = isAdmin && orders.length ? `
    <div class="hist-danger">
      <button type="button" class="btn btn-outline danger-outline" data-act="histDelClient" data-phone="${esc(phone)}">🗑️ Удалить клиента из истории</button>
      ${active ? `<div class="small muted" style="margin-top:6px;">Задачи в работе (${active}) не удалятся — их убирают в списке задач.</div>` : ''}
    </div>` : '';

  return who + actions + stats + addrs + notesHtml + list + danger;
}

// ── Удаление из истории (только админ) ───────────────────────────────────────

/** Удаляет один архивный заказ и его визиты. */
export async function deleteHistoryOrder(id, phone) {
  if (!canManageWarehouses()) return;
  const orderId = Number(id);
  if (!Number.isSafeInteger(orderId)) return;
  if (!confirm('Удалить этот заказ из истории? Отменить будет нельзя.')) return;
  try {
    await sbRest(`point_visits?order_ids=cs.{${orderId}}`, { method: 'DELETE' });
    await sbRest(`orders?id=eq.${orderId}&archived_at=not.is.null`, { method: 'DELETE' });
    haptic('success');
    showToast('Заказ удалён из истории');
    await openClientCard(phone);
    loadHistory();
  } catch (err) {
    alert('Не удалось удалить: ' + err.message);
  }
}

/** Удаляет всю историю клиента: архивные заказы и визиты. Активные задачи не трогаем. */
export async function deleteHistoryClient(phone) {
  if (!canManageWarehouses()) return;
  const p = normalizeUaPhone(phone) || phone;
  if (!p) return;
  if (!confirm(`Удалить из истории все прошлые заказы и визиты клиента ${p}? Отменить будет нельзя.`)) return;
  try {
    await sbRest(`point_visits?client_phone=eq.${enc(p)}`, { method: 'DELETE' });
    await sbRest(`orders?client_phone=eq.${enc(p)}&archived_at=not.is.null`, { method: 'DELETE' });
    haptic('success');
    showToast('Клиент удалён из истории');
    closeHistoryCard();
    loadHistory();
  } catch (err) {
    alert('Не удалось удалить: ' + err.message);
  }
}

/** Удаляет один визит со склада. */
export async function deleteHistoryVisit(id, whId, whName) {
  if (!canManageWarehouses()) return;
  const visitId = Number(id);
  if (!Number.isSafeInteger(visitId)) return;
  if (!confirm('Удалить этот визит из истории склада? Время на складе пересчитается без него.')) return;
  try {
    await sbRest(`point_visits?id=eq.${visitId}`, { method: 'DELETE' });
    whVisitsCache.at = 0;
    haptic('success');
    showToast('Визит удалён');
    await openWarehouseCard(whId, whName);
    loadHistory();
  } catch (err) {
    alert('Не удалось удалить: ' + err.message);
  }
}

/** Удаляет всю историю склада (например, удалённого или созданного по ошибке). */
export async function clearWarehouseHistory(whId, whName) {
  if (!canManageWarehouses()) return;
  const id = whId !== '' && whId != null ? Number(whId) : null;
  const filter = id != null ? `warehouse_id=eq.${id}` : `warehouse_name=eq.${enc(whName || '')}`;
  if (id == null && !whName) return;
  if (!confirm(`Удалить всю историю визитов «${whName || 'склада'}»? Сам склад останется. Отменить будет нельзя.`)) return;
  try {
    await sbRest(`point_visits?${filter}&kind=in.(warehouse,np)`, { method: 'DELETE' });
    whVisitsCache.at = 0;
    haptic('success');
    showToast('История склада очищена');
    closeHistoryCard();
    loadHistory();
  } catch (err) {
    alert('Не удалось удалить: ' + err.message);
  }
}

// ── Склады ───────────────────────────────────────────────────────────────────

// Поиск по складам фильтрует на телефоне — визиты не перекачиваем на каждую букву.
let whVisitsCache = { at: 0, rows: [] };
const WH_CACHE_MS = 60000;

async function warehousesListHtml() {
  if (Date.now() - whVisitsCache.at > WH_CACHE_MS || !query) {
    const rows = await sbRest(
      'point_visits?select=warehouse_id,warehouse_name,onsite_min,done_at' +
      `&kind=in.(warehouse,np)&order=done_at.desc&limit=${WH_VISITS_LIMIT}`
    ) || [];
    whVisitsCache = { at: Date.now(), rows };
  }
  const visits = whVisitsCache.rows;

  const stats = new Map();
  const keyOf = (id, name) => (id != null ? `id:${Number(id)}` : `name:${name || ''}`);
  // Все текущие склады — даже без визитов
  state.warehouses.forEach(w => stats.set(keyOf(w.id), {
    id: Number(w.id), name: w.name, isNp: w.is_np === true, visits: [], last: null
  }));
  visits.forEach(v => {
    const key = keyOf(v.warehouse_id, v.warehouse_name);
    if (!stats.has(key)) {
      stats.set(key, { id: v.warehouse_id != null ? Number(v.warehouse_id) : null, name: v.warehouse_name || 'Склад', isNp: false, visits: [], last: null, removed: true });
    }
    const s = stats.get(key);
    s.visits.push(v);
    if (!s.last) s.last = v.done_at;
  });

  const q = cleanQuery(query).toLowerCase();
  const items = [...stats.values()]
    .filter(s => !q || String(s.name).toLowerCase().includes(q))
    .sort((a, b) => b.visits.length - a.visits.length || String(a.name).localeCompare(String(b.name), 'ru'));

  if (!items.length) return emptyState('🏭', q ? 'Склад не найден' : 'Складов пока нет');

  return items.map(s => {
    const med = median(onsiteValues(s.visits));
    const n = s.visits.length;
    const meta = n
      ? `${med !== null ? `⏱ обычно ${fmtMin(med)} · ` : ''}${n} ${plural(n, 'визит', 'визита', 'визитов')} · последний ${fmtDate(s.last)}`
      : 'визитов ещё не было';
    return `
      <button type="button" class="task-card hist-item" data-act="openWhHistory" data-id="${esc(s.id ?? '')}" data-name="${esc(s.name)}">
        <div class="task-top">
          <div class="task-icon ${s.isNp ? 'np' : 'pickup'}">${s.isNp ? '📮' : '🏭'}</div>
          <div class="task-main">
            <div class="task-title">${esc(s.name)}${s.removed ? ' <span class="tag">удалён</span>' : ''}</div>
            <div class="task-meta">${esc(meta)}</div>
          </div>
          <span class="hist-chevron">›</span>
        </div>
      </button>`;
  }).join('');
}

export async function openWarehouseCard(id, name) {
  const whId = id !== '' && id != null ? Number(id) : null;
  const wh = whId != null ? state.warehouses.find(w => Number(w.id) === whId) : null;
  const title = wh?.name || name || 'Склад';
  openSheet(`${wh?.is_np ? '📮' : '🏭'} ${title}`, '<div class="empty-state">Загрузка…</div>');
  try {
    const filter = whId != null ? `warehouse_id=eq.${whId}` : `warehouse_name=eq.${enc(name || '')}`;
    const visits = await sbRest(`point_visits?select=*&${filter}&order=done_at.desc&limit=200`) || [];
    setSheetBody(warehouseCardHtml(visits, whId, whId != null ? title : (name || '')));
  } catch (err) {
    setSheetBody(emptyState('⚠️', 'Не удалось загрузить: ' + err.message));
  }
}

function warehouseCardHtml(visits, whId, whName) {
  if (!visits.length) {
    return emptyState('🕓', 'Визитов ещё не было. Время на складе начнёт копиться после первых отметок «Готово».');
  }
  const onsite = onsiteValues(visits);
  const med = median(onsite);
  const avg = onsite.length ? onsite.reduce((a, b) => a + b, 0) / onsite.length : null;

  // Когда быстрее: утро / день / вечер (по Киеву — по локальному времени телефона)
  const buckets = { 'Утром (до 12)': [], 'Днём (12–15)': [], 'Вечером (после 15)': [] };
  visits.forEach(v => {
    const n = Number(v.onsite_min);
    if (!Number.isFinite(n) || n < 1 || n > ONSITE_MAX_MIN) return;
    const h = new Date(v.arrived_at || v.done_at).getHours();
    const key = h < 12 ? 'Утром (до 12)' : (h < 15 ? 'Днём (12–15)' : 'Вечером (после 15)');
    buckets[key].push(n);
  });
  const bucketRows = Object.entries(buckets).filter(([, arr]) => arr.length >= 3);

  const showDriver = canManageRoute();
  const isAdmin = canManageWarehouses();
  const whAttrs = `data-wh-id="${esc(whId ?? '')}" data-wh-name="${esc(whName || '')}"`;

  const stats = `
    <div class="hist-stats">
      ${statBox(visits.length, plural(visits.length, 'визит', 'визита', 'визитов'))}
      ${statBox(med !== null ? fmtMin(med) : '—', 'обычно на складе')}
      ${statBox(avg !== null ? fmtMin(avg) : '—', 'в среднем')}
    </div>
    ${onsite.length ? `<div class="hint-text" style="margin:0 2px 12px;">Быстрее всего ${esc(fmtMin(Math.min(...onsite)))}, дольше всего ${esc(fmtMin(Math.max(...onsite)))} · последний визит ${esc(fmtDate(visits[0].done_at))}</div>` : ''}
    ${!onsite.length ? '<div class="notice gray" style="margin-bottom:12px;"><span class="notice-text">Время на складе появится, когда водитель будет отмечать приезд — по GPS или кнопкой «📍 Я на месте».</span></div>' : ''}`;

  const timeOfDay = bucketRows.length ? `
    <div class="field-label">Когда быстрее</div>
    ${bucketRows.map(([label, arr]) => `
      <div class="hist-row">
        <div class="hist-row-main">${esc(label)}</div>
        <span class="tag tag-blue">≈ ${esc(fmtMin(median(arr)))}</span>
      </div>`).join('')}` : '';

  const list = `
    <div class="field-label" style="margin-top:14px;">Последние визиты</div>
    ${visits.slice(0, 20).map(v => {
      const n = Number(v.onsite_min);
      const time = Number.isFinite(n) && n > 0
        ? `📦 на месте ${fmtMin(n)}${n > ONSITE_MAX_MIN ? ' (не учтено — слишком долго)' : ''}`
        : (Number(v.total_min) > 0 ? `⏱ ${fmtMin(Number(v.total_min))} с прошлой точки` : '');
      const driver = showDriver ? getManagerDisplayName(v.driver_id) : '';
      return `
      <div class="hist-row">
        <div class="hist-row-main">
          <div><b>${esc(fmtDate(v.done_at, true))}</b></div>
          <div class="small muted">${esc([time, driver ? '🚚 ' + driver : ''].filter(Boolean).join(' · '))}</div>
        </div>
        ${isAdmin ? `<button type="button" class="act-btn danger sm" data-act="histDelVisit" data-id="${esc(v.id)}" ${whAttrs} aria-label="Удалить визит">🗑️</button>` : ''}
      </div>`;
    }).join('')}`;

  const danger = isAdmin ? `
    <div class="hist-danger">
      <button type="button" class="btn btn-outline danger-outline" data-act="histClearWh" ${whAttrs}>🗑️ Очистить историю склада</button>
    </div>` : '';

  return stats + timeOfDay + list + danger;
}

// ── Шторка карточки ──────────────────────────────────────────────────────────

function openSheet(title, bodyHtml) {
  const sheet = document.getElementById('history-sheet');
  const titleEl = document.getElementById('history-sheet-title');
  if (titleEl) titleEl.textContent = title;
  setSheetBody(bodyHtml);
  if (sheet) sheet.style.display = 'flex';
  haptic('select');
}

function setSheetTitle(title) {
  const titleEl = document.getElementById('history-sheet-title');
  if (titleEl) titleEl.textContent = title;
}

function setSheetBody(html) {
  const body = document.getElementById('history-sheet-body');
  if (body) body.innerHTML = html;
}

export function closeHistoryCard() {
  const sheet = document.getElementById('history-sheet');
  if (sheet) sheet.style.display = 'none';
}

// ── Подсказка в форме новой задачи: клиент уже заказывал ─────────────────────

let phoneTimer = null;
let phoneSeq = 0;
let phoneSuggestions = [];

export function clearOrderPhoneHistory() {
  phoneSuggestions = [];
  phoneSeq++;
  const box = document.getElementById('ord-phone-history');
  if (box) box.innerHTML = '';
}

export function onOrderPhoneInput(value) {
  clearTimeout(phoneTimer);
  const phone = normalizeUaPhone(value);
  if (!phone || phone.length < 13 || state.currentTaskMode === 'pickup') {
    clearOrderPhoneHistory();
    return;
  }
  phoneTimer = setTimeout(() => lookupPhone(phone), 450);
}

async function lookupPhone(phone) {
  const seq = ++phoneSeq;
  let rows = [];
  try {
    rows = await sbRest(`orders?select=address,lat,lng,note,client_name,created_at&client_phone=eq.${enc(phone)}&order=created_at.desc&limit=20`) || [];
  } catch (e) {
    console.warn('Подсказка по телефону:', e);
    return;
  }
  if (seq !== phoneSeq) return; // пока ждали ответ, номер поменяли
  const box = document.getElementById('ord-phone-history');
  if (!box) return;
  if (!rows.length) {
    box.innerHTML = '';
    phoneSuggestions = [];
    return;
  }

  const seen = new Set();
  phoneSuggestions = rows.filter(o => {
    if (!o.address || seen.has(o.address)) return false;
    seen.add(o.address);
    return isValidLatLng(Number(o.lat), Number(o.lng));
  }).slice(0, 3);
  const notes = [...new Set(rows.map(o => (o.note || '').trim()).filter(Boolean))].slice(0, 2);
  const knownName = rows.find(o => o.client_name)?.client_name || '';

  // Имя подставляем сразу, если менеджер его ещё не ввёл.
  const nameEl = document.getElementById('ord-client-name');
  if (knownName && nameEl && !nameEl.value.trim()) nameEl.value = knownName;

  box.innerHTML = `
    <div class="phone-hint">
      <div class="phone-hint-title">🔁 ${knownName ? esc(knownName) + ' уже заказывал(а)' : 'Клиент уже заказывал'} · ${rows.length} ${plural(rows.length, 'раз', 'раза', 'раз')}, последний ${esc(fmtDate(rows[0].created_at))}</div>
      ${phoneSuggestions.map((o, i) => `
        <div class="phone-hint-row">
          <span class="phone-hint-addr">${esc(o.address)}</span>
          <button type="button" class="wh-btn wh-btn-nav" data-act="histUseAddr" data-idx="${i}">Подставить</button>
        </div>`).join('')}
      ${notes.map(n => `<div class="small muted" style="margin-top:4px;">💬 ${esc(n)}</div>`).join('')}
    </div>`;
}

export function applyHistoryAddress(idx) {
  const o = phoneSuggestions[Number(idx)];
  if (!o) return;
  const set = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
  set('ord-address', o.address);
  set('ord-lat', String(o.lat));
  set('ord-lng', String(o.lng));
  const status = document.getElementById('ord-coords-status');
  if (status) status.textContent = '📍 Адрес из истории клиента';
  document.getElementById('geo-suggestions')?.classList.remove('open');
  haptic('success');
  showToast('Адрес подставлен');
}

// Вызовы из onclick в HTML
window.setHistoryMode = setHistoryMode;
window.onHistorySearch = onHistorySearch;
window.closeHistoryCard = closeHistoryCard;
window.onOrderPhoneInput = onOrderPhoneInput;
