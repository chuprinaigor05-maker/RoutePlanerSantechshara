export const CONFIG = {
  SUPABASE_URL: "https://jwtyjhmvmlnanqwkvpvs.supabase.co",
  SUPABASE_KEY: "sb_publishable_WWpk3fDBOoTyHxvbhl9YEA_0vq3vM-v",
  // Ключ виден в браузере всем, кто открывает приложение. Защищает его только
  // ограничение в Google Cloud: по сайту (HTTP referrer) и по списку API.
  GOOGLE_MAPS_KEY: "ВСТАВЬТЕ_НОВЫЙ_КЛЮЧ",
  DEFAULT_START: {
    lat: 50.5205,
    lng: 30.4675,
    label: "Оболонь / Минский массив"
  },
  END_POINTS: {
    home: { lat: 50.501539, lng: 30.494784, label: "🏠 Дом" },
    office: { lat: 50.473765, lng: 30.587983, label: "🏢 Офис" }
  },
  GPS_INTERVAL_MS: 15000
};
