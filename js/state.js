import { CONFIG } from './config.js';
import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';

export const tg = window.Telegram.WebApp;
tg.ready();
tg.expand();

export const supabase = createClient(CONFIG.SUPABASE_URL, CONFIG.SUPABASE_KEY);
export const PICKUP_MARKER = '__WAREHOUSE_PICKUP__';
export const todayStr = new Date().toISOString().split('T')[0];

const savedRadius = parseFloat(localStorage.getItem('driver_nearby_radius_km'));

export const state = {
  currentUser: null,
  appUsers: [],
  warehouses: [],
  orders: [],
  requisites: [],
  driverLocations: [],
  selectedWhForOrder: new Set(),
  currentTaskMode: 'delivery',
  builtRouteSteps: [],
  activeRouteStart: null,
  activeRouteStats: '',
  activeRouteDate: null,
  pickTarget: null,
  nearbyRadiusKm: (!isNaN(savedRadius) && savedRadius >= 1 && savedRadius <= 100) ? savedRadius : 10,
  activeChatPhoneForModal: '',

  isGpsTracking: false,
  gpsWatchId: null,
  gpsBackupTimerId: null,
  lastSentTimestamp: 0,
  lastKnownCoords: null,
  wakeLockSentinel: null,

  gmap: null,
  geocoder: null,
  trafficLayer: null,
  isTrafficOn: false,
  isHybrid: false,
  sharedInfoWindow: null,
  gWhMarkers: [],
  gDriverMarkers: [],
  gRouteOverlays: [],
  gHighlightOverlays: []
};

export function getActiveDriverRecord() {
  return state.driverLocations.find(d => d.is_online) || state.driverLocations[0] || null;
}

export function getEffectiveRadiusKm() {
  const activeDriver = getActiveDriverRecord();
  if (state.currentUser?.role === 'driver' || state.currentUser?.role === 'admin') {
    return state.nearbyRadiusKm;
  }
  const dbRadius = parseFloat(activeDriver?.nearby_radius_km);
  if (!isNaN(dbRadius) && dbRadius >= 1 && dbRadius <= 100) {
    return dbRadius;
  }
  return state.nearbyRadiusKm;
}

export function canManageWarehouses() {
  return state.currentUser && state.currentUser.role === 'admin';
}

export function isPickupOnlyTask(orderObj) {
  return orderObj && (
    orderObj.address === PICKUP_MARKER ||
    (orderObj.address && orderObj.address.startsWith('📦 Забор со склада'))
  );
}

export function getManagerDisplayName(managerId) {
  if (!managerId) return '';
  const found = state.appUsers.find(u => Number(u.telegram_id) === Number(managerId));
  return found ? found.full_name : '';
}

export function normalizeUaPhone(rawPhone) {
  if (!rawPhone) return '';
  const digits = String(rawPhone).replace(/\D/g, '');
  if (!digits) return '';
  if (digits.length === 10 && digits.startsWith('0')) return '+38' + digits;
  if (digits.length === 12 && digits.startsWith('380')) return '+' + digits;
  if (digits.length === 9) return '+380' + digits;
  return '+' + digits;
}

export function haversineDist(lat1, lng1, lat2, lng2) {
  const R = 6371;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLng = (lng2 - lng1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
            Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
            Math.sin(dLng / 2) * Math.sin(dLng / 2);
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export async function sbRest(path, options = {}) {
  const url = `${CONFIG.SUPABASE_URL}/rest/v1/${path}`;
  const tgId = state.currentUser?.telegram_id || tg.initDataUnsafe?.user?.id || '';
  const headers = {
    'apikey': CONFIG.SUPABASE_KEY,
    'Authorization': `Bearer ${CONFIG.SUPABASE_KEY}`,
    'Content-Type': 'application/json',
    ...(tgId ? { 'x-telegram-id': String(tgId) } : {}),
    ...(options.headers || {})
  };
  const res = await fetch(url, { ...options, headers });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`HTTP ${res.status}: ${errText}`);
  }
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

export function setupRealtimeSubscriptions(handlers) {
  try {
    supabase
      .channel('public:all-changes')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'orders' }, () => handlers.onOrders?.())
      .on('postgres_changes', { event: '*', schema: 'public', table: 'warehouses' }, () => handlers.onWarehouses?.())
      .on('postgres_changes', { event: '*', schema: 'public', table: 'requisites' }, () => handlers.onRequisites?.())
      .on('postgres_changes', { event: '*', schema: 'public', table: 'driver_locations' }, () => handlers.onDriverLocations?.())
      .on('postgres_changes', { event: '*', schema: 'public', table: 'app_users' }, () => handlers.onUsers?.())
      .subscribe((status) => {
        if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
          handlers.onFallbackPoll?.();
        }
      });
  } catch (e) {
    console.warn('Realtime fallback:', e);
  }
}
