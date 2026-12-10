// «Не получилось доставить»: причина срыва, перенос на завтра, отказ клиента.
import { state, sbRest, haptic, showToast, getTomorrow, canManageRoute } from './state.js';
import { esc } from './utils.js';
import { applyProblemToRoute, buildOptimalRoute, isOwnRoute } from './route.js';
import { notify } from './notify.js';

export const PROBLEM_LABELS = {
  no_answer: '📵 Не дозвонились',
  postponed: '📅 Перенос',
  refused: '✖️ Отказ'
};

let draft = null; // { ids: number[], reason: string|null }
let onChanged = null;

/** app.js передаёт перерисовку списка задач. */
export function registerProblemCallbacks({ onOrdersChanged }) {
  onChanged = onOrdersChanged;
}

function parseIds(raw) {
  return String(raw || '').split(',').map(Number).filter(n => Number.isSafeInteger(n) && n > 0);
}

export function openProblemModal(rawIds) {
  if (!canManageRoute()) return;
  const ids = parseIds(rawIds);
  const orders = state.orders.filter(o => ids.includes(Number(o.id)));
  if (!orders.length) return;
  draft = { ids, reason: null };

  const o = orders[0];
  const who = [o.client_name, o.client_phone].filter(Boolean).join(' · ');
  const target = document.getElementById('problem-target');
  if (target) target.innerHTML = `<b>${esc(o.address || '')}</b>${who ? `<br>👤 ${esc(who)}` : ''}`;
  const note = document.getElementById('problem-note');
  if (note) note.value = '';
  renderReasonButtons();
  document.getElementById('problem-modal').style.display = 'flex';
  haptic('select');
}

export function closeProblemModal() {
  const modal = document.getElementById('problem-modal');
  if (modal) modal.style.display = 'none';
  draft = null;
}

function renderReasonButtons() {
  document.querySelectorAll('#problem-modal .problem-opt').forEach(btn => {
    btn.classList.toggle('on', btn.dataset.reason === draft?.reason);
  });
  const submit = document.getElementById('problem-submit');
  if (submit) submit.disabled = !draft?.reason;
}

export function pickProblemReason(reason) {
  if (!draft || !PROBLEM_LABELS[reason]) return;
  draft.reason = reason;
  renderReasonButtons();
  haptic('select');
}

export async function submitProblem() {
  if (!draft?.reason) return;
  const { ids, reason } = draft;
  const comment = (document.getElementById('problem-note')?.value || '').trim().slice(0, 300);
  if (reason === 'refused' && !confirm('Отметить отказ? Задача уйдёт в историю и пропадёт из списка.')) return;

  const btn = document.getElementById('problem-submit');
  if (btn) { btn.disabled = true; btn.textContent = 'Сохраняю…'; }
  const now = new Date().toISOString();
  const patch = { problem: reason, problem_note: comment || null, problem_at: now };
  if (reason === 'postponed') patch.postponed_until = getTomorrow();
  if (reason === 'refused') {
    patch.status = 'cancelled';
    patch.archived_at = now;
  }

  try {
    await sbRest(`orders?id=in.(${ids.join(',')})`, { method: 'PATCH', body: JSON.stringify(patch) });
    if (reason === 'refused') {
      state.orders = state.orders.filter(o => !ids.includes(Number(o.id)));
    } else {
      state.orders.filter(o => ids.includes(Number(o.id))).forEach(o => Object.assign(o, patch));
    }
    closeProblemModal();
    onChanged?.();
    await applyProblemToRoute(ids, reason).catch(e => console.warn('Маршрут после срыва:', e));
    onChanged?.(); // время прибытия в карточках — уже по новому порядку точек
    haptic('success');

    const res = await notify('problem', null, state.currentUser?.telegram_id, { reason, order_ids: ids, comment });
    const what = reason === 'no_answer'
      ? 'Точка перенесена в конец маршрута'
      : (reason === 'postponed' ? 'Задача перенесена на завтра' : 'Отказ отмечен, задача в истории');
    showToast(res.ok ? `${what} · менеджер уведомлён` : `${what}, но уведомление не ушло: ${res.error}`, 3500);
  } catch (err) {
    alert('Не удалось сохранить: ' + err.message);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = 'Сообщить менеджеру'; }
  }
}

/** Перенесённую задачу вернуть на сегодня. */
export async function returnPostponed(rawId) {
  const id = Number(rawId);
  const order = state.orders.find(o => Number(o.id) === id);
  if (!order) return;
  try {
    const patch = { postponed_until: null, problem: null, problem_note: null, problem_at: null };
    await sbRest(`orders?id=eq.${id}`, { method: 'PATCH', body: JSON.stringify(patch) });
    Object.assign(order, patch);
    onChanged?.();
    haptic('success');
    if (isOwnRoute()) {
      await buildOptimalRoute({ auto: true });
      onChanged?.();
      showToast('Задача возвращена в сегодняшний маршрут');
    } else {
      showToast('Задача возвращена на сегодня');
    }
  } catch (err) {
    alert('Не удалось вернуть задачу: ' + err.message);
  }
}

window.closeProblemModal = closeProblemModal;
window.submitProblem = submitProblem;
