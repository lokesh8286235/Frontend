/* Floop Captain — static frontend, talks to live backend via fetch.
   Only /api/rider/... endpoints are used: a rider can only ever see their own data. */
'use strict';

const API = 'https://mana-nellore-mana-nellore.up.railway.app';
const TOKEN_KEY = 'mana_rider_token';

/* ================= GOOGLE MAPS (ported 20261017) =================
   Maps API key: fetched once from backend /api/config at boot (never hardcoded).
   Rotating the key in Railway env vars takes effect on next app load, no redeploy. */
let MAPS_KEY = '';
/* r81: cache the Maps key locally — /api/config on a cold backend can take
   20-30 s, and the Home map stayed pale grey until the key arrived. The
   cached key lets the script load at once; the config fetch still refreshes
   it in the background (rotation overwrites the cache). */
try { MAPS_KEY = localStorage.getItem('mn_maps_key') || ''; } catch (e) {}
/* r95 (F4): Google Cloud Map ID for the vector map (rotation + the Google
   Maps navigation look). The user created the Map ID in the FLOOP project's
   Google Cloud console (Maps JS API -> Map management -> Create Map ID) and
   will paste the value here — ONE place only. Until then it stays '' and the
   app runs exactly as before on raster tiles (north-up, no rotation). */
const MAP_ID = '1ac58d9ddd2dde6153a1ba81'; /* r95: Google Cloud Map ID (JavaScript, Vector) — user-provided 2026-11-29; rotation activates with this value */
let _configPromise = null;
/* r82 (m1): payout-rate fallbacks, sourced from /api/config (null until
   the config loads — breakdownLines shows '—' rather than a guessed rate). */
let RIDER_PER_KM_PAISE = null, RIDER_PER_STOP_PAISE = null, RIDER_BASE_PAISE = null, RIDER_BASE_KM = null;
function fetchBackendConfig() {
  if (!_configPromise) {
    _configPromise = fetch(API + '/api/config', { cache: 'no-store' })
      .then(r => r.ok ? r.json() : {})
      .then(cfg => {
        if (cfg && cfg.maps_key) {
          MAPS_KEY = cfg.maps_key;
          try { localStorage.setItem('mn_maps_key', MAPS_KEY); } catch (e) {}
        }
        /* r82 (m1) + r83: cache the payout-rate fallbacks from config so the
           breakdown never hardcodes ₹8/km / ₹5/stop. The backend does not
           expose trip_payout in /api/config, so the rider rates are read
           from the published customer-fee block (base_paise / base_km /
           per_km_paise) and otw_flat_fee_paise (per stop) — live config
           today: 2000/2/800/500, the same values as the backend
           tripPayout defaults. If the backend ever exposes trip_payout,
           read that instead. */
        var cf = (cfg && cfg.customer_fee) || {};
        if (cf.per_km_paise != null && isFinite(+cf.per_km_paise)) RIDER_PER_KM_PAISE = +cf.per_km_paise;
        else if (cfg && cfg.per_km_paise != null && isFinite(+cfg.per_km_paise)) RIDER_PER_KM_PAISE = +cfg.per_km_paise;
        if (cf.base_paise != null && isFinite(+cf.base_paise)) RIDER_BASE_PAISE = +cf.base_paise;
        if (cf.base_km != null && isFinite(+cf.base_km)) RIDER_BASE_KM = +cf.base_km;
        if (cfg && cfg.otw_flat_fee_paise != null && isFinite(+cfg.otw_flat_fee_paise)) RIDER_PER_STOP_PAISE = +cfg.otw_flat_fee_paise;
        return cfg || {};
      })
      .catch(() => ({})); // backend unreachable: map features degrade, rest of app works
  }
  return _configPromise;
}
// Warm the Maps API key cache at boot so the Maps tab is fast
try { fetchBackendConfig(); } catch (e) {}

/* Build stamp — checked against version.txt by checkAppVersion() so a stale
   cached app.js self-reloads to the live build (same mechanism as the
   customer app). Bump this + version.txt + the ?v= queries in index.html
   on every rider build. */
const APP_V = '20261024r111-option3-fix1';

/* Offer alert window (r77): the Home-sheet offer counts down 25 s — inside the
   backend's 30 s offer window (dispatch.js OFFER_WINDOW_SEC = 30). the previous 35 s
   could outlive the server-side offer. Add-on offers get 20 s. */
const OFFER_ALERT_SECS = 25;
const ADDON_ALERT_SECS = 20;

/* Nellore service-area centre — the map fallback when there is no GPS fix. */
const NELLORE_CENTER = { lat: 14.4426, lng: 79.9865 };

const state = {
  token: localStorage.getItem(TOKEN_KEY) || null,
  rider: null,
  online: false,
  available: [],
  active: [], // full delivery detail — written ONLY by loadActive()
  activeCount: 0, // lightweight count from the summary endpoint (badges, slot guard)
  earnings: null,
  timers: [],
  lastLocAt: null,
  pickupPhotos: {}, // deliveryId -> dataURL (temp, per session)
  deliveryPhotos: {}, // deliveryId -> dataURL (optional proof at completion)
  onboardPhotos: {}, // { aadhaar, profile } dataURLs for first-time KYC
  currentPos: null, // rider's latest GPS fix {lat, lng}
  _currentPosSource: null, // r102: provenance of currentPos — 'gps' | 'manual' | 'backend' | null. A pin the rider set himself IS a route origin (supersedes r101); with no pin set, GPS wins, then the fresh backend position. — used by Maps tab
  tripMode: false, // r77: true while a trip is in progress (Home sheet shows trip mode)
  tripPay: [], // r77: per-trip {tripId, payout_paise, breakdown} for the combined payout view
  lastCelebration: null, // r77: {payout_paise, breakdown, customer} kept for Earnings "just now" row
};

const $ = (sel, root) => (root || document).querySelector(sel);
const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));

/* ---------------- formatting ---------------- */
function fmtRs(paise) {
  const n = Number(paise || 0);
  return '₹' + (n / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/* 1GB-RAM phones: request a downscaled variant of backend /img/ photos
   (backend ?w=, src/routes/img.js). Smaller download AND a smaller decoded
   bitmap. Local files and https passthroughs pass through untouched. */
function simg(url, w) {
  url = url || '';
  if (w > 0 && url.indexOf('/img/') >= 0 && url.indexOf('?') < 0) return url + '?w=' + w;
  return url;
}
/* Mono eyebrow label (signature element of the design language). */
function eyebrow(t, center) {
  return '<div class="eyebrow' + (center ? ' center' : '') + '">' + esc(t) + '</div>';
}
/* Skeleton placeholder: shimmering block roughly matching the content being loaded. */
function skel(h) {
  return '<div class="skel" style="height:' + (h || 120) + 'px;margin-bottom:12px" aria-hidden="true"></div>';
}
function fmtDate(d) {
  if (d == null) return ''; /* r98: new Date(null) is the epoch (a fake date) — null prints nothing */
  try { return new Date(d).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' }); }
  catch (e) { return String(d || ''); }
}
/* r82 (B1): the old UTC today-helper is deleted — every "today" in this
   app is IST (istTodayStr); the UTC helper made the Earnings hero disagree
   with the Trips tab by a whole morning's pay. */

/* ---------------- toast ---------------- */
function toast(msg, type) {
  const root = $('#toast-root');
  const t = document.createElement('div');
  t.className = 'toast' + (type ? ' ' + type : '');
  t.textContent = msg;
  root.appendChild(t);
  setTimeout(() => { t.style.opacity = '0'; t.style.transition = 'opacity .3s'; setTimeout(() => t.remove(), 350); }, 2800);
}

/* r77: vibrate patterns exactly as the design preview does (guarded, no-op on desktop). */
function vib(pattern) {
  try { if (navigator.vibrate) navigator.vibrate(pattern); } catch (e) {}
}
/* r77: online-today duration — client-side accumulator in localStorage.
   Session start is recorded on a successful go-online; accumulated on go-offline.
   Labelled as session time in the UI; never a backend value. */
const ONLINE_TIME_KEY = 'r77_online_time';
/* r83: page-load timestamp — a session start older than this belongs to a
   previous page load (see loadProfile's stale-start guard). */
const BOOT_AT = Date.now();
function onlineSessionStart() {
  try { localStorage.setItem(ONLINE_TIME_KEY + '_start', String(Date.now())); } catch (e) {}
}
function onlineSessionEnd() {
  try {
    const st = Number(localStorage.getItem(ONLINE_TIME_KEY + '_start') || 0);
    if (!st) return;
    localStorage.removeItem(ONLINE_TIME_KEY + '_start');
    const today = istTodayStr(); /* r82 (B1): IST, not UTC */
    const store = JSON.parse(localStorage.getItem(ONLINE_TIME_KEY) || '{}');
    store[today] = (Number(store[today] || 0)) + (Date.now() - st);
    localStorage.setItem(ONLINE_TIME_KEY, JSON.stringify(store));
  } catch (e) {}
}
function onlineTodayMs() {
  try {
    const store = JSON.parse(localStorage.getItem(ONLINE_TIME_KEY) || '{}');
    let ms = Number(store[istTodayStr()] || 0); /* r82 (B1): IST, not UTC */
    const st = Number(localStorage.getItem(ONLINE_TIME_KEY + '_start') || 0);
    if (st && state.online) ms += Date.now() - st;
    return ms;
  } catch (e) { return 0; }
}
function fmtOnlineToday() {
  const mins = Math.floor(onlineTodayMs() / 60000);
  const h = Math.floor(mins / 60), m = mins % 60;
  return h > 0 ? h + 'h ' + m + 'm' : m + 'm';
}
/* r84: repaint the Home "online today" tile in place. updateHomeEarnings()
   does the same write but only runs on earnings loads, so the tile sat at 0m
   for minutes while online; the 15s tick in renderHome calls this directly. */
function paintOnlineTile() {
  try { const el = document.getElementById('idle-online'); if (el) el.textContent = fmtOnlineToday(); } catch (e) {}
}
/* r83: seed the online-minutes session only if none is running (used on a
   boot restore while already online — before this, a rider online at boot
   never got a session start, so "online today" stayed 0m all day). */
function onlineSessionEnsure() {
  try { if (!localStorage.getItem(ONLINE_TIME_KEY + '_start')) onlineSessionStart(); } catch (e) {}
}
/* r83: bank the online-minutes session when the page is hidden or killed —
   without this, a rider who closes the app while online loses the whole
   session's minutes (and a later boot would over-count from the stale
   start). The background interval itself is not counted (the app is not
   running); pageshow re-seeds when the rider returns. A crash that skips
   pagehide is caught by the stale-start guard in loadProfile. */
try {
  window.addEventListener('pagehide', function () { if (state.online) onlineSessionEnd(); });
  window.addEventListener('pageshow', function () { if (state.online) onlineSessionEnsure(); });
} catch (e) {}
/* r77: rider initials for the Home header avatar (real name only, never a sample). */
function riderInitials() {
  const name = ((state.rider && state.rider.name) || 'Rider').trim().split(/\s+/);
  return ((name[0] || 'R')[0] + (name[1] ? name[1][0] : '')).toUpperCase();
}
/* r77: count DISTINCT trips (COUNT DISTINCT COALESCE(trip_id, id)) — the backend
   counts trips, not orders, for the max-3 rule (rider.js:1127-1134). Counting
   order rows miscounts a 2-order trip as 2 of 3 slots. */
function countTrips(list) {
  const seen = new Set();
  (list || []).forEach(d => seen.add(String(d.trip_id || d.id)));
  return seen.size;
}

/* ---------------- API ---------------- */
async function api(path, opts) {
  opts = opts || {};
  const headers = { 'Content-Type': 'application/json' };
  if (state.token) headers['Authorization'] = 'Bearer ' + state.token;
  let res;
  try {
    res = await fetch(API + path, {
      method: opts.method || 'GET',
      headers,
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
  } catch (e) {
    throw new Error('Network error. Check your internet connection.');
  }
  let data = null;
  try { data = await res.json(); } catch (e) { /* non-JSON */ }
  if (res.status === 401) {
    // Prefer the backend's specific message (e.g. "Invalid or expired OTP").
    const msg = (data && (data.error || data.message)) || 'Session expired. Please log in again.';
    // Only bounce to login when the backend says the TOKEN itself is bad.
    // A 401 for any other reason (e.g. a wrong delivery OTP) must not kill
    // the rider's session — the error is shown as a toast instead.
    const sessionDead = /token|session/i.test(msg);
    if (sessionDead && state.token) { logout(); }
    throw new Error(msg);
  }
  if (!res.ok) {
    const msg = (data && (data.error || data.message)) || ('Request failed (' + res.status + ')');
    throw new Error(msg);
  }
  return data || {};
}

/* ---------------- timers ---------------- */
/* r98: easeIO (cubic in-out) — the preview's easing, shared by the Accept
   zoom and the trip-complete count. */
function easeIO(t) { return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2; }
function sleepMs(ms) { return new Promise(r => setTimeout(r, ms)); }
function clearTimers() {
  state._acceptZoomToken = (state._acceptZoomToken || 0) + 1; /* r98: leaving cancels the Accept zoom */
  state.timers.forEach(clearInterval);
  state.timers = [];
}
function every(ms, fn) {
  const id = setInterval(fn, ms);
  state.timers.push(id);
  return id;
}

/* Photos captured for pickup/delivery proof live in memory AND in
   sessionStorage. iOS Safari often kills the background tab when the camera
   opens — without the sessionStorage copy the rider would return to a
   reloaded page with the photo gone and have to retake it. */
const PHOTO_PREFIX = { pickup: 'mn_pickup_', delphoto: 'mn_delphoto_', onboard: 'mn_onboard_' };
function persistPhoto(kind, id, url) {
  try { sessionStorage.setItem(PHOTO_PREFIX[kind] + id, url); } catch (e) { /* quota/privacy — memory copy still works */ }
}
function restorePhotos() {
  try {
    Object.keys(PHOTO_PREFIX).forEach(kind => {
      const pfx = PHOTO_PREFIX[kind];
      const store = kind === 'pickup' ? state.pickupPhotos : kind === 'onboard' ? state.onboardPhotos : state.deliveryPhotos;
      for (let i = sessionStorage.length - 1; i >= 0; i--) {
        const k = sessionStorage.key(i);
        if (k && k.indexOf(pfx) === 0) store[k.slice(pfx.length)] = sessionStorage.getItem(k);
      }
    });
  } catch (e) { /* private mode — memory copy still works */ }
}
function clearPersistedPhoto(kind, id) {
  try { sessionStorage.removeItem(PHOTO_PREFIX[kind] + id); } catch (e) {}
}
function clearAllPersistedPhotos() {
  try {
    Object.keys(PHOTO_PREFIX).forEach(kind => {
      const pfx = PHOTO_PREFIX[kind];
      for (let i = sessionStorage.length - 1; i >= 0; i--) {
        const k = sessionStorage.key(i);
        if (k && k.indexOf(pfx) === 0) sessionStorage.removeItem(k);
      }
    });
  } catch (e) {}
}

/* ---------------- icons (inline SVG, no emojis) ---------------- */
const I = {
  bike: '<svg viewBox="0 0 24 24" fill="none" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="5.5" cy="17.5" r="3.5"/><circle cx="18.5" cy="17.5" r="3.5"/><path d="M12 17.5V14l-3-3 4-3 2 3 2-3"/><path d="M9 6h4l2 5"/></svg>',
  home: '<svg viewBox="0 0 24 24" fill="none" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 10.5 12 3l9 7.5"/><path d="M5 9.5V21h14V9.5"/></svg>',
  box: '<svg viewBox="0 0 24 24" fill="none" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 8 12 3 3 8v8l9 5 9-5V8z"/><path d="M3 8l9 5 9-5"/><path d="M12 13v8"/></svg>',
  truck: '<svg viewBox="0 0 24 24" fill="none" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 7h12v9H1z"/><path d="M13 10h5l3 3v3h-8"/><circle cx="6" cy="18.5" r="1.8"/><circle cx="17" cy="18.5" r="1.8"/></svg>',
  wallet: '<svg viewBox="0 0 24 24" fill="none" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="6" width="20" height="14" rx="2"/><path d="M2 10h20"/><circle cx="17" cy="15" r="1.4" fill="currentColor"/></svg>',
  pin: '<svg viewBox="0 0 24 24" fill="none" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 21s-7-5.5-7-11a7 7 0 0 1 14 0c0 5.5-7 11-7 11z"/><circle cx="12" cy="10" r="2.5"/></svg>',
  phone: '<svg viewBox="0 0 24 24" fill="none" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.13.96.36 1.9.7 2.8a2 2 0 0 1-.45 2.1L8.1 9.9a16 16 0 0 0 6 6l1.3-1.25a2 2 0 0 1 2.1-.45c.9.34 1.84.57 2.8.7A2 2 0 0 1 22 16.9z"/></svg>',
  check: '<svg viewBox="0 0 24 24" fill="none" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>',
  camera: '<svg viewBox="0 0 24 24" fill="none" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/></svg>',
  out: '<svg viewBox="0 0 24 24" fill="none" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="m16 17 5-5-5-5"/><path d="M21 12H9"/></svg>',
  user: '<svg viewBox="0 0 24 24" fill="none" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>',
  refresh: '<svg viewBox="0 0 24 24" fill="none" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M23 4v6h-6"/><path d="M20.5 15a9 9 0 1 1-1.4-8.4L23 10"/></svg>',
  flag: '<svg viewBox="0 0 24 24" fill="none" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 22V4c4-2 8 2 12 0v9c-4 2-8-2-12 0"/></svg>',
  alert: '<svg viewBox="0 0 24 24" fill="none" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 9v4"/><path d="M12 17h.01"/><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/></svg>',
  shield: '<svg viewBox="0 0 24 24" fill="none" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="m9 12 2 2 4-4"/></svg>', /* r98: Safety shield — ink/lime, never red, never blue */
};

/* ---------------- auth / session ---------------- */
function logout() {
  /* r83: bank the online-minutes session (a stale start would inflate the
     next login's figure) and take the rider offline on the backend — a
     sign-out that leaves them "online" would keep dispatch offering them
     orders they never see. The offline PUT is best-effort raw fetch (never
     api(), which would re-enter logout on a 401) and never blocks logout. */
  onlineSessionEnd();
  try {
    if (state.token) fetch(API + '/api/rider/online', { method: 'PUT', headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + state.token }, body: JSON.stringify({ online: false }) }).catch(function () {});
  } catch (e) {}
  stopBgTracking(); /* native background GPS must die first */
  stopLiveTracking(); /* GPS watchPosition must die first — never PUT location after logout */
  stopOfferPoll(); /* offer polling must not outlive the session */
  state.token = null;
  try { localStorage.removeItem('floop_push_sent'); } catch (e) {} /* re-register push on next login */
  state.rider = null;
  state.online = false;
  state.available = [];
  state.active = [];
  state.activeCount = 0;
  state.pickupPhotos = {};
  state.deliveryPhotos = {};
  clearAllPersistedPhotos();
  clearTimers();
  try { localStorage.removeItem(TOKEN_KEY); } catch (e) {}
  try { localStorage.removeItem(ACTIVE_SNAPSHOT_KEY); } catch (e) {} /* r81: never resurrect a trip after logout */
  if (location.hash !== '#/login') location.hash = '#/login';
  else route();
}

async function loadProfile() {
  const data = await api('/api/rider/profile');
  const rider = data.rider || data;
  // Backend nests the user's name/phone under rider.user — normalize for the UI.
  if (rider.user) {
    if (!rider.name) rider.name = rider.user.name;
    if (!rider.phone) rider.phone = rider.user.phone;
    if (!rider.status) rider.status = rider.user.status || rider.user.approval_status;
  }
  if (!rider.status) rider.status = rider.approval_status || rider.rider_status || 'pending';
  state.rider = rider;
  /* r100: seed the backend-position fallback from the profile fetch that
     already happens here — the rider's last reported position, so the
     route/zoom/marker pipeline has an origin before any GPS fix lands. */
  try { noteBackendPosition(backendPosFromProfile(rider)); } catch (e) {}
  // Sync online status from the backend (e.g. app was closed while online).
  state.online = !!rider.online;
  if (state.online) {
    /* r83: seed the online-minutes session on a boot restore. A _start older
       than this page load is a previous session that ended without a clean
       offline (crash/kill): its end time is unknowable, so discard it
       rather than over-counting the dead gap, then seed fresh from boot. */
    try {
      const st = Number(localStorage.getItem(ONLINE_TIME_KEY + '_start') || 0);
      if (st && st < BOOT_AT) localStorage.removeItem(ONLINE_TIME_KEY + '_start');
    } catch (e) {}
    onlineSessionEnsure();
    startBgTracking().then(function(ok) { if (!ok) startLiveTracking(); });
  }
  if (state.online) startOfferPoll(); /* restore cross-tab offer polling after a reload while online */
  return state.rider;
}

/* ---------------- routing ---------------- */
/* r82 (M2): #/maps is a real destination — a reload on the Maps tab
   (camera-kill scenario) must keep it. r96: #/active is gone (a push tap
   goes Home; a #/active hash redirects Home). */
const routes = ['#/login', '#/register', '#/approval', '#/home', '#/earnings', '#/profile', '#/maps']; /* r108: 3 tabs — Home / Earnings / Profile; Discover + Inbox removed */
window.addEventListener('hashchange', route);

// Camera-kill detection: tapping a photo label is the last thing we know
// before iOS may kill the tab for the camera. If the page survives, choosing
// a photo (change) or cancelling (focus returns) clears the flag. If the tab
// died, boot() sees the flag and explains what happened.
document.addEventListener('click', e => {
  const lab = e.target && e.target.closest ? e.target.closest('label.photopick-label') : null;
  if (lab) { try { sessionStorage.setItem('mn_capture_pending', lab.getAttribute('for') || 'photo'); } catch (_) {} }
}, true);
window.addEventListener('focus', clearCapturePending);
function clearCapturePending() { try { sessionStorage.removeItem('mn_capture_pending'); } catch (_) {} }
function checkCameraKill() {
  let pending = null;
  try { pending = sessionStorage.getItem('mn_capture_pending'); } catch (_) {}
  clearCapturePending();
  if (pending) setTimeout(() => toast('The camera closed the page before the photo was saved — please take the photo once more.'), 800);
}

/* Ask for foreground location right after login so the home map works
   on first open. Asks ONCE (flagged in localStorage) and never blocks:
   if the rider denies, the app still works — map just stays empty until
   they go online. Background ("allow all the time") is asked separately
   at first Go Online, as Android + Play policy require. */
async function requestLocationPermission() {
  try {
    if (localStorage.getItem('floop_loc_asked')) return;
    localStorage.setItem('floop_loc_asked', '1');
  } catch (e) { return; }
  try {
    // Native shell: Capacitor Geolocation plugin shows the system dialog.
    const CapGeo = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.Geolocation;
    if (CapGeo && CapGeo.requestPermissions) {
      await CapGeo.requestPermissions();
      return;
    }
  } catch (e) { /* fall through to web geolocation */ }
  try {
    // Web / WebView: a getCurrentPosition call triggers the permission prompt.
    if (navigator.geolocation) {
      navigator.geolocation.getCurrentPosition(function () {}, function () {}, { timeout: 8000, maximumAge: 60000 });
    }
  } catch (e) {}
}

async function boot() {
  if (!state.token) { location.hash = '#/login'; route(); return; }
  checkCameraKill(); // the camera may have killed the tab before a photo was chosen
  restorePhotos(); // the camera may have gotten the tab killed — keep captured photos
  try {
    const rider = await loadProfile();
    if (profileIncomplete(rider)) { location.hash = inRegistration(rider) ? '#/register' : '#/onboarding'; }
    else if (rider.status === 'pending') { location.hash = '#/approval'; }
    // Keep the rider on their tab across a reload (e.g. iOS Safari killing the
    // tab while the camera was open) instead of always dumping them on Home.
    /* r89 (N2): the keep-across-reload tabs derive from `routes` — the auth
       routes are excluded, so a logged-in rider never stays on #/login. */
    else if (routes.filter(r => ['#/login', '#/register', '#/approval'].indexOf(r) < 0).indexOf(location.hash) < 0) { /* r82 (M2): keep Maps + push-deep-link tabs across reload */
      location.hash = '#/home';
    }
  } catch (e) {
    // Only log out if the session is truly invalid (401 on the profile check).
    if (String(e.message || '').toLowerCase().indexOf('session expired') >= 0) { logout(); return; }
    renderBootError(e);
    return;
  }
  requestLocationPermission(); /* one-time foreground location prompt after login */
  preloadBikeImg(); /* warm the bike marker so heading rotation can run */
  restoreManualLocation(); /* r95 (F7): restore the saved manual location before the first map fit */
  try { adoptBackendPositionAsPin(); } catch (e) {} /* r104: no local pin survived the sign-in — adopt the backend position as the pin before anything can PUT over it */
  try { if (state._manualLoc) { state._manualLocPending = true; if (state.online) shareManualLocation().catch(() => {}); else ensureManualLocRetry(); } } catch (e) {} /* r102: a restored pin is re-shared when online — it may have been set while offline and never reached the backend */
  route();
  try { if (state.online) startOfferPoll(); } catch (e) {} /* r104: belt-and-braces — the offer poll must be running after every boot/sign-in while online (loadProfile starts it; this re-asserts it after route()) */
  initPush(); /* native app only: register this device for push (website: no-op) */
}

/* ---------------- push notifications (native app only) ---------------- */
/* Runs only inside the Capacitor app. On the website window.Capacitor is
   undefined, so this is a no-op there and the site is untouched. The backend
   endpoint /api/push/token stores the token; sending happens server-side. */
async function initPush() {
  try {
    const Cap = window.Capacitor;
    if (!Cap || !Cap.isNativePlatform || !Cap.isNativePlatform()) return;
    const PN = (Cap.Plugins || {}).PushNotifications;
    if (!PN) return;
    if (!window._pushBound) {
      window._pushBound = true;
      PN.addListener('registration', async (r) => {
        try {
          const token = r && r.value;
          if (!token || !state.token) return;
          await api('/api/push/token', { method: 'POST', body: { token: token, platform: Cap.getPlatform ? Cap.getPlatform() : 'android' } });
        } catch (e) { /* token send is best-effort; retried on next boot */ }
      });
      PN.addListener('registrationError', () => {});
      PN.addListener('pushNotificationReceived', (n) => {
        try { toast((n && (n.title || n.body)) || 'New update', 'ok'); } catch (e) {}
      });
      PN.addListener('pushNotificationActionPerformed', (a) => {
        try {
          const d = (a && a.notification && a.notification.data) || {};
          location.hash = '#/home'; route(); /* r108: Inbox is gone — every push tap lands on Home */
        } catch (e) {}
      });
    }
    const perm = await PN.requestPermissions();
    if (!perm || perm.receive !== 'granted') return;
    await PN.register();
  } catch (e) { /* push must never break the app */ }
}

function renderBootError(e) {
  clearTimers();
  $('#app').innerHTML = `
  <div class="authwrap">
    <div class="logo">${I.bike}</div>
    <h1>Connection trouble</h1>
    <p class="tag">${esc((e && e.message) || 'Could not reach the server.')}</p>
    <div class="errbox">Check your internet connection and try again. Your login is saved.</div>
    <button class="btn" id="btn-retry">Retry</button>
    <div style="height:10px"></div>
    <button class="btn ghost" id="btn-logout2">Log out</button>
  </div>`;
  $('#btn-retry').onclick = boot;
  $('#btn-logout2').onclick = logout;
}

function route() {
  clearTimers();
  document.body.classList.remove('darktabs'); /* r107: guard — darktabs is never added anymore (Earnings/Menu went light), but the reset stays so a stale class can never leak onto a tab */
  /* r98 (B5): the offer pill survives tab switches — it only clears on Home
     entry (the Home sheet takes over), accept/decline/expiry. */
  const _rh = location.hash || '';
  if (_rh === '#/home' || _rh === '') { closeTakeover(); }
  else { try { reShowOfferPill(); } catch (e) {} }
  const h = location.hash || '#/login';
  if (!state.token && h !== '#/login' && h !== '#/register') { location.hash = '#/login'; return; }
  if (h === '#/login') return renderLogin();
  /* r98: approved riders never land back on the auth screens. */
  if (state.rider && state.rider.status === 'approved' && ['#/register', '#/onboarding', '#/approval'].indexOf(h) >= 0) { location.hash = '#/home'; return renderHome(); }
  if (h === '#/register') return renderRegistration();
  if (h === '#/onboarding' && inRegistration(state.rider)) { location.hash = '#/register'; return renderRegistration(); }
  if (h === '#/onboarding') return renderOnboarding();
  if (h === '#/approval') return renderApproval();
  // Approval gate: only approved riders may enter the app. Pending (or
  // rejected/suspended) riders stay on onboarding/approval no matter what
  // hash they type.
  if (state.rider && state.rider.status !== 'approved') {
    if (profileIncomplete(state.rider)) { location.hash = inRegistration(state.rider) ? '#/register' : '#/onboarding'; }
    else { location.hash = '#/approval'; }
    return;
  }
  if (h === '#/home') return renderHome();
  if (h === '#/maps') return renderMaps();
  if (h === '#/orders') { location.hash = '#/earnings'; return; } /* r96: Trips folded into Earnings → Trip History */
  if (h === '#/earnings') return renderEarnings();
  if (h === '#/discover') { location.hash = '#/home'; return; } /* r108: Discover removed */
  if (h === '#/inbox') { location.hash = '#/home'; return; } /* r108: Inbox removed */
  if (h === '#/available') { location.hash = '#/home'; return; }
  if (h === '#/active') { location.hash = '#/home'; return; }
  if (h === '#/profile') return renderProfile();
  // Unknown route: authenticated riders go home, guests go to login
  location.hash = state.token ? '#/home' : '#/login';
}

function shell(content, activeTab) {
  // r108: 3 tabs — Home / Earnings / Menu (Profile)
  // nav). Trips is gone as a list (past trips live in Earnings → Trip
  // History); Menu is Profile. SOS is removed entirely — Safety is a shield
  // inside Menu/Profile. The header persists across tabs (setPage
  // fast path) and hides in trip mode via body.tripmode.
  const r = state.rider || {};
  const on = !!state.online;
  return `
  <header class="topbar r77-head" id="r77-head">
    <button class="hdr-avatar" id="hdr-avatar" aria-label="Open profile"><span id="hdr-initials">${esc(riderInitials())}</span></button>
    <div class="hdr-id">
      <div class="hdr-name" id="hdr-name">${esc(r.name || 'Rider')}</div>
      <div class="hdr-sub"><span class="hdr-dot ${on ? 'on' : ''}" id="hdr-dot"></span><span id="hdr-sub">${on ? 'Online · Nellore zone' : 'Offline · location sharing off'}</span></div>
    </div>
    <button class="hdr-switch ${on ? 'on' : ''}" id="hdr-switch" role="switch" aria-checked="${on}" aria-label="${on ? 'Go offline' : 'Go online'}">
      <span class="hdr-sw-lbl on">ON</span><span class="hdr-sw-lbl off">OFF</span>
      <span class="hdr-knob"><svg viewBox="0 0 24 24" fill="none" stroke-width="2.4" stroke-linecap="round"><path d="M12 3v8"/><path d="M6.3 6.5a8 8 0 1 0 11.4 0"/></svg></span>
    </button>
  </header>
  <div class="page">${content}</div>
  <nav class="bottomtabs">
    <a class="tab ${activeTab === 'home' ? 'active' : ''}" href="#/home"><span class="tic">${I.home}</span><span>Home</span></a>
    <a class="tab ${activeTab === 'earnings' ? 'active' : ''}" href="#/earnings"><span class="tic">${I.wallet}</span><span>Earnings</span></a>
    <a class="tab ${activeTab === 'profile' ? 'active' : ''}" href="#/profile"><span class="tic">${I.user}</span><span>Menu</span></a>
  </nav>
  <div id="takeover-root"></div>`;
}

/* r77: shared online/offline toggle — used by the header switch AND the
   Home sheet "Go online" button. Same backend call, same guards. */
async function toggleOnline(want) {
  const sw = $('#hdr-switch');
  if (sw) sw.disabled = true;
  try {
    if (!want) {
      await refreshActiveCount();
      const n = activeCount();
      if (n > 0) {
        if (sw) { sw.classList.add('shake'); setTimeout(() => sw.classList.remove('shake'), 450); }
        toast('You have an active delivery — finish it before going offline.', 'err');
        if (sw) sw.disabled = false;
        return false;
      }
    }
    /* r83: paint the new state synchronously first — the API round-trip
       plus the location/tracking awaits used to leave the card showing the
       OLD state for seconds under the "You're online" toast (render lag). */
    const prevOnline = !!state.online;
    state.online = want;
    paintOnlineHeader(want);
    const h0 = location.hash || '';
    if (h0 === '#/home' || h0 === '') renderHome(); else route();
    let res;
    try {
      res = await api('/api/rider/online', { method: 'PUT', body: { online: want } });
    } catch (e) {
      /* API refused: revert the optimistic paint and report. */
      state.online = prevOnline;
      paintOnlineHeader(prevOnline);
      syncHeader();
      const h1 = location.hash || '';
      if (h1 === '#/home' || h1 === '') renderHome(); else route();
      throw e;
    }
    state.online = !!res.online;
    if (want) { updateStreak(); onlineSessionStart(); } else { onlineSessionEnd(); }
    toast(want ? "You're online. Orders coming your way." : "You're offline. Location sharing stopped.", want ? 'ok' : undefined);
    if (want) { await sendLocation(true); await pollAvailable(); startOfferPoll(); const bgOk = await startBgTracking(); if (!bgOk) startLiveTracking(); startAutoArrive(); }
    else { stopOfferPoll(); stopBgTracking(); stopLiveTracking(); stopAutoArrive(); state.available = []; state.tripMode = false; document.body.classList.remove('tripmode'); }
    syncHeader();
    const h = location.hash || '';
    if (h === '#/home' || h === '') renderHome(); else route();
    return true;
  } catch (e) {
    toast(e.message, 'err');
    if (sw) sw.disabled = false;
    return false;
  }
}

/* r83: header online visuals only (dot, label, switch position) — unlike
   syncHeader it never re-enables the switch, so the toggle can paint the
   new state instantly while the API call is still in flight. */
function paintOnlineHeader(on) {
  const dot = $('#hdr-dot'); if (dot) dot.classList.toggle('on', on);
  const sub = $('#hdr-sub'); if (sub) sub.textContent = on ? 'Online · Nellore zone' : 'Offline · location sharing off';
  const sw = $('#hdr-switch');
  if (sw) {
    sw.classList.toggle('on', on);
    sw.setAttribute('aria-checked', String(on));
    sw.setAttribute('aria-label', on ? 'Go offline' : 'Go online');
  }
}

/* r77: refresh the persistent header (name, initials, online dot, switch)
   without rebuilding it — called from setPage on every tab switch. */
function syncHeader() {
  const r = state.rider || {};
  const on = !!state.online;
  const nm = $('#hdr-name'); if (nm) nm.textContent = r.name || 'Rider';
  const ini = $('#hdr-initials'); if (ini) ini.textContent = riderInitials();
  paintOnlineHeader(on);
  const sw = $('#hdr-switch');
  if (sw) sw.disabled = false;
}

function bindShell() {
  const sw = $('#hdr-switch');
  if (sw) sw.onclick = () => toggleOnline(!state.online);
  const av = $('#hdr-avatar');
  if (av) av.onclick = () => { location.hash = '#/profile'; };
}

/* ================= TEAM ALERT (was SOS) =================
   r96: the red SOS is REMOVED entirely. The team-alert capability is kept:
   capture GPS -> POST /api/rider/sos. Backend writes sos_alerts and pushes
   an admin notification. It now fires from the Safety sheet in Menu/Profile
   (shield), never from a red SOS button. */
function getGPS() {
  return new Promise(resolve => {
    if (!navigator.geolocation) return resolve({ lat: null, lng: null });
    navigator.geolocation.getCurrentPosition(
      pos => resolve({ lat: pos.coords.latitude, lng: pos.coords.longitude }),
      () => resolve({ lat: null, lng: null }), /* denied/unavailable: send anyway, backend accepts null — sendTeamAlert warns the rider */
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 60000 }
    );
  });
}

/* r96: alert the Floop team from the Safety sheet (shield in
   Menu/Profile). Same endpoint + GPS as the old SOS — no red chrome. */
async function sendTeamAlert(btn) {
  try {
    if (btn) { btn.disabled = true; btn.textContent = 'Sending…'; }
    toast('Getting your location…');
    const { lat, lng } = await getGPS();
    await api('/api/rider/sos', { method: 'POST', body: { lat, lng } });
    /* r98: the sheet promises the team sees the rider's location — say so plainly when none was attached. */
    if (lat == null || lng == null) toast('Alert sent — but no location was attached. Turn on location so the team can find you.', 'err');
    else toast('Alert sent. The Floop team has been alerted.', 'ok');
    return true;
  } catch (e) {
    toast(e.message || 'Could not send the alert. Try again.', 'err');
    return false;
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = 'Alert Floop team'; }
  }
}

/* Tab switches swap only the page content/* Tab switches swap only the page content — the header/tab bar is built once
   and never destroyed, so tapping tabs feels instant instead of reloading
   the whole screen. Active tab, online pill and badges are updated in place. */
function setPage(content, activeTab) {
  const app = $('#app');
  if (!app.querySelector('.topbar')) {
    app.innerHTML = shell(content, activeTab);
    bindShell();
    state._lastPageTab = activeTab;
    return;
  }
  const page = app.querySelector('.page');
  if (page) {
    page.innerHTML = content; page.classList.remove('flush'); page.classList.remove('page-fill'); /* r107: only Earnings/Menu stretch (fix 2) */
    /* r98: preview screen transition — opacity .45s ease + transform .5s
       cubic-bezier(.22,.9,.28,1), from translateX(46px) scale(.985).
       Tab change only, so polls and re-renders never replay it. */
    if (activeTab && activeTab !== state._lastPageTab) {
      try {
        page.style.transition = 'none';
        page.style.opacity = '0';
        page.style.transform = 'translateX(46px) scale(.985)';
        void page.offsetWidth;
        page.style.transition = 'opacity .45s ease,transform .5s cubic-bezier(.22,.9,.28,1)';
        page.style.opacity = '1';
        page.style.transform = 'none';
        setTimeout(() => { try { page.style.transition = ''; page.style.opacity = ''; page.style.transform = ''; } catch (e) {} }, 550);
      } catch (e) {}
    }
    state._lastPageTab = activeTab;
  }
  app.querySelectorAll('.bottomtabs .tab').forEach(t => {
    t.classList.toggle('active', (t.getAttribute('href') || '') === '#/' + activeTab);
  });
  syncHeader();
}

/* ================= LOGIN ================= */
/* Backend OTP login: the server sends the code (see OTP_SPEC.md). */

function renderLogin() {
  /* r98: preview screens 1-2 — paper, Bricolage title, preview field +
     keypad, 6 OTP boxes (6, not the preview's 4 — the real code is
     6 digits), SMS pill with the REAL test code. The name field stays:
     the backend needs the rider's name at login. */
  $('#app').innerHTML = `
  <div class="authwrap">
    <div id="login-err"></div>
    <div id="step-phone">
      <div class="auth-title">Namaste, rider.<br>One number is<br>all you need.</div>
      <p class="auth-sub">Enter your mobile number and we'll text you a code. No passwords, no forms, no fuss.</p>
      <div class="field"><label for="phone">Mobile number</label>
        <div class="phonewrap"><span class="cc">+91</span>
        <input class="input" id="phone" inputmode="numeric" pattern="[0-9]*" maxlength="10" placeholder="98765 43210" autocomplete="tel" oninput="this.value=this.value.replace(/\D/g,'')"></div>
      </div>
      <div id="phone-keypad"></div>
      <button class="btn" id="btn-send" disabled>Text me the code &rarr;</button>
      <div class="auth-fine">By continuing you agree to ride safe and deliver hot.</div>
    </div>
    <div id="step-otp" style="display:none">
      <button class="backbtn" id="btn-back-otp" aria-label="Back">&larr;</button>
      <div class="sms-pill" id="sms-pill"><div class="sms-top"><span class="sms-ico">f</span><span class="sms-from">Messages &middot; Floop</span></div><div class="sms-body" id="sms-body"></div><div class="sms-fill">TAP TO AUTOFILL &rarr;</div></div>
      <div class="auth-title">Enter the code</div>
      <p class="auth-sub" id="otp-sub">Sent to your number &mdash; it usually lands before you finish reading this.</p>
      <div class="field"><label for="rname">Your name</label>
        <input class="input" id="rname" placeholder="Full name" autocomplete="name"></div>
      <div class="otp6" id="otp-boxes">${[0,1,2,3,4,5].map(i => `<input class="otp-box" inputmode="numeric" pattern="[0-9]*" maxlength="1" autocomplete="one-time-code" data-idx="${i}" aria-label="Digit ${i + 1}">`).join('')}</div>
      <div id="otp-keypad"></div>
      <button class="btn" id="btn-verify" disabled>Verify &amp; start riding <span class="lime-dot"></span></button>
      <div style="height:10px"></div>
      <button class="btn ghost sm" id="btn-resend">Resend code</button>
      <div style="height:10px"></div>
      <button class="btn ghost sm" id="btn-back">Change number</button>
    </div>
  </div>`;
  /* r98: keypads + box wiring */
  try {
    const phoneEl = $('#phone'), sendBtn = $('#btn-send');
    const syncSend = () => { if (sendBtn) sendBtn.disabled = !/^[6-9]\d{9}$/.test(phoneEl.value.replace(/\D/g, '')); }; /* r98: enable only on a real 10-digit Indian mobile, not any 10 digits */
    phoneEl.addEventListener('input', syncSend);
    const pk = $('#phone-keypad'); if (pk) { pk.innerHTML = keypadHtml(); wireKeypad(pk, (d) => { if (phoneEl.value.replace(/\D/g, '').length < 10) { phoneEl.value = (phoneEl.value + d).replace(/\D/g, '').slice(0, 10); syncSend(); } }, () => { phoneEl.value = phoneEl.value.slice(0, -1); syncSend(); }); }
    const boxes = Array.from(document.querySelectorAll('#otp-boxes .otp-box'));
    const verifyBtn = $('#btn-verify');
    const syncOtp = () => {
      boxes.forEach((b, i) => {
        b.classList.toggle('filled', !!b.value);
        const firstEmpty = boxes.findIndex(x => !x.value);
        b.classList.toggle('next', i === firstEmpty);
      });
      if (verifyBtn) verifyBtn.disabled = boxes.some(b => !b.value);
    };
    boxes.forEach((b, i) => {
      b.addEventListener('input', () => { b.value = b.value.replace(/\D/g, '').slice(0, 1); if (b.value && boxes[i + 1]) boxes[i + 1].focus(); syncOtp(); });
      b.addEventListener('keydown', (e) => { if (e.key === 'Backspace' && !b.value && boxes[i - 1]) { boxes[i - 1].focus(); boxes[i - 1].value = ''; syncOtp(); } });
    });
    const ok = $('#otp-keypad'); if (ok) { ok.innerHTML = keypadHtml(); wireKeypad(ok, (d) => { const e = boxes.find(x => !x.value); if (e) { e.value = d; const nx = boxes[boxes.indexOf(e) + 1]; if (nx) nx.focus(); syncOtp(); } }, () => { const filled = boxes.filter(x => x.value); const last = filled[filled.length - 1]; if (last) { last.value = ''; last.focus(); syncOtp(); } }); }
    /* r98: paste a 6-digit code and it distributes across the boxes. */
    const _ob = $('#otp-boxes');
    if (_ob) _ob.addEventListener('paste', (e) => {
      try {
        const t = String(((e.clipboardData || window.clipboardData || {}).getData ? (e.clipboardData || window.clipboardData).getData('text') : '')).replace(/\D/g, '').slice(0, 6);
        if (!t) return;
        e.preventDefault();
        t.split('').forEach((d, i) => { if (boxes[i]) boxes[i].value = d; });
        const nx = boxes[Math.min(t.length, 5)]; if (nx) nx.focus();
        syncOtp();
      } catch (err) {}
    });
    /* r98: prefill the name from the last login — the rider should not retype it every time. */
    try { const _rn = $('#rname'); const _saved = localStorage.getItem('floop_rider_name'); if (_rn && _saved && !_rn.value) _rn.value = _saved; } catch (e) {}
    window._loginOtpValue = () => boxes.map(b => b.value).join('');
    window._loginOtpFill = (code) => { const cs = String(code || '').replace(/\D/g, '').slice(0, 6).split(''); boxes.forEach((b, i) => { b.value = cs[i] || ''; }); syncOtp(); };
    syncOtp();
  } catch (e) {}
  let phone = '';

  const sendOtp = async () => {
    phone = $('#phone').value.replace(/\D/g, '');
    // Indian mobile numbers: 10 digits, starting with 6-9
    if (!/^[6-9]\d{9}$/.test(phone)) { $('#login-err').innerHTML = '<div class="errbox" role="alert">Enter a valid 10-digit mobile number.</div>'; return; }
    const btn = $('#btn-send');
    btn.disabled = true; btn.textContent = 'Sending…';
    $('#login-err').innerHTML = '';
    try {
      const d = await api('/api/auth/send-otp', { method: 'POST', body: { phone } });
      $('#step-phone').style.display = 'none';
      $('#step-otp').style.display = 'block';
      const _aw = document.querySelector('.authwrap'); if (_aw) _aw.classList.add('otp-on'); /* r107: the OTP step pins to the very bottom (fix 5) */
      const _sub = $('#otp-sub'); if (_sub) _sub.textContent = 'Sent to +91 ' + phone + ' \u2014 it usually lands before you finish reading this.';
      /* r98: the SMS pill carries the REAL test code; tap it to autofill. */
      if (d && d.dev_code) {
        const pill = $('#sms-pill'), body = $('#sms-body');
        if (pill && body) {
          body.textContent = 'Your Floop code is ' + d.dev_code + '. It expires in 10 minutes \u2014 ride safe.';
          pill.classList.add('show');
          pill.onclick = () => { try { window._loginOtpFill(d.dev_code); } catch (e) {} };
        }
      }
      toast('OTP sent to +91 ' + phone, 'ok');
      try { const _b0 = document.querySelector('#otp-boxes .otp-box'); if (_b0) _b0.focus(); } catch (e) {}
    } catch (e) {
      $('#login-err').innerHTML = '<div class="errbox">' + esc(e.message) + '</div>';
    } finally { btn.disabled = false; btn.textContent = 'Text me the code \u2192'; }
  };
  $('#btn-send').onclick = sendOtp;
  /* r98: Resend re-sends the code to the same number (the send path is re-callable). */
  const _rs = $('#btn-resend');
  if (_rs) _rs.onclick = async () => { _rs.disabled = true; _rs.textContent = 'Sending…'; await sendOtp(); _rs.disabled = false; _rs.textContent = 'Resend code'; };

  $('#btn-back').onclick = () => {
    $('#step-otp').style.display = 'none';
    $('#step-phone').style.display = 'block';
    const _aw = document.querySelector('.authwrap'); if (_aw) _aw.classList.remove('otp-on'); /* r107 */
  };

  const _backOtp = $('#btn-back-otp');
  if (_backOtp) _backOtp.onclick = () => { $('#step-otp').style.display = 'none'; $('#step-phone').style.display = 'block'; const _aw = document.querySelector('.authwrap'); if (_aw) _aw.classList.remove('otp-on'); /* r107 */ };
  $('#btn-verify').onclick = async () => {
    const code = (window._loginOtpValue ? window._loginOtpValue() : '').replace(/\D/g, '');
    const name = $('#rname').value.trim();
    if (!name) { $('#login-err').innerHTML = '<div class="errbox">Please enter your name.</div>'; return; }
    if (!code) { $('#login-err').innerHTML = '<div class="errbox">Please enter the OTP.</div>'; return; }
    const btn = $('#btn-verify');
    btn.disabled = true; btn.textContent = 'Verifying…';
    $('#login-err').innerHTML = '';
    try {
      const data = await api('/api/auth/verify-otp', { method: 'POST', body: { phone, code, name, role: 'rider' } });
      state.token = data.token;
      try { localStorage.setItem(TOKEN_KEY, data.token); } catch (e) {}
      try { localStorage.setItem('floop_rider_name', name); } catch (e) {} /* r98: prefill next login */
      // New riders go to full registration (Swiggy/Zomato-style, 2026-10-15)
      if (data.is_new_rider) {
        location.hash = '#/register';
        route();
        return;
      }
      toast('Welcome, ' + name + '!', 'ok');
      boot();
    } catch (e) {
      $('#login-err').innerHTML = '<div class="errbox">' + esc(e.message) + '</div>';
      btn.disabled = false; btn.textContent = 'Verify & start riding';
      /* r98: a wrong code must not linger in the boxes — clear and start over. */
      try { if (window._loginOtpFill) window._loginOtpFill(''); const _b0 = document.querySelector('#otp-boxes .otp-box'); if (_b0) _b0.focus(); } catch (e2) {}
    }
  };

}

/* r98: preview keypad — 3 columns, Bricolage digits, sub-letters, active
   scale .94 (CSS). Types into the target; the native keyboard still works
   alongside it. */
function keypadHtml() {
  const keys = [['1',''],['2','ABC'],['3','DEF'],['4','GHI'],['5','JKL'],['6','MNO'],['7','PQRS'],['8','TUV'],['9','WXYZ'],['',''],['0','+'],['\u232B','']];
  return '<div class="keypad">' + keys.map(k => k[0] === '' ? '<span class="key blank"></span>' : `<button type="button" class="key" data-k="${esc(k[0])}">${esc(k[0])}${k[1] ? `<span class="key-sub">${k[1]}</span>` : ''}</button>`).join('') + '</div>';
}
function wireKeypad(wrapEl, onDigit, onBack) {
  if (!wrapEl) return;
  wrapEl.querySelectorAll('.key[data-k]').forEach(b => {
    b.onclick = () => {
      const k = b.getAttribute('data-k');
      if (k === '\u232B') { try { onBack(); } catch (e) {} }
      else { try { onDigit(k); } catch (e) {} }
    };
  });
}

/* ================= APPROVAL GATE ================= */
function renderApproval() {
  clearTimers();
  $('#app').innerHTML = `
  <div class="authwrap">
    ${eyebrow('Approval', true)}
    <div class="logo">${I.flag}</div>
    <h1>Almost there!</h1>
    <p class="tag">Your rider application is waiting for approval.<br>This page checks automatically.</p>
    <div class="spinner" role="status" aria-label="Waiting for approval"></div>
    <p class="tag" id="appr-sub">Checking approval status…</p>
    <div id="appr-actions"></div>
    <button class="btn ghost" id="btn-out2">Log out</button>
  </div>`;
  $('#btn-out2').onclick = () => logout();

  const check = async () => {
    try {
      const rider = await loadProfile();
      if (rider.status === 'approved') {
        toast('Approved! Welcome aboard.', 'ok');
        location.hash = '#/home';
      } else if (rider.status !== 'pending') {
        const words = { rejected: 'Not approved yet', suspended: 'Account paused',
          inactive: 'Account inactive', blocked: 'Account blocked' };
        const label = words[String(rider.status).toLowerCase()] || 'Application needs attention';
        const reason = String(rider.rejection_reason || rider.reject_reason || rider.status_reason ||
          rider.reason || (rider.user && (rider.user.rejection_reason || rider.user.reason)) || '').trim();
        $('#appr-sub').textContent = label + '.' + (reason ? '' : ' Please re-submit your documents, or contact Floop support if you need help.');
        clearTimers();
        const box = $('#appr-actions');
        if (box) {
          box.innerHTML = (reason ? `<div class="notice-box" style="text-align:left;margin-bottom:12px"><strong>Reason</strong><br>${esc(reason)}</div>` : '') +
            `<button class="btn" id="btn-reapply">${I.refresh} Re-submit documents</button>`;
          $('#btn-reapply').onclick = () => { location.hash = inRegistration(state.rider) ? '#/register' : '#/onboarding'; };
        }
      }
    } catch (e) { /* keep polling on transient errors */ }
  };
  check(); /* r98: the first status check runs on render — not after a 15s wait */
  every(15000, check);
}

/* ================= FIRST-TIME ONBOARDING (KYC) ================= */
function profileIncomplete(r) {
  return !r || !r.vehicle_number;
}
/* r98: a rider is mid-registration when they started the 4-step flow (reg_step
   saved locally) or the backend says a registration step was saved. They must
   resume #/register — never be funneled into the 2-step onboarding. */
function inRegistration(r) {
  try { if (localStorage.getItem('reg_step')) return true; } catch (e) {}
  return !!(r && Number(r.registration_step || 0) > 0 && !r.registration_completed);
}

function downscalePhoto(file, cb) {
  resizePhoto(file, 1024, 0.7, cb);
}

/* Reusable client-side photo resizer: reads an image file, downscales so the
   longest side is <= maxDim, returns a JPEG data URL via cb. Guards the
   backend's ~1.5MB image limit. */
function resizePhoto(file, maxDim, quality, cb) {
  if (!file) return;
  if (!file.type || file.type.indexOf('image/') !== 0) { toast('Please choose an image file.', 'err'); return; }
  const reader = new FileReader();
  reader.onload = () => {
    const img = new Image();
    img.onload = () => {
      const max = maxDim || 1024;
      let w = img.width, h = img.height;
      if (Math.max(w, h) > max) {
        const k = max / Math.max(w, h);
        w = Math.round(w * k); h = Math.round(h * k);
      }
      const c = document.createElement('canvas');
      c.width = w; c.height = h;
      c.getContext('2d').drawImage(img, 0, 0, w, h);
      const url = c.toDataURL('image/jpeg', quality || 0.72);
      if (url.length > 1500000) { toast('Photo is too large. Try a smaller one.', 'err'); return; }
      cb(url);
    };
    img.onerror = () => toast('Could not read that photo.', 'err');
    img.src = reader.result;
  };
  reader.onerror = () => toast('Could not read that photo.', 'err');
  reader.readAsDataURL(file);
}

/* Build a single DOM element from an HTML string (used by diff updates). */
function htmlToEl(html) {
  const t = document.createElement('template');
  t.innerHTML = html.trim();
  return t.content.firstChild;
}

function renderOnboarding() {
  clearTimers();
  const r = state.rider || {};
  const photos = state.onboardPhotos;
  const draft = {
    vtype: r.vehicle_type || 'bike',
    vno: r.vehicle_number || '',
    lic: r.licence_no || '',
    aadhaar: r.aadhaar_no || '',
    consent: false,
  };
  let step = 1;

  function readStep1() {
    draft.vtype = ($('#ob-vtype') || {}).value || draft.vtype;
    draft.vno = (($('#ob-vno') || {}).value || '').trim();
    draft.lic = (($('#ob-lic') || {}).value || '').trim();
  }
  function readStep2() {
    draft.aadhaar = (($('#ob-aadhaar') || {}).value || '').replace(/\D/g, '');
    draft.consent = !!($('#ob-consent') && $('#ob-consent').checked);
  }

  function paint() {
    const steps = `
      <div class="stepbar" aria-hidden="true">
        <span class="step ${step >= 1 ? 'done' : ''}"></span>
        <span class="step ${step >= 2 ? 'done' : ''}"></span>
      </div>`;
    let body = '';
    if (step === 1) {
      body = `
      <h1>Your vehicle</h1>
      <p class="tag">Tell us what you'll deliver on. You can change this later from Home.</p>
      <div class="field"><label for="ob-vtype">Vehicle type</label>
        <select class="input" id="ob-vtype">
          ${['bike', 'scooter', 'bicycle', 'ev'].map(v => `<option value="${v}" ${draft.vtype === v ? 'selected' : ''}>${v[0].toUpperCase() + v.slice(1)}</option>`).join('')}
        </select></div>
      <div class="field"><label for="ob-vno">Vehicle number</label>
        <input class="input" id="ob-vno" value="${esc(draft.vno)}" placeholder="e.g. AP39 AB 1234" autocomplete="off"></div>
      <div class="field"><label for="ob-lic">Driving licence number</label>
        <input class="input" id="ob-lic" value="${esc(draft.lic)}" placeholder="Licence number" autocomplete="off"></div>
      <button class="btn" id="ob-next">Continue</button>`;
    } else {
      body = `
      <h1>Identity documents</h1>
      <p class="tag">We need these once to verify you. They stay private.</p>
      <div class="notice-box"><strong>About your Aadhaar</strong><br>We ask for your Aadhaar number and photo only to verify your identity as a delivery partner. It is kept private, never shown publicly and never shared with anyone, and after you are approved we keep only the last 4 digits &mdash; the full number is deleted.</div>
      <div class="field"><label style="display:flex;gap:8px;align-items:flex-start;font-weight:400"><input type="checkbox" id="ob-consent" style="margin-top:3px;width:18px;height:18px;flex:none"${draft.consent ? ' checked' : ''}> I understand how my Aadhaar will be used, and I agree to share it for verification.</label></div>
      <div class="field"><label for="ob-aadhaar">Aadhaar number</label>
        <input class="input" id="ob-aadhaar" value="${esc(draft.aadhaar)}" inputmode="numeric" maxlength="12" placeholder="12-digit Aadhaar number" autocomplete="off"></div>
      <div class="field"><label>Aadhaar card photo</label>
        <label class="photopick-label" for="ob-aadhaar-photo">${I.camera} ${photos.aadhaar ? 'Retake Aadhaar photo' : 'Take Aadhaar card photo'}</label>
        <input type="file" class="photopick" id="ob-aadhaar-photo" accept="image/*" capture="camera">
        ${photos.aadhaar ? `<img class="photo-preview" src="${photos.aadhaar}" alt="Aadhaar card preview">` : ''}</div>
      <div class="field"><label>Your photo</label>
        <label class="photopick-label" for="ob-profile-photo">${I.camera} ${photos.profile ? 'Retake your photo' : 'Take your photo'}</label>
        <input type="file" class="photopick" id="ob-profile-photo" accept="image/*" capture="camera">
        ${photos.profile ? `<img class="photo-preview" src="${photos.profile}" alt="Your photo preview">` : ''}</div>
      <div class="btnrow">
        <button class="btn ghost" id="ob-back">Back</button>
        <button class="btn" id="ob-submit">Submit for approval</button>
      </div>`;
    }
    $('#app').innerHTML = `
    <div class="authwrap">
      ${eyebrow('Get started', true)}
      <div class="logo">${I.bike}</div>
      ${steps}
      ${body}
      <div style="height:14px"></div>
      <button class="btn ghost" id="ob-out">Log out</button>
    </div>`;
    $('#ob-out').onclick = () => logout();

    const nx = $('#ob-next');
    if (nx) nx.onclick = async () => {
      readStep1();
      if (!draft.vno) { toast('Please enter your vehicle number.', 'err'); return; }
      if (!draft.lic) { toast('Please enter your driving licence number.', 'err'); return; }
      // Save vehicle details incrementally so progress survives reload
      try {
        await api('/api/rider/profile', {
          method: 'PUT',
          body: { vehicle_type: draft.vtype, vehicle_number: draft.vno, licence_no: draft.lic },
        });
      } catch (e) { toast(e.message, 'err'); return; }
      step = 2; paint();
    };
    const bk = $('#ob-back');
    if (bk) bk.onclick = () => { readStep2(); step = 1; paint(); };

    const pa = $('#ob-aadhaar-photo');
    if (pa) pa.onchange = () => {
      readStep2();
      downscalePhoto(pa.files && pa.files[0], (url) => {
        photos.aadhaar = url;
        persistPhoto('onboard', 'aadhaar', url); /* r98: survive a reload like delivery photos */
        toast('Aadhaar photo attached', 'ok');
        paint();
      });
    };
    const pp = $('#ob-profile-photo');
    if (pp) pp.onchange = () => {
      readStep2();
      downscalePhoto(pp.files && pp.files[0], (url) => {
        photos.profile = url;
        persistPhoto('onboard', 'profile', url); /* r98: survive a reload like delivery photos */
        toast('Photo attached', 'ok');
        paint();
      });
    };

    const sub = $('#ob-submit');
    if (sub) sub.onclick = async () => {
      readStep2();
      if (!draft.consent) { toast('Please confirm you understand how your Aadhaar will be used.', 'err'); return; }
      if (!/^\d{12}$/.test(draft.aadhaar)) { toast('Enter your 12-digit Aadhaar number.', 'err'); return; }
      if (!photos.aadhaar) { toast('Please attach your Aadhaar card photo.', 'err'); return; }
      if (!photos.profile) { toast('Please attach your photo.', 'err'); return; }
      sub.disabled = true; sub.textContent = 'Submitting…';
      try {
        await api('/api/rider/profile', {
          method: 'PUT',
          body: {
            vehicle_type: draft.vtype,
            vehicle_number: draft.vno,
            licence_no: draft.lic,
            aadhaar_no: draft.aadhaar,
            aadhaar_photo: photos.aadhaar,
            profile_photo: photos.profile,
          },
        });
        state.onboardPhotos = {};
        clearPersistedPhoto('onboard', 'aadhaar'); clearPersistedPhoto('onboard', 'profile');
        toast('Details submitted! Waiting for approval.', 'ok');
        boot();
      } catch (e) {
        toast(e.message, 'err');
        sub.disabled = false; sub.textContent = 'Submit for approval';
      }
    };
  }
  paint();
}

/* Upload the rider's own photo (≤800px JPEG) straight to their profile. */
function uploadAvatarPhoto() {
  const inp = $('#avatar-file');
  const file = inp && inp.files && inp.files[0];
  if (!file) return;
  resizePhoto(file, 800, 0.75, async (url) => {
    try {
      toast('Uploading your photo…');
      const data = await api('/api/rider/profile', { method: 'PUT', body: { profile_photo: url } });
      const rd = (data && data.rider) || {};
      state.rider.profile_photo = rd.profile_photo || url;
      const old = $('#rider-avatar');
      if (old) {
        const img = document.createElement('img');
        img.id = 'rider-avatar';
        img.alt = 'Your photo';
        img.src = state.rider.profile_photo;
        old.replaceWith(img);
      }
      toast('Photo updated', 'ok');
    } catch (e) {
      toast(e.message, 'err');
    } finally {
      if (inp) inp.value = '';
    }
  });
}


/* Quest cards with live progress bars on home. */
/* r99: the bonus chip renders only when the backend sends a bonus
   (bonus_paise != null) — never a "+₹0.00 bonus". */
async function loadQuests() {
  const wrap = $('#quest-wrap');
  if (!wrap) return;
  try {
    const data = await api('/api/rider/quests');
    const qs = data.quests || [];
    if (!qs.length) { if (wrap.dataset.q !== 'empty') { wrap.dataset.q = 'empty'; wrap.innerHTML = ''; } return; }
    /* Guard: the 60s refresh must not rebuild the quest cards when nothing changed. */
    const key = qs.map(q => [q.id || q.name, q.completed, q.target_deliveries, q.bonus_earned, q.bonus_paise, q.ends_at].join(':')).join('|');
    if (wrap.dataset.q === key) return;
    wrap.dataset.q = key;
    wrap.innerHTML = eyebrow('Quests & bonuses') + qs.map(q => {
      const target = Number(q.target_deliveries || 0);
      const done = target > 0 ? Math.min(Number(q.completed || 0), target) : 0;
      const pct = target > 0 ? Math.round((done / target) * 100) : 0;
      /* r98: no progress bar or "0 of 0 deliveries" when the quest has no target. */
      const progHtml = target > 0
        ? '<div class="qbar" role="progressbar" aria-valuenow="' + pct + '" aria-valuemin="0" aria-valuemax="100"><div class="qfill" style="width:' + pct + '%"></div></div>'
          + '<div class="muted small">' + done + ' of ' + target + ' deliveries · ends ' + fmtDate(q.ends_at) + '</div>'
        : '<div class="muted small">Ends ' + fmtDate(q.ends_at) + '</div>';
      return `
      <div class="card quest">
        <div class="row">
          <div class="grow"><h2 style="margin:0">${esc(q.name || 'Quest')}</h2></div>
          ${q.bonus_earned
            ? '<span class="qdone">Bonus earned</span>'
            : (q.bonus_paise != null ? `<span class="qbonus">+${fmtRs(q.bonus_paise)} bonus</span>` : '')}
        </div>
        ${progHtml}
      </div>`;
    }).join('');
  } catch (e) { /* quests are optional — never break home */ }
}

/* ================= HOME ================= */
async function refreshActiveCount() {
  // Count-only refresh: the summary endpoint returns NO timeline, so its rows
  // must never replace state.active — doing so reset every Active card to
  // step 0 ("Reached restaurant") until the detail fetch repainted it.
  try {
    const data = await api('/api/rider/deliveries?status=active');
    // r77: count DISTINCT trips, not order rows (see countTrips).
    state.activeCount = countTrips(data.deliveries || []);
  } catch (e) { /* non-fatal */ }
}

// Single source for "how many active deliveries": DISTINCT TRIP count.
// The summary endpoint count (state.activeCount) is already trip-counted by
// refreshActiveCount(); the detail list is trip-counted here via countTrips().
function activeCount() {
  if (state.active && state.active.length) return countTrips(state.active);
  return state.activeCount != null ? state.activeCount : 0;
}


// Streaks: consecutive days online (user 2026-10-18: best rider app)
function updateStreak() {
  try {
    const today = istTodayStr(); /* r82 (B1): IST, not UTC */
    const last = localStorage.getItem('rider_streak_last');
    let streak = parseInt(localStorage.getItem('rider_streak') || '0', 10);
    if (last === today) return streak; // already counted today
    const yesterday = istDateStr(Date.now() - 864e5); /* r82 (B1): IST, not UTC */
    streak = (last === yesterday) ? streak + 1 : 1;
    localStorage.setItem('rider_streak', String(streak));
    localStorage.setItem('rider_streak_last', today);
    const el = document.getElementById('rh-streak');
    if (el && streak >= 2) el.textContent = '🔥' + streak;
    return streak;
  } catch (e) { return 0; }
}
function paintStreak() {
  try {
    const streak = parseInt(localStorage.getItem('rider_streak') || '0', 10);
    const el = document.getElementById('rh-streak');
    if (el && streak >= 2) el.textContent = '🔥' + streak;
  } catch (e) {}
}


// Leaderboard + hotspots (user 2026-10-18: best rider app)
async function loadHomeExtras() {
  try {
    const pk = await api('/api/rider/peak-hours');
    const pel = document.getElementById('rh-peak');
    if (pel && pk.peak_hours && pk.peak_hours.length) {
      const fmt = h => { const ap = h >= 12 ? 'pm' : 'am'; const hh = h % 12 || 12; return hh + ap; };
      const hrs = pk.peak_hours.map(fmt).join(', ');
      pel.innerHTML = pk.is_peak_now
        ? `<div class="rh-peak-now">🔥 Peak hours right now — stay online!</div>`
        : `<div class="rh-peak-soon">⏰ Peak hours: ${hrs}</div>`;
    }
  } catch (e) {}
  try {
    const lb = await api('/api/rider/leaderboard');
    const bel = document.getElementById('rh-board');
    if (bel && lb.board && lb.board.length) {
      bel.innerHTML = `<div class="rh-sec-t">🏆 Top riders this week</div>` +
        lb.board.slice(0, 5).map(x =>
          `<div class="rh-lb-row ${x.is_me ? 'me' : ''}"><span class="rh-lb-rank">${x.rank}</span><span class="rh-lb-name">${esc(x.name)}</span><span class="rh-lb-earn">₹${x.earned}</span></div>`
        ).join('');
    }
  } catch (e) {}
  try {
    const hs = await api('/api/rider/hotspots');
    const hel = document.getElementById('rh-hotspots');
    if (hel && hs.hotspots && hs.hotspots.length) {
      hel.innerHTML = `<div class="rh-sec-t">🔥 Hot right now</div>` +
        hs.hotspots.map(h =>
          `<div class="rh-hs-row"><span>📍 ${esc(h.area)}</span><b>${h.orders} order${h.orders > 1 ? 's' : ''}</b></div>`
        ).join('');
    }
  } catch (e) {}
}

/* r77: Home = live Google Map + bottom sheet. Sections: offline / idle /
   offer / add-on / trip / done — only one visible at a time (showSec).
   The header lives in the shell; peak hours / hotspots / leaderboard are
   off the Home sheet (no preview slot — loadHomeExtras stays defined for
   later use but is not called here). No fake idle drift: the bike marker
   shows live GPS only. */
function showSec(name) {
  const names = ['offline', 'idle', 'offer', 'addon', 'trip', 'done'];
  names.forEach(n => {
    const el = document.getElementById('sec-' + n);
    if (el) el.style.display = n === name ? '' : 'none';
  });
  const rh = document.querySelector('.rh');
  if (rh) rh.classList.toggle('trip', name === 'trip');
  document.body.classList.toggle('tripmode', name === 'trip');
  const slots = $('#slots-n');
  if (slots) slots.textContent = String(activeCount());
}
/* r100: first-load earnings display — before the earnings fetch lands,
   state.todayEarnings is null and the Home pill + tiles show a loading
   state, never Rs 0 / 0 trips (a zero is a claim, not a placeholder).
   A real zero AFTER the fetch still shows as Rs 0. Pure. */
function earnDisplayValues(te) {
  if (!te) return { pill: '\u2026', trips: '\u2013', earn: 'Loading\u2026' };
  return { pill: '\u20B9' + (te.today || 0), trips: String(te.trips || 0), earn: '\u20B9' + (te.today || 0) };
}

/* r99: no mapchip on Home — its white background beat the ink pill
   (white-on-white); the earn pill carries Today instead. */
function renderHome() {
  clearTimers();
  const r = state.rider || {};
  const online = !!state.online;
  /* r100: the pill + tiles read earnDisplayValues, not raw zeros — on the
     first load after sign-in the fetch has not landed yet. */
  const ev = earnDisplayValues(state.todayEarnings);
  const rating = (r.rating_avg != null) ? Number(r.rating_avg).toFixed(1) : (r.rating != null ? Number(r.rating).toFixed(1) : null);
  setPage(`
    <div class="rh r77">
      <div class="rh-mapwrap mapwrap" id="b-mapwrap">
        <div id="home-mini-map" class="rh-map"></div>
        <div id="home-map-fallback" style="display:none;position:absolute;inset:0;z-index:5;background:#e8ece8;color:#173A24;padding:84px 24px 24px;text-align:center">
          <div style="font-weight:800;font-size:18px;margin-bottom:8px">Map could not load</div>
          <div style="font-size:14px;line-height:1.5;margin-bottom:16px">Check your connection and location permission. You can still go online below, or set your location by hand.</div>
          <button class="btn" id="btn-map-retry" type="button">Retry map</button>
          <div style="height:10px"></div>
          <button class="btn ghost" id="btn-map-setloc" type="button">Set my location</button>
        </div>
        <div class="mapchip live-chip" id="chip-live"><span class="live-dot ${online ? 'on' : ''}"></span>${online ? 'Live · sharing location' : 'Location sharing off'}</div>
        <div class="mapchip slotschip" id="chip-slots">Slots <b id="slots-n">${activeCount()}</b> / 3 used</div>
        <div class="earn-pill" id="home-earn-pill" title="Today's earnings"><span class="ep-coin">\u20B9</span><span class="ep-col"><span class="ep-lbl">TODAY</span><span class="ep-amt" id="home-earn-amt">${ev.pill}</span></span></div>
        <div class="accept-zoom-cap" id="accept-zoom-cap"></div>
        <button class="accept-zoom-replay" id="accept-zoom-replay" type="button">\u21BB Replay the zoom</button>
        <div class="rmaps-stops home-legend" id="home-map-legend" style="display:none"></div>
        <button class="mapchip recenter" id="btn-recenter" aria-label="Centre on my location" title="Centre on my location">◎</button>
        <div class="rh-live" id="loc-chip" role="button" tabindex="0" title="Tap to set your location"><span class="rh-pulse"></span><b id="b-loc-name">Locating…</b><span class="rh-live-set" aria-hidden="true">\u270E</span></div>
      </div>
      <div class="sheet" id="home-sheet">
        <div class="grab" aria-hidden="true"></div>
        <section id="sec-offline" class="hsec">
          <div class="pv-home-card">
            <div class="pv-status-row"><span class="pv-dot"></span><span class="pv-status">You're offline</span><span class="pv-demand" id="home-demand" style="display:none"></span></div>
            <div class="pv-tiles">
              <div class="pv-tile"><b id="off-trips">${ev.trips}</b><span>Trips today</span></div>
              <div class="pv-tile"><b>${rating ? rating + ' \u2605' : '—'}</b><span>Rating</span></div>
              <div class="pv-tile"><b>${esc(fmtOnlineToday())}</b><span>Online</span></div>
            </div>
            <div class="pv-today-row"><span>TODAY SO FAR</span><b id="off-earn">${ev.earn}</b></div>
            <button class="pv-go offline" id="btn-go-online">GO ONLINE</button>
            <div class="muted small" id="b-earn-hint" style="display:none;margin-top:8px">Couldn't load earnings - check your connection and try again.</div>
          </div>
        </section>
        <section id="sec-idle" class="hsec" style="display:none">
          <div class="pv-home-card">
            <div class="pv-status-row"><span class="pv-dot on"></span><span class="pv-status">You're online</span><span class="pv-demand" id="home-demand-on" style="display:none"></span></div>
            <div class="pv-tiles">
              <div class="pv-tile"><b id="idle-trips">${ev.trips}</b><span>Trips today</span></div>
              <div class="pv-tile"><b>${rating ? rating + ' \u2605' : '—'}</b><span>Rating</span></div>
              <div class="pv-tile"><b id="idle-online">${esc(fmtOnlineToday())}</b><span>Online</span></div>
            </div>
            <div class="pv-today-row"><span>TODAY'S EARNINGS</span><b id="idle-earn">${ev.earn}</b></div>
            <button class="pv-go online" id="btn-go-offline" title="Tap to go offline">FINDING ORDERS\u2026</button>
            <div style="height:10px"></div>
            <button class="btn ghost sm" id="btn-see-earn">See earnings</button>
          </div>
        </section>
        <section id="sec-offer" class="hsec" style="display:none"></section>
        <section id="sec-addon" class="hsec" style="display:none"></section>
        <section id="sec-trip" class="hsec" style="display:none"></section>
        <section id="sec-done" class="hsec" style="display:none"></section>
      </div>
    </div>
  `, 'home');
  const page = $('#app .page');
  if (page) page.classList.add('flush');

  const goOnline = $('#btn-go-online');
  if (goOnline) goOnline.onclick = () => toggleOnline(true);
  const goOffline = $('#btn-go-offline');
  if (goOffline) goOffline.onclick = () => toggleOnline(false);
  /* r98: demand chip — only when the backend says it is peak now. */
  try { api('/api/rider/peak-hours').then(pk => {
    if (pk && pk.is_peak_now) {
      ['home-demand', 'home-demand-on'].forEach(id => { const d = document.getElementById(id); if (d) { d.textContent = 'Peak hours \u00B7 Nellore'; d.style.display = ''; } });
    }
  }).catch(() => {}); } catch (e) {}
  const seeEarn = $('#btn-see-earn');
  if (seeEarn) seeEarn.onclick = () => { location.hash = '#/earnings'; };
  const rc = $('#btn-recenter');
  if (rc) rc.onclick = () => {
    const cp = state.currentPos;
    if (miniMap && cp && cp.lat != null) {
      try { miniMap.panTo({ lat: +cp.lat, lng: +cp.lng }); miniMap.setZoom(16); } catch (e) {}
      navigator.geolocation && navigator.geolocation.getCurrentPosition(pos => {
        const acc = pos.coords.accuracy != null ? Math.round(pos.coords.accuracy) : null;
        toast(acc != null ? 'Centred on you · GPS accuracy ' + acc + ' m' : 'Centred on you');
      }, () => toast('Centred on you'), { enableHighAccuracy: true, timeout: 8000, maximumAge: 30000 });
    } else toast('Waiting for GPS…', 'err');
  };
  /* r94 (h): the location chip opens the location picker — the rider's
     position is shown here, so the option lives here (Home) and on Maps. */
  const locChip = $('#loc-chip');
  if (locChip) {
    locChip.onclick = () => { try { openLocationSheet(); } catch (e) {} };
    locChip.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); try { openLocationSheet(); } catch (e2) {} } };
  }

  const rp = $('#accept-zoom-replay');
  if (rp) rp.onclick = () => { try { playAcceptZoom(); } catch (e) {} };
  // Auto-load the live map
  try { wireHomeMiniMap(); } catch (e) {}
  { const rb = $('#btn-map-retry'), lb = $('#btn-map-setloc');
    if (rb) rb.onclick = () => { const f = $('#home-map-fallback'); if (f) f.style.display = 'none';
      try { wireHomeMiniMap(); } catch (e) {} setTimeout(showHomeMapFallbackIfNeeded, 6000); };
    if (lb) lb.onclick = () => { try { openLocationSheet(); } catch (e) {} };
    setTimeout(showHomeMapFallbackIfNeeded, 6000); }
  updateHomeEarnings();
  loadTodayEarnings();
  /* r84: tick the "online today" tile live while on Home — it only changed on
     a full render before, so it sat at 0m for minutes while online. 15s is
     finer than the 60s minute boundary, so the tile flips within ~15s of the
     minute turning. Route-scoped via every() (clearTimers on navigation). */
  every(15000, () => { if (state.online) paintOnlineTile(); });
  paintStreak();
  // Restore the right sheet section after a re-render / tab return.
  /* r81: paint the cached trip instantly when one exists — Home shows the
     trip the moment it renders; the fresh fetch below then confirms it. */
  hydrateActiveSnapshot();
  if (state.tripMode && (state.active || []).length) { paintTripSheet(); showSec('trip'); }
  else if (state._pendingOffer) {
    const still = (state.available || []).find(d => String(d.id) === String(state._pendingOffer.id));
    if (still) paintHomeOffer(still, !!(state._pendingOffer && state._pendingOffer.addon));
    else { state._pendingOffer = null; showSec(online ? 'idle' : 'offline'); }
  } else if (!recoverAvailableOffer()) showSec(online ? 'idle' : 'offline'); /* r104: a live offer already in state.available surfaces instead of the idle sheet */
  /* r80/r81: confirm the trip with the backend in the background — a stale
     snapshot is corrected here (never leave a dead trip sheet on screen),
     and a fresh trip is painted as soon as it lands. */
  restoreActiveTrip().then(has => {
    if (has == null) return; /* another restore in flight, or the fetch failed — it paints; keep the cached sheet */
    if (!document.getElementById('home-sheet')) return;
    if (!has) {
      const tripSec = document.getElementById('sec-trip');
      if (tripSec && tripSec.style.display !== 'none') showSec(online ? 'idle' : 'offline');
      return;
    }
    try { paintTripSheet(); showSec('trip'); } catch (e) {}
  }).catch(() => {});
  // The global offer poll refreshes the Home sheet while the rider waits here.
  hmOfferPainter = () => {
    if (!document.getElementById('home-sheet')) return;
    if (state.tripMode) return; /* trip sheet owns the screen; add-ons arrive via maybeShowTakeover */
    if (!state._pendingOffer) { try { recoverAvailableOffer(); } catch (e) {} return; } /* r104: no pending offer yet — a live offer already in state.available must still surface */
    const still = (state.available || []).find(d => String(d.id) === String(state._pendingOffer.id));
    if (!still) { state._pendingOffer = null; showSec((state.tripMode && (state.active || []).length) ? 'trip' : (state.online ? 'idle' : 'offline')); }
  };
}

function updateHomeEarnings() {
  try {
    const t = state.todayEarnings;
    if (!t) return;
    const trips = t.trips || 0;
    const set = (id, val) => { const el = document.getElementById(id); if (el) el.textContent = val; };
    set('off-earn', '₹' + (t.today || 0));
    set('off-trips', String(trips));
    set('idle-earn', '₹' + (t.today || 0));
    set('idle-trips', String(trips));
    set('idle-online', fmtOnlineToday());
    set('home-earn-amt', '\u20B9' + (t.today || 0));
    // Legacy hero ids (kept for the Earnings view + Profile summary).
    const v = $('#b-earn-val');
    if (v) v.textContent = '₹' + (t.today || 0);
    const s = $('#b-earn-sub');
    if (s) s.textContent = trips + ' trips · ₹' + (t.week || 0) + ' this week';
  } catch (e) {}
}

/* r89 (R1): dedupe payout rows by TRIP before bucketing. The pre-fix
   double-pay left trip 17f50b6a with TWO payout rows (one per order:
   #657764 + #133160, both 2904) while the hero counted rows and the lists
   group by trip — so the Earnings hero read ₹223.28/8 trips against the
   lists' ₹194.24/7. Payout rows carry no trip_id, so the trip of each
   order_id comes from the delivered list (the same map buildCompletedTrips
   builds); a row whose order is not in the list keeps its own key — never
   dropped, never merged blindly. */
function dedupePayoutsByTrip(payouts, deliveredRows) {
  const list = Array.isArray(payouts) ? payouts : [];
  const tripOf = {};
  (deliveredRows || []).forEach(o => {
    if (o && o.id) tripOf[String(o.id)] = o.trip_id ? 't:' + o.trip_id : 'o:' + o.id;
  });
  const seen = new Set();
  return list.filter((p, i) => {
    /* A row with neither order_id nor id has no identity — give it a
       unique key so it is never merged with another unidentified row. */
    const key = (p && p.order_id && tripOf[String(p.order_id)]) || (p && p.order_id ? 'o:' + String(p.order_id) : 'p:' + (p && p.id ? String(p.id) : 'row:' + i));
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/* r99: ONE source for the delivered list — Profile's "trips · 30d" strip
   and Earnings' Today/History all group trips from this list. Two
   independent fetches of the same endpoint could disagree (one fails, one
   succeeds): without the list, the pre-fix double-pay rows (#657764 +
   #133160, ONE trip) split into two trips in History (15) while Profile
   — which fetched the list itself — showed the right 14. Single in-flight
   fetch, one retry, cached in state; returns null when unavailable, and
   callers must then show an honest retry state, never ungrouped rows. */
let _deliveredRowsPromise = null;
async function ensureDeliveredRows() {
  if (Array.isArray(state._deliveredRows)) return state._deliveredRows;
  if (_deliveredRowsPromise) return _deliveredRowsPromise;
  _deliveredRowsPromise = (async () => {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const d = await api('/api/rider/deliveries?status=delivered');
        if (d && Array.isArray(d.deliveries)) { state._deliveredRows = d.deliveries; return state._deliveredRows; }
      } catch (e) {}
    }
    return null;
  })();
  try { return await _deliveredRowsPromise; }
  finally { _deliveredRowsPromise = null; }
}

/* r92 (R1b): the COD card's pending-earnings figure is a raw server-side
   row sum (GET /api/rider/cod-balance sums rider_payouts status='pending')
   — it still counts the pre-fix double-pay's second row, so Profile showed
   PENDING EARNINGS Rs 252.32 while the deduped hero/list agreed at Rs 223.28.
   Derive pending from the same deduped list the hero uses: dedupe by trip,
   keep rows with status pending (or no status — the earnings list carries
   rp.* so status is present; a status-less row is counted, never dropped).
   Recompute owes = cash - pending in paintCodBalance so the three numbers
   stay consistent (the backend's owes inherits the same duplicate).
   Caveat: the earnings list covers the last 30 days; a pending payout
   older than 30 days would be missed — none exists (the payout feature is
   weeks old; rider 241's oldest row is Nov 27). Falls back to the API
   figure while the earnings data hasn't landed yet. */
function dedupedPendingPaise(payouts, deliveredRows) {
  const list = dedupePayoutsByTrip(payouts, deliveredRows);
  let sum = 0;
  list.forEach(p => {
    const st = p ? String(p.status || '').toLowerCase() : '';
    if (st && st !== 'pending') return;
    sum += Number(p.amount_paise || 0);
  });
  return sum;
}
/* One shared payout bucketing (F1/R-019): the bare GET /api/rider/earnings
   returns {payouts[]} with created_at + amount_paise. Bucket them once here
   — today / this week (last 7 days) / this month / last-7-day rows — and use
   the result in loadTodayEarnings() and paintWeeklyReport()
   instead of three duplicated inline copies. All amounts in PAISE; callers
   convert to rupees for display. Days are IST calendar days (istDateStr) —
   the backend stamps created_at in UTC, so a UTC "today" drops evening
   trips (a 23:53Z completion is 05:23 IST the NEXT day) and the Earnings
   hero disagreed with the Trips tab by a whole morning's pay (B1). */
function bucketPayouts(payouts, deliveredRows) {
  const list = dedupePayoutsByTrip(payouts, deliveredRows);
  const todayStr = istTodayStr(); /* r82 (B1) */
  const monthStr = todayStr.slice(0, 7);
  const days = [];
  for (let i = 6; i >= 0; i--) {
    const d = new Date(Date.now() - i * 864e5);
    days.push({ iso: istDateStr(Date.now() - i * 864e5), label: i === 0 ? 'Today' : d.toLocaleDateString('en-IN', { weekday: 'short', timeZone: 'Asia/Kolkata' }), total: 0, trips: 0, payouts: [] }); /* r98: the bucket key is IST — the label must be too, or it names the wrong day near midnight */
  }
  const byIso = {};
  days.forEach(d => { byIso[d.iso] = d; });
  let today = 0, todayTrips = 0, week = 0, month = 0, total = 0;
  const byDay = {};
  list.forEach(p => {
    const _t = Date.parse(p.created_at || '');
    const iso = isFinite(_t) ? istDateStr(_t) : ''; /* r82 (B1): IST date of the payout */
    const amt = Number(p.amount_paise || 0);
    total += amt;
    if (byIso[iso]) { byIso[iso].total += amt; byIso[iso].trips++; byIso[iso].payouts.push(p); week += amt; }
    if (iso.slice(0, 7) === monthStr) month += amt;
    if (iso === todayStr) { today += amt; todayTrips++; }
    if (iso) byDay[iso] = (byDay[iso] || 0) + amt;
  });
  return { list, today, todayTrips, week, month, total, days, byDay };
}

// Order label for payout rows: the human order number when the backend
// sends it (r78+), else the UUID first-8 code — never invent a number.
function orderLabel(p) {
  if (p && p.order_number) return 'Order #' + String(p.order_number);
  if (p && p.order_id) return 'Order #' + String(p.order_id).slice(0, 8);
  return 'Bonus payout';
}

/* Earnings hero: the backend GET /api/rider/earnings returns
   {total_paise, trips, payouts[]} — but its ?from/&to= filters are broken
   server-side (dates parsed as IST, so same-day payouts fall outside the
   window — verified live 20261127), so fetch the BARE endpoint and bucket
   client-side with bucketPayouts(). today/week stored in RUPEES to match
   updateHomeEarnings(). On failure: retry once, then keep the last good
   value and show a small hint instead of a confident Rs 0. */
let _todayEarnLoading = false;
async function loadTodayEarnings() {
  if (_todayEarnLoading) return;
  _todayEarnLoading = true;
  try {
    await loadTodayEarningsOnce();
  } catch (e) {
    // One retry: a transient network blip must not leave the hero at Rs 0.
    try { await loadTodayEarningsOnce(); }
    catch (e2) {
      /* r101: claim saved figures ONLY when some were actually saved
         (state._earnEverLoaded — set when the earnings fetch first
         succeeds). On a first load with no saved figures, say plainly
         that earnings could not be loaded. */
      const hint = $('#b-earn-hint');
      if (hint) {
        hint.textContent = state._earnEverLoaded
          ? "Couldn't refresh earnings - showing the last saved figures."
          : "Couldn't load earnings - check your connection and try again.";
        hint.style.display = '';
      }
    }
  }
  _todayEarnLoading = false;
}
async function loadTodayEarningsOnce() {
  const results = await Promise.all([
    api('/api/rider/earnings'),
    /* r99: the hero buckets payouts — it needs the delivered list to dedupe
       the pre-fix double-pay rows by trip. Shared loader (same source as
       Profile/Earnings); a failed fetch just buckets un-deduped, never
       blocks the hero. */
    ensureDeliveredRows().catch(() => null),
  ]);
  const data = results[0]; /* r99: ensureDeliveredRows() already cached the list (or null) */
  state.earnData = data; /* r80: keep the earnings cache fresh — it feeds Trips "Completed today". */
  state._dedupedPendingPaise = dedupedPendingPaise(data && data.payouts, state._deliveredRows); /* r92 (R1b) */
  repaintCodCard(); /* r92 (R1b): the COD card may already show the raw figure */
  const b = bucketPayouts(data && data.payouts, state._deliveredRows);
  state.todayEarnings = { today: b.today / 100, trips: b.todayTrips, week: b.week / 100 };
  state._earnEverLoaded = true; /* r101: earnings were loaded at least once — the failure hint may now honestly claim saved figures */
  updateHomeEarnings();
  const hint = $('#b-earn-hint');
  if (hint) hint.style.display = 'none';
  const ev = $('#e-today-val');
  if (ev) ev.textContent = '₹' + (state.todayEarnings.today || 0);
  const es = $('#e-today-sub');
  if (es) es.textContent = state.todayEarnings.trips + ' trips · ₹' + (state.todayEarnings.week || 0) + ' this week';
}

/* Wire the Home mini-map after renderHome paints (lazy init) */
function showHomeMapFallbackIfNeeded() {
  const f = document.getElementById('home-map-fallback');
  if (!f) return;
  if (window.google && window.google.maps && miniMapReady) { f.style.display = 'none'; return; }
  f.style.display = '';
  const chip = document.getElementById('chip-live');
  if (chip) chip.innerHTML = '<span class="live-dot"></span>Location unavailable';
  const loc = document.getElementById('b-loc-name');
  if (loc && /Locating/.test(loc.textContent)) loc.textContent = 'Set location';
}
function wireHomeMiniMap() {
  if (!window.google) { initMap(); return; } // triggers script load; initGoogleMap calls initHomeMiniMap
  initHomeMiniMap();
}
function openProfileModal() {
  const r = state.rider || {};
  const back = document.createElement('div');
  back.className = 'modalback';
  back.innerHTML = `
    <div class="modal" role="dialog" aria-label="Edit profile">
      <h2>Edit profile</h2>
      <div class="field"><label for="m-name">Your name</label>
        <input class="input" id="m-name" value="${esc(r.name || '')}" placeholder="Full name" maxlength="60"></div>
      <div class="kv"><span class="k">Phone</span><span class="v">+91 ${esc(r.phone || '')}</span></div>
      <div style="height:10px"></div>
      <div class="field"><label for="m-vehicle">Vehicle type</label>
        <select class="input" id="m-vehicle">
          ${['bike', 'scooter', 'bicycle', 'ev'].map(v => `<option value="${v}" ${r.vehicle_type === v ? 'selected' : ''}>${v === 'ev' ? 'EV' : v[0].toUpperCase() + v.slice(1)}</option>`).join('')}
        </select></div>
      <div class="field"><label for="m-vehno">Vehicle number</label>
        <input class="input" id="m-vehno" value="${esc(r.vehicle_number || '')}" placeholder="e.g. AP39 AB 1234"></div>
      <div class="field"><label for="m-lic">Driving licence no.</label>
        <input class="input" id="m-lic" value="${esc(r.licence_no || '')}" placeholder="Licence number"></div>
      <div class="btnrow">
        <button class="btn ghost" id="m-cancel">Cancel</button>
        <button class="btn" id="m-save">Save</button>
      </div>
    </div>`;
  document.body.appendChild(back);
  const close = () => back.remove();
  back.addEventListener('click', e => { if (e.target === back) close(); });
  $('#m-cancel', back).onclick = close;
  $('#m-save', back).onclick = async () => {
    const btn = $('#m-save', back);
    btn.disabled = true; btn.textContent = 'Saving…';
    /* r98: a profile with no name or no vehicle number is not a save. */
    const _nm = $('#m-name', back).value.trim(), _vn = $('#m-vehno', back).value.trim();
    if (!_nm) { toast('Please enter your name.', 'err'); btn.disabled = false; btn.textContent = 'Save'; return; }
    if (!_vn) { toast('Please enter your vehicle number.', 'err'); btn.disabled = false; btn.textContent = 'Save'; return; }
    try {
      const data = await api('/api/rider/profile', {
        method: 'PUT',
        body: {
          name: $('#m-name', back).value.trim(),
          vehicle_type: $('#m-vehicle', back).value,
          vehicle_number: $('#m-vehno', back).value.trim(),
          licence_no: $('#m-lic', back).value.trim(),
        },
      });
      const rider = data.rider || data;
      // Preserve name/phone from current state — the PUT response only has rider fields
      if (state.rider) {
        if (!rider.name) rider.name = state.rider.name;
        if (!rider.phone) rider.phone = state.rider.phone;
      }
      if (rider.user) {
        if (!rider.name) rider.name = rider.user.name;
        if (!rider.phone) rider.phone = rider.user.phone;
      }
      state.rider = rider;
      toast('Profile updated', 'ok');
      close();
      route(); /* re-render the current tab (profile) — not Home */
    } catch (e) {
      toast(e.message, 'err');
      btn.disabled = false; btn.textContent = 'Save';
    }
  };
}

function sendLocation(manual) {
  /* r94 (h): a manually set location IS the rider's position — refresh the
     backend with IT (not a GPS fix) so the backend never overwrites the
     rider's explicit choice. The 60 s ticker and the Go-online call both
     flow through here. */
  if (state._manualLoc) {
    /* r102: the pin share is pending-aware (shareManualLocation) — a failed
       PUT sets the pending flag + 10 s retry instead of waiting for the
       next 60 s tick in silence. This is the go-online flush too
       (toggleOnline calls sendLocation on going online). */
    return (async () => {
      try { await shareManualLocation(); } catch (e) { /* the pending flag + retry own the failure */ }
    })();
  }
  return new Promise(resolve => {
    if (!navigator.geolocation) {
      if (manual) toast('Geolocation is not supported on this device.', 'err');
      return resolve();
    }
    if (manual) toast('Getting your location…');
    navigator.geolocation.getCurrentPosition(async pos => {
      try {
        await api('/api/rider/location', {
          method: 'PUT',
          body: { lat: pos.coords.latitude, lng: pos.coords.longitude },
        });
        state.lastLocAt = Date.now();
        const line = $('#loc-line');
        if (line) line.textContent = 'Last updated: just now';
        if (manual) toast('Location updated', 'ok');
      } catch (e) {
        if (manual) toast(e.message, 'err');
      }
      resolve();
    }, err => {
      if (manual) toast('Could not get location: ' + (err.message || 'permission denied'), 'err');
      resolve();
    }, { enableHighAccuracy: true, timeout: 12000, maximumAge: 30000 });
  });
}

/* ================= RIDER LOCATION (r94, item h) =================
   The rider picks ONE of two options (user direction 2026-11-28):
   (1) "Location" — the device's current/GPS location (precise).
   (2) "Enter your location" — type/search for a place manually, with
   as-you-type suggestions (Places API New, same as the customer app's
   location search). The chosen location sets the rider's position used
   by the map and navigation (navOriginFor reads state.currentPos), and
   is pushed to the backend via PUT /api/rider/location when online —
   the backend 409s when offline, so that is handled gracefully (kept
   locally, shared when online). A manual location wins over GPS until
   the rider picks "Location" again (useDeviceLocation clears it). */
let _locSuggestSeq = 0;
function fetchPlaceSuggestions(query) {
  /* Places API (New) autocomplete — same call the customer app's
     location search makes. Returns [{placeId, name, address}]. */
  return fetchBackendConfig().then(() => {
    const key = MAPS_KEY || '';
    if (!key) return null; /* r98: null = search unavailable (no key), [] = no matches */
    const q = String(query || '').trim();
    if (q.length < 2) return [];
    const origin = (state.currentPos && state.currentPos.lat != null)
      ? { latitude: +state.currentPos.lat, longitude: +state.currentPos.lng }
      : { latitude: NELLORE_CENTER.lat, longitude: NELLORE_CENTER.lng };
    return fetch('https://places.googleapis.com/v1/places:autocomplete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': key },
      body: JSON.stringify({
        input: q,
        includedRegionCodes: ['IN'],
        locationBias: { circle: { center: origin, radius: 50000 } },
      }),
    }).then(r => r.ok ? r.json() : {}).then(d => {
      const out = [];
      (d.suggestions || []).forEach(s => {
        const p = s.placePrediction;
        if (!p) return;
        const id = p.placeId || String(p.place || '').replace(/^places\//, '');
        if (!id) return;
        out.push({
          placeId: id,
          name: (p.structuredFormat && p.structuredFormat.mainText && p.structuredFormat.mainText.text) || (p.text && p.text.text) || '',
          address: (p.structuredFormat && p.structuredFormat.secondaryText && p.structuredFormat.secondaryText.text) || '',
        });
      });
      return out;
    }).catch(() => null); /* r98: a failed fetch is "unavailable", not "no places found" */
  });
}
function fetchPlaceDetails(placeId) {
  /* Places API (New) details — lat/lng + name + address for a picked
     suggestion. */
  return fetchBackendConfig().then(() => {
    const key = MAPS_KEY || '';
    if (!key) return null;
    const id = String(placeId || '').replace(/^places\//, '');
    if (!id) return null;
    return fetch('https://places.googleapis.com/v1/places/' + encodeURIComponent(id), {
      headers: { 'X-Goog-Api-Key': key, 'X-Goog-FieldMask': 'formattedAddress,location,displayName' },
    }).then(r => r.ok ? r.json() : null).then(d => {
      if (!d || !d.location) return null;
      const lat = Number(d.location.latitude), lng = Number(d.location.longitude);
      if (!isFinite(lat) || !isFinite(lng)) return null;
      return { lat: lat, lng: lng, name: (d.displayName && d.displayName.text) || '', address: d.formattedAddress || '' };
    }).catch(() => null);
  });
}
/* r102: the rider-set pin as a route origin — only while fresh (set within
   the 15-minute bound). A pin older than the bound is not trusted on its
   own age; the backend tier covers it once re-read (fetchBackendPosition
   stamps a fresh read), else GPS / last completed stop. */
function freshManualLoc() {
  try {
    const m = state._manualLoc;
    if (!m || m.lat == null || m.lng == null) return null;
    const at = (m.at != null && isFinite(+m.at)) ? +m.at : null;
    if (at == null) return null;
    if (Date.now() - at > BACKEND_POS_MAX_AGE_MS) return null;
    return { lat: +m.lat, lng: +m.lng };
  } catch (e) { return null; }
}
/* r102: PUT the rider-set pin to the backend, now — and remember it when the
   PUT cannot go through yet. The backend 409s when the rider is offline;
   the app's state.online can also be stale-true while the backend says
   offline (set offline outside this session), so ANY failure while the app
   believes it is online still sets the pending flag and retries — the pin
   must never sit local-only silently. A raw GPS fix (useDeviceLocation,
   no pin stored) reports failure without a pending flag — there is nothing
   to remember. On success the pin is stamped as the fresh backend position,
   so the origin chain returns it at once. */
async function shareManualLocation(lat, lng) {
  const m = (lat != null && lng != null) ? { lat: +lat, lng: +lng } : state._manualLoc;
  const isPin = !!(state._manualLoc && m && +m.lat === +state._manualLoc.lat && +m.lng === +state._manualLoc.lng);
  if (!m || m.lat == null || m.lng == null) return false;
  if (!state.online) { if (isPin) { state._manualLocPending = true; ensureManualLocRetry(); } return false; }
  try {
    await api('/api/rider/location', { method: 'PUT', body: { lat: +m.lat, lng: +m.lng } });
    state.lastLocAt = Date.now();
    if (isPin) {
      state._manualLocPending = false;
      state._backendPos = { lat: +m.lat, lng: +m.lng, at: Date.now() };
      state._backendPosStale = false;
      state._currentPosSource = 'backend';
    }
    return true;
  } catch (e) {
    if (isPin) { state._manualLocPending = true; ensureManualLocRetry(); }
    return false;
  }
}
function ensureManualLocRetry() {
  /* r102: retry a pending pin share every 10 s until it lands (or the pin
     is cleared). One interval only; the tick is cheap (no network while
     offline — shareManualLocation returns before the PUT) and stops itself
     the moment the share succeeds. */
  if (state._manualLocRetryTimer) return;
  state._manualLocRetryTimer = setInterval(() => {
    if (!state._manualLoc || !state._manualLocPending) { try { clearInterval(state._manualLocRetryTimer); } catch (e) {} state._manualLocRetryTimer = null; return; }
    shareManualLocation().catch(() => {});
  }, 10000);
}
async function pushManualLocationToBackend(lat, lng) {
  /* r102: PUT the chosen location when online; the backend 409s when the
     rider is offline — that is NOT an error, it is a pending share
     (shareManualLocation remembers it + retries every 10 s, and the
     go-online path flushes it). Returns true when the backend accepted it. */
  return shareManualLocation(lat, lng);
}
function applyRiderPosition(lat, lng, label, src) {
  /* Shared tail of both location options: set the position, move the
     markers, update the labels, re-fit the trip map. */
  state.currentPos = { lat: +lat, lng: +lng };
  if (src) state._currentPosSource = src; /* r102: provenance — 'gps' (device), 'manual' (a pin the rider set — IS a route origin while fresh) or 'backend' */
  state.lastLocAt = Date.now();
  try {
    const nm = document.getElementById('b-loc-name');
    if (nm) nm.textContent = label || (Number(lat).toFixed(4) + ', ' + Number(lng).toFixed(4));
  } catch (e) {}
  try { paintMiniRider({ lat: +lat, lng: +lng }); } catch (e) {}
  try {
    if (miniMap) {
      try { miniMap.panTo({ lat: +lat, lng: +lng }); } catch (e) {}
      if (state.tripMode) { try { fitMiniMapToTrip(); } catch (e) {} }
    }
  } catch (e) {}
  try {
    if (map) {
      try { map.panTo({ lat: +lat, lng: +lng }); } catch (e) {}
      if (riderMarker) { try { riderMarker.setPosition({ lat: +lat, lng: +lng }); riderMarker.setVisible(true); } catch (e) {} }
    }
  } catch (e) {}
  try {
    const line = document.getElementById('loc-line');
    if (line) line.textContent = 'Location set: ' + (label || 'custom location');
  } catch (e) {}
}
/* r104: a pin the rider set must survive a fresh sign-in (new device /
   cleared storage). The backend still holds it as the rider's last
   reported position (seeded into state._backendPos by loadProfile), so
   adopt it as the manual pin when no local pin survives. That keeps the
   GPS watch (which skips while a pin is set) and sendLocation (which
   re-shares the pin) from ever PUTting a browser-derived location over
   it. The rider can still tap "Location" to go back to GPS. */
/* r106: the adopted pin's name — the backend position has no label, so
   the pin used to read "Saved location" (the r105 trip: the temple pin
   showed a generic label). Reverse-geocode the pin: a named place
   (temple, restaurant, premise) wins; otherwise the locality. The pin
   must not have changed meanwhile, and a failed geocode leaves the
   generic label standing. Same Geocoder pattern as updateHomeLocLabel. */
function resolveAdoptedPinName() {
  try {
    const pin = state._manualLoc;
    if (!pin || pin.lat == null || pin.lng == null) return;
    if (!window.google || !google.maps || !google.maps.Geocoder) return;
    const lat = +pin.lat, lng = +pin.lng;
    new google.maps.Geocoder().geocode({ location: { lat: lat, lng: lng } }, (results, status) => {
      try {
        if (status !== 'OK' || !results || !results.length) return;
        if (!state._manualLoc || +state._manualLoc.lat !== lat || +state._manualLoc.lng !== lng) return; /* the pin moved meanwhile */
        const r0 = results[0];
        let name = null;
        const types = r0.types || [];
        if (types.some(t => ['establishment', 'place_of_worship', 'point_of_interest', 'premise'].indexOf(t) >= 0)) {
          name = String(r0.formatted_address || '').split(',')[0].trim();
        }
        if (!name) {
          for (const r of results) {
            const comp = (r.address_components || []).find(c => (c.types || []).some(t => t === 'sublocality' || t === 'locality' || t === 'administrative_area_level_2'));
            if (comp) { name = comp.long_name; break; }
          }
        }
        if (!name) name = String(r0.formatted_address || '').split(',')[0].trim();
        if (!name) return;
        state._manualLoc.label = name;
        try { localStorage.setItem(MANUAL_LOC_KEY, JSON.stringify(state._manualLoc)); } catch (e) {}
        try { updateHomeLocLabel(); } catch (e) {}
      } catch (e) {}
    });
  } catch (e) {}
}
function adoptBackendPositionAsPin() {
  try {
    if (state._manualLoc) return false;
    const bp = state._backendPos;
    if (!bp || bp.lat == null || bp.lng == null) return false;
    state._manualLoc = { lat: +bp.lat, lng: +bp.lng, label: 'Saved location', at: Date.now() };
    state.currentPos = { lat: +bp.lat, lng: +bp.lng };
    state._currentPosSource = 'manual';
    try { localStorage.setItem(MANUAL_LOC_KEY, JSON.stringify(state._manualLoc)); } catch (e) {}
    try { resolveAdoptedPinName(); } catch (e) {} /* r106: the pin's place name, not "Saved location" */
    return true;
  } catch (e) { return false; }
}
/* r95 (F7): the manual location used to live in memory only — a reload
   reverted to GPS (r94 HOLD 2 watch). Persist it and restore it on boot
   (before the first map fit) so the rider sees the saved location. */
const MANUAL_LOC_KEY = 'rider_manual_loc';
function restoreManualLocation() {
  try {
    const raw = localStorage.getItem(MANUAL_LOC_KEY);
    if (!raw) return false;
    const m = JSON.parse(raw);
    if (!m || !isFinite(+m.lat) || !isFinite(+m.lng)) return false;
    state._manualLoc = { lat: +m.lat, lng: +m.lng, label: String(m.label || ''), at: +m.at || Date.now() };
    state.currentPos = { lat: +m.lat, lng: +m.lng };
    state._currentPosSource = 'manual'; /* r101 */
    return true;
  } catch (e) { return false; }
}
async function setManualLocation(lat, lng, label) {
  /* Option (2) "Enter your location" — the rider typed/searched a place.
     Sets the position from the place and remembers it as manual (GPS
     must not overwrite it until the rider picks "Location" again). */
  if (lat == null || lng == null || !isFinite(+lat) || !isFinite(+lng)) { toast('Could not use that location', 'err'); return false; }
  const lb = String(label || '').trim() || (Number(lat).toFixed(4) + ', ' + Number(lng).toFixed(4));
  state._manualLoc = { lat: +lat, lng: +lng, label: lb, at: Date.now() };
  state._gpsFix = null; /* r102: a pin the rider set invalidates any stale GPS fix — the pin is the origin now, not the old fix */
  try { localStorage.setItem(MANUAL_LOC_KEY, JSON.stringify(state._manualLoc)); } catch (e) {} /* r95 (F7): persist — a reload used to lose it */
  applyRiderPosition(lat, lng, lb, 'manual');
  const shared = await pushManualLocationToBackend(+lat, +lng);
  toast(shared ? ('Location set to ' + lb) : (state.online ? ('Location set to ' + lb + ' on this device — sharing failed, will retry') : ('Location set to ' + lb + ' on this device — will share when you\'re online')), shared ? 'ok' : undefined);
  return true;
}
function clearManualLocation() {
  /* Back to GPS: forget the manual location so live GPS drives the
     position again. */
  state._manualLoc = null;
  state._manualLocPending = false; /* r102: no pin, no pending share */
  if (state._manualLocRetryTimer) { try { clearInterval(state._manualLocRetryTimer); } catch (e) {} state._manualLocRetryTimer = null; }
  state._currentPosSource = null; /* r101: the stale manual coords left in currentPos must not read as a GPS position */
  try { localStorage.removeItem(MANUAL_LOC_KEY); } catch (e) {} /* r95 (F7) */
  try {
    const nm = document.getElementById('b-loc-name');
    if (nm) nm.textContent = 'Locating…';
  } catch (e) {}
}
async function useDeviceLocation() {
  /* Option (1) "Location" — the device's current/GPS location (precise).
     Clears any manual location first, then takes one GPS fix. */
  if (!navigator.geolocation) { toast('Geolocation is not supported on this device.', 'err'); return false; }
  toast('Getting your location…');
  return new Promise(resolve => {
    navigator.geolocation.getCurrentPosition(async pos => {
      try {
        clearManualLocation();
        const lat = pos.coords.latitude, lng = pos.coords.longitude;
        applyRiderPosition(lat, lng, 'Your location', 'gps');
        const shared = await pushManualLocationToBackend(lat, lng);
        toast(shared ? 'Location updated' : (state.online ? 'Location set on this device — sharing failed' : 'Location set on this device — will share when you\'re online'), shared ? 'ok' : undefined);
        resolve(true);
      } catch (e) { toast('Could not set location', 'err'); resolve(false); }
    }, err => {
      toast('Could not get location: ' + (err.message || 'permission denied'), 'err');
      resolve(false);
    }, { enableHighAccuracy: true, timeout: 12000, maximumAge: 30000 });
  });
}
function openLocationSheet() {
  /* The location picker: two options, exactly as the user worded them —
     "Location" (device GPS, precise) and "Enter your location" (type /
     search, as-you-type suggestions). */
  closeLocationSheet();
  const back = document.createElement('div');
  back.className = 'modalback';
  back.id = 'loc-back';
  back.innerHTML = `
    <div class="modal" role="dialog" aria-label="Set your location">
      <h2>Set your location</h2>
      <p class=\"muted small\">Your map and navigation start from here. Pick one:</p>
      <button class="btn" id="loc-use-gps" style="margin-bottom:12px"><span class="loc-pin">${I.pin}</span>Location — use my current location</button>
      <div class="field"><label for="loc-input">Enter your location</label>
        <input class="input" id="loc-input" placeholder="e.g. Ayyappa temple, Nellore" autocomplete="off"></div>
      <div id="loc-suggest" class="loc-suggest"></div>
      <div id="loc-status" class="muted small" style="margin-top:10px">${state._manualLoc ? 'Now set to ' + esc(state._manualLoc.label) + ' (manual). Tap Location above to go back to GPS.' : ''}</div>
      <div class="btnrow" style="margin-top:12px">
        <button class="btn ghost" id="loc-cancel">Cancel</button>
      </div>
    </div>`;
  document.body.appendChild(back);
  const close = () => back.remove();
  back.addEventListener('click', e => { if (e.target === back) close(); });
  $('#loc-cancel', back).onclick = close;
  const gpsBtn = $('#loc-use-gps', back);
  if (gpsBtn) gpsBtn.onclick = async () => {
    gpsBtn.disabled = true; gpsBtn.textContent = 'Getting your location…';
    const ok = await useDeviceLocation();
    gpsBtn.disabled = false; gpsBtn.innerHTML = '<span class="loc-pin">' + I.pin + '</span>Location — use my current location';
    if (ok) close();
  };
  const input = $('#loc-input', back);
  const box = $('#loc-suggest', back);
  const status = $('#loc-status', back);
  let timer = null;
  const renderSuggest = (items) => {
    if (!box) return;
    if (!items || !items.length) { box.innerHTML = ''; return; }
    box.innerHTML = items.map((s, i) =>
      `<button class="loc-sug" data-i="${i}"><b>${esc(s.name || '')}</b>${s.address ? `<span>${esc(s.address)}</span>` : ''}</button>`).join('');
    Array.from(box.querySelectorAll('.loc-sug')).forEach(btn => {
      btn.onclick = async () => {
        btn.disabled = true;
        if (status) status.textContent = 'Getting that place…';
        const item = items[+btn.dataset.i];
        const det = item ? await fetchPlaceDetails(item.placeId) : null;
        if (!det) { if (status) status.textContent = 'Could not open that place. Try another.'; btn.disabled = false; return; }
        const ok = await setManualLocation(det.lat, det.lng, det.name || det.address);
        if (ok) close();
        else btn.disabled = false;
      };
    });
  };
  if (input) {
    input.addEventListener('input', () => {
      const q = input.value.trim();
      if (timer) clearTimeout(timer);
      if (q.length < 2) { if (box) box.innerHTML = ''; if (status) status.textContent = ''; return; }
      if (status) status.textContent = 'Searching…'; /* r98: a loading state — the list is not instant */
      timer = setTimeout(async () => {
        const seq = ++_locSuggestSeq;
        const items = await fetchPlaceSuggestions(q);
        if (seq !== _locSuggestSeq) return; /* a newer keystroke already fired */
        renderSuggest(items);
        if (status && items === null) status.textContent = 'Place search is unavailable right now. Check your connection and try again.';
        else if (status && items.length === 0) status.textContent = 'No places found for "' + q + '".';
        else if (status) status.textContent = '';
      }, 250);
    });
    setTimeout(() => { try { input.focus(); } catch (e) {} }, 100);
  }
}
function closeLocationSheet() {
  try { const b = document.getElementById('loc-back'); if (b) b.remove(); } catch (e) {}
}

/* ================= AVAILABLE ================= */
let watchId = null;
function startLiveTracking() {
  stopLiveTracking();
  if (!navigator.geolocation || !state.online) return;
  // Continuous GPS while online — updates backend as rider moves (Zomato-style)
  watchId = navigator.geolocation.watchPosition(async pos => {
    if (state._manualLoc) return; /* r94 (h): manual location wins — GPS must not overwrite it */
    try {
      const p = { lat: pos.coords.latitude, lng: pos.coords.longitude };
      state.currentPos = p;
      try { noteGpsFix(p); } catch (e) {} /* r97: the drawn route re-roots on the rider */
      // Move the home mini-map bike marker and pan the map to follow the rider
      try { paintMiniRider(p, pos.coords.heading, pos.coords.speed); } catch (e) {}
      await api('/api/rider/location', {
        method: 'PUT',
        body: { lat: p.lat, lng: p.lng },
      });
      state.lastLocAt = Date.now();
      const line = $('#loc-line');
      if (line) line.textContent = 'Live tracking on';
    } catch (e) { /* silent — retry on next update */ }
  }, () => {}, { enableHighAccuracy: true, timeout: 15000, maximumAge: 10000 });
}
function stopLiveTracking() {
  if (watchId != null && navigator.geolocation) {
    navigator.geolocation.clearWatch(watchId);
    watchId = null;
  }
}

/* ============ NATIVE BACKGROUND GPS (Capacitor) ============
   Floop Captain Android build: keeps reporting the rider's location
   with the screen off, but ONLY while the rider is online. On the web
   build window.BackgroundGeolocation is undefined and everything falls
   back to navigator.geolocation.watchPosition — web behavior unchanged. */
function bgGeo() {
  try { return window.BackgroundGeolocation || null; } catch (e) { return null; }
}
let bgGeoReady = false;
let bgGeoOn = false;
async function startBgTracking() {
  const BG = bgGeo();
  if (!BG || !BG.ready) return false;
  try {
    if (!bgGeoReady) {
      await BG.ready({
        desiredAccuracy: BG.DESIRED_ACCURACY_HIGH,
        distanceFilter: 10,
        stopTimeout: 5,
        debug: false,
        logLevel: BG.LOG_LEVEL_OFF,
        startOnBoot: false,
        stopOnTerminate: true,
        foregroundService: true,
        notification: { title: 'Floop Captain', text: 'Sharing location while you are online' },
        url: API + '/api/rider/location',
        method: 'PUT',
        autoSync: true,
        batchSync: false,
        headers: { 'Authorization': 'Bearer ' + (state.token || '') },
        params: {},
        locationTemplate: '{"lat":<%= latitude %>,"lng":<%= longitude %>}',
      }, function(state) {
        // ready callback — plugin state
      });
      BG.onLocation(function(loc) {
        if (state._manualLoc) return; /* r94 (h): manual location wins */
        try {
          const p = { lat: loc.coords.latitude, lng: loc.coords.longitude };
          state.currentPos = p;
          state._currentPosSource = 'gps'; /* r101: background GPS fix */
          state.lastLocAt = Date.now();
          try { paintMiniRider(p); } catch (e) {}
          const line = document.getElementById('loc-line');
          if (line) line.textContent = 'Live tracking on';
        } catch (e) {}
      });
      bgGeoReady = true;
    } else {
      try { await BG.setConfig({ headers: { 'Authorization': 'Bearer ' + (state.token || '') } }); } catch (e) {}
    }
    await BG.start();
    bgGeoOn = true;
    return true;
  } catch (e) { return false; }
}
async function stopBgTracking() {
  const BG = bgGeo();
  if (!BG || !BG.stop) return;
  try { await BG.stop(); } catch (e) {}
  bgGeoOn = false;
}
// One shared AudioContext, unlocked on the first user tap. Mobile browsers
// start audio suspended until the user interacts — without this unlock the
// offer chime would never play on phones.
let audioCtx = null;
function ensureAudio() {
  try {
    if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === 'suspended') audioCtx.resume();
  } catch (e) { /* audio not supported */ }
  return audioCtx;
}
window.addEventListener('pointerdown', ensureAudio, { passive: true });

// Urgent two-tone alarm when a new delivery lands — three bursts that cut
// through a noisy kitchen, plus vibration on Android. Sound plays only once
// audio is actually running (user has tapped); vibration fires regardless.
// iOS: keep the ringer switch ON or the alarm is silenced by the OS.
function playNewDeliverySound() {
  const ctx = ensureAudio();
  if (ctx && ctx.state === 'running') {
    try {
      const seq = [880, 659.25, 880, 659.25, 880, 659.25]; // A5, E5 alternating
      seq.forEach(function (freq, i) {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.connect(gain); gain.connect(ctx.destination);
        osc.frequency.value = freq; osc.type = 'triangle';
        const t = ctx.currentTime + i * 0.22;
        gain.gain.setValueAtTime(0.001, t);
        gain.gain.exponentialRampToValueAtTime(0.7, t + 0.03);
        gain.gain.exponentialRampToValueAtTime(0.001, t + 0.2);
        osc.start(t); osc.stop(t + 0.22);
      });
    } catch (e) { /* audio not supported */ }
  }
  try { if (navigator.vibrate) navigator.vibrate([250, 120, 250, 120, 400]); } catch (e) { /* not supported */ }
}
var availPollInitialized = false;
async function pollAvailable() {
  try {
    const data = await api('/api/rider/deliveries/available');
    const prevIds = (state.available || []).map(function (d) { return d.id; });
    state.available = data.deliveries || [];
    // Sound + full-screen alert for newly arrived deliveries — including the very first one after the initial poll
    var hasNew = state.available.some(function (d) { return prevIds.indexOf(d.id) < 0; });
    if (hasNew && availPollInitialized) { playNewDeliverySound(); maybeShowTakeover(prevIds); }
    availPollInitialized = true;
    try { recoverAvailableOffer(); } catch (e) {} /* r104: a live offer already present at the first poll must still surface (its hasNew transition never fires) */
    if ((location.hash || '') === '#/available') paintAvailableList();
  } catch (e) { /* transient; keep old list */ }
}

/* Global offer poll: offers must surface on EVERY tab, not just Home/
   Available. route() calls clearTimers() on every navigation, which killed
   the old per-tab polls; this raw setInterval deliberately bypasses
   every()/state.timers so tab switches can never stop it. Started when the
   rider goes online (toggle, boot restore), stopped on offline/logout. */
function startOfferPoll() {
  if (state.offerPollId) return; /* already running - never stack intervals */
  const tick = () => {
    if (!state.online || document.hidden) return;
    pollAvailable().then(async () => {
      try {
        const h = location.hash || '';
        if (h === '#/available') paintAvailCount();
        else if ((h === '#/home' || h === '') && typeof hmOfferPainter === 'function') hmOfferPainter();
      } catch (e) {}
      /* r80: the offer poll only ever watched AVAILABLE, never ACTIVE — so
         Home never learned about a live trip until a reload + Trips visit.
         Learn it here: if the backend says a trip is active and this
         session is not in trip mode, restore it and show the trip sheet. */
      try {
        await refreshActiveCount();
        if (activeCount() > 0 && !state.tripMode) {
          const has = await restoreActiveTrip();
          if (has && ((location.hash || '') === '#/home' || (location.hash || '') === '') && document.getElementById('home-sheet')) {
            paintTripSheet();
            showSec('trip');
          }
        } else if (state.tripMode) {
          /* r82 (a): while a trip is live, re-fetch the active orders'
             DETAIL every tick. The count-only refresh above never touches
             state.active (summary rows lack timeline), and loadActive only
             runs when !tripMode — without this, the Home sheet froze at the
             step it was restored at and never cleared after delivery (the
             r81 freeze: "PICKUP 1 OF 2" for ~29 min after delivery).
             loadActive merges detail (timeline preserved by mergeActiveRow),
             so step transitions repaint via the sig; a confirmed-empty list
             ends the trip UI. A failed fetch returns null and keeps the
             stale sheet — never blank a live trip on a network blip. */
          const ended = await refreshActiveDetail();
          if (ended) endTripUI();
        }
        /* r81: every tick, repaint whatever trip UI is mounted (Maps pins,
           bottom card, Home sheet) — a restore that landed after the tab
           rendered used to leave the maps pin-less until the 30 s timer. */
        try { refreshTripUI(); } catch (e) {}
      } catch (e) {}
    });
  };
  tick(); /* immediate first poll, like the old per-tab loaders */
  state.offerPollId = setInterval(tick, 2500);
}
function stopOfferPoll() {
  if (state.offerPollId) { clearInterval(state.offerPollId); state.offerPollId = null; }
}
/* Latest Home offer-box painter, installed by renderHome() so the global
   poll can refresh it. Null-safe: the painter no-ops when #hs-offers is
   absent (rider is on another tab). */
let hmOfferPainter = null;
/* Available-tab count pill - the global poll refreshes it while Orders is open;
   closure so the global poll can refresh it while that tab is open. */
function paintAvailCount() {
  const box = $('#avail-count'), sub = $('#avail-sub');
  if (!box) return;
  const n = state.online ? (state.available || []).length : 0;
  /* Guard: this runs on every 2.5s poll - skip the DOM writes when the
     count/online state hasn't changed. */
  const key = (state.online ? 'on' : 'off') + ':' + n;
  if (box.dataset.k === key) return;
  box.dataset.k = key;
  box.style.display = n ? '' : 'none';
  box.querySelector('b').textContent = n;
  box.querySelector('span').textContent = n === 1 ? 'offer' : 'offers';
  if (sub && state.online) sub.textContent = n ? 'Tap an offer to accept it - first come, first served.' : 'You are online. New offers land here with a chime.';
}

function availCardHash(d) {
  /* Distances jitter between polls (GPS/backend recompute) — hash them at the
     same 0.1 km precision the card displays, so float noise never flaps the
     hash and the whole card is not destroyed/rebuilt every 2.5s. */
  const r1 = v => v == null ? '' : (Math.round(Number(v) * 10) / 10).toFixed(1);
  return [d.id, d.payout_paise, r1(d.distance_km), r1(d.pickup_km), d.total_paise,
          d.payment_method, d.restaurant_name, d.rest_address, d.address, d.placed_at].join('|');
}

/* ================= OFFER TAKEOVER =================
   When a new delivery lands while the rider waits on Home, the whole screen
   becomes the offer — payout hero, route, Decline pill, big Accept with a
   live countdown — like the DoorDash Dasher screen the user asked for.
   The countdown is honest: it's the alert window, not a fake reservation.
   When it runs out the alert closes and the offer stays in Available.
   No fake map (Maps isn't configured): a stylized schematic route graphic. */
const takeoverSeen = new Set();
/* r77: the full-screen takeover is gone — offers live in the Home bottom
   sheet (#sec-offer / #sec-addon). #takeover-root now hosts only a small
   "new offer" pill when the rider is on another tab. closeTakeover stops
   the sheet timer and clears the pill; the pending offer itself survives
   (state._pendingOffer) so returning Home repaints it with remaining time. */
function stopOfferTimer() {
  if (state._offerTimer) { clearInterval(state._offerTimer); state._offerTimer = null; }
  const root = $('#takeover-root');
  if (root && root._tkTimer) { clearInterval(root._tkTimer); root._tkTimer = null; }
}
function closeTakeover() {
  stopOfferTimer();
  const root = $('#takeover-root');
  if (!root) return;
  if (root.firstChild) root.innerHTML = '';
}
/* r77: Decline — POST /api/rider/deliveries/:id/decline (endpoint exists at
   rider.js:505-521; never called before). Declining excludes the order from
   this rider and cascades it to the next rider. Expiry does NOT call this. */
async function declineDelivery(id) {
  try { await api('/api/rider/deliveries/' + encodeURIComponent(id) + '/decline', { method: 'POST' }); }
  catch (e) { /* decline is best-effort — the offer is gone from this rider either way */ }
  try { takeoverSeen.add(String(id)); } catch (e) {}
  state.available = (state.available || []).filter(d => String(d.id) !== String(id));
}

/* r77 offer helpers — payout comes ONLY from available[].payout_paise.
   trip_payout_paise does NOT exist in the available response (backend
   rider.js:452 returns only payout_paise); null = unknown, never ₹0/₹20. */
function offerPayPaise(d) {
  return (d && d.payout_paise != null) ? Number(d.payout_paise) : null;
}
function parseBreakdown(d) {
  try {
    const b = d && d.trip_payout_breakdown;
    if (!b) return null;
    return typeof b === 'string' ? JSON.parse(b) : b;
  } catch (e) { return null; }
}
function breakdownLines(bd) {
  if (!bd || (bd.base_paise == null && bd.distance_paise == null)) return null;
  /* r82 (m1): rates come from the breakdown, else the config cache — never
     a hardcoded ₹8/km or ₹5/stop; '—' when neither exists. */
  const perKm = bd.per_km_paise != null ? bd.per_km_paise : RIDER_PER_KM_PAISE;
  const perStop = bd.per_stop_paise != null ? bd.per_stop_paise : RIDER_PER_STOP_PAISE;
  const lines = [
    'Base (first ' + (bd.base_km != null ? bd.base_km : 2) + ' km): ' + fmtRs(bd.base_paise || 0),
    'Distance (' + (bd.extra_km != null ? bd.extra_km : 0) + ' km × ' + (perKm != null ? '₹' + (perKm / 100) : '—') + '): ' + fmtRs(bd.distance_paise || 0),
  ];
  if (Number(bd.intermediate_stops || 0) > 0) {
    lines.push('Stops (' + bd.intermediate_stops + ' × ' + (perStop != null ? '₹' + (perStop / 100) : '—') + '): ' + fmtRs(bd.stops_paise || 0));
  }
  lines.push('Total: ' + fmtRs((bd.base_paise || 0) + (bd.distance_paise || 0) + (bd.stops_paise || 0)));
  return lines;
}
/* r83: pay breakdown for ANY completed trip, built from its payout record.
   The backend stores only amount_paise + distance_km per payout (no stored
   breakdown), so the distance line is the residual: amount − base − stops.
   The stored distance_km is rounded (2.5 km) while the payout was computed
   from the unrounded route (~2.505 km) — the residual IS the true distance
   pay, and the components always sum exactly to the recorded total (the
   extra-km figure is the residual ÷ per-km rate, so the line's maths
   checks out). Rates come from the config cache (see fetchBackendConfig);
   null when the config has not loaded, in which case the row stays
   untappable rather than showing a guessed breakdown. */
function breakdownForTrip(g) {
  const p = g && g.payout;
  if (!p || p.amount_paise == null) return null;
  if (RIDER_BASE_PAISE == null || RIDER_PER_KM_PAISE == null || RIDER_PER_STOP_PAISE == null) return null;
  const amount = Number(p.amount_paise);
  const stops = Math.max(0, ((g.orders || []).length - 1));
  const stopsPaise = stops * RIDER_PER_STOP_PAISE;
  const distancePaise = Math.max(0, amount - RIDER_BASE_PAISE - stopsPaise);
  const extraKm = RIDER_PER_KM_PAISE > 0 ? Math.round((distancePaise / RIDER_PER_KM_PAISE) * 1000) / 1000 : 0;
  return {
    base_paise: RIDER_BASE_PAISE,
    base_km: RIDER_BASE_KM,
    extra_km: extraKm,
    distance_paise: distancePaise,
    per_km_paise: RIDER_PER_KM_PAISE,
    intermediate_stops: stops,
    stops_paise: stopsPaise,
    per_stop_paise: RIDER_PER_STOP_PAISE,
  };
}
/* r80: merge stops that share one place (two orders, one Home drop = ONE
   drop stop, not two) and, within a single trip, keep every pickup ahead
   of every drop. The backend/fallback order is otherwise preserved. */
function mergeSameCoordStops(stops) {
  const out = [];
  (stops || []).forEach(s => {
    if (!s) return;
    const orders = (s.orders && s.orders.length) ? s.orders.slice() : (s.order ? [s.order] : []);
    const ids = (s.orderIds && s.orderIds.length) ? s.orderIds.slice() : (s.orderId != null ? [String(s.orderId)] : []);
    const dup = out.find(t => t.type === s.type && t.lat != null && s.lat != null &&
      Math.abs(t.lat - s.lat) < 0.0002 && Math.abs(t.lng - s.lng) < 0.0002);
    if (dup) {
      orders.forEach(o => { if (o && !dup.orders.some(x => String(x.id) === String(o.id))) dup.orders.push(o); });
      ids.forEach(id => { if (dup.orderIds.indexOf(String(id)) < 0) dup.orderIds.push(String(id)); });
      if (!dup.order) dup.order = orders[0] || null;
    } else {
      out.push({ orderId: s.orderId, orderIds: ids, type: s.type, lat: s.lat, lng: s.lng, seq: s.seq, order: s.order || orders[0] || null, orders: orders });
    }
  });
  return out;
}
function normalizeTripStops(stops) {
  const merged = mergeSameCoordStops(stops);
  // Single-trip case (the OTW norm): pickups first, drops after, stable.
  const keys = new Set();
  merged.forEach(s => (s.orders || []).forEach(o => keys.add(String((o && o.trip_id) || (o && o.id) || ''))));
  if (keys.size <= 1) {
    const picks = merged.filter(s => s.type === 'pickup');
    const drops = merged.filter(s => s.type !== 'pickup');
    return picks.concat(drops);
  }
  /* Multi-trip: a merged drop must sit after every pickup of the orders it
     covers (two independent trips to the same home share one drop stop —
     it must not appear before the second pickup). Stable sort by effective
     position: a drop's position is the last of its orders' pickups. */
  const pos = new Map();
  merged.forEach((s, i) => pos.set(s, i));
  const eff = (s) => {
    if (s.type !== 'drop') return pos.get(s);
    let m = pos.get(s);
    /* r81: a drop waits for every pickup of its TRIP, not just its own
       order's pickup — two sibling orders of one trip share one trip_id,
       so their shared drop must sit after BOTH pickups. Matching by order
       id alone let the drop sort between the pickups (P, D, P, D). */
    (s.orders || []).forEach(o => {
      const tk = String((o && o.trip_id) || (o && o.id) || '');
      merged.forEach(t => {
        if (t.type === 'pickup' && (t.orders || []).some(y => String((y && y.trip_id) || (y && y.id) || '') === tk)) m = Math.max(m, pos.get(t));
      });
    });
    return m;
  };
  return merged.slice().sort((a, b) => (eff(a) - eff(b)) || ((a.type === 'drop' ? 1 : 0) - (b.type === 'drop' ? 1 : 0)));
}
/* Sibling rows of one multi-order trip (same trip_id), road order: nearest
   pickup first. Single orders return [d]. */
function groupOfferRows(d) {
  const all = state.available || [];
  let group = [d];
  if (d.trip_id) {
    const sibs = all.filter(x => String(x.trip_id) === String(d.trip_id));
    if (sibs.length > 1) group = sibs;
  }
  return group.slice().sort((a, b) => (Number(a.pickup_km == null ? 999 : a.pickup_km)) - (Number(b.pickup_km == null ? 999 : b.pickup_km)));
}
function restInitials(name) {
  const words = String(name || 'Restaurant').trim().split(/\s+/).filter(Boolean);
  if (words.length >= 2) return (words[0][0] + words[1][0]).toUpperCase();
  return String(words[0] || 'R').slice(0, 2).toUpperCase();
}
/* r80: ONE payout per trip. The backend stores the trip's FULL payout on
   EVERY order row of the trip (live: both #657764 and #133160 carry
   trip_payout_paise 2904), so summing a payout field per order doubles a
   trip (Rs 58.08 instead of Rs 29.04). Any trip total must take ONE row
   per trip_id — never sum the per-order rows of one trip. */
function tripKeyOf(o) { return String((o && o.trip_id) || (o && o.id) || ''); }
function tripPayoutTotal(orders) {
  const seen = new Map();
  (orders || []).forEach(o => {
    if (!o) return;
    const k = tripKeyOf(o);
    if (seen.has(k)) return;
    const v = (o.trip_payout_paise != null) ? Number(o.trip_payout_paise)
      : (o.payout_paise != null ? Number(o.payout_paise) : null);
    if (v != null) seen.set(k, v);
  });
  let total = 0;
  seen.forEach(v => { total += v; });
  return total;
}
/* Rebuild the per-trip payout view from loaded active orders (tripPay is
   in-memory and lost on reload) — one entry per trip, never per order. */
function rebuildTripPayFromActive() {
  const byTrip = new Map();
  (state.active || []).forEach(o => {
    if (!o) return;
    const k = tripKeyOf(o);
    if (byTrip.has(k)) return;
    const v = (o.trip_payout_paise != null) ? Number(o.trip_payout_paise)
      : (o.payout_paise != null ? Number(o.payout_paise) : null);
    let bd = null;
    try { bd = parseBreakdown(o); } catch (e) {}
    byTrip.set(k, { tripId: k, payout_paise: v, breakdown: bd });
  });
  state.tripPay = Array.from(byTrip.values()).filter(t => t.payout_paise != null);
}
/* Combined payout of the trips currently aboard (tripPay entries, else the
   active orders' own payout fields) — the add-on's "new total" base. */
function currentTripPayTotal() {
  if (state.tripPay && state.tripPay.length) {
    return state.tripPay.reduce((s, t) => s + (Number(t.payout_paise) || 0), 0);
  }
  return tripPayoutTotal(state.active);
}
/* 100 ms countdown ring (52 px, dasharray 138.2). Remaining time is derived
   from state._offerShownAt so a re-render never restarts the clock. */
function startOfferTimer(secs, redUnder, onExpire) {
  stopOfferTimer();
  const tick = () => {
    const shownAt = state._offerShownAt || Date.now();
    const left = Math.max(0, secs - (Date.now() - shownAt) / 1000);
    const num = document.getElementById('offer-timer-num');
    const ring = document.getElementById('offer-timer-ring');
    if (!num || !ring || !document.body.contains(num)) { stopOfferTimer(); return; }
    num.textContent = String(Math.ceil(left));
    ring.style.strokeDashoffset = String(138.2 * (1 - left / secs));
    ring.classList.toggle('low', left <= redUnder);
    if (left <= 0) { stopOfferTimer(); onExpire(); }
  };
  tick();
  state._offerTimer = setInterval(tick, 100);
}
function offerTimerRing(secs) {
  return `<div class="otimer" aria-label="Offer expires soon"><svg viewBox="0 0 52 52" width="58" height="58"><circle cx="26" cy="26" r="22" class="otrack"/><circle id="offer-timer-ring" cx="26" cy="26" r="22" class="ofill" stroke-dasharray="138.2" stroke-dashoffset="0"/></svg><span class="otnum" id="offer-timer-num">${secs}</span></div>`;
}

function maybeShowTakeover(prevIds) {
  /* Offers surface on EVERY tab. On Home they paint into the sheet;
     elsewhere a small pill appears and tapping it goes Home. */
  if (!state.online) return;
  if (activeCount() >= 3) return; /* slots full — nothing to accept */
  const fresh = (state.available || []).filter(d =>
    prevIds.indexOf(d.id) < 0 && !takeoverSeen.has(String(d.id)));
  if (!fresh.length) return;
  fresh.sort((a, b) => String(b.placed_at || '').localeCompare(String(a.placed_at || '')));
  showOfferTakeover(fresh[0]);
}
/* r104: recovery — an offer already live when the poll starts (first poll,
   a tab that was hidden, a late poll start) must still surface. hasNew
   only fires on an arrival transition, so a live offer present at the
   first poll was swallowed forever — no recovery pass existed. On every
   poll and every Home render, if the rider is online with no trip and no
   pending offer, show the newest available offer that has not been
   seen/dismissed. Silent (no sound): the offer may be minutes old. */
function recoverAvailableOffer() {
  if (!state.online || state.tripMode) return false;
  if (state._pendingOffer) return false;
  if (activeCount() >= 3) return false; /* slots full — nothing to accept (same gate as maybeShowTakeover) */
  if (!state.available || !state.available.length) return false;
  const fresh = state.available.filter(d => !takeoverSeen.has(String(d.id)) && !(state.active || []).some(o => String(o.id) === String(d.id)));
  if (!fresh.length) return false;
  fresh.sort((a, b) => String(b.placed_at || '').localeCompare(String(a.placed_at || '')));
  showOfferTakeover(fresh[0]);
  return true;
}
/* Trip payout breakdown modal (user 2026-10-15): tappable payout shows the calculation */
function showBreakdownModal(title, lines) {
  const back = document.createElement('div');
  back.className = 'modalback';
  back.innerHTML = `
    <div class="modal" role="dialog" aria-label="${esc(title)}">
      <h2>${esc(title)}</h2>
      <div style="margin:12px 0">
        ${lines.map(l => `<div class="kv"><span class="v" style="text-align:left">${esc(l)}</span></div>`).join('')}
      </div>
      <button class="btn" id="bd-close" style="width:100%">Close</button>
    </div>`;
  document.body.appendChild(back);
  const close = () => back.remove();
  back.querySelector('#bd-close').onclick = close;
  back.onclick = (e) => { if (e.target === back) close(); };
}


// r77: while riding, offers arrive as the add-on sheet (or a plain sheet
// offer for a second independent trip) — see showOfferTakeover/paintHomeOffer.
function showOfferBottomSheet(d) { showOfferTakeover(d); }

/* Small "new offer" pill shown when the rider is NOT on Home. Tapping it
   goes Home, where the full sheet offer is painted. */
/* r98 (B5): re-show the pill for the still-pending offer after a tab switch. */
function reShowOfferPill() {
  const po = state._pendingOffer;
  if (!po || !po.id) return;
  if (document.getElementById('offer-pill')) return; /* already showing */
  const d = (state.available || []).find(x => String(x.id) === String(po.id));
  if (!d) return;
  showOfferPill(d);
}
function showOfferPill(d) {
  const root = $('#takeover-root');
  if (!root) return;
  const pay = offerPayPaise(d);
  root.innerHTML = `
  <button class="offer-pill" id="offer-pill" role="alert">
    <span class="op-dot"></span>
    <span class="op-t">New delivery offer${pay != null ? ' · ' + fmtRs(pay) : ''}</span>
    <span class="op-view">View ›</span>
  </button>`;
  const pill = $('#offer-pill');
  if (pill) pill.onclick = () => { closeTakeover(); location.hash = '#/home'; };
  /* r98 (B9): the pill expires on its own — the same clock as the sheet
     countdown (remaining time from _offerShownAt, never a fresh full window). */
  try {
    const _secs = (state._pendingOffer && state._pendingOffer.addon) ? ADDON_ALERT_SECS : OFFER_ALERT_SECS;
    const _leftMs = Math.max(0, _secs * 1000 - (Date.now() - (state._offerShownAt || Date.now())));
    root._tkTimer = setTimeout(() => {
      const po = state._pendingOffer;
      if (!po) return;
      const d2 = (state.available || []).find(x => String(x.id) === String(po.id));
      if (d2) expireOffer(d2, !!po.addon);
    }, _leftMs);
  } catch (e) {}
}

/* r102: the offer shows distance + payout ONLY — no map preview / mini-map
   (user direction 2026-11-29). drawTakeoverRoute (which drew the route on
   a #tk-route mini-map) is deleted: it was never called and its DOM nodes
   never existed. The offer's distance comes from the backend fields or
   computeOfferRoadKm (road, from the rider's position — the pin when set). */
/* r77: the offer lives in the Home bottom sheet (#sec-offer, or #sec-addon
   mid-trip), over the live mini-map — NOT a full-screen takeover. The 25 s
   timer runs inside the backend's 30 s offer window. While riding, an offer
   arriving on the final drop leg is an ADD-ON (20 s); any other while-riding
   offer is a plain second-trip offer in the same sheet. Off Home, a small
   pill points the rider back Home. */
function showOfferTakeover(d) {
  /* r81: an offer for an order already aboard (accepted via another session
     or re-offered by a dispatch race) must never hijack the trip sheet. */
  if ((state.active || []).some(o => String(o.id) === String(d.id))) return;
  takeoverSeen.add(String(d.id));
  const riding = state.active && state.active.length > 0;
  let isAddon = false;
  if (riding && state.tripMode) {
    try { const nx = getNextStop(); isAddon = !!(nx && nx.type === 'drop'); } catch (e) {}
  }
  const h = location.hash || '';
  if (h === '#/home' || h === '') { paintHomeOffer(d, isAddon); }
  else {
    state._pendingOffer = { id: d.id, addon: isAddon };
    if (!state._offerShownAt || state._offerId !== String(d.id)) { state._offerShownAt = Date.now(); state._offerId = String(d.id); }
    showOfferPill(d);
  }
}
function expireOffer(d, isAddon) {
  try { takeoverSeen.add(String(d.id)); } catch (e) {}
  state._pendingOffer = null;
  stopOfferTimer();
  if (isAddon) {
    const nm = (state.active && state.active[0] && state.active[0].customer_name) || 'your customer';
    toast('Add-on expired — carrying on to ' + nm + ', trip unchanged.');
    if (document.getElementById('sec-addon')) showSec('trip');
  } else {
    toast("That offer expired — it won't come back to you. Next one soon.");
    if (document.getElementById('sec-offer')) showSec((state.tripMode && (state.active || []).length) ? 'trip' : (state.online ? 'idle' : 'offline'));
  }
}
/* r97: the rider's total travel for an OFFER (current location -> pickups
   -> delivery) — the same points the accept-time route will draw, so the
   number agrees with the route. No rider position yet: null (hidden, never
   invented — NOT restaurant->home alone). Cached per offer id + points sig. */
async function computeOfferRoadKm(group, offerId) {
  try {
    /* pickups in group order, then drops — the trip's visit order (pickups
       before drops); identical consecutive points (two orders sharing one
       Home drop) collapse so the shared leg is not counted twice. */
    const pickups = [], drops = [];
    (group || []).forEach(o => {
      if (!o || !o.id) return;
      const pk = deliveryCoords(o, 'pickup');
      if (pk) pickups.push({ lat: pk.lat, lng: pk.lng });
      const dp = deliveryCoords(o, 'drop');
      if (dp) drops.push({ lat: dp.lat, lng: dp.lng });
    });
    const stops = pickups.concat(drops).filter((pt, i, arr) => {
      if (i === 0) return true;
      const p = arr[i - 1];
      return pt.lat.toFixed(5) !== p.lat.toFixed(5) || pt.lng.toFixed(5) !== p.lng.toFixed(5);
    });
    if (stops.length < 2) return null;
    const points = routePointsForTrip(routeOriginPos(), stops);
    if (!points || points.length < 2) return null;
    const sig = String(offerId) + '|' + points.map(pt => pt.lat.toFixed(5) + ',' + pt.lng.toFixed(5)).join('|');
    if (state._offerRoadKm && state._offerRoadKm.sig === sig) {
      paintOfferKmLine(offerId, state._offerRoadKm.km, state._offerRoadKm.pickupKm); /* r106: a cache hit still repaints (the offer was re-rendered with '…' tiles) */
      return state._offerRoadKm.km;
    }
    const m = await sumLegDistances(points);
    if (m == null) return null;
    const km = m / 1000;
    /* r106: the first leg's road km, for the "To pickup" tile — one extra
       leg fetch (sumLegDistances only returns the total). A failed leg
       falls back to its haversine, the same honesty rule sumLegDistances
       applies to the total. */
    let pickupKm = null;
    try {
      const _leg0 = await fetchLegRoute(points[0], points[1]);
      if (_leg0 && _leg0.ok) pickupKm = Number(_leg0.distanceMeters || 0) / 1000;
      else pickupKm = haversineM(points[0].lat, points[0].lng, points[1].lat, points[1].lng) / 1000;
    } catch (e) { pickupKm = null; }
    state._offerRoadKm = { id: String(offerId), sig: sig, km: km, pickupKm: pickupKm };
    paintOfferKmLine(offerId, km, pickupKm);
    return km;
  } catch (e) { return null; }
}
/* r106: paint the computed road distance into the offer — the tiles
   (Total ride / To pickup), the add-on head's "X km ahead", and the meta
   line — only while the same offer is still showing. The tiles update
   even when the meta line was already painted (the roadKm early-return
   only guards the meta). The r105 offer showed the backend haversine
   (2.5 km total / 9.5 km to pickup) while nav drew 16.7 km of road. */
function paintOfferKmLine(offerId, km, pickupKm) {
  try {
    let sec = null;
    ['sec-offer', 'sec-addon'].forEach(id => { const el = document.getElementById(id); if (el && el.dataset && String(el.dataset.offerId) === String(offerId)) sec = el; });
    if (!sec || sec.style.display === 'none') return;
    const tiles = sec.querySelectorAll('.pv-meta-tile b');
    if (tiles && tiles[0]) tiles[0].textContent = Number(km).toFixed(1) + ' km';
    if (tiles && tiles[1] && pickupKm != null) tiles[1].textContent = Number(pickupKm).toFixed(1) + ' km';
    const meta = sec.querySelector('.off-meta');
    if (!meta || meta.dataset.roadKm) return;
    meta.dataset.roadKm = '1';
    const parts = meta.innerHTML.split(' &middot; ');
    const isAddonHead = parts.some(p => /km ahead/.test(p) || /drop just past/.test(p));
    if (isAddonHead) {
      /* add-on head: replace the haversine "X km ahead" with the road
         to-pickup; the trip total lives in the tiles, never in this line. */
      if (pickupKm != null && parts.length > 0) parts[0] = '<b>' + Number(pickupKm).toFixed(1) + ' km</b> ahead';
      meta.innerHTML = parts.join(' &middot; ');
    } else {
      if (parts.length > 1 && /km total/.test(parts[0])) parts.shift(); /* a haversine total painted by an older render */
      meta.innerHTML = '<b>' + Number(km).toFixed(1) + ' km</b> total &middot; ' + parts.join(' &middot; ');
    }
  } catch (e) {}
}
/* r106: the road distance could not be computed (no route, offline) —
   fill the pending tiles with the haversine, marked '~' so it never
   reads as a road distance, and prepend the same to the meta line. */
function paintOfferKmFallback(d) {
  try {
    let sec = null;
    ['sec-offer', 'sec-addon'].forEach(id => { const el = document.getElementById(id); if (el && el.dataset && String(el.dataset.offerId) === String(d.id)) sec = el; });
    if (!sec || sec.style.display === 'none') return;
    const distKm = d.distance_km != null ? Number(d.distance_km) : (d.trip_distance_km != null ? Number(d.trip_distance_km) : null);
    const tiles = sec.querySelectorAll('.pv-meta-tile b');
    if (tiles && tiles[0] && tiles[0].textContent === '\u2026' && distKm != null) tiles[0].textContent = '~' + distKm.toFixed(1) + ' km';
    if (tiles && tiles[1] && tiles[1].textContent === '\u2026' && d.pickup_km != null) tiles[1].textContent = '~' + Number(d.pickup_km).toFixed(1) + ' km';
    const meta = sec.querySelector('.off-meta');
    if (meta && !meta.dataset.roadKm && !meta.dataset.havKm && distKm != null) {
      meta.dataset.havKm = '1';
      meta.innerHTML = '~' + distKm.toFixed(1) + ' km total &middot; ' + meta.innerHTML;
    }
  } catch (e) {}
}
function paintHomeOffer(d, isAddon) {
  const secId = isAddon ? 'sec-addon' : 'sec-offer';
  const sec = document.getElementById(secId);
  if (!sec) { state._pendingOffer = { id: d.id, addon: !!isAddon }; return; }
  if (sec.dataset.offerId === String(d.id) && sec.style.display !== 'none') return; /* already showing — timer keeps running */
  const secs = isAddon ? ADDON_ALERT_SECS : OFFER_ALERT_SECS;
  if (!state._offerShownAt || state._offerId !== String(d.id)) { state._offerShownAt = Date.now(); state._offerId = String(d.id); }
  state._pendingOffer = { id: d.id, addon: !!isAddon };
  const group = groupOfferRows(d);
  const multi = group.length > 1;
  const pay = offerPayPaise(d);
  const bd = parseBreakdown(d);
  const lines = breakdownLines(bd);
  const codTotal = group.filter(o => String(o.payment_method || '').toLowerCase() === 'cod')
    .reduce((sum, o) => sum + Number(o.total_paise || 0), 0);
  const distKm = d.distance_km != null ? Number(d.distance_km) : (d.trip_distance_km != null ? Number(d.trip_distance_km) : null);
  /* r106: the cached road km for THIS offer (the compute below repaints
     with the fresh value either way — cache hit or fresh fetch). Until it
     lands the tiles read '…' (pending), never the haversine as road. */
  const _cachedRoad = (state._offerRoadKm && state._offerRoadKm.id === String(d.id)) ? state._offerRoadKm : null;
  const meta = [];
  /* r106: no haversine total in the meta — paintOfferKmLine prepends the
     road total when it lands; paintOfferKmFallback prepends '~X km total'. */
  if (codTotal > 0) meta.push('collect ' + fmtRs(codTotal) + ' cash');
  else meta.push('prepaid');
  const pickupRows = group.map(o => {
    const otw = String(o.is_primary) === 'false' || o.is_primary === false;
    return `<div class="orow"><span class="odot pick"></span><div class="orow-tx"><div class="orow-k">${esc(o.restaurant_name || 'Restaurant')}${otw ? ' <span class="otag amber">ON THE WAY</span>' : ''}</div>` +
      (o.rest_address ? `<div class="orow-a">${esc(shortRawAddress(o.rest_address))}</div>` : '') +
      (o.pickup_km != null ? `<div class="orow-a">${Number(o.pickup_km).toFixed(1)} km away</div>` : '') + `</div></div>`;
  }).join('');
  const dropRows = group.map(o => {
    const isCod = String(o.payment_method || '').toLowerCase() === 'cod';
    return `<div class="orow"><span class="odot drop"></span><div class="orow-tx"><div class="orow-k">Deliver to ${esc(o.customer_name || 'Customer')}</div>` +
      (o.address ? `<div class="orow-a">${esc(shortAddress(o) || shortRawAddress(o.address))}</div>` : '') +
      `<div class="orow-a">${isCod ? 'cash on delivery ' + fmtRs(o.total_paise) : 'prepaid'}</div></div></div>`;
  }).join('');
  /* r98 (M1): the multi/add-on banner is its own full-width block ABOVE the
     restaurant name — the old .off-top flex put it beside the name. */
  let bannerTop = '', bannerHead = '';
  if (isAddon) {
    const cur = getNextStop();
    const curName = (cur && cur.order && cur.order.customer_name) || ((state.active && state.active[0] && state.active[0].customer_name) || 'your customer');
    const ordNo = String(d.order_number || '').trim() || ('#' + String(d.id).slice(-4));
    bannerTop = `<div class="addon-banner"><div class="ab-tx"><div class="ab-t">New order — you're mid-delivery</div><div class="ab-s">Order ${esc(ordNo)} is on board · this joins the same trip</div></div><span class="multi-tag">ADD-ON</span></div>`;
    bannerHead = `<div class="off-head"><div class="off-eyebrow">ONE MORE PICKUP · ON YOUR WAY</div>
    <div class="off-rest">${esc(d.restaurant_name || 'Restaurant')}</div>
    <div class="off-meta">${(_cachedRoad && _cachedRoad.pickupKm != null) ? _cachedRoad.pickupKm.toFixed(1) + ' km ahead' : '\u2026'} · drop just past ${esc(curName)}</div></div>`;
  } else {
    if (multi) {
      bannerTop = `<div class="multi-banner"><div class="multi-icos">${group.slice(0, 2).map((o, i) => `<span class="multi-ico c${i}">${esc(restInitials(o.restaurant_name))}</span>`).join('')}</div>` +
        `<div class="multi-tx"><div class="multi-t">${group.length} restaurants · 1 trip</div><div class="multi-s">Pickups in road order — one payout</div></div><span class="multi-tag">MULTI-STOP</span></div>`;
    }
    bannerHead = `<div class="off-head"><div class="off-eyebrow">${multi ? 'NEW DELIVERY · ' + group.length + ' PICKUPS, 1 TRIP' : 'NEW ORDER \u00B7 ' + esc((group[0].restaurant_name || 'Restaurant').toUpperCase())}</div>
    <div class="off-rest">${esc(group[0].restaurant_name || 'Restaurant')}</div>
    <div class="off-meta">${esc(meta.join(' · '))}</div></div>`;
  }
  let paybox = '';
  if (pay != null) {
    if (isAddon) {
      const combined = currentTripPayTotal() + pay;
      const comp = bd ? ('Pickup ' + fmtRs(bd.base_paise || 0) + ' · extra distance ' + fmtRs(bd.distance_paise || 0) + ' · new total ' + fmtRs(combined)) : ('New total ' + fmtRs(combined));
      paybox = `<div class="paybox static"><div class="pay-amt">+ ${fmtRs(pay)}</div><div class="pay-tx"><b>Stacks onto this trip</b><span>${esc(comp)}</span></div></div>`;
    } else {
      paybox = `<button class="paybox" id="offer-paybox" type="button"><div class="pay-amt">${fmtRs(pay)}</div><div class="pay-tx"><b>You earn this — guaranteed</b><span>Tap to see exactly how it's made up</span></div><span class="pay-chev">›</span></button>`;
    }
  }
  const routeHtml = isAddon
    ? pickupRows + (function () {
        const cur = getNextStop();
        const curName = (cur && cur.order && cur.order.customer_name) || ((state.active && state.active[0] && state.active[0].customer_name) || 'Customer');
        return `<div class="orow"><span class="odot drop on"></span><div class="orow-tx"><div class="orow-k">Drop · ${esc(curName)} <span class="otag green">ON BOARD</span></div></div></div>` +
          group.map(o => `<div class="orow"><span class="odot drop"></span><div class="orow-tx"><div class="orow-k">New drop · ${esc(o.customer_name || 'Customer')} <span class="otag lime">NEW DROP</span></div></div></div>`).join('');
      })()
    : pickupRows + dropRows;
  /* r98: preview meta tiles — real values only (total ride / to pickup /
     payment; no trip duration exists in the offer payload). */
  const tilesHtml = `<div class="pv-meta-tiles">` +
    `<div class="pv-meta-tile"><b>${_cachedRoad ? _cachedRoad.km.toFixed(1) + ' km' : '\u2026'}</b><span>Total ride</span></div>` +
    `<div class="pv-meta-tile"><b>${(_cachedRoad && _cachedRoad.pickupKm != null) ? _cachedRoad.pickupKm.toFixed(1) + ' km' : '\u2026'}</b><span>To pickup</span></div>` +
    `<div class="pv-meta-tile"><b>${multi ? group.length + ' pickups' : (codTotal > 0 ? 'Collect ' + fmtRs(codTotal) : 'Prepaid')}</b><span>${multi ? 'Stops' : 'Payment'}</span></div></div>`;
  sec.innerHTML = `
    ${bannerTop ? `<div class="off-banner">${bannerTop}</div>` : ''}
    <div class="off-top">${bannerHead}${offerTimerRing(secs)}</div>
    ${paybox}
    ${tilesHtml}
    <div class="oroute">${routeHtml}</div>
    <div class="obtns">
      <button class="btn ghost obtn-decline" id="offer-decline" type="button">Decline</button>
      <button class="btn accept obtn-accept" id="offer-accept" type="button">ACCEPT &rarr;</button>
    </div>`;
  sec.dataset.offerId = String(d.id);
  const pb = $('#offer-paybox', sec);
  if (pb) pb.onclick = () => {
    if (lines) showBreakdownModal('Trip payout breakdown', lines);
    else toast('Breakdown not available for this trip.');
  };
  const dec = $('#offer-decline', sec);
  if (dec) dec.onclick = async () => {
    stopOfferTimer();
    state._pendingOffer = null;
    await declineDelivery(d.id);
    toast("Declined. That order won't be offered to you again.");
    showSec(state.tripMode ? 'trip' : (state.online ? 'idle' : 'offline'));
  };
  const acc = $('#offer-accept', sec);
  if (acc) acc.onclick = (e) => acceptDelivery(d.id, e.target);
  startOfferTimer(secs, isAddon ? 6 : 8, () => expireOffer(d, isAddon));
  /* r106: the rider's total travel for this offer (current location ->
     pickups -> delivery), computed from the same road legs the accept-time
     route will draw — ALWAYS, offer and add-on alike (the r105 offer
     showed 2.5 km total / 9.5 km to pickup while nav drew 16.7 km).
     When the road cannot be computed, the haversine fills in marked '~'
     (paintOfferKmFallback) — never shown as if it were road distance. */
  try { computeOfferRoadKm(group, d.id).then(km => { if (km == null) paintOfferKmFallback(d); }).catch(() => { try { paintOfferKmFallback(d); } catch (e) {} }); } catch (e) {}
  showSec(isAddon ? 'addon' : 'offer');
}
/* r92: the trip sheet overlays the bottom of the full-viewport mini-map —
   a fit that centres the trip in the WHOLE div parks the pins under the
   sheet (r91 watch at the drop: only pin arcs peeked above the sheet, pin 1
   a ~12px arc). The r91 ETA line added ~20px to the sheet and pushed its top
   edge up over the fitted pin positions — the fit itself was fine (it
   centres the bounds in the div it is given). Fit into the VISIBLE strip
   instead: bottom padding = the sheet's covered height + 16px margin,
   measured live from the sheet's own rect (handles every stage's sheet
   height and the safe-area). Falls back to a 420px reserve when the sheet
   isn't measurable yet. */
function miniMapSheetCoverPx() {
  try {
    const sheet = document.getElementById('home-sheet');
    if (sheet) {
      const top = sheet.getBoundingClientRect().top;
      const vh = window.innerHeight || 0;
      if (top > 0 && vh > 0) return Math.max(0, vh - top);
    }
  } catch (e) {}
  return 420; /* sheet not measurable yet: ~450px typical sheet height */
}
function miniMapFitPadding() {
  return { top: 48, right: 48, bottom: miniMapSheetCoverPx() + 16, left: 48 };
}
/* r77: fit the Home mini-map to the trip route (rider + all stops in view). */
/* r95 (pins): clamp a fitBounds padding object to the map div's real size —
   when the sheet is tall the bottom padding could leave a degenerate (or
   negative) visible strip and the fit then parks pins off-frame. Pure:
   harness-tested. */
function clampFitPadding(pad, w, h) {
  const p = { top: Math.max(0, +pad.top || 0), right: Math.max(0, +pad.right || 0), bottom: Math.max(0, +pad.bottom || 0), left: Math.max(0, +pad.left || 0) };
  if (w > 0 && p.left + p.right >= w * 0.8) { p.left = Math.floor(w * 0.1); p.right = Math.floor(w * 0.1); }
  if (h > 0 && p.top + p.bottom >= h * 0.7) { p.bottom = Math.max(0, Math.floor(h * 0.55) - p.top); }
  return p;
}
function fitMiniMapToTrip() {
  try {
    if (!miniMap || !window.google) return;
    /* r91: sync the API's internal size before fitting — the fit used to
       run in the same task as the trip-mode resize, before the API's
       ResizeObserver caught up with the div's new size. */
    try { if (window.google && google.maps && google.maps.event) google.maps.event.trigger(miniMap, 'resize'); } catch (e) {}
    const stops = getOrderedStops().filter(s => s && s.lat != null && s.lng != null);
    const pts = [];
    if (state.currentPos && state.currentPos.lat != null) pts.push({ lat: +state.currentPos.lat, lng: +state.currentPos.lng });
    /* r91: fit the SPREAD display coords — the pins sit at spreadStopCoords
       positions, and a spread pin can sit outside a fit of the raw stops. */
    const placed = spreadStopCoords(stops);
    placed.forEach(p => { if (p.lat != null && p.lng != null) pts.push({ lat: +p.lat, lng: +p.lng }); });
    /* r82 (m5): a single-stop trip with no GPS fix never fit — the map
       stayed on the Nellore-centre fallback and the one stop could be
       off-screen. Centre on the single point instead. */
    if (pts.length === 1) { miniMap.setCenter(pts[0]); miniMap.setZoom(15); try { miniMap.panBy(0, Math.round((miniMapSheetCoverPx() - 32) / 2)); } catch (e) {} return; } /* r92: single stop would sit at the div centre, under the sheet — panBy(+y) moves the map content UP (the centre moves south); (cover-32)/2 is the visible-strip centre's offset from the div centre ((top 48 - bottom cover+16)/2), the same centre the multi-point fit lands on */
    if (pts.length < 1) return;
    const b = new google.maps.LatLngBounds();
    pts.forEach(p => b.extend(p));
    const _div = (miniMap.getDiv ? miniMap.getDiv() : null);
    const _pad = clampFitPadding(miniMapFitPadding(), _div ? _div.clientWidth : 0, _div ? _div.clientHeight : 0);
    try { miniMap.fitBounds(b, _pad); } /* r92: sheet-aware fit, r95: clamped */
    catch (e) { try { miniMap.fitBounds(b, 48); } catch (e2) {} } /* r91 fallback */
    /* r95 (pins): verify the fit actually put every pin in frame — the r94
       HOLD 3 watch showed only pin 2 in frame at ~500px with no error
       anywhere. If a pin is outside the fitted bounds, re-fit once after
       layout settles and record the outcome for the watch. */
    try {
      const _pts = pts.slice();
      setTimeout(function () {
        try {
          if (!miniMap || !miniMap.getBounds) return;
          const _gb = miniMap.getBounds();
          if (!_gb) return;
          const _outside = _pts.filter(function (p) { try { return !_gb.contains(new google.maps.LatLng(p.lat, p.lng)); } catch (e) { return false; } });
          state._miniMapFitLog = state._miniMapFitLog || [];
          state._miniMapFitLog.push({ t: Date.now(), outside: _outside.length, total: _pts.length });
          if (state._miniMapFitLog.length > 10) state._miniMapFitLog.splice(0, state._miniMapFitLog.length - 10);
          if (_outside.length) {
            try { if (window.google && google.maps && google.maps.event) google.maps.event.trigger(miniMap, 'resize'); } catch (e) {}
            try { miniMap.fitBounds(b, _pad); } catch (e) {}
          }
        } catch (e) {}
      }, 400);
    } catch (e) {}
  } catch (e) {}
}

/* r77: trip-mode sheet — stop tracker + current-stop card. Displayed steps
   are derived from the ordered stops + each order's status; the backend
   calls stay per-order (stepAction / STEPS). No on-screen OTP hint: no API
   returns pickup/delivery codes to the rider, so the rider asks verbally
   and types the code into the same 4 boxes (previous behaviour kept). */
function tripDisplayStops() {
  const stops = getOrderedStops();
  if (stops && stops.length) return stops;
  // No coordinates anywhere: derive label-only stops from the active orders.
  // r80: one drop per customer (not one per order) — two orders to the same
  // home are one stop, same as the coordinate path's merge.
  const out = [];
  const seen = new Map();
  const pushMerged = (key, stop) => {
    const dup = seen.get(key);
    if (dup) {
      if (!dup.orders.some(x => String(x.id) === String(stop.order.id))) dup.orders.push(stop.order);
      if (dup.orderIds.indexOf(String(stop.orderId)) < 0) dup.orderIds.push(String(stop.orderId));
      return;
    }
    stop.orders = [stop.order];
    stop.orderIds = [String(stop.orderId)];
    seen.set(key, stop);
    out.push(stop);
  };
  (state.active || []).forEach(o => {
    if (!o || !o.id) return;
    const st = String(o.status || '').toLowerCase();
    const picked = ['picked_up', 'on_way', 'delivered'].includes(st);
    if (!picked) pushMerged('p:' + (o.restaurant_name || o.id), { orderId: o.id, type: 'pickup', lat: null, lng: null, order: o });
  });
  (state.active || []).forEach(o => {
    if (!o || !o.id) return;
    if (String(o.status || '').toLowerCase() !== 'delivered') pushMerged('d:' + (o.customer_name || o.id), { orderId: o.id, type: 'drop', lat: null, lng: null, order: o });
  });
  return out;
}
function otpBoxesHtml(kind, orderId) {
  return `<div class="otp-wrap" id="otp-wrap-${kind}-${esc(orderId)}">
    <div class="otp-boxes" data-kind="${kind}" data-oid="${esc(orderId)}">
      ${[0, 1, 2, 3].map(i => `<input class="otp-box" inputmode="numeric" pattern="[0-9]*" maxlength="1" autocomplete="off" data-idx="${i}" aria-label="Digit ${i + 1}">`).join('')}
    </div>
    <div class="otp-err" id="otp-err-${kind}-${esc(orderId)}" style="display:none">That code isn't right. Check and try again.</div>
  </div>`;
}
function wireOtpBoxes(wrapEl, onComplete) {
  if (!wrapEl) return;
  const boxes = Array.from(wrapEl.querySelectorAll('.otp-box'));
  const syncBoxCls = () => { /* r98: preview filled/next states */
    boxes.forEach((x, j) => {
      x.classList.toggle('filled', !!x.value);
      const firstEmpty = boxes.findIndex(y => !y.value);
      x.classList.toggle('next', j === firstEmpty);
    });
  };
  boxes.forEach((b, i) => {
    b.addEventListener('input', () => {
      b.value = b.value.replace(/\D/g, '').slice(0, 1);
      if (b.value && i < 3) boxes[i + 1].focus();
      syncBoxCls();
      if (boxes.every(x => x.value)) onComplete(boxes.map(x => x.value).join(''));
    });
    b.addEventListener('keydown', e => {
      if (e.key === 'Backspace' && !b.value && i > 0) { boxes[i - 1].focus(); boxes[i - 1].value = ''; e.preventDefault(); syncBoxCls(); }
    });
  });
  syncBoxCls();
  setTimeout(() => { try { boxes[0].focus(); } catch (e) {} }, 350);
}
function otpValue(kind, orderId) {
  const wrap = document.getElementById('otp-wrap-' + kind + '-' + orderId);
  if (!wrap) return '';
  return Array.from(wrap.querySelectorAll('.otp-box')).map(x => x.value).join('');
}
function otpError(kind, orderId) {
  const wrap = document.getElementById('otp-wrap-' + kind + '-' + orderId);
  if (!wrap) return;
  wrap.classList.add('otp-bad');
  const err = document.getElementById('otp-err-' + kind + '-' + orderId);
  if (err) err.style.display = '';
  vib(120);
  setTimeout(() => { try { wrap.classList.remove('otp-bad'); } catch (e) {} }, 450);
}
/* r93: Navigate is IN-APP only (user direction, Uber Nav model). The rider
   never leaves the app: tapping Navigate goes to #/maps, draws the route to
   the current stop on the app's own live Google map, and shows the
   destination + ETA + turn guidance there. The r90 Google-Maps-tab fix is
   replaced — leaving the app broke the trip flow ("If we open google maps
   then we cant add our next order stop"): the rider could not see or add
   the next stop. No Google Maps / Waze setting is built (his call later);
   in-app only. A blocked or failed navigation toasts, never silent. */
function tripGoNavigate() {
  navigateInApp();
}
/* r93: origin for destination-only navigation — the rider's position, best
   available, without ever blocking on GPS: (1) the last known fix,
   (2) the last completed stop (the rider was last confirmed there),
   (3) null, and the caller falls back to the destination itself (a ~0 m
   route reads "Arriving now" via the r81 rule). Pure except for the
   state.currentPos / getOrderedStops reads: harness-tested. */
/* r101: the route origin — the rider's live GPS fix first, then the last
   known GPS position (state.currentPos, but ONLY when
   state._currentPosSource is 'gps' — a manual location is NEVER an
   origin), then the rider's last reported BACKEND position, but ONLY
   while fresh (<= 15 min since this app last read it; older is discarded,
   never silently routed from), then the last completed stop (the rider
   was last confirmed there). Never the city/manual location. Callers
   toast when the origin is not a fresh GPS fix, so it is never silent. */
function routeOriginPos() {
  /* r102: a pin the rider set himself IS the route origin — every route
     (offer, accept, each nav leg) starts from it, full stop. This
     supersedes the r101 rule ('manual NEVER an origin'): once the pin is
     written to the backend it IS the rider's stored position, and while
     the share is pending the pin is still his stated position. The
     15-minute age bound still stands (freshManualLoc); a geocoded city
     centre is never a position. */
  const pin = freshManualLoc();
  if (pin) return pin;
  const g = state._gpsFix;
  if (g && g.lat != null && g.lng != null) return { lat: +g.lat, lng: +g.lng };
  /* r101: currentPos counts ONLY when it came from live GPS (a pin is
     covered by the pin tier above, and a backend-seeded value by the
     backend tier below with its freshness bound), not here. */
  const cp = state.currentPos;
  if (cp && cp.lat != null && cp.lng != null && state._currentPosSource === 'gps') return { lat: +cp.lat, lng: +cp.lng };
  /* r101: the backend position only while FRESH (<= 15 min since this app
     last read it) — older, it is discarded, never silently routed from.
     A pin the rider set is stamped fresh here by its successful PUT. */
  const bp = freshBackendPos();
  if (bp) return { lat: +bp.lat, lng: +bp.lng };
  /* r101: last completed stop — the rider was last confirmed there. */
  try {
    const stops = getOrderedStops();
    for (let i = (stops || []).length - 1; i >= 0; i--) {
      const s = stops[i];
      if (s && s.lat != null && s.lng != null && isStopDone(s)) return { lat: +s.lat, lng: +s.lng };
    }
  } catch (e) {}
  return null;
}
/* r97: the drawn route's points — the rider FIRST, then the stops in visit
   order. Pure. Returns null without a rider position: the route never
   starts at the first stop while the rider sits elsewhere. */
function routePointsForTrip(origin, stops) {
  if (!origin || origin.lat == null || origin.lng == null) return null;
  const list = (stops || []).filter(s => s && s.lat != null && s.lng != null);
  if (!list.length) return null;
  return [{ lat: +origin.lat, lng: +origin.lng }].concat(list.map(s => ({ lat: +s.lat, lng: +s.lng })));
}
/* r101: the nav origin — live GPS fix first, then the last known GPS
   position (currentPos, ONLY when GPS-sourced), then the rider's last
   reported BACKEND position, but ONLY while fresh (<= 15 min since this
   app last read it), then the last completed stop (the rider was last
   confirmed there), else null. r102: a rider-set pin is the origin FIRST
   (freshManualLoc above) — the GPS tiers never override a pin he set.
   The r98 first-pending-stop tier is REMOVED: routing from the stop ahead
   is routing from the destination itself, which the r97 rule already
   forbids — with nothing known, navigation refuses honestly with a toast
   instead. */
function navOriginFor() {
  /* r102: the pin tier first — same rule as routeOriginPos (a pin the rider
     set is the route origin, full stop). */
  const pin = freshManualLoc();
  if (pin) return pin;
  const g = state._gpsFix;
  if (g && g.lat != null && g.lng != null) return { lat: +g.lat, lng: +g.lng };
  try {
    const cp = state.currentPos;
    if (cp && cp.lat != null && cp.lng != null && state._currentPosSource === 'gps') return { lat: +cp.lat, lng: +cp.lng };
  } catch (e) {}
  try {
    const bp = freshBackendPos();
    if (bp && bp.lat != null && bp.lng != null) return { lat: +bp.lat, lng: +bp.lng };
  } catch (e) {}
  try {
    const stops = getOrderedStops();
    for (let i = (stops || []).length - 1; i >= 0; i--) {
      const s = stops[i];
      if (s && s.lat != null && s.lng != null && isStopDone(s)) return { lat: +s.lat, lng: +s.lng };
    }
  } catch (e) {}
  return null;
}
/* r97: record a GPS-derived position (never a manual one) and redraw the
   routes when it first arrives or the rider moved >100 m — the drawn route
   must start at the rider, so a late first fix (or a moved rider) re-roots
   it. Cheap + idempotent: skips while navigating (the nav route owns the
   map) and when nothing moved. Also recomputes the pending offer's road
   distance, which needs the rider's position. */
function noteGpsFix(p) {
  if (!p || p.lat == null || p.lng == null) return;
  const prev = state._gpsFix;
  state._gpsFix = { lat: +p.lat, lng: +p.lng };
  try { state._lastGpsFixAt = Date.now(); } catch (e) {} /* r106: a live GPS fix stamps its own time (see noteBackendPosition) */
  state._currentPosSource = 'gps'; /* r101: a GPS fix was just recorded — currentPos (set by the caller from the same fix) is GPS-sourced */
  try { redrawRoutesOnFix(prev); } catch (e) {}
}
function redrawRoutesOnFix(prev) {
  try {
    if (navActive || window._navActive || state._navRequested) return;
    if (!(state.active && state.active.length)) return;
    const cur = state._gpsFix;
    if (!cur) return;
    if (prev && prev.lat != null) {
      let d = Infinity;
      try { d = haversineM(prev.lat, prev.lng, cur.lat, cur.lng); } catch (e) {}
      if (d < 100) return; /* not the first fix and barely moved — nothing to redraw */
    }
    /* the throttle keys on the points sig, so a moved origin refetches +
       redraws on its own; force it so a same-sig stale draw cannot linger */
    try { if (typeof miniMap !== 'undefined' && miniMap) drawTripLegRoutes(miniMap, true); } catch (e) {}
    try { if (typeof map !== 'undefined' && map) drawTripLegRoutes(map, true); } catch (e) {}
    try { if (typeof renderMiniMapStops === 'function') renderMiniMapStops(); } catch (e) {}
    try { if (typeof fitMiniMapToTrip === 'function') fitMiniMapToTrip(); } catch (e) {}
    try { recomputePendingOfferKm(); } catch (e) {}
  } catch (e) {}
}
/* r100: the rider's last reported position, from the backend — GET
   /api/rider/profile returns the rider row including lat/lng, written by
   every PUT /api/rider/location (verified live 2026-11-29: rider 241
   lat 14.4578152, lng 79.9944461). This is the rider's OWN reported
   position, never a city or manual guess. The backend stores no default
   lat/lng (riders.lat is NULL until the first PUT), so a stored position
   is always a real report — and the exact Nellore-centre sentinel is
   still rejected below, so a city default can never sneak in. */
/* r101: the backend position has a MAXIMUM AGE — 15 minutes. The backend
   profile exposes no position timestamp, so the age is measured from when
   THIS app last fetched/read the position (state._backendPos.at, stamped
   by noteBackendPosition). Older than the bound, the cached position is
   discarded and re-fetched; if the re-fetch returns the same stored
   coords, the backend has no newer report, so the position keeps its
   ORIGINAL age and is unusable as a route origin — never silently routed
   from, and its age is shown on screen wherever the fallback is used. */
const BACKEND_POS_MAX_AGE_MS = 15 * 60 * 1000;
function backendPosAgeMs(p) {
  try {
    if (!p || p.at == null) return null;
    const age = Date.now() - (+p.at || 0);
    return (isFinite(age) && age >= 0) ? age : null;
  } catch (e) { return null; }
}
function backendPosAgeText(p) {
  const age = backendPosAgeMs(p);
  if (age == null) return null;
  if (age < 60000) return 'just now';
  const mins = Math.floor(age / 60000);
  if (mins < 60) return mins + (mins === 1 ? ' min ago' : ' mins ago');
  const hrs = Math.floor(mins / 60), rem = mins % 60;
  if (hrs < 24) return hrs + (hrs === 1 ? ' hour' : ' hours') + (rem ? ' ' + rem + (rem === 1 ? ' min' : ' mins') : '') + ' ago';
  const days = Math.floor(hrs / 24);
  return days + (days === 1 ? ' day ago' : ' days ago');
}
function isBackendPosFresh(p) {
  /* Fresh means: a real position AND a known age within the bound. No
     timestamp means the age is unknown — never treated as fresh. */
  if (!p || p.lat == null || p.lng == null) return false;
  const age = backendPosAgeMs(p);
  if (age == null) return false;
  return age <= BACKEND_POS_MAX_AGE_MS;
}
function freshBackendPos() {
  const bp = state._backendPos;
  return isBackendPosFresh(bp) ? bp : null;
}
/* r101: is this origin the (fresh) backend position? No live GPS fix, and
   the origin matches the fresh backend position. Used to show the fallback
   age honestly in toasts/captions. */
function isBackendOrigin(pos) {
  try {
    if (!pos || pos.lat == null || pos.lng == null) return false;
    if (state._gpsFix) return false;
    const bp = freshBackendPos();
    if (!bp) return false;
    return +pos.lat === +bp.lat && +pos.lng === +bp.lng;
  } catch (e) { return false; }
}
function backendPosFromProfile(x) {
  try {
    const r = (x && x.rider) ? x.rider : x;
    if (!r) return null;
    /* r100: reject null/undefined/empty BEFORE Number() — Number(null)
       is 0, so a null lat would invent a position at lat 0. */
    if (r.lat == null || r.lng == null || r.lat === '' || r.lng === '') return null;
    const lat = Number(r.lat), lng = Number(r.lng);
    if (!isFinite(lat) || !isFinite(lng)) return null;
    if (lat === 0 && lng === 0) return null;
    if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
    if (lat === NELLORE_CENTER.lat && lng === NELLORE_CENTER.lng) return null;
    return { lat: lat, lng: lng };
  } catch (e) { return null; }
}
let _backendPosPromise = null;
async function fetchBackendPosition(timeoutMs, force) {
  /* r101: one read, cached while FRESH (see BACKEND_POS_MAX_AGE_MS — the
     cache no longer lives forever); concurrent callers share one
     in-flight fetch. A STALE cache is discarded and re-read: if the
     re-read returns the same stored coords, the backend has no newer
     report, so the position keeps its original timestamp and the call
     returns null (unusable as a route origin). The read itself is
     time-bounded (default 5 s): a hung backend returns null instead of
     stalling the accept zoom or a navigation start, and the shared
     promise is cleared so a later call retries instead of awaiting the
     dead fetch. Never throws. */
  try {
    const cached = state._backendPos;
    if (!force && cached && cached.lat != null && isBackendPosFresh(cached)) return cached; /* r102: force = the nav ticker's re-read — the fresh cache would hide a moved rider */
    if (_backendPosPromise) return _backendPosPromise;
    /* r101: the stale record being replaced — kept so the re-read can be
       compared against it (same coords = no newer report). */
    const stale = (cached && cached.lat != null) ? cached : null;
    _backendPosPromise = (async () => {
      try {
        const ms = (timeoutMs == null ? 5000 : timeoutMs);
        const d = await Promise.race([api('/api/rider/profile'), new Promise(r => setTimeout(() => r(null), ms))]);
        if (!d) return null;
        const p = backendPosFromProfile(d && d.rider ? d.rider : d);
        if (!p) return null;
        if (stale && p.lat === stale.lat && p.lng === stale.lng) {
          /* Same stored report the backend already held: no newer report
             exists, so the position is still as old as the discarded
             cache. Keep the ORIGINAL timestamp (never re-stamp a re-read
             as fresh) and report it unusable as a route origin. */
          state._backendPosStale = true;
          return null;
        }
        state._backendPosStale = false;
        return noteBackendPosition(p);
      } catch (e) { return null; }
    })();
    try { return await _backendPosPromise; }
    finally { _backendPosPromise = null; }
  } catch (e) { return null; }
}
function noteBackendPosition(p) {
  /* Record the backend's last reported position. It becomes the fallback
     origin everywhere (routeOriginPos, navOriginFor) and seeds currentPos
     — so the rider marker, the Home mini-map and the recenter button all
     sit on the rider — whenever no live GPS fix is in play. A live GPS fix
     (one in the last 8 s) still wins; a rider-set pin does NOT block it
     (r106): the pin is the rider's STATED position and stays the route
     origin while fresh, but the backend report is his LATEST reported
     position — a re-pin, or the rider moving, must reach the marker. The
     old pin guard + the tick's same-coords null deadlocked the marker at
     the pin for a whole leg (r105 live trip). When a trip is already live,
     the drawn routes re-root on the rider at once. Returns the stored
     position, or null. */
  const pos = backendPosFromProfile(p);
  if (!pos) return null;
  state._backendPos = { lat: pos.lat, lng: pos.lng, at: Date.now() };
  state._backendPosStale = false; /* r101: a fresh read clears the stale mark */
  /* r106: apply even with a pin set — only live GPS (last 8 s) holds it
     off (see the header). The GPS watch stamps _lastGpsFixAt on every
     fix (noteGpsFix), so this gate tracks live GPS, not a stale fix. */
  if (Date.now() - (state._lastGpsFixAt || 0) >= 8000) {
    state.currentPos = { lat: pos.lat, lng: pos.lng };
    state._currentPosSource = 'backend'; /* r101: seeded from the backend, not GPS — never a route origin by itself (the backend tier covers it, with its freshness bound) */
    try { if (typeof paintMiniRider === 'function') paintMiniRider(state.currentPos); } catch (e) {}
    try { if (typeof riderMarker !== 'undefined' && riderMarker) { riderMarker.setPosition(state.currentPos); riderMarker.setVisible(true); } } catch (e) {}
  }
  try { redrawRoutesOnBackendPos(); } catch (e) {}
  return state._backendPos;
}
function redrawRoutesOnBackendPos() {
  /* A backend position just landed (boot seed or accept-time fetch) while
     a trip is live — re-root the drawn routes on the rider, like a late
     first GPS fix does (redrawRoutesOnFix). Skips while navigating (the
     nav route owns the map). */
  try {
    if (navActive || window._navActive || state._navRequested) return;
    if (!(state.active && state.active.length)) return;
    const cur = freshBackendPos(); /* r101: never re-root on a stale backend position */
    if (!cur || cur.lat == null) return;
    if (typeof miniMap !== 'undefined' && miniMap) { try { drawTripLegRoutes(miniMap, true); } catch (e) {} }
    if (typeof map !== 'undefined' && map) { try { drawTripLegRoutes(map, true); } catch (e) {} }
    try { if (typeof renderMiniMapStops === 'function') renderMiniMapStops(); } catch (e) {}
    try { if (typeof fitMiniMapToTrip === 'function') fitMiniMapToTrip(); } catch (e) {}
    try { if (typeof recomputePendingOfferKm === 'function') recomputePendingOfferKm(); } catch (e) {}
  } catch (e) {}
}

/* r97: the pending offer's road distance needs the rider's position — when
   a first/moved GPS fix lands, recompute it (the offer may have painted
   with no origin yet). */
function recomputePendingOfferKm() {
  try {
    const po = state._pendingOffer;
    if (!po || !po.id) return;
    const d = (state.available || []).find(x => String(x.id) === String(po.id));
    if (!d) return;
    const group = groupOfferRows(d);
    computeOfferRoadKm(group, d.id);
  } catch (e) {}
}
/* r93: in-app Navigate entry point (all four surfaces). stopOverride is a
   specific stop {order, type} (active-list buttons); without it the CURRENT
   stop (getNextStop) is the destination. Sets _navRequested so renderMaps
   resumes navigation on entry, then goes to #/maps (or starts at once when
   already there). A blocked or failed navigation toasts, never silent.
   Returns true when navigation was requested. */
/* r97: ONE place owns the Maps-tab nav buttons — #maps-nav (Start
   navigation) shows only when NOT navigating, #maps-stopnav (Stop) only
   when navigating. The old code toggled them only inside #maps-nav's own
   onclick, so the resume path (renderMaps / auto-advance / Start pickup)
   left "Start navigation" visible while navigation was already running. */
function syncNavButtons() {
  try {
    const on = !!(navActive || window._navActive);
    const nv = document.getElementById('maps-nav');
    const sn = document.getElementById('maps-stopnav');
    if (nv) nv.style.display = on ? 'none' : '';
    if (sn) sn.style.display = on ? '' : 'none';
  } catch (e) {}
}
function navigateInApp(stopOverride) {
  let stop = null;
  if (stopOverride && stopOverride.order) {
    const c = deliveryCoords(stopOverride.order, stopOverride.type);
    if (!c) { toast('No map location for this stop', 'err'); return false; }
    stop = { order: stopOverride.order, type: stopOverride.type, lat: c.lat, lng: c.lng, orderId: stopOverride.order.id, orderIds: [String(stopOverride.order.id)] };
  } else {
    try { stop = getNextStop(); } catch (e) { stop = null; }
    if (!stop) { toast('No stops to navigate to', 'err'); return false; }
    if (stop.lat == null || stop.lng == null) { toast('No map location for this stop', 'err'); return false; }
  }
  try { resetNavUI(); } catch (e) {} /* r100: new leg — the old turn bar/route/ETA clear before the new leg starts */
  state._navDestOverride = stop; /* startNavigation consumes it once */
  state._navRequested = true; /* renderMaps resumes navigation on entry */
  if ((location.hash || '') === '#/maps') {
    startNavigation();
  } else {
    location.hash = '#/maps';
    /* renderMaps resumes via _navRequested at ~1200 ms; this fallback only
       fires if that resume never ran, so a blocked/failed navigation is
       never silent — it still starts, or startNavigation toasts why not.
       r97: the old condition (!navActive && !window._navActive) never
       fired — startNavigation sets window._navActive=true at entry even
       when the fetch later fails, so a failed first start blocked every
       retry. The _navStarting guard inside startNavigation is what
       prevents stacking. */
    setTimeout(() => { try { if (!navActive && state._navRequested) startNavigation(); } catch (e) {} }, 1800); /* r98: a Stop cancels this retry */
  }
  return true;
}
function tripConfirmPickup(o, btn) {
  const id = o.id;
  if (!state.pickupPhotos[id]) { toast('Please take a pickup photo first — it is required.', 'err'); return; }
  const otp = otpValue('pickup', id);
  if (otp.length !== 4) { toast('Enter the 4-digit pickup code from the kitchen.', 'err'); return; }
  stepAction(id, 'picked-up', { photo: state.pickupPhotos[id], pickup_otp: otp }, btn, 'Confirming pickup…');
}
function tripConfirmDelivery(o, btn) {
  const id = o.id;
  const otp = otpValue('delivery', id);
  if (otp.length !== 4) { toast('Enter the 4-digit delivery code from the customer.', 'err'); return; }
  const isCod = String(o.payment_method || '').toLowerCase() === 'cod' && String(o.payment_status || '') === 'pending';
  const body = { otp: otp };
  if (state.deliveryPhotos[id]) body.delivery_photo = state.deliveryPhotos[id];
  if (isCod) {
    const chk = document.getElementById('cash-trip-' + id);
    if (!chk || !chk.checked) { toast('Please confirm you collected ' + fmtRs(o.total_paise) + ' in cash.', 'err'); return; }
    body.cash_confirmed = true;
    body.cash_amount_paise = Number(o.total_paise || 0);
  }
  stepAction(id, 'complete', body, btn, 'Completing…');
}
/* r98: repaint just the ETA line when the ETA minute ticks over — never
   rebuilds the sheet, so OTP digits being typed survive. Same pattern as
   paintTripKmLine. */
function paintEtaLine() {
  try {
    const sec = document.getElementById('sec-trip');
    if (!sec) return;
    const eta = nextStopEtaInfo();
    const txt = eta ? (eta.min <= 0 ? 'Arriving now' : eta.label + ' ' + fmtEtaMin(eta.min)) : '';
    const el = sec.querySelector('.stop-eta:not([data-tripkm])');
    if (!txt) { if (el) el.remove(); return; }
    if (el) { if (el.textContent !== txt) el.textContent = txt; return; }
    const nel = document.createElement('div');
    nel.className = 'stop-eta'; nel.textContent = txt;
    const anchor = sec.querySelector('.stop-row');
    if (anchor && anchor.parentNode) anchor.parentNode.insertBefore(nel, anchor.nextSibling);
    else sec.appendChild(nel);
  } catch (e) {}
}
/* r97: repaint just the trip-distance line when the road distance lands
   (the legs arrive async, after the sheet painted). Never rebuilds the
   sheet — OTP digits being typed survive. */
function paintTripKmLine() {
  try {
    const sec = document.getElementById('sec-trip');
    if (!sec) return;
    const km = tripDistanceKm();
    let el = sec.querySelector('[data-tripkm]');
    if (km == null) { if (el) el.remove(); return; }
    const txt = km.toFixed(1) + ' km total';
    if (el) { el.textContent = txt; return; }
    el = document.createElement('div');
    el.className = 'stop-eta'; el.setAttribute('data-tripkm', '1'); el.textContent = txt;
    const anchor = sec.querySelector('.stop-row') || sec.querySelector('.stop-eta');
    if (anchor && anchor.parentNode) anchor.parentNode.insertBefore(el, anchor.nextSibling);
    else sec.appendChild(el);
  } catch (e) {}
}
/* r97: the name a stop shows on the map and in cards — pickup = restaurant
   name, drop = address label (e.g. "Home") else customer name. Pure. */
function stopDisplayName(stop) {
  if (!stop) return 'Stop';
  const o = stop.order || stop;
  if (stop.type === 'pickup') return o.restaurant_name || o.restaurant || 'Pickup';
  return o.addr_label || o.customer_name || 'Customer';
}
/* r98: a short readable address from a raw string — drops the label,
   "India", the state, the PIN and duplicate city names, max 3 parts.
   The long raw geocoded string ("Home, Lakshmi Sai Nagar, Stonehouse Pet,
   Nellore, Andhra Pradesh 524002, India, Nellore") becomes
   "Lakshmi Sai Nagar, Stonehouse Pet, Nellore". Pure. */
function shortRawAddress(raw, label) {
  if (!raw) return '';
  const lb = (label || '').trim().toLowerCase();
  const parts = String(raw).split(',').map(s => s.trim()).filter(Boolean);
  const kept = []; const seen = new Set();
  for (const p of parts) {
    const k = p.toLowerCase();
    if (lb && k === lb) continue;
    if (k === 'india') continue;
    if (/andhra pradesh/i.test(p)) continue;
    if (/^\d{6}$/.test(p)) continue;
    if (seen.has(k)) continue;
    seen.add(k); kept.push(p);
    if (kept.length >= 3) break;
  }
  return kept.join(', ');
}
/* r97: a short readable address — street/area, never the long raw geocoded
   string. Prefers line1 + city; else parses the raw string. Pure. */
function shortAddress(o) {
  if (!o) return '';
  const raw = o.line1 ? [o.line1, o.city].filter(Boolean).join(', ') : (o.customer_address || o.drop_address || o.address || '');
  if (!raw) return '';
  return shortRawAddress(raw, o.addr_label || '');
}
function paintTripSheet() {
  const sec = document.getElementById('sec-trip');
  if (!sec) return;
  const stops = tripDisplayStops();
  const next = getNextStop();
  const combined = currentTripPayTotal();
  if (!next || !next.order) {
    if (!stops.length) { /* no trip ever ran: never claim stops are done */
      sec.innerHTML = ''; state._tripSheetSig = '';
      if (sec.style.display !== 'none') showSec(state.online ? 'idle' : 'offline');
      return;
    }
    sec.innerHTML = `<div class="trip-alldone"><div class="trip-alldone-t">All stops done</div><div class="muted small">Finishing up your trip…</div></div>`;
    state._tripSheetSig = 'done';
    return;
  }
  const o = next.order;
  const step = stepIndex(o);
  const curIdx = Math.max(0, stops.findIndex(s => String(s.orderId) === String(o.id) && s.type === next.type));
  const tracker = stops.map((st, i) => {
    const done = isStopDone(st);
    const cur = i === curIdx;
    const isDrop = st.type === 'drop';
    const label = isDrop ? (st.order.addr_label || st.order.customer_name || 'Customer') : (st.order.restaurant_name || 'Pickup');
    const short = String(label); /* r98: no first-word truncation — .st-lbl already ellipsises */
    return `<div class="st-node ${done ? 'done' : ''} ${cur ? 'cur' : ''} ${isDrop ? 'drop' : ''}">` +
      `<div class="st-circ">${done ? '✓' : (isDrop ? '⌂' : String(i + 1))}</div><div class="st-lbl">${esc(short)}</div></div>` +
      (i < stops.length - 1 ? `<div class="st-bar ${done ? 'done' : ''}"></div>` : '');
  }).join('');
  const pickups = stops.filter(s => s.type === 'pickup');
  const drops = stops.filter(s => s.type === 'drop');
  let eyebrowTxt, title, sub;
  if (next.type === 'pickup') {
    const n = Math.max(1, pickups.findIndex(s => String(s.orderId) === String(o.id)) + 1);
    eyebrowTxt = 'PICKUP ' + n + ' OF ' + Math.max(1, pickups.length) + (String(o.is_primary) === 'false' || o.is_primary === false ? ' · ON THE WAY' : '');
    title = o.restaurant_name || 'Restaurant';
    sub = o.rest_address || o.restaurant_address || '';
  } else {
    const n = Math.max(1, drops.findIndex(s => String(s.orderId) === String(o.id)) + 1);
    eyebrowTxt = (n === drops.length && drops.length > 0 ? 'FINAL STOP · DROP' : 'DROP ' + n + ' OF ' + Math.max(1, drops.length));
    title = o.addr_label || o.customer_name || 'Customer';
    sub = shortAddress(o) || shortRawAddress(o.address || ''); /* r98: short readable address — the raw fallback is short too */
  }
  const cphone = o.customer_phone || '';
  const rphone = o.restaurant_phone || '';
  let action = '';
  if (next.type === 'pickup' && step === 0) {
    /* r82 (c): explicit Navigate at the held stage — r81 showed only
       Start pickup / I've arrived here (the Start button does navigate,
       but nothing is labelled Navigate). trip-nav-2 is already wired to
       tripGoNavigate. */
    action = `<button class="btn ghost" id="trip-nav-2" style="margin-bottom:8px">Navigate</button>
      <button class="btn dark trip-primary" id="trip-nav">Start pickup &rarr;</button>
      <div style="height:8px"></div>
      <button class="btn ghost" id="trip-arrived">I've arrived</button>`;
  } else if (next.type === 'pickup') {
    const photo = state.pickupPhotos[o.id];
    action = `
      <button class="btn ghost" id="trip-nav-2" style="margin-bottom:8px">Navigate</button>
      <div class="pv-arrived"><b>You've arrived</b> &mdash; the order is packed &amp; waiting.</div>
      <div class="otp-lbl">Ask the kitchen for the pickup code</div>
      ${otpBoxesHtml('pickup', o.id)}
      <div id="keypad-pickup-${esc(o.id)}"></div>
      <label class="photopick-label" for="trip-photo-${esc(o.id)}">${I.camera} ${photo ? 'Retake pickup photo (required)' : 'Take pickup photo (required)'}</label>
      <input type="file" class="photopick" id="trip-photo-${esc(o.id)}" accept="image/*" capture="camera">
      ${photo ? `<img class="photo-preview" src="${photo}" alt="Pickup photo preview">` : ''}
      <button class="btn trip-confirm" id="trip-confirm-pickup">Confirm pickup</button>`;
  } else if (next.type === 'drop' && step === 2) {
    /* r82 (c): explicit Navigate at the drop stage, same as step 0. */
    action = `<button class="btn ghost" id="trip-nav-2" style="margin-bottom:8px">Navigate</button>
      <button class="btn dark trip-primary" id="trip-nav">Start delivery &rarr;</button>
      <div style="height:8px"></div>
      <button class="btn ghost" id="trip-arrived">I've arrived</button>`;
  } else {
    const isCod = String(o.payment_method || '').toLowerCase() === 'cod' && String(o.payment_status || '') === 'pending';
    action = `
      <button class="btn ghost" id="trip-nav-2" style="margin-bottom:8px">Navigate</button>
      <div class="pv-arrived"><b>You're at the door</b> &mdash; hand it over hot.</div>
      <div class="otp-lbl">Ask <b>${esc(o.customer_name || 'the customer')}</b> for the delivery code</div>
      ${otpBoxesHtml('delivery', o.id)}
      <div id="keypad-delivery-${esc(o.id)}"></div>
      ${isCod ? `<div class="cash-card"><label class="cashcheck"><input type="checkbox" id="cash-trip-${esc(o.id)}"><span>I collected <b>${fmtRs(o.total_paise)}</b> cash from the customer</span></label></div>` : ''}
      <button class="btn trip-confirm" id="trip-confirm-delivery">Complete delivery · ${fmtRs(combined)}</button>`;
  }
  /* r91: GPS-free ETA line — the backend eta_at is the estimated drop time. */
  const eta = nextStopEtaInfo();
  const etaLine = eta ? `<div class="stop-eta">${eta.min <= 0 ? 'Arriving now' : eta.label + ' ' + fmtEtaMin(eta.min)}</div>` : '';
  /* r97: this trip's road distance — the rider's total travel (current
     location -> pickups -> delivery), the drawn route's own length. Backend
     first, else the legs fallback (tripDistanceKm); hidden only when neither
     exists — never invent one. */
  const tripKm = tripDistanceKm();
  const tripKmLine = tripKm != null ? `<div class="stop-eta" data-tripkm="1">${tripKm.toFixed(1)} km total</div>` : '';
  sec.innerHTML = `
    <div class="stoptrack">${tracker}</div>
    <div class="stopcard">
      <div class="stop-eyebrow">${esc(eyebrowTxt)}</div>
      <div class="stop-row">
        <div class="grow"><div class="stop-title">${esc(title)}</div><div class="stop-sub">${esc(sub)}</div></div>
        ${combined ? `<span class="earn-chip">+ ${fmtRs(combined)}</span>` : ''}
      </div>
      ${orderDetailsHtml(o, next.type)}
      ${etaLine}
      ${tripKmLine}
      <div class="callrow">
        ${cphone ? `<a class="callbtn" href="tel:${esc(String(cphone).replace(/\D/g, ''))}">${I.phone} Call customer</a>` : ''}
        ${rphone ? `<a class="callbtn" href="tel:${esc(String(rphone).replace(/\D/g, ''))}">${I.phone} Call restaurant</a>` : ''}
      </div>
      ${next.type === 'drop' && step === 3 ? `<div class="quickrow" data-oid="${esc(o.id)}">
        <button class="qreply" data-msg="I'm outside">I'm outside</button>
        <button class="qreply" data-msg="On my way">On my way</button>
        <button class="qreply" data-msg="5 mins away">5 mins away</button>
      </div>` : ''}
      <div class="trip-action">${action}</div>
    </div>`;
  const navBtn = $('#trip-nav', sec);
  if (navBtn) navBtn.onclick = tripGoNavigate;
  const navBtn2 = $('#trip-nav-2', sec);
  if (navBtn2) navBtn2.onclick = tripGoNavigate;
  const arrBtn = $('#trip-arrived', sec);
  if (arrBtn) arrBtn.onclick = (e) => {
    const st = next.type === 'pickup' ? 'arrived-restaurant' : 'arrived-customer';
    stepAction(o.id, st, undefined, e.currentTarget, 'Marking reached…');
  };
  const pw = document.getElementById('otp-wrap-pickup-' + o.id);
  if (pw) wireOtpBoxes(pw, () => { const b = $('#trip-confirm-pickup', sec); if (b) tripConfirmPickup(o, b); });
  const dw = document.getElementById('otp-wrap-delivery-' + o.id);
  if (dw) wireOtpBoxes(dw, () => { const b = $('#trip-confirm-delivery', sec); if (b) tripConfirmDelivery(o, b); });
  /* r98: preview keypad under the code boxes — types into the boxes. */
  const wireTripKeypad = (kind) => {
    const host = document.getElementById('keypad-' + kind + '-' + o.id);
    const wrap = document.getElementById('otp-wrap-' + kind + '-' + o.id);
    if (!host || !wrap) return;
    host.innerHTML = keypadHtml();
    const boxes = Array.from(wrap.querySelectorAll('.otp-box'));
    wireKeypad(host, (d) => {
      const e = boxes.find(x => !x.value);
      if (e) { e.value = d; e.dispatchEvent(new Event('input', { bubbles: true })); }
    }, () => {
      const filled = boxes.filter(x => x.value);
      const last = filled[filled.length - 1];
      if (last) { last.value = ''; last.dispatchEvent(new Event('input', { bubbles: true })); last.focus(); }
    });
  };
  wireTripKeypad('pickup');
  wireTripKeypad('delivery');
  const cp = $('#trip-confirm-pickup', sec);
  if (cp) cp.onclick = (e) => tripConfirmPickup(o, e.currentTarget);
  const cd = $('#trip-confirm-delivery', sec);
  if (cd) cd.onclick = (e) => tripConfirmDelivery(o, e.currentTarget);
  const ph = document.getElementById('trip-photo-' + o.id);
  if (ph) ph.onchange = () => {
    clearCapturePending();
    resizePhoto(ph.files && ph.files[0], 1024, 0.7, (url) => {
      state.pickupPhotos[o.id] = url;
      persistPhoto('pickup', o.id, url);
      toast('Photo attached', 'ok');
      /* r98: the rebuild wipes the OTP boxes — a code typed before the
         photo survives (refilling the last box re-fires the auto-submit,
         now correct because the photo exists). */
      const _savedOtp = otpValue('pickup', o.id);
      paintTripSheet();
      if (_savedOtp) {
        try {
          const _w = document.getElementById('otp-wrap-pickup-' + o.id);
          if (_w) {
            const _boxes = Array.from(_w.querySelectorAll('.otp-box'));
            _savedOtp.split('').forEach((ch, i) => { if (_boxes[i]) { _boxes[i].value = ch; _boxes[i].dispatchEvent(new Event('input', { bubbles: true })); } });
          }
        } catch (e) {}
      }
    });
  };
  sec.querySelectorAll('.qreply').forEach(btn => {
    btn.onclick = async () => {
      btn.disabled = true;
      try {
        await api('/api/rider/quick-msg', { method: 'POST', body: { order_id: o.id, msg: btn.dataset.msg } });
        toast('✓ Sent: "' + btn.dataset.msg + '"');
      } catch (e) { toast('Failed to send', 'err'); }
      btn.disabled = false;
    };
  });
  if (!state._acceptZoomRunning) { try { fitMiniMapToTrip(); } catch (e) {} } /* r98: never re-fit mid-zoom */
  try { renderMiniMapStops(); } catch (e) {}
  try { if (typeof drawTripLegRoutes === 'function') drawTripLegRoutes(miniMap); } catch (e) {}
  /* r95 (pins): re-fit after layout settles — the sheet grows as steps
     advance (OTP boxes, photo section) and the synchronous fit above can
     run against the old sheet height. */
  setTimeout(function () { try { fitMiniMapToTrip(); } catch (e) {} }, 400);
  state._tripSheetSig = tripSheetSig();
}
/* r77: delivery-complete celebration overlay + confetti. Real customer name
   + real earned amount only — never an invented rating line. */
function showCelebration(payoutPaise, breakdown, customerName, hadAddon) {
  /* r98: preview screen 10 — dark radial, count-up amount (0 -> payout
     over 1000ms easeIO), breakdown card from the REAL payout breakdown,
     today strip, lime button. No invented peak row, no invented
     payout-time claim. */
  const old = document.getElementById('celebrate');
  if (old) old.remove();
  const bd = breakdown || null;
  const rows = [];
  if (bd) {
    rows.push(['Base fare', fmtRs(bd.base_paise || 0)]);
    rows.push(['Distance', fmtRs(bd.distance_paise || 0)]);
    if (Number(bd.intermediate_stops || 0) > 0) rows.push(['Extra stops \u00D7 ' + bd.intermediate_stops, fmtRs(bd.stops_paise || 0)]);
  }
  /* r101: the Today/Trips tiles read earnDisplayValues, like Home — while
     the earnings fetch is still loading they show Loading... / -, never
     Rs 0 / 0 trips. */
  const ev = earnDisplayValues(state.todayEarnings);
  const r = state.rider || {};
  const rating = (r.rating_avg != null) ? Number(r.rating_avg).toFixed(1) : (r.rating != null ? Number(r.rating).toFixed(1) : null);
  const tripKm = (typeof tripDistanceKm === 'function') ? tripDistanceKm() : null;
  const el = document.createElement('div');
  el.id = 'celebrate';
  el.innerHTML = `<div class="cel-card"><div class="cel-tick">\u2713</div>
    <div class="cel-eyebrow">TRIP COMPLETE</div>
    <div class="cel-amt"><span class="cel-rs">\u20B9</span><span id="cel-amt-n">0</span></div>
    <div class="cel-s">${esc(customerName || 'Customer')} \u00B7 delivered hot${tripKm != null ? ' \u00B7 ' + tripKm.toFixed(1) + ' km' : ''}</div>
    ${rows.length ? `<div class="cel-bd">${rows.map(x => `<div class="cel-row"><span>${esc(x[0])}</span><span>${esc(x[1])}</span></div>`).join('')}<div class="cel-row total"><span>You earned</span><span>${fmtRs(payoutPaise)}</span></div></div>` : ''}
    ${hadAddon ? `<div class="cel-s" style="margin-bottom:10px">Includes your added order</div>` : ''}
    <div class="cel-today">
      <div class="pv-tile"><b>${ev.earn}</b><span>Today</span></div>
      <div class="pv-tile"><b>${ev.trips}</b><span>Trips</span></div>
      <div class="pv-tile"><b>${rating ? rating + ' \u2605' : '\u2014'}</b><span>Rating</span></div>
    </div>
    <button class="btn cel-btn" id="cel-close">Back online \u2014 next order &rarr;</button></div>`;
  document.body.appendChild(el);
  spawnConfetti(el);
  vib([50, 50, 80]);
  /* r98: count-up 0 -> payout over 1000ms easeIO (preview timing). */
  try {
    const amtEl = document.getElementById('cel-amt-n');
    const target = Number(payoutPaise) || 0;
    const t0 = performance.now();
    const stepAmt = (now) => {
      const k = Math.min(1, (now - t0) / 1000); const e = easeIO(k);
      if (amtEl) amtEl.textContent = fmtRs(Math.round(target * e)).replace(/^\u20B9/, '');
      if (k < 1) requestAnimationFrame(stepAmt);
    };
    requestAnimationFrame(stepAmt);
  } catch (e) {}
  const closeBtn = document.getElementById('cel-close');
  if (closeBtn) closeBtn.onclick = () => {
    el.remove();
    const stillActive = (state.active && state.active.length) > 0;
    if (!stillActive) { state.tripMode = false; document.body.classList.remove('tripmode'); state.tripPay = []; }
    loadTodayEarnings();
    paintDoneSheet();
    if ((location.hash || '') === '#/home' || (location.hash || '') === '') showSec(stillActive ? 'trip' : 'done');
    setTimeout(() => {
      if (!stillActive && document.getElementById('sec-done') && ((location.hash || '') === '#/home' || (location.hash || '') === '')) showSec(state.online ? 'idle' : 'offline');
    }, 4000);
  };
}
function spawnConfetti(host) {
  try {
    const colors = ['#B9F34C', '#F5A623', '#ffffff', '#7BC41E']; /* r98: preview confetti — lime / amber / white / lime-deep */
    for (let i = 0; i < 44; i++) {
      const c = document.createElement('span');
      c.className = 'confetti';
      const sz = 5 + Math.random() * 7;
      c.style.cssText = 'left:' + (Math.random() * 100) + '%;width:' + sz + 'px;height:' + (sz * 0.6) + 'px;background:' + colors[i % colors.length] + ';animation-duration:' + (2.3 + Math.random() * 1.8) + 's;animation-delay:' + (Math.random() * 0.9) + 's';
      host.appendChild(c);
    }
    setTimeout(() => { try { host.querySelectorAll('.confetti').forEach(n => n.remove()); } catch (e) {} }, 5200);
  } catch (e) {}
}
function paintDoneSheet() {
  const sec = document.getElementById('sec-done');
  if (!sec) return;
  /* r101: like showCelebration — earnDisplayValues, never raw zeros while loading. */
  const ev = earnDisplayValues(state.todayEarnings);
  sec.innerHTML = `<div class="sec-stat"><div><div class="sec-lbl">TODAY'S EARNINGS</div><div class="sec-amt">${ev.earn}</div></div>
  <div class="sec-trips"><div class="sec-lbl">TRIPS</div><div class="sec-trips-n">${ev.trips}</div></div></div>
  <div class="searching"><span class="pulse-ring"></span><span>Delivered. Looking for your next order…</span></div>`;
}

/* The offer card is the rider's accept decision, nothing else:
   what they earn (hero), the route, the rate per km, cash-or-not, one big button. */
/* Offer quality bands (Rs/km) — read from /api/config when the backend
   exposes offer_good_per_km / offer_ok_per_km; until then the 15/10
   fallbacks below apply, so the bands become configurable without a redeploy. */
let OFFER_GOOD_PER_KM = 15, OFFER_OK_PER_KM = 10;
fetchBackendConfig().then(cfg => {
  if (!cfg) return;
  if (cfg.offer_good_per_km != null && isFinite(+cfg.offer_good_per_km)) OFFER_GOOD_PER_KM = +cfg.offer_good_per_km;
  if (cfg.offer_ok_per_km != null && isFinite(+cfg.offer_ok_per_km)) OFFER_OK_PER_KM = +cfg.offer_ok_per_km;
}).catch(() => {});
function offerScore(d) {
  // Green: great deal, Yellow: decent, Red: poor — based on Rs per km.
  // r77: payout_paise ONLY — trip_payout_paise does not exist in the available response.
  const earn = d.payout_paise != null ? Number(d.payout_paise) : null;
  const km = d.trip_distance_km != null ? Number(d.trip_distance_km) : (d.distance_km != null ? Number(d.distance_km) : null);
  if (earn == null || !km) return null;
  const perKm = (earn / 100) / km;
  if (perKm >= OFFER_GOOD_PER_KM) return 'good';
  if (perKm >= OFFER_OK_PER_KM) return 'ok';
  return 'poor';
}
function availCard(d) {
  const rest = d.restaurant_name || 'Restaurant';
  const score = offerScore(d);
  const scoreDot = score ? `<span class="oe-score ${score}" title="${score === 'good' ? 'Great offer' : score === 'ok' ? 'Decent offer' : 'Low paying'}"></span>` : '';
  // r77: payout_paise ONLY — trip_payout_paise does not exist in the available response.
  const earn = d.payout_paise != null ? Number(d.payout_paise) : null;
  const isCod = String(d.payment_method || '').toLowerCase() === 'cod';
  const tripKm = d.trip_distance_km != null ? Number(d.trip_distance_km) : (d.distance_km != null ? Number(d.distance_km) : null);
  const tripStops = d.trip_intermediate_stops != null ? Number(d.trip_intermediate_stops) : 0;
  const breakdown = d.trip_payout_breakdown ? (typeof d.trip_payout_breakdown === 'string' ? JSON.parse(d.trip_payout_breakdown) : d.trip_payout_breakdown) : null;
  const perKm = (earn != null && tripKm) ? Math.round(earn / 100 / tripKm) : null;
  const legs = [];
  if (d.pickup_km != null) legs.push(Number(d.pickup_km).toFixed(1) + ' km to pickup');
  if (tripKm != null) legs.push(tripKm.toFixed(1) + ' km total');
  const metaBits = [...legs, isCod ? '💵 COD' : '✓ Prepaid'];
  return `
  <div class="dcard offer" data-delivery-id="${esc(d.id)}" data-hash="${esc(availCardHash(d))}">
    <div class="oe-top">
      <div>
        <div class="oe-rest">${scoreDot}${esc(rest)}</div>
        <div class="oe-meta">${esc(metaBits.join(' · '))}</div>
      </div>
      ${earn != null ? `<div class="oe-pay" data-trip-breakdown='${esc(JSON.stringify(breakdown || {}))}' style="cursor:pointer" title="Tap for breakdown">
        <div class="oe-value">${fmtRs(earn)}</div>
        <div class="oe-cap">You'll get ${fmtRs(earn)}${tripKm != null ? ' · ' + tripKm.toFixed(1) + ' km' : ''}${perKm != null ? ' · ₹' + perKm + '/km' : ''}${tripStops > 0 ? ' · ' + tripStops + ' stop' + (tripStops > 1 ? 's' : '') : ''}</div>
      </div>` : ''}
    </div>
    <div class="route">
      <div class="rt-stop">
        <span class="rt-dot pick"></span>
        <div class="rt-tx"><div class="rt-k">Pickup</div>
        ${d.rest_address ? `<div class="rt-a">${esc(d.rest_address)}</div>` : ''}</div>
      </div>
      <div class="rt-stop">
        <span class="rt-dot drop"></span>
        <div class="rt-tx"><div class="rt-k">Drop — Customer</div><div class="rt-a">${d.address ? esc(d.address) : 'Address shared on accept'}</div></div>
      </div>
    </div>
    <button class="btn accept" data-accept="${esc(d.id)}">${I.check} Accept delivery</button>
  </div>`;
}

function bindAvailCard(el) {
  const btn = el.querySelector('[data-accept]');
  if (btn) btn.onclick = () => {
    if (activeCount() >= 3) { toast('You already have 3 active deliveries — finish one to take more.', 'err'); return; }
    acceptDelivery(btn.getAttribute('data-accept'), btn);
  };
  // Tappable payout breakdown (user 2026-10-15)
  const payEl = el.querySelector('[data-trip-breakdown]');
  if (payEl) {
    payEl.onclick = (e) => {
      e.stopPropagation();
      try {
        const bd = JSON.parse(payEl.getAttribute('data-trip-breakdown') || '{}');
        /* r82 (m6): one shared breakdown builder — the inline copy disagreed
           with breakdownLines() on missing data (NaN rates vs fallbacks). */
        const lines = breakdownLines(bd);
        if (!lines) { toast('Breakdown not available for this trip.'); return; }
        showBreakdownModal('Trip payout breakdown', lines);
      } catch(err) { toast('Breakdown not available.'); }
    };
  }
}

/* Diff-based list paint: only cards that were added, removed, reordered or
   whose data changed are touched. Unchanged cards are left alone, so the
   2.5s poll never flickers or moves the rider's scroll position. */
function paintAvailableList() {
  const list = $('#avail-list');
  if (!list) return;
  if (!state.online) {
    if (list.dataset.mode !== 'offline') {
      list.dataset.mode = 'offline';
      list.innerHTML = `<div class="empty dark">${I.truck}<p><b>You are offline.</b></p><p>Go online from Home to see deliveries.</p><a class="btn sm" href="#/home" style="text-decoration:none">Go to Home</a></div>`;
    }
    return;
  }
  if (!state.available.length) {
    if (list.dataset.mode !== 'empty') {
      list.dataset.mode = 'empty';
      /* The rider stares at this screen while waiting — it should feel alive,
         like the next offer is worth waiting for, not like nothing is happening. */
      list.innerHTML = `
        <div class="waiting-hero">
          <div class="radar" aria-hidden="true"><span></span><span></span>${I.bike}</div>
          <div class="eyebrow">Live &amp; listening</div>
          <h3>Waiting for deliveries</h3>
          <p>You are online and in the game. New offers pop in here the moment they are ready — with a chime. Keep this screen open.</p>
          <div class="reward-loop"><span>Accept</span><i>→</i><span>Deliver</span><i>→</i><span>Get paid</span></div>
        </div>`;
    }
    paintCapacityBar(); /* slot usage stays visible while waiting */
    return;
  }
  const cameFromWaiting = list.dataset.mode === 'empty';
  if (list.dataset.mode !== 'list') {
    list.innerHTML = '';
    list.dataset.mode = 'list';
  }
  const byId = new Map();
  list.querySelectorAll(':scope > .dcard[data-delivery-id]').forEach(el => byId.set(String(el.dataset.deliveryId), el));
  // Drop cards that vanished from the pool.
  const want = new Set(state.available.map(d => String(d.id)));
  byId.forEach((el, id) => { if (!want.has(id)) { el.remove(); byId.delete(id); } });
    // Offers landing while the rider stared at the waiting hero are genuinely
  // new — they get the arrival fanfare, not a silent first paint.
  const firstPaint = !cameFromWaiting && list.querySelectorAll(':scope > .dcard').length === 0 && byId.size === 0;
  // Add / update / reorder to match the backend's nearest-first order.
  let anchor = null;
  state.available.forEach(d => {
    const id = String(d.id);
    let el = byId.get(id);
    const hash = availCardHash(d);
    if (el) {
      if (String(el.dataset.hash) !== hash) {
        const fresh = htmlToEl(availCard(d));
        bindAvailCard(fresh);
        el.replaceWith(fresh);
        el = fresh;
        byId.set(id, el);
      }
    } else {
      el = htmlToEl(availCard(d));
      if (!firstPaint) el.classList.add('arrive'); /* the offerin fanfare */
      bindAvailCard(el);
      byId.set(id, el);
    }
    const ref = anchor ? anchor.nextSibling : list.firstChild;
    if (el !== ref) list.insertBefore(el, ref);
    anchor = el;
  });
  paintCapacityBar();
}

/* r97 STAGE 2: draw the trip route the moment an offer is accepted — origin
   = the rider's live location (fresh GPS fix first, else the last known
   fix, else the rider's last reported backend position — r101; the backend
   read runs concurrently with the GPS attempt), then the
   stops in visit order. The draw fits the whole route on the mini-map
   (overview). Forced (bypasses the 60 s throttle) so the accept always
   paints a fresh line. */
async function drawAcceptRoute() {
  try {
    /* r101: the GPS attempt and the backend-position read start
       CONCURRENTLY — the backend read used to wait for the 4 s GPS
       attempt first (up to 9 s sequential on a GPS-denied phone). Now it
       runs during the GPS wait, so the draw starts as soon as the slower
       of the two bounds resolves (<= 5 s). A live fix still wins
       outright; the backend result is only awaited when GPS fails. */
    let bpP = null;
    try { bpP = fetchBackendPosition(); } catch (e) { bpP = null; }
    let fix = null;
    /* r102: a pin the rider set is the origin, full stop — no GPS attempt
       to override it (a live fix would win the origin chain and the pin
       would be useless). Without a pin, the GPS attempt runs as before. */
    if (!state._manualLoc) { try { fix = await freshGpsFix(4000); } catch (e) { fix = null; } }
    if (fix) { try { state._gpsFix = fix; state._lastGpsFixAt = Date.now(); if (!state._manualLoc) { state.currentPos = fix; state._currentPosSource = 'gps'; } } catch (e) {} }
    /* r101: no GPS fix — await the backend read that has been running
       since the GPS attempt started. It seeds the origin (never the
       city/manual location), so the drawTripLegRoutes below draws from
       the rider instead of drawing nothing. */
    else if (bpP) { try { await bpP; } catch (e) {} }
    /* r101: the backend position exists but is too old to route from —
       say so on screen with its age instead of silently falling back. */
    if (!fix && state._backendPos && state._backendPos.lat != null && !isBackendPosFresh(state._backendPos)) {
      const _age = backendPosAgeText(state._backendPos);
      try { toast('Your last known location is too old' + (_age ? ' (' + _age + ')' : '') + ' - turn on GPS to route from where you are'); } catch (e) {}
    }
    if (typeof miniMap !== 'undefined' && miniMap) { try { await drawTripLegRoutes(miniMap, true); } catch (e) {} }
    try { renderMiniMapStops(); } catch (e) {}
    try { fitMiniMapToTrip(); } catch (e) {}
  } catch (e) {}
}
/* r98: camera tween for the Accept zoom — rAF, easeIO, centre + zoom. */
function tweenCamera(gmap, toCenter, toZoom, ms, token) {
  return new Promise(resolve => {
    try {
      const fromC = gmap.getCenter(); const fromLat = fromC.lat(), fromLng = fromC.lng();
      const fromZ = gmap.getZoom() || 15;
      const t0 = performance.now();
      const step = (now) => {
        if (token != null && token !== state._acceptZoomToken) { resolve(false); return; }
        const k = Math.min(1, (now - t0) / ms); const e = easeIO(k);
        try { gmap.setCenter({ lat: fromLat + (toCenter.lat - fromLat) * e, lng: fromLng + (toCenter.lng - fromLng) * e }); gmap.setZoom(fromZ + (toZoom - fromZ) * e); } catch (err) {}
        if (k < 1) requestAnimationFrame(step); else resolve(true);
      };
      requestAnimationFrame(step);
    } catch (e) { resolve(false); }
  });
}
/* r98: the Accept zoom — the preview's centrepiece (screen 5), ported to
   the real map. Steps and waits match the preview exactly: (1) FULL view,
   legs hidden, caption 'You are here', 500ms; (2) tween to the RIDER,
   1000ms, 350ms; (3) caption 'Pickup', tween to the pickup AND reveal
   leg 1 in parallel, 1250ms, 600ms; (4) caption 'Drop', tween to the drop
   AND reveal the rest in parallel, 1250ms, 650ms; (5) caption hides,
   tween back to FULL, 1050ms, sheet slides up. ~6.65s total. Camera moves
   replace the preview's viewBox tweens; leg polylines replace the SVG
   path draws. */
async function playAcceptZoom() {
  try {
    if (typeof miniMap === 'undefined' || !miniMap || !window.google) return;
    const stops = getOrderedStops().filter(s => s && s.lat != null && s.lng != null);
    let origin = routeOriginPos();
    /* r100: no live GPS and no last-known position in memory — the rider's
       last reported backend position is the origin (never the city/manual
       location). Without it the zoom has nowhere to start and the whole
       sequence is skipped, which is the bug: the zoom must run from the
       backend position when GPS is absent. */
    if (!origin) { try { origin = await fetchBackendPosition(); } catch (e) {} }
    if (!stops.length || !origin) return;
    const token = (state._acceptZoomToken = (state._acceptZoomToken || 0) + 1);
    state._acceptZoomRunning = true; /* r98: the 2.5 s poll must not re-fit the camera mid-zoom */
    const _mw = document.getElementById('b-mapwrap');
    if (_mw) _mw.classList.add('zooming'); /* r98: caption owns the top row */
    const cap = document.getElementById('accept-zoom-cap');
    const replay = document.getElementById('accept-zoom-replay');
    const setCap = (txt) => { if (cap) { if (txt) { cap.textContent = txt; cap.classList.add('show'); } else cap.classList.remove('show'); } };
    const legPolys = (_legLines.get(miniMap) || []);
    const legCount = Math.floor(legPolys.length / 2);
    const setLeg = (i, on) => { [2 * i, 2 * i + 1].forEach(j => { const l = legPolys[j]; if (l) { try { l.setMap(on ? miniMap : null); } catch (e) {} } }); };
    const firstPick = stops.find(s => s.type === 'pickup') || stops[0];
    const lastDrop = stops.filter(s => s.type === 'drop').pop() || stops[stops.length - 1];
    const pickName = (typeof stopDisplayName === 'function' ? stopDisplayName(firstPick) : (firstPick.name || 'Pickup')) || 'Pickup';
    const dropName = (typeof stopDisplayName === 'function' ? stopDisplayName(lastDrop) : (lastDrop.name || 'Drop')) || 'Drop';
    const locEl = document.getElementById('b-loc-name');
    const areaName = (locEl && locEl.textContent && locEl.textContent !== 'Locating\u2026') ? locEl.textContent : 'Nellore';
    if (replay) replay.classList.add('show');
    /* (1) FULL view, legs hidden, caption 1. */
    for (let i = 0; i < legCount; i++) setLeg(i, false);
    try { fitMiniMapToTrip(); } catch (e) {}
    let fullC = null, fullZ = 15;
    try { const c = miniMap.getCenter(); fullC = { lat: c.lat(), lng: c.lng() }; fullZ = miniMap.getZoom() || 15; } catch (e) {}
    /* r101: routing from the backend fallback — show its age in the
       caption, honestly, instead of a bare 'You are here'. */
    const _bpAge = isBackendOrigin(origin) ? backendPosAgeText(freshBackendPos()) : null;
    setCap('You are here \u00B7 ' + (_bpAge ? 'last known ' + _bpAge : areaName));
    await sleepMs(500); if (token !== state._acceptZoomToken) return;
    /* (2) tween to the RIDER. */
    await tweenCamera(miniMap, { lat: +origin.lat, lng: +origin.lng }, 17, 1000, token);
    if (token !== state._acceptZoomToken) return;
    await sleepMs(350); if (token !== state._acceptZoomToken) return;
    /* (3) caption 2 + tween to the PICKUP while leg 1 draws. */
    setCap('Pickup \u00B7 ' + pickName);
    await Promise.all([
      tweenCamera(miniMap, { lat: +firstPick.lat, lng: +firstPick.lng }, 17, 1250, token),
      new Promise(r => { setLeg(0, true); r(); })
    ]);
    if (token !== state._acceptZoomToken) return;
    await sleepMs(600); if (token !== state._acceptZoomToken) return;
    /* (4) caption 3 + tween to the DROP while the rest draws. */
    setCap('Drop \u00B7 ' + dropName);
    await Promise.all([
      tweenCamera(miniMap, { lat: +lastDrop.lat, lng: +lastDrop.lng }, 17, 1250, token),
      new Promise(r => { for (let i = 1; i < legCount; i++) setLeg(i, true); r(); })
    ]);
    if (token !== state._acceptZoomToken) return;
    await sleepMs(650); if (token !== state._acceptZoomToken) return;
    /* (5) caption hides, tween back to FULL, sheet slides up. */
    setCap(null);
    if (fullC) await tweenCamera(miniMap, fullC, fullZ, 1050, token);
    else { try { fitMiniMapToTrip(); } catch (e) {} }
    const sheet = document.getElementById('home-sheet');
    if (sheet) { sheet.classList.remove('sheet-up'); void sheet.offsetWidth; sheet.classList.add('sheet-up'); }
  } catch (e) {} finally { state._acceptZoomRunning = false; try { const _mw2 = document.getElementById('b-mapwrap'); if (_mw2) _mw2.classList.remove('zooming'); } catch (e2) {} }
}
/* r102: Accept -> navigation, with no intermediate preview or map step.
   The offer already showed the distance + payout; the Accept zoom (Home)
   already ran. This starts turn-by-turn from the first stop, origin =
   live GPS or the pinned backend position. */
function autoStartNavAfterAccept() {
  try {
    const next = getNextStop();
    if (!next) return false;
    return navigateInApp();
  } catch (e) { return false; }
}
async function acceptDelivery(id, btn) {
  if (activeCount() >= 3) {
    toast('You already have 3 active deliveries — finish one to take more.', 'err');
    return;
  }
  // r77: payout comes from the OFFER's payout_paise (the accept response
  // carries no payout field — verified in the backend proof).
  const offer = (state.available || []).find(d => String(d.id) === String(id)) || null;
  const offerPay = offer ? offerPayPaise(offer) : null;
  const offerBd = offer ? parseBreakdown(offer) : null;
  const wasAddon = !!(state._pendingOffer && state._pendingOffer.addon) || (state.tripMode && (state.active || []).length > 0);
  btn.disabled = true;
  btn.classList.add('accepting');
  const old = btn.innerHTML;
  btn.innerHTML = 'Accepting…';
  try {
    const data = await api('/api/rider/deliveries/' + encodeURIComponent(id) + '/accept', { method: 'POST' });
    // Satisfying confirmation beat: the button pops green before we move on.
    btn.classList.remove('accepting');
    btn.classList.add('accepted');
    btn.innerHTML = '✓ Accepted!';
    vib(wasAddon ? [60, 40, 60] : [40, 40, 40]);
    // r77: record this trip's payout for the combined payout view (add-on).
    const tripId = (data && data.trip_id) || (offer && offer.trip_id) || String(id);
    if (!state.tripPay) state.tripPay = [];
    if (!state.tripPay.some(t => String(t.tripId) === String(tripId))) {
      state.tripPay.push({ tripId: String(tripId), payout_paise: offerPay, breakdown: offerBd });
    }
    state._tripLegsM = null; state._tripLegsSig = null; /* r97: the old trip's road length must never show on the new trip's sheet */
    state._navRouteTotalM = null; state._navRouteTotalS = null; /* r106: the old trip's drawn-route total must never show on the new trip's sheet either */
    state._pendingOffer = null;
    stopOfferTimer();
    closeTakeover(); /* dismiss the offer pill if it was accepted from there */
    await refreshActiveCount();
    await loadActive();
    await pollAvailable();
    // r77: enter trip mode on Home (no auto-jump to Maps — the trip card's
    // Navigate button starts turn-by-turn when the rider is ready).
    state.tripMode = true;
    document.body.classList.add('tripmode');
    const combined = currentTripPayTotal();
    if (wasAddon) {
      const dropNames = tripDisplayStops().filter(x => x.type === 'drop')
        .map(x => String((x.order && x.order.customer_name) || 'Customer').split(' ')[0]);
      const uniq = dropNames.filter((v, i) => dropNames.indexOf(v) === i);
      toast('Added · + ' + (offerPay != null ? fmtRs(offerPay) : '') + ' — pickup first, then ' + uniq.join(', ') + '. Total ' + fmtRs(combined) + '.');
    } else {
      toast('Accepted · ' + (offerPay != null ? fmtRs(offerPay) : '') + ' locked in. Follow the stops in order.');
    }
    const h = location.hash || '';
    if (h === '#/home' || h === '') {
      try { await fetchOptimizedRoute(true); } catch (e) {}
      paintTripSheet();
      showSec('trip');
      /* r97 STAGE 2: the route draws AUTOMATICALLY on accept — from the
         rider's live location (fresh fix first) -> pickups in visit order
         -> delivery, zoomed to fit the whole route (the draw fits its own
         bounds on the mini-map). No tap needed to see the route. */
      try { await drawAcceptRoute(); } catch (e) {}
      /* r98: the Accept zoom — the preview's centrepiece. */
      try { await playAcceptZoom(); } catch (e) {}
      /* r102: Accept auto-starts navigation — no Navigate tap between
         Accept and turn-by-turn. The zoom above already ran; the rider
         lands in turn-by-turn from the first stop. */
      try { autoStartNavAfterAccept(); } catch (e) {}    } else {
      /* r102: accepted off Home — no mini-map for the zoom here, but
         navigation still auto-starts (see the Home branch above). */
      try { autoStartNavAfterAccept(); } catch (e) {}
    }
  } catch (e) {
    /* r106: ANY accept failure dismisses the dead offer — the r105 trip
       left the sheet stuck with a frozen countdown and a disabled
       "Accepting…" until reload (stopOfferTimer never ran, _pendingOffer
       never cleared, closeTakeover only clears the pill). Same shape as
       expireOffer: stop the timer, clear the pending offer, close the
       takeover, show the live section. */
    try { stopOfferTimer(); } catch (err) {}
    state._pendingOffer = null;
    try { closeTakeover(); } catch (err) {}
    try { if (document.getElementById('sec-offer') || document.getElementById('sec-addon')) showSec(state.tripMode ? 'trip' : (state.online ? 'idle' : 'offline')); } catch (err) {}
    const gone = /no longer available/i.test(e.message || '');
    if (gone) {
      // Another rider grabbed this order first — drop its card immediately
      // instead of waiting for the next poll, so it never lingers on screen.
      const card = btn.closest('[data-delivery-id]');
      if (card) card.remove();
      toast('Another rider took this order — removed from your list.', 'err');
      pollAvailable();
    } else {
      toast(e.message, 'err');
      try { btn.disabled = false; btn.classList.remove('accepting'); btn.innerHTML = old; } catch (err) {}
    }
  }
}

/* ================= ORDERS (merged Available + Active) =================
   Single tab showing active deliveries first, then available offers.
   Reuses paintActiveList()/paintAvailableList() via the same element IDs. */

/* r77: Earnings view — full rebuild of the old stub. Data layer is unchanged:
   bare GET /api/rider/earnings + bucketPayouts() (never ?from=&to=).
   Payout note is GENERIC: the API exposes no payout-day rule and no masked
   bank account (profile returns the full account number, never displayed),
   so no day and no digits are printed. */
function animateMoney(el, fromPaise, toPaise) {
  if (!el) return;
  const start = performance.now(), dur = 700;
  const tick = (now) => {
    const k = Math.min(1, (now - start) / dur);
    const e = 1 - Math.pow(1 - k, 3); /* cubic ease-out */
    el.textContent = fmtRs(Math.round(fromPaise + (toPaise - fromPaise) * e));
    if (k < 1) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

function renderEarnings() {
  clearTimers();
  setPage(`
    <div class="earnview">
      <h1>Earnings</h1>
      <p class="sub">Every rupee, explained. No surprises on payday.</p>
      <div id="earn-view">${skel(150) + skel(170) + skel(90)}</div>
    </div>
  `, 'earnings');
  const _pgE = $('#app .page'); if (_pgE) _pgE.classList.add('page-fill'); /* r107: the panel stretches to the tab bar (fix 2) */
  loadEarningsView();
}
async function loadEarningsView() {
  const view = document.getElementById('earn-view');
  try {
    const results = await Promise.all([
      api('/api/rider/earnings'),
      ensureDeliveredRows().catch(() => null), /* r99: the shared delivered list — one source for trip grouping */
      /* r83: warm the payout-rate cache before painting rows, so the
         per-trip breakdown never renders '—' for rates the config has. */
      fetchBackendConfig().catch(() => {}),
      api('/api/rider/cod-balance').catch(() => null), /* r96: Wallet card */
      restoreActiveTrip().catch(() => {}), /* r98: the live trip must be known on a fresh Earnings load, not only after visiting Home/Maps */
    ]);
    const data = results[0];
    const deliveredRows = results[1]; /* r99: already the array (or null) — shared loader, not {deliveries} */
    const codFresh = results[3];
    if (codFresh) state.codData = codFresh;
    if (deliveredRows) state._deliveredRows = deliveredRows; /* r89 (R1): dedupe cache */
    /* r82 (B1): IST cutoff + IST date per payout — the UTC version dropped
       evening payouts from the 30-day window a day early. */
    const cutoff = istDateStr(Date.now() - 29 * 864e5);
    data.payouts = (Array.isArray(data.payouts) ? data.payouts : [])
      .filter(p => { const _t = Date.parse(p.created_at || ''); return (isFinite(_t) ? istDateStr(_t) : '') >= cutoff; });
    state.earnData = data;
    state._dedupedPendingPaise = dedupedPendingPaise(data && data.payouts, state._deliveredRows); /* r92 (R1b) */
    repaintCodCard(); /* r92 (R1b) */
    if (view) paintEarningsView(data, deliveredRows, codFresh);
    loadTodayEarnings().then(() => { try { paintEarningsHero(); } catch (e) {} }).catch(() => {}); /* r98: the second fetch must refresh the visible hero too */
  } catch (e) {
    if (view) view.innerHTML = '<div class="errbox">' + esc(e.message || 'Could not load earnings.') + '</div>';
  }
}
/* r96: one trip row list, shared by Today's trips and Trip History. The
   breakdown expand is wired once per view (see paintEarningsView). */
function tripRowsHtml(trips, lc, emptyHtml) {
  if (!trips || !trips.length) return emptyHtml;
  return trips.map(g => {
    const isJust = lc && g.orders.some(o => String(o.id) === String(lc.orderId));
    const bd = isJust ? lc.breakdown : breakdownForTrip(g);
    const lines = bd ? breakdownLines(bd) : null;
    const when = g.live ? 'On the way now' : (isJust ? 'just now' : fmtDate(g.completedAt));
    return `<div class="etrip" data-has-bd="${lines ? '1' : '0'}">
      <div class="etrip-row"><span class="etrip-ico">${I.box}</span>
        <div class="grow"><div class="etrip-name">${esc(completedTripName(g))}</div>
        <div class="etrip-meta">${esc(when)}${g.payout && g.payout.distance_km != null ? ' · ' + Number(g.payout.distance_km).toFixed(1) + ' km' : ''}</div></div>
        ${g.live ? '<span class="live-tag">On the way</span>' : ''}
        ${g.payout ? `<div class="etrip-pay">+${fmtRs(g.payout.amount_paise)}</div>` : ''}
        ${lines ? '<span class="etrip-chev">›</span>' : ''}</div>
      ${lines ? `<div class="etrip-bd" hidden>${lines.map(l => `<div class="kv"><span class="v" style="text-align:left">${esc(l)}</span></div>`).join('')}</div>` : ''}
    </div>`;
  }).join('');
}
/* r97 GAP 5: the live / in-progress trip, grouped like buildCompletedTrips
   (one row per trip, every order number under it) — pure, so the harness
   can drive it with the live active list. payout is null (no payout row
   exists until delivery); the row shows "On the way now", never a figure. */
function buildLiveTrips(active) {
  const groups = new Map();
  (active || []).forEach(o => {
    if (!o || !o.id) return;
    const k = o.trip_id ? 't:' + o.trip_id : 'o:' + o.id;
    if (!groups.has(k)) groups.set(k, { key: k, tripId: o.trip_id || null, orders: [], payout: null, completedAt: null, live: true });
    groups.get(k).orders.push(o);
  });
  return Array.from(groups.values());
}
/* r107: the per-trip average is the LIFETIME average — total payout /
   completed trips. The Earnings hero used today's bucket (₹29.04 / 1 trip)
   while the Menu strip divided the deduped 30-day pending total by the trip
   count (₹470.60 / 17) — same label, different numbers. Both now read the
   API's lifetime totals (total_paise / trips); the deduped 30-day list is
   only the fallback when the totals are absent. */
function lifetimeAvgPaise(data, list, totPaise) {
  if (data && data.total_paise != null && data.trips) return Math.round(Number(data.total_paise) / Number(data.trips));
  if (list && list.length) return Math.round(Number(totPaise || 0) / list.length);
  return 0;
}
/* r98: the hero sub-line — the count is the total (completed + live),
   matching the list. r107: the average is the lifetime average (see
   lifetimeAvgPaise), shown whenever one exists. */
function earningsHeroSub(trips, liveTrips, avg) {
  const total = trips + (liveTrips || []).length;
  let s = total + ' ' + (total === 1 ? 'trip' : 'trips');
  if (liveTrips && liveTrips.length) s += ' \u00b7 ' + liveTrips.length + ' on the way now';
  s += ' \u00b7 ' + esc(fmtOnlineToday()) + ' online';
  if (avg) s += ' \u00b7 ' + fmtRs(avg) + '/trip avg'; /* r107: avg is lifetime paise (see lifetimeAvgPaise) — shown whenever a lifetime average exists, not only on a day with trips */
  return s;
}
/* r98: repaint just the Earnings hero from the fresh cache — loadEarningsView
   re-fetches after painting (loadTodayEarnings) and the hero used to stay
   stale until the tab was revisited. */
function paintEarningsHero() {
  try {
    const data = state.earnData; if (!data) return;
    const b = bucketPayouts(data.payouts, state._deliveredRows);
    const trips = b.todayTrips, avg = lifetimeAvgPaise(data, b.list, b.total);
    const liveTrips = buildLiveTrips(state.active);
    const val = document.getElementById('eh77-val');
    if (val) val.textContent = fmtRs(b.today);
    const sub = document.querySelector('.eh77-sub');
    if (sub) sub.textContent = earningsHeroSub(trips, liveTrips, avg);
  } catch (e) {}
}
function paintEarningsView(data, deliveredRows, codFresh) {
  const view = document.getElementById('earn-view');
  if (!view) return;
  const b = bucketPayouts(data && data.payouts, deliveredRows);
  const trips = b.todayTrips;
  const avg = lifetimeAvgPaise(data, b.list, b.total); /* r107: lifetime average — total payout / completed trips, same definition as the Menu strip (was today's bucket) */
  const weekRs = b.week / 100;
  const prevToday = state._earnHeroPrev != null ? state._earnHeroPrev : b.today;
  state._earnHeroPrev = b.today;
  const max = Math.max.apply(null, b.days.map(d => d.total).concat([1]));
  const bars = b.days.map(d => {
    const h = Math.max(4, Math.round((d.total / max) * 62));
    return `<div class="ebar-col"><div class="ebar-val">${d.total ? '₹' + Math.round(d.total / 100) : ''}</div>` +
      `<div class="ebar-track"><div class="ebar${d.iso === istTodayStr() ? ' today' : ''}" data-h="${h}" style="height:4px"></div></div>` +
      `<div class="ebar-lbl">${d.label}</div></div>`;
  }).join('');
  /* r81: "Today's trips" is trip-grouped from delivered orders (secondary
     included, one payout per trip) — the same builder as Trips "Completed
     today". r99: no payout-row fallback — without the delivered list the
     lists show an honest retry state instead of invented trips. */
  const lc = state.lastCelebration || null;
  /* r97 GAP 5: the live trip counts in Today's trips — the watch saw "No
     trips today yet" while a trip was in progress, because Today was built
     only from delivered/completed trips (no payout row exists yet for a
     live trip). Live rows lead, completed follow; the empty state shows
     only when BOTH are empty. The hero ₹/trip avg stays over completed
     trips only (a live trip has no payout yet). */
  const liveTrips = buildLiveTrips(state.active);
  /* r98: a partially-delivered multi-order trip is live AND has a completed
     group — drop the completed group, or the same trip shows twice. */
  const liveTripIds = new Set(liveTrips.map(g => g.tripId).filter(Boolean));
  /* r99: Today + History are built ONLY from the delivered list — the same
     source as Profile's strip. Grouping payout rows without it invents
     trips: the pre-fix double-pay rows (#657764 + #133160, ONE trip) showed
     as two trips in History (15) while Profile showed 14. When the list is
     unavailable, both lists show an honest retry state — never ungrouped
     rows. */
  const rows = deliveredRows || state._deliveredRows || null;
  const tripsUnavailable = !rows;
  const tripsRetryHtml = `<div class="empty">${I.wallet}<p><b>Couldn't load your trips.</b></p><p>Check your connection and try again.</p><p><button class="btn ghost sm" data-trips-retry>Retry</button></p></div>`;
  let todayTrips = [];
  if (rows) todayTrips = buildCompletedTrips(rows, data && data.payouts);
  todayTrips = todayTrips.filter(g => !g.tripId || !liveTripIds.has(g.tripId));
  todayTrips = liveTrips.concat(todayTrips);
  const tripRows = (tripsUnavailable && !todayTrips.length) ? tripsRetryHtml : tripRowsHtml(todayTrips, lc, `<div class="empty">${I.wallet}<p><b>No trips today yet.</b></p><p>Go online and your first payout shows up here.</p></div>`);
  /* r96: Trip History — every trip in the last 30 days, newest first. */
  let historyTrips = [];
  if (rows) historyTrips = buildCompletedTrips(rows, data && data.payouts, true);
  historyTrips = historyTrips.filter(g => !g.tripId || !liveTripIds.has(g.tripId)); /* r98: same dedupe as Today */
  const historyRows = tripsUnavailable ? tripsRetryHtml : tripRowsHtml(historyTrips, null, `<div class="empty">${I.wallet}<p><b>No trips in the last 30 days.</b></p><p>Completed trips will show up here.</p></div>`);
  /* r96: Wallet — cash in hand + pending earnings from /api/rider/cod-balance
     (same source as Profile's COD card, dedupe guard included). Hidden when
     the balance cannot be loaded — never invent a figure. No Cash out button:
     there is no backend endpoint for it. */
  const codSrc = codFresh || state.codData;
  const cod = codSrc ? {
    cash: Number(codSrc.cash_in_hand_paise || 0),
    earn: (state._dedupedPendingPaise != null && isFinite(state._dedupedPendingPaise) && state._dedupedPendingPaise <= Number(codSrc.pending_earnings_paise || 0))
      ? state._dedupedPendingPaise : Number(codSrc.pending_earnings_paise || 0),
  } : null;
  view.innerHTML = `
    <div class="earn-hero77">
      <div class="eh77-lbl">TODAY</div>
      <div class="eh77-val" id="eh77-val">${fmtRs(b.today)}</div>
      <div class="eh77-sub">${earningsHeroSub(trips, liveTrips, avg)}</div>
    </div>
    <div class="week-card">
      <div class="week-head"><b>Last 7 days</b><span>₹${Math.round(weekRs)} so far</span></div>
      <div class="ebars">${bars}</div>
    </div>
    <div class="payout-note"><span class="pn-ico">${I.wallet}</span><span>Your week's money lands in full to your registered bank account.</span></div>
    ${cod ? `<div class="wallet-card">
      <div class="wc-lbl">WALLET</div>
      <div class="wc-row"><span>Cash in hand</span><b>${fmtRs(cod.cash)}</b></div>
      <div class="wc-row"><span>Pending earnings</span><b>${fmtRs(cod.earn)}</b></div>
      <div class="wc-note">Payouts go to your registered bank account.</div>
    </div>` : ''}
    <div class="hist-tabs">
      <button class="hist-tab active" data-tab="today">Today</button>
      <button class="hist-tab" data-tab="history">History</button>
    </div>
    <div id="hist-today">
      <div class="today-trips-card">
        <h2>Today's trips</h2>
        <p class="sub" style="margin-bottom:10px">Tap any trip to see how its pay was made up.</p>
        ${tripRows}
      </div>
    </div>
    <div id="hist-history" hidden>
      <div class="today-trips-card">
        <h2>Trip history</h2>
        <p class="sub" style="margin-bottom:10px">Every trip in the last 30 days, newest first.</p>
        ${historyRows}
      </div>
    </div>`;
  const heroVal = document.getElementById('eh77-val');
  if (heroVal && prevToday !== b.today) animateMoney(heroVal, prevToday, b.today);
  requestAnimationFrame(() => {
    view.querySelectorAll('.ebar').forEach(el => { el.style.height = el.getAttribute('data-h') + 'px'; });
  });
  view.querySelectorAll('.etrip[data-has-bd="1"]').forEach(row => {
    row.querySelector('.etrip-row').addEventListener('click', () => {
      const bd = row.querySelector('.etrip-bd');
      if (bd) bd.hidden = !bd.hidden;
      row.classList.toggle('open', !bd.hidden);
    });
  });
  /* r96: Today | History tabs — toggle only, no refetch (both lists are
     already built from the same load). */
  view.querySelectorAll('.hist-tab').forEach(btn => {
    btn.addEventListener('click', () => {
      view.querySelectorAll('.hist-tab').forEach(b => b.classList.toggle('active', b === btn));
      const t = btn.getAttribute('data-tab');
      const td = document.getElementById('hist-today'), hs = document.getElementById('hist-history');
      if (td) td.hidden = t !== 'today';
      if (hs) hs.hidden = t !== 'history';
    });
  });
  /* r99: the trips retry buttons reload the whole Earnings view. */
  view.querySelectorAll('[data-trips-retry]').forEach(b => b.addEventListener('click', () => loadEarningsView()));
}

/* r96: the r77 Trips view ("Deliveries") is DELETED — past trips live in
   Earnings → Trip History; active trips are cards on Home. The Available
   list stays REMOVED — offers exist only as the Home sheet offer (§2.5)
   and the mid-trip add-on (§4); the poll keeps feeding them. */
/* r81: "Back to trip" opens the TRIP — restore it first (after a reload the
   in-memory trip state is empty and Home would show idle).
   r94 (f): navigate AT ONCE — the old await restoreActiveTrip() (a network
   fetch, ~1 s) ran before the hash change, so the first tap looked dead
   (r93 HOLD 3 watch: "the first click appeared to do nothing; the
   navigation landed after a delay/on retry"). renderHome paints the
   cached trip instantly (hydrateActiveSnapshot) and confirms it in the
   background (restoreActiveTrip), so the restore here is redundant —
   fire it in the background for the data, never block the tap on it. */
function goBackToTrip() {
  location.hash = '#/home';
  try { restoreActiveTrip().catch(() => {}); } catch (e) {}
}
/* r81: the trip's road distance, once — the backend stores it per trip on
   every order row, so take the first non-null value, never a sum. */
function tripDistanceKm() {
  /* r106: ONE distance everywhere — the drawn road route's total (set in
     _onDirectionsResult, road branch and fallback branch) is the single
     source for the sheet's 'X km total', the nav leg figures and the
     bottom bar. The old first choice, _tripLegsM, goes stale mid-nav
     (drawTripLegRoutes refuses the main map while navigating) and falls
     back to the backend haversine after a reload — the r105 sheet read
     16.5 / 2.5 / 3.7 km across legs while nav said 16.7 / 4.0 / 2.1.
     The backend's trip_distance_km is a haversine figure (2.5 km on the
     r101 trip, against 6.7 km of road) and is only the fallback before
     the road is drawn. Never a sum of per-order backend fields. */
  if (state._navRouteTotalM != null && isFinite(state._navRouteTotalM) && state._navRouteTotalM > 0) return state._navRouteTotalM / 1000;
  if (state._tripLegsM != null && isFinite(state._tripLegsM) && state._tripLegsM > 0) return state._tripLegsM / 1000;
  const list = state.active || [];
  for (const o of list) {
    if (!o) continue;
    const v = (o.trip_distance_km != null) ? Number(o.trip_distance_km)
      : (o.distance_km != null ? Number(o.distance_km) : null);
    if (v != null && isFinite(v)) return v;
  }
  return null;
}
/* r81: IST calendar dates — the rider lives in IST and the backend stamps
   payouts/deliveries in UTC, so a UTC "today" drops evening trips (a 23:53Z
   completion is 05:23 IST the NEXT day). All "today" filtering for completed
   trips uses IST dates. */
function istDateStr(ts) {
  const d = new Date((ts == null ? Date.now() : ts) + 5.5 * 3600 * 1000);
  return d.toISOString().slice(0, 10);
}
function istTodayStr() { return istDateStr(Date.now()); }
/* r81: "Completed today" is built from DELIVERED orders, not from payout
   rows — a trip's payout is stored ONCE (on the primary order), so the
   secondary order has no payout row and can never appear in an
   earnings-built list. Group delivered orders by trip (null trip_id = its
   own single-order trip), join the trip's ONE payout from earnings by
   order_id, and show EVERY order number in the trip under that payout. */
function completedTripName(g) {
  const nums = (g.orders || []).map(o => o.order_number ? '#' + o.order_number : null).filter(Boolean);
  if (nums.length > 1) return 'Orders ' + nums.join(', ');
  if (nums.length === 1) return 'Order ' + nums[0];
  return 'Trip';
}
/* r96: buildCompletedTrips(..., all=true) returns ALL trips in the 30-day
   window for Trip History — the default (all falsy) keeps today-only. */
function buildCompletedTrips(delivered, payouts, all) {
  const byOrder = new Map();
  (payouts || []).forEach(p => {
    if (p && p.order_id && !byOrder.has(String(p.order_id))) byOrder.set(String(p.order_id), p);
  });
  const groups = new Map();
  (delivered || []).forEach(o => {
    if (!o || !o.id) return;
    const k = o.trip_id ? 't:' + o.trip_id : 'o:' + o.id;
    if (!groups.has(k)) groups.set(k, { key: k, tripId: o.trip_id || null, orders: [], payout: null, completedAt: null });
    const g = groups.get(k);
    g.orders.push(o);
    if (!g.payout) {
      const p = byOrder.get(String(o.id));
      if (p) { g.payout = p; g.completedAt = p.created_at || o.placed_at; }
    }
  });
  const today = istTodayStr();
  const list = [];
  groups.forEach(g => {
    if (!g.completedAt) g.completedAt = (g.orders[0] && g.orders[0].placed_at) || null;
    const d = g.completedAt ? istDateStr(new Date(g.completedAt).getTime()) : null;
    if (all || d === today) list.push(g);
  });
  list.sort((a, b) => String(b.completedAt || '').localeCompare(String(a.completedAt || '')));
  return list;
}
/* r98: completedTripRowHtml DELETED — dead code (zero callers; the live renderer is tripRowsHtml). */
/* r99: completedTripsFromPayouts DELETED — grouping payout rows without
   the delivered list invents trips (the double-pay rows #657764 + #133160
   showed as two trips in History while Profile showed one). Today/History
   are built only from the delivered list now (buildCompletedTrips); when
   it is unavailable they show an honest retry state instead. */

/* r81: a fetch that gives up instead of hanging forever — a hung active-list
   or detail fetch used to stall every restore/paint behind it. */
function withTimeout(promise, ms) {
  return Promise.race([promise, new Promise((_, rej) => setTimeout(() => rej(new Error('Request timed out')), ms))]);
}
/* r81: the summary row and the detail row carry DIFFERENT fields (summary:
   trip/order number, no payout/coords; detail: full order row). A detail
   fetch that fails (or a detail row missing a field) used to REPLACE the
   good summary values with nothing — the trip card lost its payout, and
   stop order lost trip_id. Merge: detail wins, summary fills any gap. */
function mergeActiveRow(summary, detail) {
  const out = Object.assign({}, summary || {}, detail || {});
  ['trip_id', 'trip_payout_paise', 'payout_paise', 'order_number', 'trip_distance_km',
   'distance_km', 'pickup_km', 'total_paise', 'placed_at', 'status', 'restaurant_name',
   'customer_name', 'addr_label', 'rest_lat', 'rest_lng', 'addr_lat', 'addr_lng'
  ].forEach(k => {
    if (out[k] == null && summary && summary[k] != null) out[k] = summary[k];
    if (out[k] == null && detail && detail[k] != null) out[k] = detail[k];
  });
  return out;
}
/* r81: active-trip snapshot — after a reload the app paints the trip from
   this cache INSTANTLY (no "No active deliveries" flicker, no waiting on
   the network) and the fresh fetch then confirms or corrects it. Cleared
   whenever the backend says no trip is active, on logout, and after 6 h. */
const ACTIVE_SNAPSHOT_KEY = 'mn_rider_active_snapshot';
function persistActiveSnapshot() {
  try {
    if ((state.active || []).length) localStorage.setItem(ACTIVE_SNAPSHOT_KEY, JSON.stringify({ savedAt: Date.now(), orders: state.active }));
    else localStorage.removeItem(ACTIVE_SNAPSHOT_KEY);
  } catch (e) {}
}
function hydrateActiveSnapshot() {
  if ((state.active || []).length) return false;
  try {
    const raw = localStorage.getItem(ACTIVE_SNAPSHOT_KEY);
    if (!raw) return false;
    const snap = JSON.parse(raw);
    if (!snap || !Array.isArray(snap.orders) || !snap.orders.length) return false;
    if (Date.now() - (snap.savedAt || 0) > 6 * 3600 * 1000) { localStorage.removeItem(ACTIVE_SNAPSHOT_KEY); return false; }
    state.active = snap.orders;
    state.activeCount = countTrips(snap.orders);
    state.tripMode = true;
    document.body.classList.add('tripmode');
    rebuildTripPayFromActive();
    return true;
  } catch (e) { return false; }
}

async function loadActive() {
  const data = await withTimeout(api('/api/rider/deliveries?status=active'), 10000);
  const list = data.deliveries || [];
  // Fetch full detail per delivery (customer address, items, phone numbers, timeline)
  const detailed = await Promise.all(list.map(async d => {
    try {
      const dd = await withTimeout(api('/api/rider/deliveries/' + encodeURIComponent(d.id)), 10000);
      return mergeActiveRow(d, dd.delivery || d);
    } catch (e) { return d; }
  }));
  state.active = detailed;
  state.activeCount = countTrips(detailed); // keep badges/slot guard in sync (trips, not orders)
  persistActiveSnapshot();
  try { refreshTripUI(); } catch (e) {}
  return state.active;
}

/* r80: restore the active trip after a reload — or when the trip was
   accepted outside this session (API/driver). loadActive() is the ONLY
   fetch of active deliveries, and boot/Home never called it, so after a
   reload Home showed idle ("Looking for orders near you...") even with a
   live trip, and tripMode (in-memory only) was lost with it. */
let _restoreActiveRunning = false;
async function restoreActiveTrip() {
  /* r81: returns true = trip confirmed, false = confirmed NO trip,
     null = unknown (another restore in flight, or the fetch failed) — null
     must never blank a cached trip sheet; only a confirmed false does. */
  if (_restoreActiveRunning) return null;
  _restoreActiveRunning = true;
  try {
    const wasTrip = state.tripMode;
    await loadActive();
    const has = (state.active || []).length > 0;
    if (has) {
      state.tripMode = true;
      document.body.classList.add('tripmode');
      rebuildTripPayFromActive();
      /* r81: NEVER await the optimized-route fetch here — on a cold backend
         it hangs for 30 s and the whole restore (and the Home trip paint)
         waits behind it, while the guard blocks every other restore too.
         Fire it in the background; the maps fit from local stops meanwhile
         and refreshTripUI repaints when it lands. */
      if (!wasTrip) {
        try { if (typeof fetchOptimizedRoute === 'function') fetchOptimizedRoute(true).then(() => { try { refreshTripUI(); } catch (e) {} }).catch(() => {}); } catch (e) {}
      }
      try { refreshTripUI(); } catch (e) {}
    } else if (state.tripMode) {
      state.tripMode = false;
      document.body.classList.remove('tripmode');
      state.tripPay = [];
    }
    return has;
  } catch (e) { return null; }
  finally { _restoreActiveRunning = false; }
}
/* r82 (a): detail refresh while a trip is live — see the poll-tick comment.
   Returns true only when the backend CONFIRMS no active trip (empty detail
   list); false = still active; null = unknown (fetch failed, a restore is
   in flight, or not in trip mode) — null must never blank a live sheet. */
let _refreshActiveDetailRunning = false;
async function refreshActiveDetail() {
  if (_refreshActiveDetailRunning) return null;
  if (!state.tripMode) return null;
  if (_restoreActiveRunning) return null;
  _refreshActiveDetailRunning = true;
  try {
    await loadActive();
    const has = (state.active || []).length > 0;
    if (!has) {
      state.tripMode = false;
      document.body.classList.remove('tripmode');
      state.tripPay = [];
      return true;
    }
    return false;
  } catch (e) { return null; }
  finally { _refreshActiveDetailRunning = false; }
}
/* r82 (a): end-of-trip UI transition when the poll (not an in-app
   completion) learns the trip is over. Skipped while the celebration
   overlay owns the end — its close handler already shows the done sheet.
   Mirrors the celebration close: done sheet, then idle after 4 s. */
function endTripUI() {
  try {
    if (document.getElementById('celebrate')) return;
    state.tripMode = false;
    document.body.classList.remove('tripmode');
    state.tripPay = [];
    state._tripSheetSig = '';
    _lastMiniStopSig = '';
    miniStopMarkers.forEach(m => { try { m.setMap(null); } catch (e) {} });
    miniStopMarkers = [];
    try { loadTodayEarnings(); } catch (e) {}
    try { if ((location.hash || '') === '#/earnings') renderEarnings(); } catch (e) {} /* r96: Trip History lives in Earnings now */
    const h = location.hash || '';
    if ((h === '#/home' || h === '') && document.getElementById('home-sheet')) {
      try { paintDoneSheet(); } catch (e) {}
      showSec('done');
      setTimeout(() => {
        try {
          if (((location.hash || '') === '#/home' || (location.hash || '') === '') && document.getElementById('sec-done')) showSec(state.online ? 'idle' : 'offline');
        } catch (e) {}
      }, 4000);
    }
  } catch (e) {}
}
/* r82 (b): pin display coordinates — the matched order's real restaurant /
   home coords win over the stop's own lat/lng (the optimized-route path
   can carry snapped/road coords), and the stop falls back to its own
   coords when no order is matched. Display-only: navigation still uses
   the true coords from getOrderedStops. */
function stopDisplayCoords(s) {
  try {
    const dc = s && s.order ? deliveryCoords(s.order, s.type) : null;
    if (dc && dc.lat != null && dc.lng != null) return { lat: +dc.lat, lng: +dc.lng };
  } catch (e) {}
  return (s && s.lat != null && s.lng != null) ? { lat: +s.lat, lng: +s.lng } : null;
}
/* r82 (b): spread stops that would land on top of each other (same coords
   within ~39 m) so every pin stays distinguishable. Golden-angle offsets
   (~50 m) spread evenly; distinct stops are untouched. */
function spreadStopCoords(stops) {
  const placed = [];
  return (stops || []).map(s => {
    const base = stopDisplayCoords(s);
    if (!base) return { stop: s, lat: null, lng: null };
    let lat = base.lat, lng = base.lng, n = 0;
    while (placed.some(p => p.lat != null && Math.abs(p.lat - lat) < 0.00035 && Math.abs(p.lng - lng) < 0.00035)) {
      n++;
      const ang = (n * 2.39996) % (Math.PI * 2);
      lat = base.lat + Math.sin(ang) * 0.00045;
      lng = base.lng + Math.cos(ang) * 0.00045;
      if (n > 8) break;
    }
    placed.push({ lat, lng });
    return { stop: s, lat, lng };
  });
}

// Real order statuses: ready -> picked_up -> on_way -> delivered.
// After "Reached restaurant" the status stays 'ready' — the timeline tells the steps apart.
function hasTimelineEvent(d, event) {
  const tl = Array.isArray(d.timeline) ? d.timeline : [];
  return tl.some(t => String(t.status || t.event || '').toLowerCase() === event);
}
function stepIndex(d) {
  const s = String(d.status || '').toLowerCase();
  if (s === 'on_way') return 3;
  if (s === 'picked_up') return 2;
  if (s === 'ready') return hasTimelineEvent(d, 'arrived_restaurant') ? 1 : 0;
  return 0;
}

// Step endpoints and their HTTP methods (per the backend contract).
const STEPS = {
  'arrived-restaurant': { method: 'PUT', suffix: '/arrived-restaurant' },
  'picked-up': { method: 'PUT', suffix: '/picked-up' },
  'arrived-customer': { method: 'PUT', suffix: '/arrived-customer' },
  'complete': { method: 'POST', suffix: '/complete' },
};

// Group active deliveries by trip_id for trip UI
function groupByTrip(deliveries) {
  const trips = [];
  const singles = [];
  const byTrip = {};
  for (const d of deliveries) {
    if (d.trip_id) {
      if (!byTrip[d.trip_id]) {
        byTrip[d.trip_id] = [];
        trips.push(byTrip[d.trip_id]);
      }
      byTrip[d.trip_id].push(d);
    } else {
      singles.push(d);
    }
  }
  return { trips, singles };
}

// Premium trip timeline: Restaurant 1 → Restaurant 2 → Customer
// Designed for "On the Way" — clean, minimal, world-class
function tripCard(orders) {
  if (!orders.length) return '';
  const tripId = orders[0].trip_id;
  // Finished pickups first (original order), then pending pickups fastest.
  const isDoneOrder = o => ['picked_up', 'on_way', 'delivered'].includes(String(o.status).toLowerCase());
  const sorted = [...orders.filter(isDoneOrder), ...orderTripPickups(orders.filter(o => !isDoneOrder(o)))];
  const pickedUp = sorted.filter(o => ['picked_up', 'on_way', 'delivered'].includes(String(o.status).toLowerCase())).length;
  const total = sorted.length;
  const allPickedUp = pickedUp === total;
  const customer = sorted[0].customer_name || 'Customer';
  const addr = [sorted[0].addr_label, sorted[0].line1, sorted[0].city].filter(Boolean).join(', ');
  const payout = tripPayoutTotal(sorted); /* r80: one payout per trip — rider_payout_paise does not exist in the detail response, and summing per-order trip payouts would double a trip. */

  // Timeline stops: each restaurant + final customer
  const stops = sorted.map((o, i) => {
    const st = String(o.status).toLowerCase();
    const done = ['picked_up', 'on_way', 'delivered'].includes(st);
    const isNext = !done && sorted.slice(0, i).every(x => ['picked_up', 'on_way', 'delivered'].includes(String(x.status).toLowerCase()));
    const rname = o.restaurant_name || 'Restaurant';
    const raddr = [o.restaurant_address].filter(Boolean).join('');
    return `<div class="tl-stop ${done ? 'done' : ''} ${isNext ? 'next' : ''}">
      <div class="tl-dot">${done ? '✓' : ''}</div>
      <div class="tl-body">
        <div class="tl-name">${esc(rname)}</div>
        ${raddr ? `<div class="tl-addr">${esc(raddr)}</div>` : ''}
        ${isNext ? '<div class="tl-action">Head here now · ask staff for pickup OTP</div>' : ''}
      </div>
    </div>${i < sorted.length - 1 ? '<div class="tl-line"></div>' : ''}`;
  }).join('');

  // Customer stop (final)
  const custStop = `<div class="tl-line"></div>
    <div class="tl-stop customer ${allPickedUp ? 'next' : ''}">
      <div class="tl-dot">${allPickedUp ? '' : ''}</div>
      <div class="tl-body">
        <div class="tl-name">${esc(customer)}</div>
        <div class="tl-addr">${esc(addr)}</div>
        ${allPickedUp ? '<div class="tl-action">Deliver here</div>' : '<div class="tl-addr">Waiting for pickups…</div>'}
      </div>
    </div>`;

  return `<div class="trip-timeline" data-trip="${esc(tripId)}">
    <div class="tt-head">
      <span class="tt-title">On the way · ${total} stops</span>
      ${payout ? `<span class="tt-payout">₹${(payout/100).toFixed(0)}</span>` : ''}
    </div>
    <div class="tt-progress"><div class="tt-bar" style="transform:scaleX(${total ? (pickedUp / total).toFixed(3) : 0})"></div></div>
    <div class="tl">${stops}${custStop}</div>
  </div>`;
}

function activeCard(d) {
  const id = d.id;
  const step = stepIndex(d);
  const rest = d.restaurant_name || 'Restaurant';
  const cust = d.customer_name || 'Customer';
  const cphone = d.customer_phone || '';
  const rphone = d.restaurant_phone || '';
  const addr = [d.addr_label, d.line1, d.line2, d.city].filter(Boolean).join(', ');
  const restAddr = d.rest_address || '';
  const earn = d.trip_payout_paise != null ? Number(d.trip_payout_paise) : (d.payout_paise != null ? Number(d.payout_paise) : null);

  // 4-step progress: Reached → Picked up → On the way → Delivered
  const steps = ['Reached', 'Picked up', 'On the way', 'Delivered'];
  const progressHtml = steps.map((s, i) => {
    const cls = i < step ? 'done' : (i === step ? 'current' : 'upcoming');
    const dot = i < step ? '✓' : (i === step ? '●' : '○');
    return `<div class="ap-step ${cls}"><span class="ap-dot">${dot}</span><span class="ap-label">${s}</span></div>${i < 3 ? '<div class="ap-line"></div>' : ''}`;
  }).join('');

  const missionHeads = [
    { t: 'Head to ' + rest, s: 'Go to the restaurant and mark when you arrive.' },
    { t: 'Pick up the order', s: 'Collect the food from ' + rest + '.' },
    { t: 'Head to ' + cust, s: 'Deliver the order to the customer.' },
    { t: 'Complete the delivery', s: 'Ask for the OTP and finish the trip.' },
  ];
  const mh = missionHeads[step] || missionHeads[0];

  let action = '';
  if (step === 0) {
    action = `<button class="btn accept ap-nav" data-navrest="${esc(id)}">Navigate to Restaurant</button>
      <div style="height:8px"></div>
      <button class="btn ghost" data-reached="${esc(id)}">Reached Restaurant</button>`;
  } else if (step === 1) {
    const photo = state.pickupPhotos[id];
    action = `
      <div class="field"><label for="pickup-otp-${esc(id)}">Pickup OTP (ask the restaurant)</label>
      <input class="input otp" id="pickup-otp-${esc(id)}" inputmode="numeric" maxlength="4" placeholder="••••" autocomplete="off"></div>
      <label class="photopick-label" for="photo-${esc(id)}">${I.camera} ${photo ? 'Retake pickup photo (required)' : 'Take pickup photo (required)'}</label>
      <input type="file" class="photopick" id="photo-${esc(id)}" accept="image/*" capture="camera" data-photo="${esc(id)}">
      ${photo ? `<img class="photo-preview" src="${photo}" alt="Pickup photo preview">` : ''}
      <button class="btn accept ap-nav" data-picked="${esc(id)}">${I.check} Picked up — head to customer</button>`;
  } else if (step === 2) {
    action = `<button class="btn accept ap-nav" data-navcust="${esc(id)}">Navigate to Customer</button>
      <div style="height:8px"></div>
      <button class="btn ghost" data-arrived-cust="${esc(id)}">Reached Customer</button>`;
  } else {
    const isCod = String(d.payment_method || '').toLowerCase() === 'cod' && String(d.payment_status || '') === 'pending';
    action = `
      ${isCod ? `
      <div class="cod-hero">
        <div class="ch-label">💵 Collect cash from customer</div>
        <div class="ch-value">${fmtRs(d.total_paise)}</div>
        <div class="ch-sub">Count it, then tick the box below.</div>
      </div>
      <div class="codbox">
        <label class="cashcheck"><input type="checkbox" id="cash-${esc(id)}"> I have collected the cash</label>
      </div>` : ''}
      <div class="field"><label for="otp-${esc(id)}">Delivery OTP (ask the customer)</label>
      <input class="input otp" id="otp-${esc(id)}" inputmode="numeric" maxlength="6" placeholder="••••••" autocomplete="off"></div>
      <button class="btn accept ap-nav" data-done="${esc(id)}">${I.check} Delivered</button>`;
  }

  return `
  <div class="dcard active-premium">
    <div class="ap-top">
      <div class="ap-status"><span class="ap-pulse"></span><span class="ap-active">ACTIVE</span><span class="ap-order">#${esc(String(id).slice(-4))}</span></div>
      ${earn != null ? `<div class="ap-payout">${fmtRs(earn)}</div>` : ''}
    </div>
    <div class="ap-rest">${esc(rest)}</div>
    <div class="ap-mission">${esc(mh.t)}</div>
    <div class="ap-progress">${progressHtml}</div>
    <div class="ap-route">
      <div class="ap-stop">
        <span class="rt-dot pick"></span>
        <div class="rt-tx"><div class="rt-k">Pickup</div><div class="rt-v">${esc(rest)}</div>${restAddr ? `<div class="rt-a">${esc(restAddr)}</div>` : ''}</div>
      </div>
      <div class="ap-stop">
        <span class="rt-dot drop"></span>
        <div class="rt-tx"><div class="rt-k">Drop</div><div class="rt-v">${esc(cust)}</div>${addr ? `<div class="rt-a">${esc(addr)}</div>` : ''}</div>
      </div>
    </div>
    <div class="callrow">
      ${cphone ? `<a class="callbtn" href="tel:${esc(String(cphone).replace(/\D/g, ''))}">${I.phone} Call customer</a>` : ''}
      ${rphone ? `<a class="callbtn" href="tel:${esc(String(rphone).replace(/\D/g, ''))}">${I.phone} Call restaurant</a>` : ''}
    </div>
    <div class="quickrow" data-oid="${esc(d.id)}">
      <button class="qreply" data-msg="I'm outside">I'm outside</button>
      <button class="qreply" data-msg="On my way">On my way</button>
      <button class="qreply" data-msg="5 mins away">5 mins away</button>
    </div>
    <div class="step-action">${action}</div>
  </div>`;
}

function activeListHash() {
  return (state.active || []).map(d => [
    d.id, d.status, d.restaurant_name, d.customer_name, d.customer_phone,
    d.restaurant_phone, d.addr_label, d.line1, d.line2, d.city,
    d.payout_paise, d.payment_method,
    JSON.stringify((d.items || []).map(it => [it.qty, it.name_snapshot])),
    JSON.stringify(d.timeline || [])
  ].join(':')).join('|');
}

function paintActiveList() {
  const list = $('#active-list');
  if (!list) return;
  const key = activeListHash();
  if (list.dataset.k === key) return;
  list.dataset.k = key;
  if (!state.active.length) {
    list.innerHTML = `<div class="empty">${I.truck}<p><b>No active deliveries.</b></p><p>Accepted orders will show up here with step-by-step actions.</p></div>`; /* r96: offers arrive on Home automatically — no Trips list to link to */
    return;
  }
  // Group trips: summary card per trip + individual actionable cards
  const { trips, singles } = groupByTrip(state.active);
  const tripHtml = trips.map(tripCard).join('');
  // For trip orders, show individual cards too (for actions), but mark them as part of trip
  const tripOrderIds = new Set();
  trips.forEach(t => t.forEach(o => tripOrderIds.add(o.id)));
  const tripOrdersHtml = state.active.filter(d => tripOrderIds.has(d.id)).map(activeCard).join('');
  const singleHtml = singles.map(activeCard).join('');
  list.innerHTML = tripHtml + tripOrdersHtml + singleHtml;

  $$('#active-list [data-navrest]').forEach(btn => {
    btn.onclick = () => {
      /* r93: in-app navigation to THIS order's restaurant — never leaves the app. */
      const o = (state.active || []).find(x => String(x.id) === String(btn.getAttribute('data-navrest')));
      if (!o) { toast('No address for this stop', 'err'); return; }
      navigateInApp({ order: o, type: 'pickup' });
    };
  });
  $$('#active-list [data-reached]').forEach(btn => {
    btn.onclick = () => stepAction(btn.getAttribute('data-reached'), 'arrived-restaurant', undefined, btn, 'Marking reached…');
  });
  $$('#active-list .qreply').forEach(btn => {
    btn.onclick = async () => {
      const oid = btn.closest('.quickrow').dataset.oid;
      const msg = btn.dataset.msg;
      btn.disabled = true;
      try {
        await api('/api/rider/quick-msg', { method: 'POST', body: { order_id: oid, msg } });
        toast('✓ Sent: "' + msg + '"');
      } catch (e) { toast('Failed to send', 'err'); }
      btn.disabled = false;
    };
  });
  $$('#active-list [data-picked]').forEach(btn => {
    btn.onclick = () => {
      const id = btn.getAttribute('data-picked');
      // Pickup photo is required: block confirm until one is attached.
      if (!state.pickupPhotos[id]) {
        toast('Please take a pickup photo first — it is required.', 'err');
        const inp = $('#photo-' + CSS.escape(id));
        if (inp) inp.focus();
        return;
      }
      const otpInput = document.getElementById('pickup-otp-' + id);
      const otp = otpInput ? otpInput.value.trim() : '';
      stepAction(id, 'picked-up', { photo: state.pickupPhotos[id], pickup_otp: otp }, btn, 'Confirming pickup…');
    };
  });
  $$('#active-list [data-navcust]').forEach(btn => {
    btn.onclick = () => {
      /* r93: in-app navigation to THIS order's customer — never leaves the app. */
      const o = (state.active || []).find(x => String(x.id) === String(btn.getAttribute('data-navcust')));
      if (!o) { toast('No address for this stop', 'err'); return; }
      navigateInApp({ order: o, type: 'drop' });
    };
  });
  $$('#active-list [data-arrived-cust]').forEach(btn => {
    btn.onclick = () => stepAction(btn.getAttribute('data-arrived-cust'), 'arrived-customer', undefined, btn, 'Marking reached…');
  });
  $$('#active-list [id^="cash-"]').forEach(chk => {
    // Satisfying confirm: the cash ticket glows green once the rider ticks it.
    chk.onchange = () => {
      const box = chk.closest('.codbox');
      if (box) box.classList.toggle('collected', chk.checked);
    };
  });
  $$('#active-list [data-done]').forEach(btn => {
    btn.onclick = () => {
      const id = btn.getAttribute('data-done');
      const otp = ($('#otp-' + CSS.escape(id)) || {}).value || '';
      if (!String(otp).trim()) { toast('Enter the delivery OTP from the customer.', 'err'); return; }
      const d = (state.active || []).find(x => String(x.id) === String(id)) || {};
      const isCod = String(d.payment_method || '').toLowerCase() === 'cod' && String(d.payment_status || '') === 'pending';
      const body = { otp: String(otp).trim() };
      if (state.deliveryPhotos[id]) body.delivery_photo = state.deliveryPhotos[id];
      if (isCod) {
        const chk = $('#cash-' + CSS.escape(id));
        if (!chk || !chk.checked) {
          toast('Please confirm you collected ' + fmtRs(d.total_paise) + ' in cash.', 'err');
          return;
        }
        body.cash_confirmed = true;
        body.cash_amount_paise = Number(d.total_paise || 0);
      }
      stepAction(id, 'complete', body, btn, 'Completing…');
    };
  });
  $$('#active-list [data-delphoto]').forEach(inp => {
    inp.onchange = () => {
      clearCapturePending(); // a photo was actually chosen — the tab survived
      const did = inp.getAttribute('data-delphoto');
      resizePhoto(inp.files && inp.files[0], 900, 0.72, (url) => {
        state.deliveryPhotos[did] = url;
        persistPhoto('delphoto', did, url);
        // Show the preview in place — no full list re-render, so the typed OTP survives.
        const prev = $('#delphoto-prev-' + CSS.escape(did));
        if (prev) prev.innerHTML = `<img class="photo-preview" src="${esc(url)}" alt="Delivery photo preview">`;
        toast('Delivery photo attached', 'ok');
      });
    };
  });
  $$('#active-list [data-photo]').forEach(inp => {
    inp.onchange = () => handlePhoto(inp.getAttribute('data-photo'), inp.files && inp.files[0]);
  });
}

/* r93: after a stop completes, navigation follows the trip's stop sequence
   (Uber Nav model). The app automatically shows where to go next — route +
   destination + ETA update, no re-tap, no leaving the app. Only when
   navigation is already active (the rider tapped Navigate); otherwise the
   rider stays put and taps Navigate when ready. If the trip is done (no
   next stop) navigation ends instead of moving — and the hash is NOT
   changed, so a just-fired celebration overlay stays visible. */
function autoAdvanceNavigation() {
  try {
    if (!navActive && !state._navRequested) return;
    try { resetNavUI(); } catch (e) {} /* r100: stage changed — the old leg's turn bar clears before the new leg starts */
    const next = getNextStop();
    if (!next) { exitNavigation(); return; }
    state._navRequested = true;
    if ((location.hash || '') === '#/maps') {
      startNavigation();
    } else {
      location.hash = '#/maps';
      setTimeout(() => { try { if ((navActive || state._navRequested) && getNextStop()) startNavigation(); } catch (e) {} }, 1500);
    }
  } catch (e) {}
}
async function stepAction(id, step, body, btn, busyText) {
  // r77: auto-arrive calls stepAction with no button — guard so the call still runs.
  btn = btn || { disabled: false, innerHTML: '', classList: { add() {}, remove() {} } };
  const doneOrder = (state.active || []).find(x => String(x.id) === String(id)) || null;
  const doneTripId = doneOrder && doneOrder.trip_id;
  const hadAddon = (state.tripPay || []).length > 1;
  btn.disabled = true;
  const old = btn.innerHTML;
  btn.innerHTML = esc(busyText || 'Working…');
  const cfg = STEPS[step] || { method: 'POST', suffix: '/' + step };
  try {
    const data = await api('/api/rider/deliveries/' + encodeURIComponent(id) + cfg.suffix, { method: cfg.method, body });
    /* r97: on arrival the app states the destination NAME ("You have
       arrived at Home") — the rider must know where he is dropping off. */
    const _arrName = doneOrder ? (step === 'arrived-restaurant' ? (doneOrder.restaurant_name || 'the restaurant') : (doneOrder.addr_label || doneOrder.customer_name || 'the customer')) : null;
    const msgs = {
      'arrived-restaurant': _arrName ? 'You have arrived at ' + _arrName + '. Pick up the order!' : 'Marked reached. Pick up the order!',
      'picked-up': 'Picked up. Head to the customer!',
      'arrived-customer': _arrName ? 'You have arrived at ' + _arrName + '. Ask for the delivery OTP!' : 'Reached customer. Ask for the delivery OTP!',
      'complete': 'Delivered!',
    };
    /* r82 (M5): the payout toast is computed AFTER loadActive() below, so
       it only names the payout when the whole TRIP finished — the backend
       stores the full trip payout on every order row, so toasting it per
       order congratulated the rider twice for one trip's pay. */
    let msg = msgs[step] || 'Done';
    delete state.pickupPhotos[id];
    delete state.deliveryPhotos[id];
    clearPersistedPhoto('pickup', id);
    clearPersistedPhoto('delphoto', id);
    await loadActive();
    try { resetNavUI(); } catch (e) {} /* r100: stage changed — the old leg's turn bar/route/ETA clear now, before auto-advance starts the new leg */
    /* r82 (M5): see above — the payout toast fires here, once the fresh
       active list says whether the trip is done. */
    if (step === 'complete' && data && data.payout_paise != null) {
      const tripDone = !(doneTripId && (state.active || []).some(x => String(x.trip_id) === String(doneTripId)));
      toast(tripDone ? 'Delivered! You earned ' + fmtRs(data.payout_paise) + '.' : msg, 'ok');
    } else {
      toast(msg, 'ok');
    }
    paintActiveList();
    try { refreshTripUI(); } catch (e) {} /* r81: Maps panels/pins advance with the step too */
    state.earnData = null; /* r80: the just-completed payout must appear in Trips "Completed today" — never serve the pre-completion cache. */
    // r77: in trip mode the Home sheet advances to the next stop; on
    // completion of a whole trip the celebration overlay fires.
    if (state.tripMode) {
      if ((location.hash || '') === '#/home' || (location.hash || '') === '') paintTripSheet();
      if (step === 'complete' && doneOrder) {
        const tripStillActive = !!(doneTripId && (state.active || []).some(x => String(x.trip_id) === String(doneTripId)));
        const anyActive = (state.active || []).length > 0;
        if (!tripStillActive) {
          const tp = (state.tripPay || []).find(t => doneTripId && String(t.tripId) === String(doneTripId));
          const pay = (data && data.payout_paise != null) ? Number(data.payout_paise) : (tp ? Number(tp.payout_paise) : null);
          state.lastCelebration = { payout_paise: pay, breakdown: tp ? tp.breakdown : null, customer: doneOrder.customer_name, hadAddon: hadAddon, orderId: doneOrder.id };
          if (pay != null) showCelebration(pay, tp ? tp.breakdown : null, doneOrder.customer_name, hadAddon);
          if (!anyActive) { state.tripMode = false; document.body.classList.remove('tripmode'); state.tripPay = []; }
          else {
            state.tripPay = (state.tripPay || []).filter(t => String(t.tripId) !== String(doneTripId));
            if ((location.hash || '') === '#/home' || (location.hash || '') === '') paintTripSheet();
          }
        }
      }
    }
    // r93: auto-advance navigation to the next stop after a stop completes
    // (pickup / delivery / arrived) — Uber Nav model: the app automatically
    // shows where to go next, no re-tap, no leaving the app. The trip-mode
    // skip is gone: the trip sheet stays one tap away (Home tab) and the
    // next stop stays visible on the Maps bottom card. autoAdvanceNavigation
    // only moves when navigation is already active (the rider tapped
    // Navigate); otherwise the rider stays put and taps Navigate when ready.
    // If the trip is done it ends navigation instead of moving.
    if (step === 'picked-up' || step === 'arrived-restaurant' || step === 'arrived-customer' || step === 'complete') {
      autoAdvanceNavigation();
    }
  } catch (e) {
    toast(e.message, 'err');
    // r77: a wrong OTP shakes the boxes in the trip sheet (wrong-code text only
    // when the backend actually complains about the code).
    if (state.tripMode && /otp|code/i.test(e.message || '')) {
      if (step === 'picked-up') otpError('pickup', id);
      else if (step === 'complete') otpError('delivery', id);
    }
    btn.disabled = false;
    btn.innerHTML = old;
  }
}

function handlePhoto(id, file) {
  if (!file) return;
  clearCapturePending(); // a photo was actually chosen — the tab survived
  const reader = new FileReader();
  reader.onload = () => {
    const img = new Image();
    img.onload = () => {
      // downscale so the upload stays small
      const max = 1024;
      let w = img.width, h = img.height;
      if (Math.max(w, h) > max) {
        const k = max / Math.max(w, h);
        w = Math.round(w * k); h = Math.round(h * k);
      }
      const c = document.createElement('canvas');
      c.width = w; c.height = h;
      c.getContext('2d').drawImage(img, 0, 0, w, h);
      const url = c.toDataURL('image/jpeg', 0.7);
      state.pickupPhotos[id] = url;
      persistPhoto('pickup', id, url);
      // Update the preview in place — no full list re-render, so a delivery
      // OTP typed into any card survives attaching the photo.
      try {
        const selId = CSS.escape(id);
        const input = document.querySelector('#active-list #photo-' + selId);
        const action = input ? input.closest('.step-action') : null;
        if (action) {
          const label = action.querySelector('label.photopick-label');
          if (label) label.innerHTML = I.camera + ' Retake pickup photo (required)';
          let prev = action.querySelector('.photo-preview');
          if (!prev) {
            prev = document.createElement('img');
            prev.className = 'photo-preview';
            prev.alt = 'Pickup photo preview';
            input.after(prev);
          }
          prev.src = url;
        } else {
          paintActiveList(); /* card not on screen — fallback to rebuild */
        }
      } catch (e) { paintActiveList(); }
      toast('Photo attached', 'ok');
    };
    img.onerror = () => toast('Could not read that photo.', 'err');
    img.src = reader.result;
  };
  reader.onerror = () => toast('Could not read that photo.', 'err');
  reader.readAsDataURL(file);
}

/* r81: Maps stops panel + bottom order card — top-level now so refreshTripUI
   (and the post-restore repaint) can call it; it used to live inside
   renderMaps and only ran once, 1 s after the tab opened, so a restore
   that landed later left the bottom card (and its Navigate button) hidden
   until the 30 s timer. Sig-guarded so the 2.5 s refresh never rebuilds
   the Navigate button while the rider is mid-tap. */
/* r106: the current stop's order details — order number, dish list with
   quantities, the amount to collect (COD, delivery stops) and the payout.
   The items ride on the active row already (loadActive fetches full detail
   per delivery, incl. order_items); when the detail fetch failed the row
   has no items and the dish list is hidden, never invented. Shared by the
   Maps expanded bar AND the Home trip sheet — the same block in both, so
   the rider never leaves the map to see what he is carrying. */
function orderDetailsHtml(o, nextType) {
  try {
    if (!o) return '';
    const isCod = String(o.payment_method || '').toLowerCase() === 'cod' && String(o.payment_status || '') === 'pending';
    const pay = offerPayPaise(o);
    const items = Array.isArray(o.items) ? o.items : [];
    const dishes = items.length ? `<div class="od-dishes">${items.map(it => `<div class="od-dish"><span class="od-qty">${Number(it.qty || 1)}&times;</span><span class="od-name">${esc(it.name_snapshot || 'Dish')}</span></div>`).join('')}</div>` : '';
    const rows = [];
    if (nextType === 'drop' && isCod) rows.push(`<div class="od-row"><span>Collect cash</span><b>${fmtRs(o.total_paise)}</b></div>`);
    else if (nextType === 'drop') rows.push(`<div class="od-row"><span>Payment</span><b>Prepaid</b></div>`);
    /* r109: no "Order total" row — the rider must never see the customer's full bill (price visibility: rider sees pay rate + items + COD collect only). */
    if (pay != null) rows.push(`<div class="od-row"><span>Payout (this order)</span><b>+ ${fmtRs(pay)}</b></div>`);
    return `<div class="od-block"><div class="od-num">Order #${esc(String(o.order_number || '').trim() || String(o.id).slice(-4))}</div>${dishes}<div class="od-rows">${rows.join('')}</div></div>`;
  } catch (e) { return ''; }
}
/* r106: the bottom bar's figures come from the LIVE navigation (the turn
   card's navEtaInfo + the drawn road route's total), not the backend's
   frozen eta_at — the r105 bar showed the backend ETA while the turn
   card counted down live. Returns null off-nav (or with no live minutes),
   so the backend ETA still covers the pre-nav state. */
function liveNavEta() {
  try {
    /* r106: module-level navActive only — window._navActive is set at
       startNavigation entry, before the route lands, when navEtaInfo is
       still the previous leg's (or null); the bar must show the backend
       ETA until a route is actually drawn. (The r103 bottom-bar test sets
       only window._navActive and expects the backend ETA.) */
    if (!navActive || !navEtaInfo) return null;
    let min = (navEtaInfo.remMin != null) ? navEtaInfo.remMin : null;
    /* The etaTxt parse is a safety net only for a 'N min' time string —
       the fallback branch's etaTxt is a DISTANCE ('4.4 km'), which
       parseInt would misread as minutes. */
    if (min == null && navEtaInfo.etaTxt && /^\d+\s*min/.test(navEtaInfo.etaTxt)) { const _m = parseInt(navEtaInfo.etaTxt, 10); if (isFinite(_m)) min = _m; }
    if (min == null) return null;
    const totalKm = (state._navRouteTotalM != null && state._navRouteTotalM > 0) ? state._navRouteTotalM / 1000 : null;
    const arr = (min > 0) ? arrivalClockText(min) : null;
    const etaTxt = (min <= 0) ? 'Arriving now' : (navEtaInfo.etaTxt || fmtEtaMin(min));
    return { label: etaTxt, min: min, etaTxt: etaTxt, distTxt: navEtaInfo.distTxt || '', totalKm: totalKm,
      barTxt: (min <= 0) ? 'Arriving now' : ((arr ? arr + ' arrival \u00b7 ' : '') + fmtEtaMin(min) + (totalKm != null ? ' \u00b7 ' + totalKm.toFixed(1) + ' km total' : '')) };
  } catch (e) { return null; }
}
function updateMapsPanels() {
  try {
    const stops = getOrderedStops();
    const next = getNextStop();
    const eta = liveNavEta() || nextStopEtaInfo(); /* r106: live nav figures first (r105: the bar showed the backend ETA while the turn card counted down); the backend ETA covers the pre-nav state */
    const wrapEl = document.getElementById('maps-wrap');
    const sig = stops.map(s => ((s.orderIds || [s.orderId]).join('+')) + ':' + s.type + ':' + isStopDone(s)).join('|')
      + '#' + (next && next.order ? String(next.order.id) + ':' + next.type : 'none')
      + '#' + (window._navActive ? 'nav' : 'idle')
      + '#' + (eta ? eta.label + ':' + eta.min + ':' + (eta.totalKm != null ? eta.totalKm.toFixed(2) : '') : 'noeta') /* r106: a changing road total repaints the bar too */
      + '#' + (state._mapsOrderExpanded ? 'exp' : 'col') + '#' + (next && next.order && Array.isArray(next.order.items) ? 'items' + next.order.items.length : 'noitems'); /* r106: expanding (or the items landing) repaints the bar with the order details */
    /* r103: full-screen map — the turn card + trip bar are overlays, so the
       floating controls move clear of them (stops/status below the turn
       card, loc-line above the bottom bar). Set before the sig early-return:
       the toggles derive from the sig's own inputs, so they never go stale. */
    if (wrapEl) {
      wrapEl.classList.toggle('has-tripbar', !!(next && next.order));
      wrapEl.classList.toggle('nav-turn-on', !!window._navActive);
      wrapEl.classList.toggle('tripbar-expanded', !!state._mapsOrderExpanded);
    }
    if (wrapEl && wrapEl.dataset.panelsSig === sig) return;
    if (wrapEl) wrapEl.dataset.panelsSig = sig;
    const curIdx = next ? stops.findIndex(s => s.orderId === (next.order && next.order.id) && s.type === next.type) : -1;
    // Right-side stops list
    const sp = document.getElementById('rmaps-stops');
    if (sp) {
      if (stops.length > 0) {
        sp.innerHTML = stops.map((s, i) => {
          const done = curIdx >= 0 && i < curIdx;
          const cur = i === curIdx;
          const label = s.type === 'pickup' ? 'Pickup' : 'Drop';
          return `<div class="rmaps-stop ${cur ? 'cur' : ''} ${done ? 'done' : ''}">` +
            `<span class="rmaps-stop-n">${done ? '✓' : (i + 1)}</span>` +
            `<span class="rmaps-stop-l">${label}</span></div>`;
        }).join('');
        sp.style.display = '';
      } else sp.style.display = 'none';
    }
    // Bottom order card: restaurant + customer details
    const oc = document.getElementById('rmaps-order');
    if (oc) {
      if (next && next.order) {
        const o = next.order;
        const isPickup = next.type === 'pickup';
        const name = isPickup ? (o.restaurant_name || o.restaurant || 'Restaurant') : (o.addr_label || o.customer_name || 'Customer');
        const addr = isPickup ? shortRawAddress(o.restaurant_address || o.pickup_address || '') : (shortAddress(o) || shortRawAddress(o.address || '')); /* r98: short readable address, both branches */
        /* r103: the bottom bar carries arrival time + minutes + total
           distance (Apple Maps: "2:16 arrival · 20 min · 16 mi") — the
           same figures the trip card showed, now as a compact bar over
           the full-screen map. Tap the bar to expand the full sheet
           (Navigate / Trip sheet / Share ETA). */
        const _td103 = tripDistanceKm();
        const _arr103 = (eta && eta.min > 0) ? arrivalClockText(eta.min) : null;
        const _etaTxt103 = eta ? (eta.min <= 0 ? 'Arriving now' : (_arr103 ? _arr103 + ' arrival · ' : '') + fmtEtaMin(eta.min) + (_td103 != null ? ' · ' + _td103.toFixed(1) + ' km total' : '')) : '';
        oc.innerHTML =
          `<div class="rmaps-ord-main">` +
            `<div class="rmaps-ord-row hl">` +
              `<span class="rmaps-ord-ico">${isPickup ? '📦' : '🏠'}</span>` +
              `<div><div class="rmaps-ord-lbl">${isPickup ? 'Pickup' : 'Drop-off'} · ${esc(name)}</div>` +
              (addr ? `<div class="rmaps-ord-addr">${esc(addr)}</div>` : '') +
              (eta ? `<div class="rmaps-order-eta">${_etaTxt103}</div>` : '') + `</div></div>` +
            (window._navActive ? `<button class="nav-share-eta rmaps-share" id="rmaps-share-eta" type="button">\u2197 Share ETA</button>` : '') +
          `</div>` +
          (state._mapsOrderExpanded ? orderDetailsHtml(o, next.type) : '') + /* r106: the current stop's order details ride with the expanded bar — never a separate screen away from the map */
          `<div class="rmaps-ord-actions">` +
            (window._navActive ? '' : `<button class="btn" id="rmaps-nav-one" style="margin-top:10px;width:100%">Navigate</button>`) + /* r97: no second Navigate button while navigation is running */
            `<button class="btn ghost" id="rmaps-trip-sheet" style="margin-top:10px;width:100%">Trip sheet \u2192</button>` +
          `</div>` +
          `<div class="rmaps-ord-more">Tap for details \u2304</div>`;
        oc.style.display = '';
        oc.onclick = (e) => { try { if (e && e.target && e.target.closest && e.target.closest('button')) return; toggleMapsOrderExpanded(); updateMapsPanels(); /* r106: the expanded bar carries the order details — repaint at once, the sig carries the expanded flag */ } catch (err) {} }; /* r103: tap the bar to expand the full sheet */
        const nb = document.getElementById('rmaps-nav-one');
        if (nb) nb.onclick = () => { try { navigateInApp(); } catch (e) { toast('Could not start navigation', 'err'); } };
        /* r96: Share ETA on the nav bottom bar — the live ETA as shareable
           text (navigator.share, else clipboard, else a toast). No link
           invented, the rider has no customer track link. */
        const sh = document.getElementById('rmaps-share-eta');
        if (sh) sh.onclick = () => { try { shareEta(); } catch (e) {} };
        const tsb = document.getElementById('rmaps-trip-sheet');
        if (tsb) tsb.onclick = () => { try { location.hash = '#/home'; } catch (e) {} }; /* r103: the full trip sheet (OTP, Start, calls) lives on Home */
      } else { oc.style.display = 'none'; try { setMapsOrderExpanded(false); } catch (e) {} } /* r103: no trip, no bar */
    }
    // Show turn bar when navigating
    const th = document.getElementById('nav-turn-card');
    if (th) th.style.display = (window._navActive ? '' : 'none');
  } catch (e) {}
}
/* r81: signature of the Home trip sheet's current stop — refreshTripUI only
   rebuilds the sheet when this changes, so OTP digits being typed survive. */
function tripSheetSig() {
  try {
    const next = getNextStop();
    if (!next || !next.order) return 'done';
    const eta = nextStopEtaInfo();
    return String(next.order.id) + ':' + next.type + ':' + stepIndex(next.order) + ':' + (getOrderedStops() || []).length + ':' + currentTripPayTotal();
    /* r98: eta.min is OUT of the signature — it ticks every minute, and
       every tick rebuilt the sheet and wiped OTP digits mid-typing.
       The ETA text updates targeted instead (paintEtaLine, below). */
  } catch (e) { return 'done'; }
}
/* r81: repaint whatever trip UI is currently mounted, after active data
   changes (restore, poll tick, step). Without this, a restore that landed
   after the tab rendered left the maps pin-less and card-less until the
   30 s timer — the R6/R7 failure. */
/* r102: refresh the turn card the moment the stage advances — the r101
   Maps page kept showing leg 1's card while the sheet had already moved to
   pickup 2, because the stage changed OUTSIDE this session (a driver-entered
   OTP via API) and only a Start tap re-ran navigation. The 2.5 s poll
   re-fetches active detail (loadActive -> refreshTripUI), so this runs
   there: when navigation is live on the Maps page and the current stop no
   longer matches the stop the turn card was drawn for, clear the old leg
   and auto-advance to the new one. On other tabs the Maps resume on entry
   handles it — never yank the rider across tabs. */
function navCardStopKey() {
  try {
    const n = getNextStop();
    return (n && n.order) ? (String(n.order.id) + ':' + n.type) : 'none';
  } catch (e) { return 'none'; }
}
function syncNavToCurrentStop() {
  try {
    if ((location.hash || '') !== '#/maps') return;
    if (!(navActive || state._navRequested)) return;
    if (_navStarting) return;
    const key = navCardStopKey();
    if (!key || key === 'none') return;
    if (state._navCardStopKey && state._navCardStopKey !== key) {
      try { resetNavUI(); } catch (e) {}
      state._navCardStopKey = null;
      try { autoAdvanceNavigation(); } catch (e) {}
    }
  } catch (e) {}
}
function refreshTripUI() {
  try {
    const h = location.hash || '';
    if ((h === '#/home' || h === '') && document.getElementById('home-sheet')) {
      if (state.tripMode && (state.active || []).length) {
        const sig = tripSheetSig();
        if (state._tripSheetSig !== sig) {
          state._tripSheetSig = sig;
          paintTripSheet();
          showSec('trip');
        }
        try { renderMiniMapStops(); } catch (e) {}
        try { paintEtaLine(); } catch (e) {} /* r98: ETA text updates targeted, never a rebuild */
        if (!state._acceptZoomRunning) { try { fitMiniMapToTrip(); } catch (e) {} } /* r98: never re-fit mid-zoom */
      }
    } else if (h === '#/maps') {
      try { renderMapStops(); } catch (e) {}
      try { drawOptimizedRouteLine(); } catch (e) {}
      try { updateMapsPanels(); } catch (e) {}
      try { syncNavToCurrentStop(); } catch (e) {} /* r102: an external stage change refreshes the turn card */
      try { if (navActive && state._navRiderPos) showRiderMarkerAt(state._navRiderPos); } catch (e) {} /* r102: renderMapStops clears labels — re-apply the YOU label */
    }
  } catch (e) {}
}
/* r81: numbered stop pins on the HOME mini-map — the road route and rider
   marker drew there, but the stops never had pins (renderMapStops only
   ever ran on the full Maps tab). Same numbering + colours as the full map. */
let miniStopMarkers = [];
let _lastMiniStopSig = '';
/* r91: Home mini-map legend — the Maps tab has .rmaps-stops; Home never
   did, so the rider could not tell which numbered pin was a pickup and
   which was the drop. Painted from renderMiniMapStops (every 2.5 s tick
   while on Home), with its own sig so it refreshes on done/cur changes. */
let _homeLegendSig = '';
function paintHomeMapLegend(stops) {
  const el = document.getElementById('home-map-legend');
  if (!el) return;
  const list = (stops || []).filter(s => s && s.lat != null && s.lng != null);
  if (!list.length) { el.style.display = 'none'; _homeLegendSig = ''; return; }
  const next = getNextStop();
  const sig = list.map(s => String(s.type || '') + ':' + (isStopDone(s) ? 'done' : (next && next.order && s.order && next.order.id === s.order.id && next.type === s.type ? 'cur' : ''))).join('|');
  if (sig === _homeLegendSig && el.style.display !== 'none') return;
  _homeLegendSig = sig;
  el.innerHTML = list.map((s, i) => {
    const done = isStopDone(s);
    const cur = next && next.order && s.order && next.order.id === s.order.id && next.type === s.type;
    return `<div class="rmaps-stop${done ? ' done' : ''}${cur ? ' cur' : ''}"><span class="rmaps-stop-n">${done ? '\u2713' : (i + 1)}</span><span class="rmaps-stop-l">${s.type === 'pickup' ? 'Pickup' : 'Drop'}</span></div>`;
  }).join('');
  el.style.display = '';
}

/* r91: GPS-free ETA for the next stop. The only ETA UI before this lived
   in #nav-turn-card, shown only while window._navActive — set only by
   startNavigation(), the in-app turn-by-turn (r93: destination-only, no
   longer GPS-gated — the GPS-free ETA below still feeds the bottom card
   and the trip sheet).
   With no GPS no ETA rendered anywhere. The backend's per-order eta_at
   (the estimated drop time, placed + 30 min) is the GPS-free source — it
   rides on state.active rows via mergeActiveRow's Object.assign from the
   per-delivery detail (verified live: both r90 trip orders eta_at
   2026-11-28T05:46:22Z). optimizedRoute.total_minutes is the fallback
   when a route exists; null when neither is available. */
function nextStopEtaInfo() {
  const next = getNextStop();
  if (!next) return null;
  const now = Date.now();
  const drop = getOrderedStops().find(s => s && s.type === 'drop');
  const etaAt = drop && drop.order && drop.order.eta_at ? Date.parse(drop.order.eta_at) : NaN;
  if (!isNaN(etaAt)) {
    const min = Math.round((etaAt - now) / 60000);
    return { min: min, label: next.type === 'drop' ? 'Arriving in' : 'Drop in' };
  }
  try {
    if (optimizedRoute && optimizedRoute.total_minutes != null) {
      const min = Math.round(+optimizedRoute.total_minutes);
      return { min: min, label: 'Trip' };
    }
  } catch (e) {}
  return null;
}
function fmtEtaMin(min) {
  if (min == null || !isFinite(min) || min <= 0) return null;
  if (min >= 60) return Math.floor(min / 60) + 'h ' + (min % 60) + 'm';
  return '~' + min + ' min';
}
function renderMiniMapStops() {
  if (!miniMap || !window.google) return;
  let stops = [];
  try { stops = getOrderedStops().filter(s => s && s.lat != null && s.lng != null); }
  catch (e) { stops = []; }
  paintHomeMapLegend(stops); /* r91: Home mini-map legend (Maps tab has one; Home never did) */
  /* r82 (b): display coords from the matched order's real restaurant/home
     coords + spread for coincident stops; the sig includes display coords
     so a coord change recreates the pin. r96: round green/red pins. */
  const placed = spreadStopCoords(stops);
  const sig = placed.map(p => ((p.stop.orderIds || [p.stop.orderId]).join('+')) + ':' + p.stop.type + ':' + (p.lat != null ? p.lat.toFixed(5) : '-') + ',' + (p.lng != null ? p.lng.toFixed(5) : '-')).join('|');
  if (miniStopMarkers.length) {
    let sameMap = false;
    try { sameMap = miniStopMarkers[0] && miniStopMarkers[0].getMap() === miniMap; } catch (e) { sameMap = false; }
    if (!sameMap) { _lastMiniStopSig = ''; miniStopMarkers = []; }
  }
  if (sig === _lastMiniStopSig && miniStopMarkers.length > 0) return;
  _lastMiniStopSig = sig;
  miniStopMarkers.forEach(m => { try { m.setMap(null); } catch (e) {} });
  miniStopMarkers = [];
  try { clearMapLabels(miniMap); } catch (e) {}
  if (!stops.length) return;
  placed.forEach((p, i) => {
    try {
      const s = p.stop;
      const marker = new google.maps.Marker({
        position: { lat: p.lat, lng: p.lng }, map: miniMap,
        label: { text: String(i + 1), color: '#fff', fontWeight: 'bold', fontSize: '13px' },
        icon: {
          path: google.maps.SymbolPath.CIRCLE,
          fillColor: s.type === 'pickup' ? '#0B1F14' : '#E4572E', /* r98: preview pins — ink pickup, red drop */
          fillOpacity: 1, strokeColor: '#fff', strokeWeight: 2.5, scale: 15,
        }
      });
      miniStopMarkers.push(marker);
      try { addMapLabel(miniMap, { lat: p.lat, lng: p.lng }, stopDisplayName(s), s.type); } catch (e) {}
    } catch (e) {}
  });
}

/* ================= MAPS TAB (ported 20261017r01) =================
   Full Google Maps with optimized route drawing.
   [GUARD] Every map operation is null-guarded — the tab never crashes,
   even with no active deliveries, no GPS, or no API key. */
function renderMaps() {
  /* r106: save the viewport BEFORE setPage destroys the map's div — the
     fresh map opens at Nellore centre, zoom 13 (the r105 Start flash:
     wide overview + collapsed card + empty bar until the resume timers
     re-fired). Restored in initGoogleMapInner. */
  try {
    if (map && window.google) {
      const _c = map.getCenter();
      const _z = map.getZoom();
      if (_c) state._lastMapViewport = { lat: _latOf(_c), lng: _lngOf(_c), zoom: _z };
    }
  } catch (e) {}
  clearTimers();
  setPage(`
    <div class="rmaps" id="maps-wrap">
      <div class="rmaps-turn" id="nav-turn-card" style="display:none">
        <span id="nav-turn-icon" class="rmaps-turn-icon">⬆️</span>
        <div class="rmaps-turn-text">
          <div id="nav-dist" class="rmaps-turn-dist"></div>
          <div id="nav-instr" class="rmaps-turn-instr"></div>
          <div id="nav-then" class="rmaps-turn-then" style="display:none"></div>
          <div class="rmaps-turn-all">Tap for all turns \u203a</div>
        </div>
        <div class="rmaps-turn-eta">
          <div id="nav-eta-text" class="rmaps-eta-t"></div>
          <div id="nav-eta-sub" class="rmaps-eta-s"></div>
        </div>
      </div>
      <div class="rmaps-mapwrap">
        <div id="maps-map" class="rmaps-map"></div>
        <div class="rmaps-stops" id="rmaps-stops"></div>
        <div class="rmaps-edge">
          <button class="rmaps-ebtn" id="maps-overview" title="Route overview — fit the whole route">🗺️</button>
          <button class="rmaps-ebtn" id="maps-voice" title="Voice navigation on/off">🔊</button>
          <button class="rmaps-ebtn" id="maps-recenter" title="Center on my location">◎</button>
          <button class="rmaps-ebtn" id="maps-setloc" title="Set your location">\u{1F4CD}</button>
          <button class="rmaps-ebtn primary" id="maps-nav" title="Start navigation">▶</button>
          <button class="rmaps-ebtn" id="maps-stopnav" title="Stop navigation" style="display:none">⏹</button>
        </div>
        <div id="maps-status" class="maps-status"></div>
        <div id="loc-line" class="maps-locline"></div>
      </div>
      <div class="rmaps-order" id="rmaps-order"></div>
    </div>
  `, 'maps');
  /* r98: setPage rebuilds #maps-wrap — the navdark class set by an earlier
     startNavigation is lost with the old DOM. Re-apply it when navigation
     is active or requested, so the map stays dark across Maps re-entries. */
  try { if (window._navActive || (typeof navActive !== 'undefined' && navActive) || state._navRequested) setNavDark(true); } catch (e) {}
  /* r106: the turn card + bottom bar re-mount SYNCHRONOUSLY — the old 1 s
     updateMapsPanels timeout left the card collapsed and the bar empty
     through the Start transition (the r105 flash). */
  try { restoreNavCardFromState(); } catch (e) {}
  try { updateMapsPanels(); } catch (e) {}
  const mpage = $('#app .page');
  if (mpage) mpage.classList.add('flush');
  // Wire controls (guarded — elements may not exist)
  const rc = document.getElementById('maps-recenter');
  if (rc) rc.onclick = () => {
    const cp = state.currentPos;
    if (map && cp && cp.lat != null) {
      try { map.panTo({ lat: +cp.lat, lng: +cp.lng }); map.setZoom(15); } catch (e) {}
    } else toast('Waiting for GPS…', 'err');
  };
  const ov = document.getElementById('maps-overview');
  if (ov) ov.onclick = () => { try { fitNavOverview(); } catch (e) {} }; /* r103: Apple-Maps-style route overview — re-fits the whole route */
  const vv = document.getElementById('maps-voice');
  if (vv) {
    vv.textContent = window._voiceNav === false ? '🔇' : '🔊';
    vv.onclick = () => {
      window._voiceNav = !(window._voiceNav !== false);
      vv.textContent = window._voiceNav ? '🔊' : '🔇';
      if (!window._voiceNav) try { window.speechSynthesis.cancel(); } catch (e) {}
      toast(window._voiceNav ? 'Voice navigation on' : 'Voice navigation off');
    };
  }
  const nv = document.getElementById('maps-nav');
  if (nv) nv.onclick = () => { startNavigation(); syncNavButtons(); };
  syncNavButtons(); /* r97: the resume path may already be navigating — hide Start at once */
  /* r94 (h): the set-location button opens the location picker (Maps). */
  const sl = document.getElementById('maps-setloc');
  if (sl) sl.onclick = () => { try { openLocationSheet(); } catch (e) {} };
  const sn = document.getElementById('maps-stopnav');
  if (sn) sn.onclick = () => { exitNavigation(); }; /* r97: exitNavigation syncs the buttons itself */
  /* r97: tap the turn card for the full step list (all turns, current
     highlighted). The card is rebuilt on every Maps visit, so it is wired
     here, not once at boot. */
  const tc = document.getElementById('nav-turn-card');
  if (tc) tc.onclick = () => { try { openNavStepsSheet(); } catch (e) {} };
  // Reset stale map (attached to destroyed DOM from previous visit)
  if (map) {
    try {
      const mapEl = map.getDiv();
      if (!mapEl || !document.contains(mapEl)) {
        map = null;
        riderMarker = null;
        /* r80: the old stop pins live on the destroyed map — drop them and
           their signature or renderMapStops early-returns and the fresh map
           gets no pins (bug 8). Same for the nav destination markers. */
        try { stopMarkers.forEach(m => { try { m.setMap(null); } catch (e) {} }); } catch (e) {}
        stopMarkers = [];
        _lastStopSig = '';
        try { clearNavDestMarkers(); } catch (e) {}
      }
    } catch (e) {
      map = null;
      riderMarker = null;
      try { stopMarkers.forEach(m => { try { m.setMap(null); } catch (e) {} }); } catch (e) {}
      stopMarkers = [];
      _lastStopSig = '';
      try { clearNavDestMarkers(); } catch (e) {}
    }
  }
  // Lazy-load Google Maps on first visit
  preloadBikeImg(); /* warm the bike marker so heading rotation can run */
  initMap();
  // If map already loaded (revisit), repaint
  if (map && window.google) {
    try {
      google.maps.event.trigger(map, 'resize');
      renderMapStops();
      drawOptimizedRouteLine();
    } catch (e) {}
  }
  /* r80: leaving #/maps rebuilds the map div, destroying the route line and
     stop pins — but navActive survived, so navigation silently died and the
     rider had to re-tap Navigate. Resume it on the fresh map instead.
     _navResumeStep keeps the turn-by-turn progress (restored in
     _onDirectionsResult). restoreActiveTrip first: after a reload the
     in-memory active list is empty and getNextStop() would find nothing. */
  hydrateActiveSnapshot(); /* r81: paint from cache while the fresh fetch runs */
  restoreActiveTrip().then(() => {
    /* r81: the restore may have landed after the tab rendered — repaint the
       pins, the route line and the bottom card now, not on the 30 s timer. */
    try { refreshTripUI(); } catch (e) {}
    /* r97: the resume used to depend on getNextStop() being non-null at
       this exact instant — after a reload the active list can still be
       empty here, so the resume never fired and the rider had to tap
       Navigate again. The one-shot override (set by navigateInApp) is the
       fallback stop. */
    const _resumeStop = state._navDestOverride || getNextStop();
    if ((navActive || state._navRequested) && _resumeStop) {
      _navResumeStep = navCurrentStep;
      setTimeout(() => { try { if (navActive || state._navRequested) startNavigation(); } catch (e) {} }, 1200);
    }
  }).catch(() => {});
  /* r97: second chance — if the restore landed after the check above (or
     getNextStop() was briefly null), _navRequested stays true with no
     navigation running. Retry once ~3 s after renderMaps; the
     _navStarting guard makes a duplicate start a no-op. */
  setTimeout(() => { try { if (state._navRequested && !navActive && !window._navActive) startNavigation(); } catch (e) {} }, 3000);
  // Initial update
  setTimeout(updateMapsPanels, 1000);
  every(30000, async () => {
    try {
      await fetchOptimizedRoute();
      renderMapStops();
      drawOptimizedRouteLine();
      updateMapsPanels();
    } catch (e) {}
  });
  // Keep GPS fresh while on Maps tab
  every(15000, () => { if (state.online && navigator.geolocation) {
    navigator.geolocation.getCurrentPosition(
      pos => {
        if (state._manualLoc) return; /* r94 (h): manual location wins */
        const p = { lat: pos.coords.latitude, lng: pos.coords.longitude };
        state.currentPos = p;
        try { noteGpsFix(p); } catch (e) {} /* r97: the drawn route re-roots on the rider */
        if (riderMarker) {
          glideMarkerTo(riderMarker, p, 900);
          riderMarker.setVisible(true);
          paintRiderHeading(riderMarker, pos.coords.heading, pos.coords.speed);
        }
        if (map && !navActive && !window._navActive && !state._navRequested) { try { map.panTo(p); } catch (e) {} } /* r97 GAP 6: follow the rider during a trip too — the tripMode skip left the marker frozen at the edge of the whole-trip fit */
      },
      () => {}, { enableHighAccuracy: true, timeout: 10000, maximumAge: 5000 }
    );
  }});
}

/* ================= PROFILE ================= */

// Weekly report (user 2026-10-18: best rider app)
/* r89 (R2): this box is "This week" — it must show the rolling last 7
   days (b.week + the 7-day row count), NOT b.total / b.list.length,
   which accumulate every payout passed in (29 days from refreshEarnings).
   Best day is the best of the 7-day buckets, for the same reason. */
function paintWeeklyReport(data) {
  try {
    const b = bucketPayouts(data && data.payouts, state._deliveredRows);
    const total = b.week / 100;
    const trips = b.days.reduce((n, d) => n + d.trips, 0);
    if (!trips) return '';
    const avg = trips ? Math.round(total / trips) : 0;
    // Best day of the last 7 days (by bucket total).
    let bestDay = '', bestAmt = 0;
    b.days.forEach(d => { if (d.total > bestAmt) { bestAmt = d.total; bestDay = d.iso; } });
    const dayName = bestDay ? new Date(bestDay + 'T12:00').toLocaleDateString('en-IN', { weekday: 'long' }) : '';
    return `<div class="rh-sec-t">📈 This week</div>
      <div class="rh-wr-grid">
        <div class="rh-wr-cell"><b>₹${Math.round(total)}</b><span>earned</span></div>
        <div class="rh-wr-cell"><b>${trips}</b><span>trips</span></div>
        <div class="rh-wr-cell"><b>₹${avg}</b><span>avg/trip</span></div>
        <div class="rh-wr-cell"><b>${dayName || '—'}</b><span>best day</span></div>
      </div>`;
  } catch (e) { return ''; }
}

function renderProfile() {
  clearTimers();
  const r = state.rider || {};
  setPage(`
    <div class="profview">
    <div class="prof-top">
      <div class="avatar-wrap" id="avatar-wrap">
        ${r.profile_photo ? `<img id="rider-avatar" src="${esc(simg(r.profile_photo, 160))}" alt="Your photo">` : `<div class="avatar-ph" id="rider-avatar">${I.user}</div>`}
        <button class="avatar-cam" id="btn-avatar" title="Upload your photo" aria-label="Upload profile photo">${I.camera}</button>
        <input type="file" id="avatar-file" class="photopick" accept="image/*" capture="camera">
      </div>
      <div class="grow">
        <div class="profname">${esc(r.name || 'Rider')}</div>
        <div class="muted small">+91 ${esc(r.phone || '')}</div>
        <div class="prof-rating">${r.rating_avg != null ? '★ ' + Number(r.rating_avg).toFixed(1) : '★ New rider'}</div>
      </div>
      <button class="btn ghost sm" id="btn-edit">Edit</button>
    </div>
    <div class="stat-strip" id="stat-strip"${state.earnData ? '' : ' style="display:none"'}>${state.earnData ? paintStatStrip(state.earnData) : ''}</div>

    <div id="earn-body" data-summary="1">${state.earnData ? paintEarnSummary(state.earnData) : (skel(120) + skel(64) + skel(64))}</div>
    <div class="rh-extra" id="weekly-report"></div>

    <div id="cod-card">${state.codData ? paintCodBalance(state.codData) : '<div class="muted small">Loading cash balance…</div>'}</div>

    <div id="quest-nudge"></div>
    <div id="quest-wrap"></div>
    <div class="psf-row">
      <button class="psf-btn" id="btn-safety"><span class="safety-shield">${I.shield}</span>Safety</button>
      <button class="psf-btn" id="btn-help">Help</button>
      <button class="psf-btn" id="btn-settings">Edit profile</button>
    </div>
    <button class="btn ghost" id="btn-signout" style="width:100%;margin-top:18px">Log out</button>
    </div>
  `, 'profile');
  const _pgP = $('#app .page'); if (_pgP) _pgP.classList.add('page-fill'); /* r107: the panel stretches to the tab bar (fix 2) */

  $('#btn-edit').onclick = openProfileModal;
  const sf = $('#btn-safety'); if (sf) sf.onclick = openSafetySheet;
  const hp = $('#btn-help'); if (hp) hp.onclick = openHelpSheet;
  const st = $('#btn-settings'); if (st) st.onclick = openProfileModal;
  const so = $('#btn-signout'); if (so) so.onclick = () => logout();
  $('#btn-avatar').onclick = () => $('#avatar-file').click();
  $('#avatar-file').onchange = uploadAvatarPhoto;
  // Cached-first: earnings & COD paint instantly from the last fetch; the
  // refreshers below only touch the DOM when the data actually changed.
  if (state.earnData) {
    state.earnKey = earnKey(state.earnData);
  }
  if (state.codData) state.codKey = codKey(state.codData);
  loadQuestNudge();
  loadQuests();
  every(60000, loadQuests);
  refreshCodBalance();
  refreshEarnings();

  every(60000, () => { if (state.online) sendLocation(false); });
}

/* r96: Safety sheet — shield, no red SOS anywhere. Emergency call is
   a plain tel: link; "Alert Floop team" posts the GPS to /api/rider/sos
   (same endpoint + admin notification as the old SOS). */
function openSafetySheet() {
  const back = document.createElement('div');
  back.className = 'modalback';
  back.innerHTML = `
    <div class="modal" role="dialog" aria-label="Safety">
      <div class="safety-shield big">${I.shield}</div>
      <h2>Safety</h2>
      <p class="muted">If you are in danger, call emergency services first. You can also alert the Floop team with your live location.</p>
      <div class="btnrow" style="flex-direction:column;align-items:stretch">
        <a class="btn" href="tel:112" style="text-decoration:none;text-align:center">Call emergency (112)</a>
        <button class="btn" id="safety-alert">Alert Floop team</button>
        <button class="btn ghost" id="safety-close">Close</button>
      </div>
    </div>`;
  document.body.appendChild(back);
  const close = () => back.remove();
  back.addEventListener('click', e => { if (e.target === back) close(); });
  back.querySelector('#safety-close').onclick = close;
  back.querySelector('#safety-alert').onclick = async (e) => {
    const ok = await sendTeamAlert(e.currentTarget);
    if (ok) close();
  };
}
/* r96: Help sheet — the real help paths in this app: the call buttons on
   the trip screen (customer / restaurant), and the Floop team via Safety. */
function openHelpSheet() {
  const back = document.createElement('div');
  back.className = 'modalback';
  back.innerHTML = `
    <div class="modal" role="dialog" aria-label="Help">
      <h2>Help</h2>
      <p class="muted">On a trip, use the call buttons on the trip screen to reach the customer or the restaurant. For anything else, alert the Floop team from Safety — they see your live location.</p>
      <div class="btnrow" style="flex-direction:column;align-items:stretch">
        <button class="btn" id="help-safety">Open Safety</button>
        <button class="btn ghost" id="help-close">Close</button>
      </div>
    </div>`;
  document.body.appendChild(back);
  const close = () => back.remove();
  back.addEventListener('click', e => { if (e.target === back) close(); });
  back.querySelector('#help-close').onclick = close;
  back.querySelector('#help-safety').onclick = () => { close(); openSafetySheet(); };
}

/* r89 (R1): the key is the DEDUPED payout list — when the delivered cache
   lands after the first paint, the key changes and Profile repaints with
   the corrected figures instead of keeping the row-counted ones. */
function earnKey(d) { return JSON.stringify(dedupePayoutsByTrip((d && d.payouts) || [], state._deliveredRows)); }
/* r77: Profile shows a compact earnings summary; the detail lives in the
   Earnings view (one source of truth: refreshEarnings / bare endpoint). */
function paintEarnSummary(data) {
  const b = bucketPayouts(data && data.payouts, state._deliveredRows);
  return `<a class="earn-summary" href="#/earnings" style="text-decoration:none">
    <div><div class="es-lbl">TODAY'S EARNINGS</div><div class="es-val">${fmtRs(b.today)}</div>
    <div class="es-sub">${b.todayTrips} ${b.todayTrips === 1 ? 'trip' : 'trips'} today · ₹${Math.round(b.week / 100)} this week</div></div>
    <span class="es-chev">›</span></a>`;
}
function codKey(b) { return [b.cash_in_hand_paise, b.pending_earnings_paise, b.owes_company_paise].join('|'); }

/* r84: the space after "Floop" is a plain space, not &nbsp; — the r83 served
   bundle provably contained &nbsp; yet the watch still read "Floop₹200.26"
   (U+00A0 is dropped by the text pipeline); a plain space survives
   textContent/innerText and visual rendering. The 2px margin makes the gap
   unambiguous in screenshots. */
/* r92 (R1b): re-paint the COD card when the deduped pending figure lands
   or changes — refreshEarnings/loadTodayEarningsOnce run after
   refreshCodBalance, so the card would otherwise keep the raw API figure
   until the next Profile visit. No-op when the card isn't mounted or the
   figure hasn't changed. */
function repaintCodCard() {
  try {
    const el = document.getElementById('cod-card');
    if (!el || !state.codData) return;
    const html = paintCodBalance(state.codData);
    if (state._codCardHtml === html) return;
    state._codCardHtml = html;
    el.innerHTML = html;
  } catch (e) {}
}
function paintCodBalance(b) {
  const cash = Number(b.cash_in_hand_paise || 0);
  /* r92 (R1b): pending from the deduped list when it has landed (and is not
     larger than the API figure — dedupe can only remove rows, so a larger
     value means stale/mismatched data); owes recomputed as cash - pending. */
  const apiEarn = Number(b.pending_earnings_paise || 0);
  const ded = (typeof state !== 'undefined' && state) ? state._dedupedPendingPaise : null;
  const earn = (ded != null && isFinite(ded) && ded <= apiEarn) ? ded : apiEarn;
  const owes = cash - earn;
  return eyebrow('Cash & settlement') + `
    <div class="sumgrid">
      <div class="sumbox"><div class="v">${fmtRs(cash)}</div><div class="l">Cash in hand</div></div>
      <div class="sumbox"><div class="v">${fmtRs(earn)}</div><div class="l">Pending earnings</div></div>
    </div>
    ${owes > 0
      ? `<div class="errbox" style="margin:0">You owe Floop <b style="margin-left:2px">${fmtRs(owes)}</b> — please settle with the team.</div>`
      : `<div class="okbox" style="margin:0">All settled up — nothing owed.</div>`}`;
}

/* r89 (R1): trips / km / avg are per TRIP, not per payout row — dedupe
   the pre-fix double-pay rows first (the duplicate inflated the strip
   by one trip and 2.5 km). */
function paintStatStrip(data) {
  const list = dedupePayoutsByTrip(data && data.payouts, state._deliveredRows);
  let km = 0, tot = 0;
  list.forEach(p => { km += Number(p.distance_km || 0); tot += Number(p.amount_paise || 0); });
  const avg = lifetimeAvgPaise(data, list, tot); /* r107: lifetime average — total payout / completed trips, same definition as the Earnings hero (was the deduped 30-day pending total over the trip count) */
  return `<div class="stat"><b>${list.length}</b><span>trips · 30d</span></div>` +
    `<div class="stat"><b>${km.toFixed(0)}</b><span>km ridden</span></div>` +
    `<div class="stat"><b>${fmtRs(avg)}</b><span>avg / trip</span></div>`;
}

// COD cash balance: cash in hand vs pending earnings vs amount owed.
async function refreshCodBalance() {
  try {
    const b = await api('/api/rider/cod-balance');
    state.codData = b;
    const _st = document.getElementById('cod-stale'); if (_st) _st.remove(); /* r98: a fresh fetch clears the stale hint */
    const key = codKey(b);
    if (state.codKey === key) return; // already showing this — no rebuild, no flash
    state.codKey = key;
    const el = $('#cod-card');
    if (el) el.innerHTML = paintCodBalance(b);
  } catch (e) {
    const el = $('#cod-card');
    if (el && !state.codData) {
      el.innerHTML = '<div class="errbox">Could not load your cash balance. <button class="btn ghost sm" id="cod-retry">Retry</button></div>';
      const rb = document.getElementById('cod-retry'); if (rb) rb.onclick = () => refreshCodBalance();
    } else if (el && state.codData && !document.getElementById('cod-stale')) {
      el.insertAdjacentHTML('beforeend', '<div class="muted small" id="cod-stale">Could not refresh — showing your last loaded balance.</div>');
    }
  }
}

// One request for the last 30 days; bucket client-side for chart + totals.
async function refreshEarnings() {
  const body0 = $('#earn-body');
  try {
    // F1: the ?from=&to= variant is broken server-side (backend parses the
    // dates as IST, so same-day payouts fall outside the window) — never use
    // it. Fetch the bare endpoint and bucket client-side; keep only the last
    // 30 days so the "trips · 30d" stat strip stays honest.
    const data = await api('/api/rider/earnings');
    /* r82 (B1): IST cutoff + IST date per payout (see loadEarningsView). */
    const cutoff = istDateStr(Date.now() - 29 * 864e5);
    data.payouts = (Array.isArray(data.payouts) ? data.payouts : [])
      .filter(p => { const _t = Date.parse(p.created_at || ''); return (isFinite(_t) ? istDateStr(_t) : '') >= cutoff; });
    state.earnData = data;
    /* r89 (R1): the strip/summary/weekly-report all dedupe by trip — make
       sure the delivered cache exists before the key is computed, or the
       first paint keeps the row-counted figures (the key changes when the
       cache lands, so a stale paint is corrected on the next refresh). */
    /* r99: same shared source as Earnings History — never a second
       independent fetch of the delivered list (see ensureDeliveredRows). */
    await ensureDeliveredRows();
    state._dedupedPendingPaise = dedupedPendingPaise(data && data.payouts, state._deliveredRows); /* r92 (R1b) */
    repaintCodCard(); /* r92 (R1b): the COD card may already show the raw figure */
    const key = earnKey(data);
    // Unhide strip BEFORE the early-return — otherwise a render-time display:none sticks forever
    const strip0 = $('#stat-strip');
    if (strip0 && !strip0.innerHTML.trim()) { strip0.style.display = ''; strip0.innerHTML = paintStatStrip(data); }
    else if (strip0) strip0.style.display = '';
    if (state.earnKey === key) return; // already showing this — no rebuild, no flash
    state.earnKey = key;
    const body = $('#earn-body');
    if (body) {
      // r77: Profile keeps a compact summary; the full day-by-day detail
      // lives in the Earnings view.
      body.innerHTML = paintEarnSummary(data);
    }
    // stat strip: trips · km · avg per trip, all from the same real payouts
    const strip = $('#stat-strip');
    if (strip) { strip.innerHTML = paintStatStrip(data); }
    const wr = $('#weekly-report');
    if (wr) wr.innerHTML = paintWeeklyReport(data);
    const _es = document.getElementById('earn-stale'); if (_es) _es.remove(); /* r98: a fresh fetch clears the stale hint */
  } catch (e) {
    if (body0 && !state.earnData) body0.innerHTML = '<div class="errbox">' + esc(e.message) + '</div>';
    else if (body0 && state.earnData && !document.getElementById('earn-stale')) body0.insertAdjacentHTML('afterbegin', '<div class="errbox" id="earn-stale">Could not refresh — showing your last loaded earnings.</div>');
  }
}

/* ---------------- go ---------------- */
document.addEventListener('DOMContentLoaded', boot);

/* ============================================================
   WORLD-CLASS RIDER UPGRADE — helpers
   ============================================================ */

/* scrEnter removed — a full-page fade on every tab tap read as the app
   reloading. Tabs now swap instantly; the header is never rebuilt. */

/* ---------- home: quest nudge ---------- */
async function loadQuestNudge() {
  const el = $('#quest-nudge');
  if (!el) return;
  try {
    const data = await api('/api/rider/quests');
    const qs = (data.quests || []).filter(q => !q.bonus_earned && Number(q.target_deliveries || 0) > 0);
    if (!qs.length) { el.innerHTML = ''; return; }
    // nearest to completion first
    qs.sort((a, b) => (Number(b.completed || 0) / Number(b.target_deliveries || 1)) - (Number(a.completed || 0) / Number(a.target_deliveries || 1)));
    const q = qs[0];
    const target = Number(q.target_deliveries);
    const done = Math.min(Number(q.completed || 0), target);
    const left = target - done;
    const pct = Math.round((done / target) * 100);
    el.innerHTML = `
      <div class="quest-nudge">
        <div class="qn-ico">🏆</div>
        <div class="qn-main">
          <div class="qn-title">${left === 0 ? 'Bonus unlocked!' : `${left} more ${left === 1 ? 'delivery' : 'deliveries'} = ${fmtRs(q.bonus_paise)} bonus`}</div>
          <div class="qn-sub">${esc(q.name || 'Quest')} · ${done}/${target}</div>
          <div class="qbar"><div class="qfill" style="width:${pct}%"></div></div>
        </div>
      </div>`;
  } catch (e) { el.innerHTML = ''; }
}

/* ---------- home: demand banner ---------- */

/* ---------- available: capacity bar ---------- */
function paintCapacityBar() {
  const el = $('#cap-bar');
  if (!el) return;
  const used = activeCount();
  /* Guard: this runs on every 2.5s poll via paintAvailableList — skip the
     innerHTML rebuild when the slot count hasn't changed. */
  if (el.dataset.used === String(used)) return;
  el.dataset.used = String(used);
  const max = 3;
  let slots = '';
  for (let i = 0; i < max; i++) slots += `<span class="slot${i < used ? ' used' : ''}"></span>`;
  el.innerHTML = `
    <div class="capbar">
      <div class="slots">${slots}</div>
      <div><b>${used} of ${max}</b> delivery slots used${used >= max ? ' — finish one to take more' : ''}</div>
    </div>`;
}

/* ================= RIDER REGISTRATION (Swiggy/Zomato-style, 2026-10-15) ================= */
/* 4-step full onboarding: Personal -> Identity -> Vehicle -> Bank. New riders land here
   after OTP when verify-otp returns is_new_rider=true. Each step saves to backend. */

const REG_STEPS = ['Personal', 'Identity', 'Vehicle', 'Bank'];
/* r98: registration photo data URLs live here (not only on file.dataset.data),
   so step navigation / paint() re-renders can't destroy them. Cleared on submit. */
const REG_PHOTOS = {};

function regPhotoField(id, label, required, capture) {
  return `<div class="field"><label>${label}${required ? ' *' : ''}</label>
    <div class="reg-photo" id="ph-${id}">
      <input type="file" id="file-${id}" accept="image/*" capture="${capture || 'environment'}" style="display:none">
      <button type="button" class="btn ghost sm" id="btn-${id}">Take photo / Upload</button>
      <div class="reg-preview" id="prev-${id}" style="display:none">
        <img id="img-${id}" alt="${label} preview">
        <button type="button" class="btn ghost sm" id="re-${id}">Retake</button>
      </div>
    </div></div>`;
}

function wirePhotoField(id) {
  const file = $('#file-' + id), btn = $('#btn-' + id), prev = $('#prev-' + id),
        img = $('#img-' + id), re = $('#re-' + id);
  btn.onclick = () => file.click();
  re.onclick = () => { file.value = ''; prev.style.display = 'none'; btn.style.display = ''; file.dataset.data = ''; delete REG_PHOTOS[id]; };
  file.onchange = () => {
    const f = file.files[0];
    if (!f) return;
    // Downscale to max 1024px, JPEG 0.8 — keeps uploads well under the 1.5MB limit
    const reader = new FileReader();
    reader.onload = (e) => {
      const im = new Image();
      im.onload = () => {
        const maxDim = 1024;
        let w = im.width, h = im.height;
        if (w > maxDim || h > maxDim) {
          const r = Math.min(maxDim / w, maxDim / h);
          w = Math.round(w * r); h = Math.round(h * r);
        }
        const c = document.createElement('canvas');
        c.width = w; c.height = h;
        c.getContext('2d').drawImage(im, 0, 0, w, h);
        const dataUrl = c.toDataURL('image/jpeg', 0.8);
        file.dataset.data = dataUrl;
        REG_PHOTOS[id] = dataUrl; /* r98: keep it outside the DOM so paint() can't destroy it */
        img.src = dataUrl;
        prev.style.display = 'flex';
        btn.style.display = 'none';
      };
      im.onerror = () => { toast('That photo could not be read. Try another.', 'err'); };
      im.src = e.target.result;
    };
    reader.onerror = () => { toast('That photo could not be read. Try another.', 'err'); };
    reader.readAsDataURL(f);
  };
}

function regGetPhoto(id) {
  const f = $('#file-' + id);
  return (f && f.dataset.data) || REG_PHOTOS[id] || null;
}

// Upload a base64 data URL to Cloudinary, return the hosted URL.
// Rider document photos must never land in Postgres as blobs.
async function regUploadPhoto(dataUrl) {
  if (!dataUrl) return null;
  if (dataUrl.startsWith('http')) return dataUrl; // already uploaded
  const d = await api('/api/upload/image', {
    method: 'POST', body: { image: dataUrl, folder: 'rider-docs' }
  });
  if (!d || !d.url) throw new Error('Photo upload failed. Try again.');
  return d.url;
}

function renderRegistration() {
  clearTimers();
  let step = 1;
  try { step = Math.max(1, Math.min(4, parseInt(localStorage.getItem('reg_step') || '1', 10))); } catch (e) {}
  /* r98 (M2): the registration draft — text fields persist in localStorage so a
     rider who pauses mid-registration finds their answers prefilled on return. */
  const regDraft = { fields: {} };
  try { const _d = JSON.parse(localStorage.getItem('reg_draft') || '{}'); if (_d && typeof _d === 'object') regDraft.fields = _d; } catch (e) {}
  function regSaveDraft() { try { localStorage.setItem('reg_draft', JSON.stringify(regDraft.fields)); } catch (e) {} }
  function regCollectDraft() {
    ['rg-name', 'rg-dob', 'rg-gender', 'rg-email', 'rg-address', 'rg-aadhaar', 'rg-pan', 'rg-vehicle-type', 'rg-vehicle-number', 'rg-dl', 'rg-bank', 'rg-ifsc', 'rg-upi'].forEach(id => {
      const el = document.getElementById(id);
      if (el) regDraft.fields[id] = el.value;
    });
    regSaveDraft();
  }
  /* r98 (M3): re-render a saved photo preview after paint() rebuilt the DOM. */
  function restorePhotoField(id) {
    const url = REG_PHOTOS[id];
    if (!url) return;
    const file = document.getElementById('file-' + id), btn = document.getElementById('btn-' + id),
          prev = document.getElementById('prev-' + id), img = document.getElementById('img-' + id);
    if (!file || !img || !prev) return;
    file.dataset.data = url; img.src = url; prev.style.display = 'flex'; if (btn) btn.style.display = 'none';
  }

  function paint() {
    const pct = Math.round((step / 4) * 100);
    $('#app').innerHTML = `
    <div class="authwrap regwrap">
      ${eyebrow('Rider registration', true)}
      <h1>Register Now</h1>
      <p class="tag">Become a Floop delivery partner</p>
      <div class="reg-progress">
        <div class="reg-bar"><div class="reg-fill" style="transform:scaleX(${(pct / 100).toFixed(3)})"></div></div>
        <div class="reg-steps">${REG_STEPS.map((s, i) =>
          `<span class="${i + 1 === step ? 'on' : ''} ${i + 1 < step ? 'done' : ''}">${i + 1}. ${s}</span>`
        ).join('')}</div>
      </div>
      <div id="reg-err"></div>
      <div id="reg-body"></div>
      <div class="reg-nav">
        ${step > 1 ? '<button class="btn ghost" id="reg-back">Back</button>' : ''}
        <button class="btn" id="reg-next">${step === 4 ? 'Submit for approval' : 'Save & Continue'}</button>
      </div>
      <button class="btn ghost sm" id="reg-later" style="margin-top:12px">Save & do this later</button>
    </div>`;
    paintStep();
    saveLocal(); /* r98: mark the rider as mid-registration from the first render, so boot/routes them back here */
    const back = $('#reg-back');
    if (back) back.onclick = () => { regCollectDraft(); step--; saveLocal(); paint(); window.scrollTo(0, 0); }; /* r98: Back keeps the draft and scrolls to top */
    $('#reg-next').onclick = () => submitStep();
    $('#reg-later').onclick = async () => {
      regCollectDraft();
      await saveStep(false);
      toast('Progress saved. Come back anytime to finish.', 'ok');
      location.hash = '#/approval'; route();
    };
  }

  function saveLocal() {
    try { localStorage.setItem('reg_step', String(step)); } catch (e) {}
  }

  function paintStep() {
    const b = $('#reg-body');
    if (step === 1) {
      b.innerHTML = `
        <div class="field"><label for="rg-name">Full name *</label>
          <input class="input" id="rg-name" placeholder="As on Aadhaar" autocomplete="name"></div>
        <div class="field"><label for="rg-dob">Date of birth *</label>
          <input class="input" id="rg-dob" type="date" max="${new Date().toISOString().slice(0, 10)}"></div>
        <div class="field"><label for="rg-gender">Gender *</label>
          <select class="input" id="rg-gender">
            <option value="">Select</option><option>Male</option><option>Female</option><option>Other</option>
          </select></div>
        <div class="field"><label for="rg-email">Email</label>
          <input class="input" id="rg-email" type="email" placeholder="you@example.com" autocomplete="email"></div>
        <div class="field"><label for="rg-address">Full address *</label>
          <textarea class="input" id="rg-address" rows="2" placeholder="House no, street, area, Nellore"></textarea></div>`;
    /* r99: the face photo uses the front camera ('user' capture); document photos use the rear ('environment'). */
    } else if (step === 2) {
      b.innerHTML = `
        <div class="notice-box"><strong>About your Aadhaar &amp; PAN</strong><br>We ask for your Aadhaar and PAN numbers and photos only to verify your identity as a delivery partner. They are kept private, never shown publicly and never shared with anyone, and after you are approved we keep only the last 4 digits &mdash; the full numbers are deleted.</div>
        <div class="field"><label style="display:flex;gap:8px;align-items:flex-start;font-weight:400"><input type="checkbox" id="rg-consent-identity" style="margin-top:3px;width:18px;height:18px;flex:none"> I understand how my Aadhaar and PAN will be used, and I agree to share them for verification.</label></div>
        <div class="field"><label for="rg-aadhaar">Aadhaar number *</label>
          <input class="input" id="rg-aadhaar" inputmode="numeric" maxlength="14" placeholder="12-digit Aadhaar"
            oninput="this.value=this.value.replace(/[^0-9]/g,'').replace(/(.{4})/g,'$1 ').trim()"></div>
        ${regPhotoField('aadhaar-front', 'Aadhaar front photo', true)}
        ${regPhotoField('aadhaar-back', 'Aadhaar back photo', true)}
        <div class="field"><label for="rg-pan">PAN number *</label>
          <input class="input" id="rg-pan" maxlength="10" placeholder="ABCDE1234F" style="text-transform:uppercase"
            oninput="this.value=this.value.toUpperCase().replace(/[^A-Z0-9]/g,'')"></div>
        ${regPhotoField('pan-photo', 'PAN card photo', true)}
        ${regPhotoField('profile-photo', 'Your photo (face) *', true, 'user')}`;
      wirePhotoField('aadhaar-front'); wirePhotoField('aadhaar-back');
      wirePhotoField('pan-photo'); wirePhotoField('profile-photo');
    /* r99: vehicle values are stored as-is by the backend; the canonical list is bike/scooter/bicycle/ev. */
    } else if (step === 3) {
      b.innerHTML = `
        <div class="field"><label for="rg-vehicle-type">Vehicle type *</label>
          <select class="input" id="rg-vehicle-type">
            <option value="">Select</option>
            <option value="bike">Bike</option>
            <option value="scooter">Scooter</option>
            <option value="bicycle">Bicycle</option>
            <option value="ev">Electric 2-wheeler</option>
          </select></div>
        <div class="field"><label for="rg-vehicle-number">Vehicle number *</label>
          <input class="input" id="rg-vehicle-number" placeholder="AP 39 AB 1234" style="text-transform:uppercase"
            oninput="this.value=this.value.toUpperCase()"></div>
        <div class="field"><label for="rg-dl">Driving licence number *</label>
          <input class="input" id="rg-dl" placeholder="Licence number" style="text-transform:uppercase"
            oninput="this.value=this.value.toUpperCase()"></div>
        ${regPhotoField('licence-photo', 'Driving licence photo', true)}
        ${regPhotoField('rc-photo', 'Vehicle RC photo', true)}`;
      wirePhotoField('licence-photo'); wirePhotoField('rc-photo');
    } else {
      b.innerHTML = `
        <div class="notice-box"><strong>About your bank details &amp; UPI</strong><br>We ask for your bank account, IFSC and UPI ID only to pay your earnings into your account. They are kept private, never shown publicly and never shared with anyone, and used only for payouts.</div>
        <div class="field"><label style="display:flex;gap:8px;align-items:flex-start;font-weight:400"><input type="checkbox" id="rg-consent-bank" style="margin-top:3px;width:18px;height:18px;flex:none"> I understand how my bank details will be used, and I agree to share them for payouts.</label></div>
        <div class="field"><label for="rg-bank">Bank account number *</label>
          <input class="input" id="rg-bank" inputmode="numeric" placeholder="Account number"
            oninput="this.value=this.value.replace(/[^0-9]/g,'')"></div>
        <div class="field"><label for="rg-ifsc">IFSC code *</label>
          <input class="input" id="rg-ifsc" maxlength="11" placeholder="SBIN0001234" style="text-transform:uppercase"
            oninput="this.value=this.value.toUpperCase().replace(/[^A-Z0-9]/g,'')"></div>
        <div class="field"><label for="rg-upi">UPI ID</label>
          <input class="input" id="rg-upi" placeholder="name@upi"></div>
        ${regPhotoField('cheque-photo', 'Cancelled cheque / passbook photo', true)}`;
      wirePhotoField('cheque-photo');
    }
    /* r98 (M2/M3): prefill the saved draft; keep it fresh on every keystroke;
       re-render any photo the rider already took on this step. */
    Object.keys(regDraft.fields).forEach(id => { const el = document.getElementById(id); if (el && regDraft.fields[id] != null) el.value = regDraft.fields[id]; });
    const _rb = document.getElementById('reg-body');
    if (_rb) _rb.addEventListener('input', regCollectDraft);
    ['aadhaar-front', 'aadhaar-back', 'pan-photo', 'profile-photo', 'licence-photo', 'rc-photo', 'cheque-photo'].forEach(restorePhotoField);
  }

  function val(id) { const el = $(id); return el ? el.value.trim() : ''; }
  function err(msg) { $('#reg-err').innerHTML = '<div class="errbox" role="alert">' + esc(msg) + '</div>'; }

  async function saveStep(showToast) {
    const payload = { step };
    if (step === 1) {
      const name = val('#rg-name'), dob = val('#rg-dob'), gender = val('#rg-gender'), address = val('#rg-address');
      if (!name) return err('Please enter your full name.'), false;
      if (!dob) return err('Please enter your date of birth.'), false;
      /* r98: minimum rider age is 18 (assumed — see the report's decisions owed). */
      const _age = (() => { const p = dob.split('-'); if (p.length !== 3) return 0; const d = new Date(+p[0], +p[1] - 1, +p[2]); const n = new Date(); let a = n.getFullYear() - d.getFullYear(); const m = n.getMonth() - d.getMonth(); if (m < 0 || (m === 0 && n.getDate() < d.getDate())) a--; return a; })();
      if (_age < 18) return err('Riders must be 18 or older to register.'), false;
      if (!gender) return err('Please select your gender.'), false;
      if (!address) return err('Please enter your full address.'), false;
      const _em = val('#rg-email');
      if (_em && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(_em)) return err('Please enter a valid email address.'), false;
      Object.assign(payload, { name, dob, gender, email: _em || null, address });
    } else if (step === 2) {
      const aadhaar = val('#rg-aadhaar').replace(/\s/g, '');
      const pan = val('#rg-pan').replace(/\s/g, '');
      if (!/^\d{12}$/.test(aadhaar)) return err('Aadhaar must be 12 digits.'), false;
      if (!/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(pan)) return err('PAN must look like ABCDE1234F.'), false;
      const af = regGetPhoto('aadhaar-front'), ab = regGetPhoto('aadhaar-back'),
            pf = regGetPhoto('pan-photo'), pp = regGetPhoto('profile-photo');
      if (!af || !ab || !pf || !pp) return err('Please add all 4 photos for this step.'), false;
      let up;
      try {
        toast('Uploading photos…');
        up = await Promise.all([af, ab, pf, pp].map(regUploadPhoto));
      } catch (e) { return err(e.message || 'Photo upload failed.'), false; }
      Object.assign(payload, { aadhaar_no: aadhaar, aadhaar_front_photo: up[0], aadhaar_back_photo: up[1],
        pan_no: pan, pan_photo: up[2], profile_photo: up[3] });
    } else if (step === 3) {
      const vt = val('#rg-vehicle-type'), vn = val('#rg-vehicle-number'), dl = val('#rg-dl');
      if (!vt) return err('Please select your vehicle type.'), false;
      if (!vn) return err('Please enter your vehicle number.'), false;
      if (!/^[A-Z0-9 ]{6,13}$/.test(vn)) return err('Vehicle number looks incomplete — e.g. AP 39 AB 1234.'), false;
      if (!dl) return err('Please enter your driving licence number.'), false;
      if (dl.length < 8 || !/^[A-Z0-9 ]+$/.test(dl)) return err('Please enter a valid driving licence number.'), false;
      const lp = regGetPhoto('licence-photo'), rp = regGetPhoto('rc-photo');
      if (!lp || !rp) return err('Please add licence and RC photos.'), false;
      let up3;
      try {
        toast('Uploading photos…');
        up3 = await Promise.all([lp, rp].map(regUploadPhoto));
      } catch (e) { return err(e.message || 'Photo upload failed.'), false; }
      Object.assign(payload, { vehicle_type: vt, vehicle_number: vn, licence_no: dl,
        licence_photo: up3[0], rc_photo: up3[1] });
    } else {
      const bank = val('#rg-bank'), ifsc = val('#rg-ifsc');
      if (!bank || bank.length < 9) return err('Please enter a valid bank account number.'), false;
      if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc)) return err('IFSC must look like SBIN0001234.'), false;
      const _upi = val('#rg-upi');
      if (_upi && !/^[\w.\-]{2,}@[a-zA-Z]{2,}$/.test(_upi)) return err('UPI ID must look like name@upi.'), false;
      const cp = regGetPhoto('cheque-photo');
      if (!cp) return err('Please add a cancelled cheque or passbook photo.'), false;
      let up4;
      try {
        toast('Uploading photo…');
        up4 = await regUploadPhoto(cp);
      } catch (e) { return err(e.message || 'Photo upload failed.'), false; }
      Object.assign(payload, { bank_account: bank, ifsc, upi_id: val('#rg-upi') || null,
        cancelled_cheque_photo: up4, completed: true });
    }
    try {
      await api('/api/rider/registration', { method: 'PUT', body: payload });
      if (showToast !== false) toast('Step ' + step + ' of 4 saved', 'ok');
      return true;
    } catch (e) {
      err(e.message || 'Could not save. Check your connection and try again.');
      return false;
    }
  }

  async function submitStep() {
    const btn = $('#reg-next');
    btn.disabled = true;
    if (step === 2) {
      const c = document.getElementById('rg-consent-identity');
      if (!c || !c.checked) { err('Please confirm you understand how your Aadhaar and PAN will be used.'); btn.disabled = false; return; }
    }
    if (step === 4) {
      const c = document.getElementById('rg-consent-bank');
      if (!c || !c.checked) { err('Please confirm you understand how your bank details will be used.'); btn.disabled = false; return; }
    }
    const ok = await saveStep(true);
    btn.disabled = false;
    if (!ok) return;
    if (step < 4) {
      regCollectDraft();
      step++;
      saveLocal();
      paint();
      window.scrollTo(0, 0);
    } else {
      try { localStorage.removeItem('reg_step'); } catch (e) {}
      try { localStorage.removeItem('reg_draft'); } catch (e) {}
      Object.keys(REG_PHOTOS).forEach(k => delete REG_PHOTOS[k]);
      toast('Registration submitted! Waiting for approval.', 'ok');
      location.hash = '#/approval';
      route();
    }
  }

  paint();
}

/* ================= GOOGLE MAPS MODULE (ported 20261017r01) =================
   Ported from rider-new build. Adapted for this codebase:
   - Uses state.active (not activeOrders), state.online, state.currentPos, state.token
   - Uses API constant (not API_BASE)
   - Heavy null-guards for the "Map-first Active tab crashed with real orders" bug:
     every coordinate access, stop iteration, and DOM lookup is guarded.
   Crash guards marked with [GUARD]. */

/* ---- Map state ---- */
let map = null, riderMarker = null;
let miniMap = null, miniRiderMarker = null, miniMapReady = false;
let _miniMapFadeDone = false; /* r94 (b): fade (opacity 0) only on the first mini-map ever */
let stopMarkers = [];
let optimizedRoute = null, optimizedRouteFetchedAt = 0;
const OPTIMIZED_ROUTE_TTL_MS = 60000;

/* ---- 3D bike rider marker ---- */
/* r96: rider marker — white arrow on a bright-blue disc (#0B1F14, sampled
   from the nav reference). NOT a bike icon, NOT orange. Drawn on canvas so
   the arrow rotates with the GPS heading; the disc itself is symmetric.
   Replaces the r95 blue bike PNG (rider-bike-marker.png, now unused). */
const RIDER_MARKER_SIZE = 52;
const _discRotCache = {};
function riderMarkerIconForHeading(heading) {
  if (!window.google) return null;
  const hasH = heading != null && !isNaN(heading) && isFinite(heading);
  const deg = hasH ? (((Math.round(heading / 15) * 15) % 360) + 360) % 360 : 0;
  if (!_discRotCache[deg]) {
    const s = 128, c = document.createElement('canvas');
    c.width = c.height = s;
    const ctx = c.getContext('2d');
    const cx = s / 2, cy = s / 2;
    /* r98: the preview rider dot — ink disc, white ring, lime arrowhead.
       The Uber blue disc is gone (no blue anywhere in the rider app). */
    ctx.beginPath(); ctx.arc(cx, cy, 58, 0, Math.PI * 2); ctx.fillStyle = 'rgba(11,31,20,0.14)'; ctx.fill();
    ctx.beginPath(); ctx.arc(cx, cy, 52, 0, Math.PI * 2); ctx.fillStyle = '#ffffff'; ctx.fill();
    ctx.beginPath(); ctx.arc(cx, cy, 47, 0, Math.PI * 2); ctx.fillStyle = '#0B1F14'; ctx.fill();
    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(deg * Math.PI / 180);
    ctx.fillStyle = '#B9F34C';
    ctx.beginPath();
    ctx.moveTo(0, -30); ctx.lineTo(22, 16); ctx.lineTo(9, 16); ctx.lineTo(9, 30);
    ctx.lineTo(-9, 30); ctx.lineTo(-9, 16); ctx.lineTo(-22, 16); ctx.closePath(); ctx.fill();
    ctx.restore();
    try { _discRotCache[deg] = c.toDataURL('image/png'); }
    catch (e) { _discRotCache[deg] = null; }
  }
  const url = _discRotCache[deg];
  if (!url) return null;
  return {
    url: url,
    scaledSize: new google.maps.Size(RIDER_MARKER_SIZE, RIDER_MARKER_SIZE),
    anchor: new google.maps.Point(RIDER_MARKER_SIZE / 2, RIDER_MARKER_SIZE / 2)
  };
}
function preloadBikeImg() { /* r96: no image to warm — the marker is canvas-drawn now */ }

let _hdgAnim = null;
function paintRiderHeading(marker, heading, speed) {
  if (!marker || !window.google) return;
  const moving = speed != null && !isNaN(speed) && speed > 1.5;
  const hasH = moving && heading != null && !isNaN(heading) && isFinite(heading);
  const target = hasH ? (((Math.round(heading / 15) * 15) % 360) + 360) % 360 : 0;
  if (marker._bikeHdg === target && !_hdgAnim) return;
  if (_hdgAnim && _hdgAnim.marker === marker) cancelAnimationFrame(_hdgAnim.raf);
  const from = (marker._bikeHdg != null) ? marker._bikeHdg : target;
  const delta = ((target - from + 540) % 360) - 180;
  if (delta === 0) {
    marker._bikeHdg = target;
    try { const ic = riderMarkerIconForHeading(hasH ? target : null); if (ic) marker.setIcon(ic); } catch (e) {}
    return;
  }
  const start = performance.now(), dur = 240;
  const anim = { marker: marker, raf: null };
  _hdgAnim = anim;
  function frame(now) {
    const p = Math.min((now - start) / dur, 1);
    const e = 1 - Math.pow(1 - p, 3);
    const norm = ((Math.round((from + delta * e) / 15) * 15) % 360 + 360) % 360;
    if (marker._bikeHdg !== norm) {
      marker._bikeHdg = norm;
      try { const ic = riderMarkerIconForHeading(hasH ? norm : null); if (ic) marker.setIcon(ic); } catch (err) {}
    }
    if (p < 1) anim.raf = requestAnimationFrame(frame);
    else if (_hdgAnim === anim) _hdgAnim = null;
  }
  anim.raf = requestAnimationFrame(frame);
}

/* ---- Map styles/themes ---- */
function currentMapStyle() { return []; } // Clean Light — Home / Offer / Pickup stay light
/* r96: dark map style for NAVIGATION only (Uber nav is dark; the rest of
   the app stays light). Standard Google dark-map styling — the sampled nav
   reference map reads #38506A modal, in this family. */
/* r98: the r97 dark-nav PALETTE note is SUPERSEDED — the preview's nav
   map is LIGHT (screens 6/8: light schematic map, ink turn card, ink
   route under a white casing). The tile-filter darkening and the slate
   cards are gone; this note is kept only as the record of what was
   removed (dark geometry/roads, slate cards, WHITE
   route — the r96 Uber direction, reversed by the user Nov 29). */
/* r96: switch the MAIN map + nav cards between light and nav-dark. The dark
   style must never leak to Home / the Maps tab overview — only navigation. */
/* r98: navigation styling per the preview — the MAP stays LIGHT (screens
   6/8: light schematic map, ink turn card, ink route). The .navdark class
   now only inks the turn card (styles.css); the tile-filter darkening is
   gone (it never worked on screen). The class must never leak to Home /
   the Maps tab overview — only navigation. */
function setNavDark(on) {
  try { const w = document.getElementById('maps-wrap'); if (w) w.classList.toggle('navdark', !!on); } catch (e) {}
  try { const el = document.getElementById('maps-map'); if (el) el.style.background = '#e5e3df'; } catch (e) {}
}
/* Map container background is always the light placeholder (Clean Light):
   no dark branch, no prefers-color-scheme listener. */
function applyMapTheme() {
  var style = currentMapStyle();
  [window._mainMap, window._homeMap].forEach(function(m) {
    try { m && m.setOptions({ styles: style }); } catch (e) {}
  });
  ['maps-map', 'home-mini-map'].forEach(function(id) {
    var el = document.getElementById(id);
    if (el) el.style.background = '#e5e3df';
  });
}

/* r95 (F1/R6): viewport-call log — the r94 leg fit exists and its math is
   harness-proven, yet all three r94 holds show the map sitting on its
   creation view (zoom 13), and static reading cannot name the defeating
   line. Every viewport call on the main map is logged (method, zoom,
   centre, same-div check) to state._viewportLog (r101: no longer to the console); the watch reads
   the log instead of guessing. The #maps-status pill shows the last entries
   only when ?debug=1 (or window._r95debug) — riders never see debug text. */
function logViewport(who) {
  try {
    state._viewportLog = state._viewportLog || [];
    let z = null, c = null;
    try { z = map ? map.getZoom() : null; } catch (e) {}
    try { const cc = map ? map.getCenter() : null; c = cc ? { lat: +cc.lat().toFixed(5), lng: +cc.lng().toFixed(5) } : null; } catch (e) {}
    let sameDiv = null;
    try { sameDiv = !!(map && map.getDiv && document.getElementById('maps-map') && map.getDiv() === document.getElementById('maps-map')); } catch (e) {}
    const entry = { t: Date.now(), who: who, zoom: z, center: c, sameDiv: sameDiv };
    state._viewportLog.push(entry);
    if (state._viewportLog.length > 40) state._viewportLog.splice(0, state._viewportLog.length - 40);
    /* r101: the console line is gone — it logged live rider coordinates on every viewport call. Entries still land in state._viewportLog for the ?debug=1 pill. */
    if (window._r95debug || /[?&]debug=1/.test(location.search || '')) renderViewportLog();
  } catch (e) {}
}
function renderViewportLog() {
  try {
    const el = document.getElementById('maps-status');
    if (!el || !state._viewportLog || !state._viewportLog.length) return;
    if (/^Map (failed|unavailable)/.test(el.textContent || '')) return; /* never clobber a load error */
    const last = state._viewportLog.slice(-3);
    el.textContent = 'viewport: ' + last.map(function (e) { return e.who + ' z' + (e.zoom == null ? '?' : e.zoom) + (e.center ? ' ' + e.center.lat + ',' + e.center.lng : '') + (e.sameDiv === false ? ' !DIV' : ''); }).join(' | ');
  } catch (e) {}
}
function wrapMapViewport(gmap) {
  /* Wrap the main map's viewport setters once so every caller is logged
     with its method name; the calls pass through unchanged. panTo is
     throttled (navigation follows the rider every GPS fix) so the fit
     entries are not pushed out of the 40-entry log. */
  if (!gmap || gmap._r95Wrapped) return;
  gmap._r95Wrapped = true;
  ['setZoom', 'setCenter', 'fitBounds', 'panTo'].forEach(function (m) {
    try {
      const orig = gmap[m].bind(gmap);
      gmap[m] = function () {
        try {
          if (m !== 'panTo' || Date.now() - (wrapMapViewport._lastPan || 0) > 5000) {
            if (m === 'panTo') wrapMapViewport._lastPan = Date.now();
            logViewport('call:' + m);
          }
        } catch (e) {}
        const r = orig.apply(gmap, arguments);
        try {
          if (m !== 'panTo') {
            logViewport(m);
            setTimeout(function () { try { logViewport(m + ':settled'); } catch (e) {} }, 350);
          }
        } catch (e) {}
        return r;
      };
    } catch (e) {}
  });
}

/* ---- Map init ---- */
let _mapFadeDone = false; /* r95 (F6): fade ONCE per app lifetime, not once per element — every fresh #maps-map div used to hide for up to 2.5 s again (blank grey on revisit). */
function fadeMapIn(el, gmap) {
  if (!el || _mapFadeDone) return;
  _mapFadeDone = true;
  el.classList.add('map-fade');
  const show = () => el.classList.add('map-live');
  try { if (gmap && window.google) google.maps.event.addListenerOnce(gmap, 'tilesloaded', show); } catch (e) {}
  setTimeout(show, 2500);
}
const _markerGlides = new WeakMap();
function glideMarkerTo(marker, to, durationMs) {
  if (!marker || !to) return;
  durationMs = durationMs || 900;
  const prev = _markerGlides.get(marker);
  if (prev && prev.raf) cancelAnimationFrame(prev.raf);
  let from = null;
  try { const p = marker.getPosition(); from = p ? { lat: p.lat(), lng: p.lng() } : null; } catch (e) {}
  if (!from) { try { marker.setPosition(to); } catch (e) {} return; }
  const mLat = (to.lat - from.lat) * 111320;
  const mLng = (to.lng - from.lng) * 111320 * Math.cos(from.lat * Math.PI / 180);
  if (Math.hypot(mLat, mLng) < 3) { try { marker.setPosition(to); } catch (e) {} return; }
  const start = performance.now();
  const st = {};
  _markerGlides.set(marker, st);
  function frame(now) {
    const p = Math.min((now - start) / durationMs, 1);
    const e = 1 - Math.pow(1 - p, 3);
    try { marker.setPosition({ lat: from.lat + (to.lat - from.lat) * e, lng: from.lng + (to.lng - from.lng) * e }); } catch (err) {}
    if (p < 1) st.raf = requestAnimationFrame(frame);
    else { st.raf = null; _markerGlides.delete(marker); }
  }
  st.raf = requestAnimationFrame(frame);
}
/* r81: inject the Maps JS once. A failed load removes its script tag (and a
   stale cached key) so a later initMap() retries instead of giving up. */
function injectMapsScript(key) {
  if (window.google && window.google.maps) { initGoogleMap(); return; }
  if (document.querySelector('script[src*="maps.googleapis.com/maps/api/js"]')) return;
  const script = document.createElement('script');
  script.src = 'https://maps.googleapis.com/maps/api/js?key=' + encodeURIComponent(key) + '&callback=initGoogleMap';
  script.async = true; script.defer = true;
  script.onerror = () => {
    try { script.remove(); } catch (e) {}
    try { localStorage.removeItem('mn_maps_key'); } catch (e) {}
    if (key === MAPS_KEY) MAPS_KEY = '';
    const l2 = document.getElementById('maps-status');
    if (l2) l2.textContent = 'Map failed to load';
    try { showHomeMapFallbackIfNeeded(); } catch (e) {}
  };
  document.head.appendChild(script);
}
function initMap() {
  /* r80: when Google is already loaded, still run the inner init — it now
     wires the Home mini-map even when the Maps tab was never opened. */
  if (window.google && window.google.maps) { initGoogleMap(); return; }
  if (document.querySelector('script[src*="maps.googleapis.com/maps/api/js"]')) return;
  /* r81: a cached key loads the script at once — no waiting on /api/config
     (cold backend = 20 s of grey map). Without a cached key, wait for config. */
  if (MAPS_KEY) { injectMapsScript(MAPS_KEY); return; }
  fetchBackendConfig().then(() => {
    if (!MAPS_KEY) {
      const label = document.getElementById('maps-status');
      if (label) label.textContent = 'Map unavailable (no API key)';
      try { showHomeMapFallbackIfNeeded(); } catch (e) {}
      return;
    }
    injectMapsScript(MAPS_KEY);
  });
}
window.initGoogleMap = function() {
  try { initGoogleMapInner(); } catch (e) { console.error('initGoogleMap failed', e); }
};
function initGoogleMapInner() {
  /* r80: the old early-return (`if (!el) return`) meant the Home mini-map
     was NEVER created until the rider opened the Maps tab — Home showed a
     blank grey box on first load. The main map is built only when its tab
     is rendered; the Home mini-map is always wired. */
  if (!window.google) return;
  const el = document.getElementById('maps-map');
  if (el && !map) {
    map = new google.maps.Map(el, {
      center: NELLORE_CENTER, // Nellore default
      zoom: 13,
      mapId: MAP_ID || undefined, /* r95 (F4): vector map via the user-provided Cloud Map ID */
      disableDefaultUI: true,
      gestureHandling: 'greedy', tilt: 0, rotateControl: false,
      streetViewControl: false, mapTypeControl: false, fullscreenControl: false,
      styles: currentMapStyle()
    });
    window._mainMap = map;
    wrapMapViewport(map); /* r95 (F1): log every viewport call on the main map */
    fadeMapIn(el, map);
    /* r106: restore the viewport renderMaps saved — a fresh map at
       Nellore centre, zoom 13, is the wide overview the r105 Start
       flashed before the resume timers re-fired navigation. */
    try {
      const _vp = state._lastMapViewport;
      if (_vp && _vp.lat != null && isFinite(+_vp.lat) && _vp.lng != null && isFinite(+_vp.lng)) {
        map.setCenter({ lat: +_vp.lat, lng: +_vp.lng });
        if (_vp.zoom != null && isFinite(+_vp.zoom)) map.setZoom(+_vp.zoom);
      }
    } catch (e) {}
    const lastPos = state.currentPos && state.currentPos.lat != null
      ? { lat: +state.currentPos.lat, lng: +state.currentPos.lng }
      : NELLORE_CENTER;
    riderMarker = new google.maps.Marker({
      position: lastPos,
      map: map, visible: true, zIndex: 1000, /* r102: above the stop pins */
      icon: riderMarkerIconForHeading(null) /* r97 GAP 6: the disc from the first frame — without it the marker is the default red teardrop until paintRiderHeading first runs */
    });
    if (navigator.geolocation) {
      const updateRiderPos = (pos) => {
        if (state._manualLoc) return; /* r94 (h): manual location wins */
        const p = { lat: pos.coords.latitude, lng: pos.coords.longitude };
        state.currentPos = p;
        try { noteGpsFix(p); } catch (e) {} /* r97: the drawn route re-roots on the rider */
        try {
          riderMarker.setPosition(p); riderMarker.setVisible(true);
          /* r95 (F2): a late GPS fix must never undo Navigate's zoom — skip
             the re-centre/re-zoom while navigating (the marker still moves). */
          if (!(navActive || window._navActive)) { map.setCenter(p); map.setZoom(14); }
        } catch (e) {}
        renderMapStops();
      };
      // Fast first: low accuracy (~2 sec), then refine with high accuracy
      navigator.geolocation.getCurrentPosition(updateRiderPos, () => {
        navigator.geolocation.getCurrentPosition(updateRiderPos, () => {},
          { enableHighAccuracy: true, timeout: 30000, maximumAge: 0 });
      }, { enableHighAccuracy: false, timeout: 5000, maximumAge: 60000 });
    }
    initMapControls();
    renderMapStops();
    applyMapTheme();
  }
  initHomeMiniMap(); /* home map shares this load — wireHomeMiniMap's lazy path */
}
function initHomeMiniMap() {
  if (!window.google) return;
  const el = document.getElementById('home-mini-map');
  if (!el) return;
  // Home is rebuilt on every visit — if the map's div was destroyed with the
  // old page, drop the stale map and build a fresh one on the new element.
  if (miniMapReady && (!miniMap || !miniMap.getDiv || !document.contains(miniMap.getDiv()))) {
    miniMapReady = false; miniMap = null; miniRiderMarker = null;
    try { miniStopMarkers.forEach(m => { try { m.setMap(null); } catch (e) {} }); } catch (e) {}
    miniStopMarkers = []; _lastMiniStopSig = '';
  }
  if (miniMapReady) return;
  const cp = state.currentPos;
  /* r94 (b): reopen on the LAST view (saved on 'idle' below) — the recreated
     map then requests the SAME tiles the rider was just looking at
     (browser-cached, near-instant) instead of a fresh centre/zoom (cold
     tiles = the blank grey map for seconds on client-side navigation
     back to Home, r93 HOLD 2/3 watches). The trip fit below corrects
     the view right after creation. */
  const _sv = state._miniMapView;
  const _initCenter = (_sv && _sv.lat != null) ? { lat: +_sv.lat, lng: +_sv.lng }
    : (cp && cp.lat != null) ? { lat: +cp.lat, lng: +cp.lng } : NELLORE_CENTER;
  const _initZoom = (_sv && _sv.zoom != null) ? +_sv.zoom : (cp && cp.lat != null) ? 15 : 12;
  miniMap = new google.maps.Map(el, {
    center: _initCenter,
    zoom: _initZoom,
    mapId: MAP_ID || undefined, /* r95 (F4) */
    disableDefaultUI: true,
    gestureHandling: 'greedy', tilt: 0, rotateControl: false,
    streetViewControl: false, mapTypeControl: false, fullscreenControl: false,
    styles: currentMapStyle()
  });
  window._homeMap = miniMap;
  { const f = document.getElementById('home-map-fallback'); if (f) f.style.display = 'none'; }
  /* r94 (b): fade (opacity 0 until tilesloaded / 2.5 s) only on the FIRST
     mini-map ever — on a revisit the tiles are cached (saved view above),
     so hiding the map for up to 2.5 s only adds to the blank-grey read.
     Show at once. */
  if (!_miniMapFadeDone) { fadeMapIn(el, miniMap); _miniMapFadeDone = true; }
  /* r94 (b): remember the view on every idle so the next recreation
     reopens on the same tiles (see above). */
  try {
    google.maps.event.addListener(miniMap, 'idle', () => {
      try {
        const c = miniMap.getCenter();
        if (c) state._miniMapView = { lat: c.lat(), lng: c.lng(), zoom: miniMap.getZoom() };
      } catch (e) {}
    });
  } catch (e) {}
  applyMapTheme();
  miniRiderMarker = new google.maps.Marker({
    position: (cp && cp.lat != null) ? { lat: +cp.lat, lng: +cp.lng } : NELLORE_CENTER,
    map: miniMap, visible: false,
    icon: riderMarkerIconForHeading(null)
  });
  if (cp && cp.lat != null) paintMiniRider(cp);
  else updateHomeLocLabel(null);
  // One fresh GPS fix while online so the marker follows the rider; when
  // offline no GPS is requested at all (R-033) — the map stays on Nellore.
  if (state.online && navigator.geolocation) {
    navigator.geolocation.getCurrentPosition(pos => {
      if (state._manualLoc) return; /* r94 (h): manual location wins */
      const p = { lat: pos.coords.latitude, lng: pos.coords.longitude };
      state.currentPos = p;
      try { noteGpsFix(p); } catch (e) {} /* r97: the drawn route re-roots on the rider */
      paintMiniRider(p);
    }, () => {}, { enableHighAccuracy: false, timeout: 5000, maximumAge: 60000 });
  }
  /* r80: if a trip is already live when the mini-map is (re)created, fit it
     to the whole trip at once — otherwise it opens rider-centred and the
     stops stay off-screen until the next paintTripSheet. */
  if (state.tripMode && (state.active || []).length) {
    try { fitMiniMapToTrip(); } catch (e) {}
    try { renderMiniMapStops(); } catch (e) {}
    try { if (typeof drawTripLegRoutes === 'function') drawTripLegRoutes(miniMap); } catch (e) {}
  }
  /* r97 GAP 4: re-sync after layout settles on EVERY Home visit, not just
     tripMode — the fit above can run before the API's ResizeObserver
     catches up with the new div (r91), leaving the map at the wrong
     size/zoom (blank grey) until the next tick. The idle path had no
     re-sync at all, which is the ~8 s blank grey the watch saw on return
     to Home. Logged for the watch. */
  /* r98: the single 350ms re-sync did not fix the ~8 s blank grey on Home
     return (r97 re-watch). Re-sync THREE times — 350ms, 1500ms, 3000ms —
     each a resize + re-centre/re-fit + a zoom nudge (setZoom to the same
     value forces the tile layer to reload even when the API thinks the
     view is unchanged). Each pass is logged for the watch. */
  const _miniResync = (pass) => {
    try { if (window.google && google.maps && google.maps.event) google.maps.event.trigger(miniMap, 'resize'); } catch (e) {}
    if (state.tripMode && (state.active || []).length) {
      try { fitMiniMapToTrip(); } catch (e) {}
      try { renderMiniMapStops(); } catch (e) {}
    } else {
      try {
        const sv = state._miniMapView;
        if (sv && sv.lat != null) { miniMap.setCenter({ lat: +sv.lat, lng: +sv.lng }); if (sv.zoom != null) miniMap.setZoom(+sv.zoom); }
        else if (state.currentPos && state.currentPos.lat != null) miniMap.setCenter({ lat: +state.currentPos.lat, lng: +state.currentPos.lng });
      } catch (e) {}
    }
    try { if (miniMap && miniMap.getZoom) miniMap.setZoom(miniMap.getZoom()); } catch (e) {}
    try {
      state._miniMapResyncLog = state._miniMapResyncLog || {};
      state._miniMapResyncLog.at = Date.now();
      state._miniMapResyncLog.tripMode = !!state.tripMode;
      state._miniMapResyncLog.passes = (state._miniMapResyncLog.passes || 0) + 1;
      state._miniMapResyncLog['pass' + pass] = Date.now();
    } catch (e) {}
  };
  setTimeout(() => _miniResync(1), 350);
  setTimeout(() => _miniResync(2), 1500);
  setTimeout(() => _miniResync(3), 3000);
  miniMapReady = true;
}
/* Home map location label (R-028): reverse-geocode the rider's position to a
   locality name with the already-loaded Google Maps Geocoder; fall back to
   the raw coordinates, and to 'Nellore' when there is no fix yet. */
let _homeLocGeocodeKey = '';
function updateHomeLocLabel(p) {
  const nameEl = document.getElementById('b-loc-name');
  if (!nameEl) return;
  /* r98: a saved manual place name wins — never overwrite it with the reverse-geocoded locality. */
  if (state._manualLoc && state._manualLoc.label) { nameEl.textContent = state._manualLoc.label; return; }
  const pos = (p && p.lat != null) ? { lat: +p.lat, lng: +p.lng }
    : (state.currentPos && state.currentPos.lat != null ? { lat: +state.currentPos.lat, lng: +state.currentPos.lng } : null);
  if (!pos) {
    if (!nameEl.textContent || nameEl.textContent === 'Locating…') nameEl.textContent = 'Nellore';
    return;
  }
  const key = pos.lat.toFixed(2) + ',' + pos.lng.toFixed(2);
  // Re-geocode when the label is still a placeholder (fresh page) or the
  // rider moved to a new area; otherwise leave the resolved name alone.
  if (key === _homeLocGeocodeKey && nameEl.textContent && nameEl.textContent !== 'Locating…') return;
  _homeLocGeocodeKey = key;
  const showCoords = () => { nameEl.textContent = pos.lat.toFixed(4) + ', ' + pos.lng.toFixed(4); };
  if (!window.google || !google.maps.Geocoder) { showCoords(); return; }
  try {
    new google.maps.Geocoder().geocode({ location: pos }, (results, status) => {
      try {
        if (status !== 'OK' || !results || !results.length) { showCoords(); return; }
        const comps = results[0].address_components || [];
        const pick = t => { const c = comps.find(c => (c.types || []).indexOf(t) >= 0); return c ? c.long_name : null; };
        const name = pick('locality') || pick('sublocality') || pick('administrative_area_level_2')
          || (results[0].formatted_address || '').split(',')[0];
        nameEl.textContent = name || (pos.lat.toFixed(4) + ', ' + pos.lng.toFixed(4));
      } catch (e) { showCoords(); }
    });
  } catch (e) { showCoords(); }
}
function paintMiniRider(p, heading, speed) {
  if (!p || p.lat == null) return; // [GUARD]
  const pos = { lat: +p.lat, lng: +p.lng };
  if (miniRiderMarker) {
    glideMarkerTo(miniRiderMarker, pos, 700);
    miniRiderMarker.setVisible(true);
    paintRiderHeading(miniRiderMarker, heading, speed);
  }
  /* r98: during a trip the mini-map still does not pan on every fix — but
     if the rider has ridden OUT of the visible bounds (the watch read the
     disc parked at the edge / off-screen while the "Nellore" pill was the
     only rider indicator), re-fit so the disc stays ON the Home map. */
  if (miniMap && state.tripMode) {
    try {
      const _b = miniMap.getBounds && miniMap.getBounds();
      if (_b && !(_b.contains && _b.contains(new google.maps.LatLng(pos.lat, pos.lng)))) {
        try { fitMiniMapToTrip(); } catch (e) {}
      }
    } catch (e) {}
  }
  /* r79: during a trip the mini-map stays fitted to the whole route
     (fitMiniMapToTrip) — do not pan it back to the rider on every GPS
     fix. The bike marker still glides to the live position above. */
  if (miniMap && !state.tripMode) {
    try {
      miniMap.panTo(pos);
      if (miniMap.getZoom() < 12) miniMap.setZoom(16);
    } catch (e) {}
  }
  updateHomeLocLabel(p);
}
function initMapControls() {
  // Map control buttons (recenter, etc.) — wired if present in DOM
  const rc = document.getElementById('maps-recenter');
  if (rc) rc.onclick = () => {
    const cp = state.currentPos;
    if (map && cp && cp.lat != null) {
      try { map.panTo({ lat: +cp.lat, lng: +cp.lng }); map.setZoom(15); } catch (e) {}
    }
  };
}

/* ---- Route optimization (adapted: state.active instead of activeOrders) ---- */
async function fetchOptimizedRoute(force) {
  const now = Date.now();
  if (!force && optimizedRoute && (now - optimizedRouteFetchedAt) < OPTIMIZED_ROUTE_TTL_MS) {
    return optimizedRoute;
  }
  const cp = state.currentPos;
  const lat = (cp && cp.lat != null) ? +cp.lat : null;
  const lng = (cp && cp.lng != null) ? +cp.lng : null;
  const active = state.active || []; // [GUARD] empty active list
  if (lat == null || lng == null || active.length === 0) return null;
  const token = state.token;
  try {
    /* r81: 8 s cap — the route endpoint must never hang a restore/paint. */
    const ctrl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
    const to = ctrl ? setTimeout(() => { try { ctrl.abort(); } catch (e) {} }, 8000) : null;
    let res;
    try {
      res = await fetch(API + '/api/rider/route/optimized?lat=' + lat + '&lng=' + lng, {
        headers: token ? { 'Authorization': 'Bearer ' + token } : {},
        signal: ctrl ? ctrl.signal : undefined
      });
    } finally { if (to) clearTimeout(to); }
    if (!res.ok) return null;
    const data = await res.json().catch(() => null);
    if (!data || !Array.isArray(data.stops) || data.stops.length === 0) return null;
    optimizedRoute = data;
    optimizedRouteFetchedAt = now;
    return data;
  } catch (e) {
    return null; // never break navigation on a backend failure
  }
}
function normalizeStop(s) {
  if (!s) return null; // [GUARD] null stop
  const ids = Array.isArray(s.order_ids) ? s.order_ids
    : (Array.isArray(s.orderIds) ? s.orderIds : null);
  const firstId = (ids && ids.length) ? String(ids[0]) : null;
  const orderId = firstId || s.delivery_id || s.order_id || s.deliveryId || s.orderId || s.id;
  const rawType = String(s.type || s.stop_type || s.stopType || s.kind || '').toLowerCase();
  const type = (rawType.indexOf('drop') >= 0 || rawType.indexOf('deliver') >= 0) ? 'drop' : 'pickup';
  const lat = (s.lat != null ? s.lat : (s.latitude != null ? s.latitude : null));
  const lng = (s.lng != null ? s.lng : (s.longitude != null ? s.longitude : null));
  const seq = (s.sequence != null ? s.sequence : (s.seq != null ? s.seq : (s.order != null ? s.order : 0)));
  return {
    orderId: orderId,
    orderIds: ids ? ids.map(String) : (orderId != null ? [String(orderId)] : []),
    type: type,
    lat: lat != null ? parseFloat(lat) : null, // [GUARD] null coords stay null
    lng: lng != null ? parseFloat(lng) : null,
    seq: seq,
    raw: s
  };
}
function matchStopToOrder(stop) {
  if (!stop) return null; // [GUARD]
  const ids = (stop.orderIds && stop.orderIds.length) ? stop.orderIds
    : (stop.orderId != null ? [String(stop.orderId)] : []);
  const active = state.active || [];
  for (const id of ids) {
    const o = active.find(x => String(x.id) === String(id));
    if (o) return o;
  }
  return null;
}
/* Extract pickup/drop coordinates from a target delivery object.
   Backend: rest_lat/rest_lng (restaurant), addr_lat/addr_lng (customer). */
function deliveryCoords(d, type) {
  if (!d) return null; // [GUARD]
  if (type === 'pickup') {
    const lat = d.rest_lat != null ? +d.rest_lat : null;
    const lng = d.rest_lng != null ? +d.rest_lng : null;
    return (lat != null && lng != null) ? { lat, lng } : null;
  }
  const lat = d.addr_lat != null ? +d.addr_lat : null;
  const lng = d.addr_lng != null ? +d.addr_lng : null;
  return (lat != null && lng != null) ? { lat, lng } : null;
}
/* ---- Fastest stop order for multi-stop trips ----
   Local nearest-first ordering from the rider's position, with
   pickup-before-drop precedence, using only real coordinates. If any stop
   lacks coordinates the original order is kept (never invent a location).
   The greedy route is used only when strictly shorter than the original
   order, so the result is never worse than what the rider had.
   Payout/fee math is untouched — this only reorders stops. */
function isOrderStopDone(o, type) {
  if (!o) return false;
  const st = String(o.status || '').toLowerCase();
  if (type === 'pickup') return ['picked_up', 'on_way', 'delivered'].includes(st);
  return st === 'delivered';
}
function isStopDone(s) {
  if (!s) return false;
  const orders = (s.orders && s.orders.length) ? s.orders : (s.order ? [s.order] : []);
  if (!orders.length) return false;
  return orders.every(o => isOrderStopDone(o, s.type));
}
function routeLengthKm(points) {
  let total = 0;
  for (let i = 1; i < points.length; i++) {
    total += haversineKm(points[i - 1].lat, points[i - 1].lng, points[i].lat, points[i].lng);
  }
  return total;
}
function optimizeStopsLocally(stops, fromPos) {
  /* r80: merge same-place stops first (one Home drop, not two), then order
     the pending stops nearest-first — EXCEPT a drop is only eligible once
     every pickup of its TRIP is done or sequenced. The old per-order rule
     let the Home drop (0 km from a rider standing at Home) jump ahead of
     the second pickup, producing Pickup, Drop, Pickup, Drop. */
  if (!Array.isArray(stops) || stops.length < 2) return mergeSameCoordStops(stops);
  for (const s of stops) {
    if (!s || s.lat == null || s.lng == null) return stops; // missing coords: original order
  }
  const merged = mergeSameCoordStops(stops);
  const done = merged.filter(isStopDone);
  const pending = merged.filter(s => !isStopDone(s));
  if (pending.length < 2) return merged;
  const start = (fromPos && fromPos.lat != null && fromPos.lng != null)
    ? { lat: +fromPos.lat, lng: +fromPos.lng }
    : { lat: pending[0].lat, lng: pending[0].lng };
  const pickedOrderIds = new Set();
  merged.forEach(s => {
    (s.orders || []).forEach(o => {
      if (o && ['picked_up', 'on_way', 'delivered'].includes(String(o.status || '').toLowerCase())) pickedOrderIds.add(String(o.id));
    });
  });
  const dropEligible = (s) => {
    const ords = (s.orders && s.orders.length) ? s.orders : [s.order];
    return ords.every(o => {
      if (!o) return true;
      if (pickedOrderIds.has(String(o.id))) return true; // its own pickup done
      const tk = String(o.trip_id || o.id);
      // Every pickup stop of this trip must already be in the sequence.
      const tripPickups = merged.filter(x => x.type === 'pickup' && (x.orders || []).some(y => String((y && y.trip_id) || (y && y.id)) === tk));
      return tripPickups.every(p => seq.indexOf(p) >= 0);
    });
  };
  const remaining = pending.slice();
  const seq = [];
  let cur = start;
  while (remaining.length) {
    let bestIdx = -1, bestD = Infinity;
    for (let i = 0; i < remaining.length; i++) {
      const s = remaining[i];
      if (s.type === 'drop' && !dropEligible(s)) continue;
      const d = haversineKm(cur.lat, cur.lng, s.lat, s.lng);
      if (d < bestD) { bestD = d; bestIdx = i; }
    }
    if (bestIdx < 0) break; // no feasible candidate left; keep the rest in order
    const nxt = remaining.splice(bestIdx, 1)[0];
    seq.push(nxt);
    cur = { lat: nxt.lat, lng: nxt.lng };
  }
  const ordered = seq.concat(remaining);
  // Never worse than the original order: compare full route lengths.
  const origLen = routeLengthKm([start].concat(pending));
  const newLen = routeLengthKm([start].concat(ordered));
  /* r93: never return an order with done stops after pending ones.
     The old `merged` fallback returned the input order (newest-first from
     the deliveries list) when the greedy wasn't STRICTLY shorter — at
     HOLD 2 the pending order was already optimal from the rider standing
     at OTW2, so `merged` came back as [OTW2-p, Home, OTW1-p] and the sheet
     read "PICKUP 1 OF 2" with the check on the wrong node. done.concat
     (pending) keeps the pending stops in their relative order, so the
     remaining route is unchanged — only the display order is fixed. */
  return (newLen < origLen) ? done.concat(ordered) : done.concat(pending);
}
/* Order one trip's pending pickups fastest: prefer the backend optimized
   sequence when it covers the trip, else nearest-first from the rider. */
/* r102: the trip-order key for one ORDER row — same trip only (different
   trips compare 0, so the greedy inter-trip order stands). Primary first
   (is_primary, when the detail merge provided it), then the active-list
   position (the deliveries list comes back in placement order — the
   primary group is placed first), then placed_at. The middle tier is the
   fix: is_primary is absent when a detail fetch fails, and placed_at is
   identical for a multi-group place — without it the sort was a no-op and
   the backend solver's geographic (nearest-first) order survived, drawing
   Kitchen 2 before Kitchen 1. */
function activeListIndex() {
  const m = new Map();
  (state.active || []).forEach((o, i) => { if (o && o.id != null && !m.has(String(o.id))) m.set(String(o.id), i); });
  return m;
}
function tripOrderKey(o, idx) {
  if (!o) return [1, 9999, 0];
  const prim = (String(o.is_primary) === 'true' || o.is_primary === true) ? 0 : 1;
  const lp = (idx && idx.has(String(o.id))) ? idx.get(String(o.id)) : 9999;
  const t = o.placed_at ? Date.parse(o.placed_at) : 0;
  return [prim, lp, isNaN(t) ? 0 : t];
}
function compareTripOrder(a, b) {
  try {
    if (!a || !b) return 0;
    if (String(a.trip_id || a.id) !== String(b.trip_id || b.id)) return 0;
    const idx = activeListIndex();
    const ka = tripOrderKey(a, idx), kb = tripOrderKey(b, idx);
    return (ka[0] - kb[0]) || (ka[1] - kb[1]) || (ka[2] - kb[2]);
  } catch (e) { return 0; }
}
/* r102: one trip's pending pickups in TRIP order (primary first, then
   placement order) — the backend solver's sequence is geographic
   (nearest-first), which listed Kitchen 2 before Kitchen 1 in the r101
   trip timeline card. The solver's order is efficient; the trip's order
   is what the rider follows. The old backend-sequence / nearest-first
   branches are removed, not kept as a fallback. */
function orderTripPickups(pendingOrders) {
  if (!pendingOrders.length) return pendingOrders;
  return pendingOrders.slice().sort(compareTripOrder);
}
/* r81: structural invariant — a drop NEVER sorts before a pickup of its own
   trip. Whichever helper ordered the stops, this final pass repairs any
   interleaving (the live P, D, P, D order) by moving each offending drop to
   just after its trip's last pickup. Independent trips keep their own
   order; only same-trip precedence is enforced. */
function enforcePickupBeforeDrop(stops) {
  const list = (stops || []).slice();
  const tripKey = o => String((o && o.trip_id) || (o && o.id) || '');
  for (let pass = 0; pass < 3; pass++) {
    let moved = false;
    for (let i = 0; i < list.length; i++) {
      const s = list[i];
      if (!s || s.type !== 'drop') continue;
      const keys = new Set((s.orders || []).map(tripKey));
      if (s.order) keys.add(tripKey(s.order));
      let lastPick = -1;
      list.forEach((t, j) => {
        if (t && t.type === 'pickup' && (t.orders || []).some(o => keys.has(tripKey(o)))) lastPick = Math.max(lastPick, j);
      });
      if (lastPick >= 0 && i <= lastPick) {
        list.splice(i, 1);
        list.splice(lastPick, 0, s);
        moved = true;
        break;
      }
    }
    if (!moved) break;
  }
  return list;
}
/* r93: trip-sequence invariant for the stop list. The backend
   optimized route only returns PENDING stops (from the rider's position),
   and the local fallback can return the input (newest-first) order when its
   greedy isn't strictly shorter — both let a completed pickup sort after
   the pending one. The r92 watch at HOLD 2 then read "PICKUP 1 OF 2" for
   the second pickup and put the progress check on the wrong node. Done
   stops (already visited) always come first, in trip order; pending stops
   keep their computed (efficient) order; drops stay last. The counter and
   the progress check are NOT changed — they were correct; the list they
   read was wrong. */
function orderStopsForTrip(stops) {
  const list = (stops || []).slice();
  /* Re-insert done pickups the backend route omitted (it only returns
     pending stops) — the sheet, pins and legend must show completed
     stops, or the counter reads "1 OF 1" and the progress bar loses the
     done node. Only for trips already represented in the list. */
  const have = new Set(list.map(s => String(s.type) + ':' + String(s.orderId)));
  const tripKeys = new Set();
  list.forEach(s => {
    (s.orders || []).forEach(o => { if (o) tripKeys.add(String(o.trip_id || o.id)); });
    if (s.order) tripKeys.add(String(s.order.trip_id || s.order.id));
  });
  (state.active || []).forEach(o => {
    if (!o || !isOrderStopDone(o, 'pickup')) return;
    if (!tripKeys.has(String(o.trip_id || o.id))) return;
    const key = 'pickup:' + String(o.id);
    if (have.has(key)) return;
    const pk = deliveryCoords(o, 'pickup');
    if (!pk) return;
    list.push({ orderId: o.id, orderIds: [String(o.id)], type: 'pickup', lat: pk.lat, lng: pk.lng, seq: 0, order: o, orders: [o] });
    have.add(key);
  });
  /* Done pickups in trip order: primary first, then the active-list
     position (placement order), then placed_at (join order). Drops are
     placed by enforcePickupBeforeDrop. r102: the middle tier (list
     position) is what keeps trip order when is_primary is absent — see
     tripOrderKey above. The comparator returns 0 across different trips,
     so the greedy inter-trip order is untouched. */
  const _idx102 = activeListIndex();
  const stopTripOrd = (a, b) => {
    const oa = a.order || (a.orders && a.orders[0]), ob = b.order || (b.orders && b.orders[0]);
    if (!oa || !ob) return 0;
    if (String(oa.trip_id || oa.id) !== String(ob.trip_id || ob.id)) return 0;
    const ka = tripOrderKey(oa, _idx102), kb = tripOrderKey(ob, _idx102);
    return (ka[0] - kb[0]) || (ka[1] - kb[1]) || (ka[2] - kb[2]);
  };
  const donePicks = list.filter(s => s.type === 'pickup' && isStopDone(s));
  const doneDrops = list.filter(s => s.type !== 'pickup' && isStopDone(s));
  const pending = list.filter(s => !isStopDone(s));
  donePicks.sort(stopTripOrd);
  /* r94 (a): order the PENDING pickups by trip order too. The r93 fix
     (done.concat(pending) + this function) fixes HOLD 2 — done stops
     first in trip order — but NOT the all-pending case: at HOLD 1, with
     nothing done, the pending stops stayed in the backend's
     placed_at DESC order ([OTW2-p, OTW1-p, Home-d]), so the app showed
     OTW Test Kitchen 2 first and the pins/route drew in the wrong order
     (r93 HOLD 1 watch). The pending pickups must be ordered primary
     first, then secondaries in route order from the primary toward
     Home. This is a STABLE sort and the comparator returns 0 across
     different trips, so the greedy inter-trip order is untouched;
     same-trip it orders primary first (tripKeyOf: [is_primary,
     placed_at]). Drops stay where the greedy put them; the final
     enforcePickupBeforeDrop keeps every drop after its own pickup.
     r102: the pending-pickup sort gains the active-list position tier —
     without it the sort was a no-op for a multi-group place (identical
     placed_at, is_primary absent when a detail fetch fails) and the
     backend solver's geographic order survived. */
  const pendingPicks = pending.filter(s => s.type === 'pickup');
  const pendingDrops = pending.filter(s => s.type !== 'pickup');
  pendingPicks.sort(stopTripOrd);
  return enforcePickupBeforeDrop(donePicks.concat(doneDrops, pendingPicks, pendingDrops));
}
function getOrderedStops() {
  const active = state.active || []; // [GUARD]
  if (!active.length) return [];
  const backendStops = (optimizedRoute && Array.isArray(optimizedRoute.stops)) ? optimizedRoute.stops : null;
  if (backendStops && backendStops.length > 0) {
    const matched = [];
    backendStops.forEach(bs => {
      const s = normalizeStop(bs);
      if (!s || s.lat == null || s.lng == null) return; // [GUARD] skip bad stops
      const order = matchStopToOrder(s);
      if (order) matched.push({ orderId: s.orderId, orderIds: s.orderIds, type: s.type, lat: s.lat, lng: s.lng, seq: s.seq, order: order, orders: [order] });
    });
    if (matched.length > 0) return orderStopsForTrip(normalizeTripStops(matched)); /* r93: trip-sequence invariant (done-first + re-insert omitted done pickups) */
  }
  // Fallback: derive stops from active deliveries, then order them fastest
  // (nearest-first from the rider's position, pickup before its drop).
  const out = [];
  active.forEach(o => {
    if (!o || !o.id) return; // [GUARD]
    const pk = deliveryCoords(o, 'pickup');
    if (pk) out.push({ orderId: o.id, orderIds: [String(o.id)], type: 'pickup', lat: pk.lat, lng: pk.lng, seq: 0, order: o, orders: [o] });
    const dp = deliveryCoords(o, 'drop');
    if (dp) out.push({ orderId: o.id, orderIds: [String(o.id)], type: 'drop', lat: dp.lat, lng: dp.lng, seq: 1, order: o, orders: [o] });
  });
  const from = (state.currentPos && state.currentPos.lat != null && state.currentPos.lng != null) ? state.currentPos : null;
  return orderStopsForTrip(optimizeStopsLocally(out, from)); /* r93: trip-sequence invariant */
}
function getNextStop() {
  const stops = getOrderedStops();
  const s = stops.find(x => x && x.lat != null && x.lng != null && !isStopDone(x)); // [GUARD] first pending stop
  if (!s) return null;
  // A merged stop (e.g. one Home drop for two orders) acts on its first
  // not-yet-done order, not on an already-delivered sibling.
  const ords = (s.orders && s.orders.length) ? s.orders : [s.order];
  const order = ords.find(o => o && !isOrderStopDone(o, s.type)) || s.order;
  return { lat: s.lat, lng: s.lng, order: order, type: s.type };
}
let _lastStopSig = '';
/* r97: map pin labels — Google Maps style. A Marker label can only show the
   number, so the NAME rides on an OverlayView div anchored at the pin,
   offset above-right (clear of the 30px pin). One store per map (WeakMap,
   like the leg lines); the nav destination label has its own store,
   cleared with the nav markers. The prototype is wired lazily — google
   loads async, so a top-level `new google.maps.OverlayView()` would throw
   at parse time. */
const _mapLabels = new WeakMap();
let _mapLabelProtoWired = false;
function MapLabelOverlay(map, position, text, kind) {
  this.position = position; this.text = text; this.kind = kind || '';
  this.div = null;
  this.setMap(map);
}
function ensureMapLabelProto() {
  if (_mapLabelProtoWired) return true;
  try {
    if (!window.google || !google.maps.OverlayView) return false;
    MapLabelOverlay.prototype = new google.maps.OverlayView();
    MapLabelOverlay.prototype.onAdd = function () {
      const div = document.createElement('div');
      div.className = 'map-label' + (this.kind ? ' map-label-' + this.kind : '');
      div.textContent = this.text;
      this.div = div;
      const panes = this.getPanes();
      if (panes && panes.overlayLayer) panes.overlayLayer.appendChild(div);
    };
    MapLabelOverlay.prototype.draw = function () {
      if (!this.div) return;
      try {
        const proj = this.getProjection();
        if (!proj) return;
        const p = proj.fromLatLngToDivPixel(new google.maps.LatLng(this.position.lat, this.position.lng));
        if (!p) return;
        /* r98: centred ABOVE the pin (translate(-50%,-100%) in CSS) — the
           old right-of-pin anchor ran long names off the map edge, where
           they clipped mid-word ("OTW T…t Kitchen 1"). */
        this.div.style.left = p.x + 'px';
        this.div.style.top = (p.y - 16) + 'px';
      } catch (e) {}
    };
    MapLabelOverlay.prototype.onRemove = function () {
      if (this.div && this.div.parentNode) this.div.parentNode.removeChild(this.div);
      this.div = null;
    };
    _mapLabelProtoWired = true;
    return true;
  } catch (e) { return false; }
}
function addMapLabel(gmap, pos, text, kind) {
  if (!gmap || !pos || pos.lat == null || !text) return null;
  try {
    if (!ensureMapLabelProto()) return null;
    const ov = new MapLabelOverlay(gmap, { lat: +pos.lat, lng: +pos.lng }, String(text), kind);
    if (!ov) return null;
    const list = _mapLabels.get(gmap) || [];
    list.push(ov);
    _mapLabels.set(gmap, list);
    return ov;
  } catch (e) { return null; }
}
function clearMapLabels(gmap) {
  if (!gmap) return;
  const list = _mapLabels.get(gmap) || [];
  list.forEach(ov => { try { ov.setMap(null); } catch (e) {} });
  _mapLabels.set(gmap, []);
}
function renderMapStops() {
  if (!map || !window.google) return; // [GUARD]
  let stops = [];
  try { stops = getOrderedStops().filter(s => s && s.lat != null && s.lng != null); }
  catch (e) { stops = []; } // [GUARD] never crash the map tab
  /* r82 (b): the sig includes the DISPLAY coords, so a stop whose coords
     change (or whose spread offset changes) recreates its marker. */
  const placed = spreadStopCoords(stops);
  const sig = placed.map(p => ((p.stop.orderIds || [p.stop.orderId]).join('+')) + ':' + p.stop.type + ':' + p.stop.seq + ':' + (p.lat != null ? p.lat.toFixed(5) : '-') + ',' + (p.lng != null ? p.lng.toFixed(5) : '-')).join('|');
  /* r80: after a tab switch the map object is NEW but the old markers (and
     this signature) survive — the early-return below then skipped creating
     any pins on the fresh map, leaving only the route line. */
  if (stopMarkers.length) {
    let sameMap = false;
    try { sameMap = stopMarkers[0] && stopMarkers[0].getMap() === map; } catch (e) { sameMap = false; }
    if (!sameMap) { _lastStopSig = ''; stopMarkers = []; }
  }
  if (sig === _lastStopSig && stopMarkers.length > 0) return;
  _lastStopSig = sig;
  stopMarkers.forEach(m => { try { m.setMap(null); } catch (e) {} });
  stopMarkers = [];
  try { clearMapLabels(map); } catch (e) {}
  if (!stops.length) return; // [GUARD] no stops — leave map clean
  let bounds = null;
  try { bounds = new google.maps.LatLngBounds(); } catch (e) { return; }
  /* r82 (b): markers use the spread display coords (see spreadStopCoords).
     r96: round pins (CIRCLE) — the digit centres on the disc automatically. */
  placed.forEach((p, i) => {
    try {
      const s = p.stop;
      const idx = i + 1;
      const pos = { lat: p.lat, lng: p.lng };
      const marker = new google.maps.Marker({
        position: pos, map: map, opacity: 0,
        label: { text: String(idx), color: '#fff', fontWeight: 'bold', fontSize: '14px' },
        icon: {
          path: google.maps.SymbolPath.CIRCLE,
          fillColor: s.type === 'pickup' ? '#0B1F14' : '#E4572E', /* r98: preview pins — ink pickup, red drop */
          fillOpacity: 1, strokeColor: '#fff', strokeWeight: 2.5, scale: 15,
        }
      });
      stopMarkers.push(marker);
      /* r97: the stop NAME on the pin (Google Maps style) — not during
         navigation (the nav destination label carries the current stop). */
      if (!(navActive || window._navActive)) { try { addMapLabel(map, pos, stopDisplayName(s), s.type); } catch (e) {} }
      fadeMarkerIn(marker, i * 90);
      bounds.extend(pos);
    } catch (e) {} // [GUARD] one bad marker never breaks the rest
  });
  /* r79: fit the map to every stop — EXCEPT while navigating. During
     navigation the viewport belongs to the current leg (fitMapToNavLeg);
     the r79 whole-trip fit here re-zoomed the map out on every stop-set
     change, undoing the Navigate zoom. Pins still render either way —
     only the fit is skipped.
     r97 GAP 6: the same skip while a trip is live — the Maps tab follows
     the rider (ticker panTo) and a whole-trip fit would yank the viewport
     back and park the marker at the edge (the watch symptom). The Home
     mini-map keeps its whole-trip fit: it is the overview. */
  if (stops.length > 0 && !navActive && !window._navActive && !state._navRequested && !state.tripMode) {
    try { map.fitBounds(bounds); } catch (e) {}
  }
}
function fadeMarkerIn(marker, delay) {
  delay = delay || 0;
  let start = null;
  function step(ts) {
    if (start === null) start = ts;
    const p = Math.min(Math.max((ts - start - delay) / 320, 0), 1);
    const eased = 1 - Math.pow(1 - p, 3);
    try { marker.setOpacity(eased); } catch (e) {}
    if (p < 1) requestAnimationFrame(step);
  }
  requestAnimationFrame(step);
}

/* ---- Google Routes API v2 ---- */
function decodePolyline(enc) {
  const pts = [];
  if (!enc) return pts; // [GUARD]
  let i = 0, lat = 0, lng = 0;
  try {
    while (i < enc.length) {
      let b, shift = 0, result = 0;
      do { b = enc.charCodeAt(i++) - 63; result |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
      const dlat = (result & 1) ? ~(result >> 1) : (result >> 1);
      lat += dlat;
      shift = 0; result = 0;
      do { b = enc.charCodeAt(i++) - 63; result |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
      const dlng = (result & 1) ? ~(result >> 1) : (result >> 1);
      lng += dlng;
      pts.push({ lat: lat / 1e5, lng: lng / 1e5 });
    }
  } catch (e) {}
  return pts;
}
function routesManeuverToLegacy(m) {
  const mp = {
    TURN_LEFT: 'turn-left', TURN_RIGHT: 'turn-right',
    TURN_SLIGHT_LEFT: 'turn-slight-left', TURN_SLIGHT_RIGHT: 'turn-slight-right',
    TURN_SHARP_LEFT: 'turn-sharp-left', TURN_SHARP_RIGHT: 'turn-sharp-right',
    UTURN_LEFT: 'uturn-left', UTURN_RIGHT: 'uturn-right', U_TURN: 'uturn-left',
    ROUNDABOUT_ENTER: 'roundabout-right', ROUNDABOUT_EXIT: 'roundabout-right',
    ROUNDABOUT_LEFT: 'roundabout-left', ROUNDABOUT_RIGHT: 'roundabout-right',
    FORK_LEFT: 'fork-left', FORK_RIGHT: 'fork-right',
    STRAIGHT: 'straight', DEPART: 'straight', CONTINUE: 'straight', MERGE: 'straight',
    ARRIVE: 'straight', NAME_CHANGE: 'straight'
  };
  return mp[m] || 'straight';
}
function parseRoutesDuration(s) {
  if (!s) return 0;
  let sec = 0;
  const h = /(\d+)h/.exec(s); if (h) sec += (+h[1]) * 3600;
  const m = /(\d+)m/.exec(s); if (m) sec += (+m[1]) * 60;
  const ss = /(\d+(?:\.\d+)?)s/.exec(s); if (ss) sec += Math.round(+ss[1]);
  return sec;
}
function fmtDistText(m) {
  m = Math.round(m || 0);
  return m >= 1000 ? (m / 1000).toFixed(1) + ' km' : m + ' m';
}
function normalizeRoutesResponse(data) {
  try {
    const r = data && data.routes && data.routes[0];
    if (!r) return null;
    const path = r.polyline && r.polyline.encodedPolyline ? decodePolyline(r.polyline.encodedPolyline) : [];
    const legs = (r.legs || []).map(leg => {
      const steps = (leg.steps || []).map(s => {
        const ni = s.navigationInstruction || {};
        const sl = s.startLocation && s.startLocation.latLng;
        const el = s.endLocation && s.endLocation.latLng;
        const slat = sl ? +sl.latitude : 0, slng = sl ? +sl.longitude : 0;
        const elat = el ? +el.latitude : 0, elng = el ? +el.longitude : 0;
        const dm = s.distanceMeters || 0;
        return {
          distance: { text: fmtDistText(dm), value: dm },
          instructions: ni.instructions || '',
          maneuver: routesManeuverToLegacy(ni.maneuver),
          start_location: { lat: function() { return slat; }, lng: function() { return slng; } },
          end_location: { lat: function() { return elat; }, lng: function() { return elng; } },
        };
      });
      /* r95 (F1): carry the leg endpoints (plain lat/lng) — the old
         normalizer dropped them, so navLegBounds could never tell a direct
         origin->dest leg from a via-leg. */
      const legSl = leg.startLocation && leg.startLocation.latLng;
      const legEl = leg.endLocation && leg.endLocation.latLng;
      return {
        duration: { value: parseRoutesDuration(leg.duration || leg.staticDuration) },
        distance: { value: leg.distanceMeters || 0 },
        steps: steps,
        start_location: legSl ? { lat: +legSl.latitude, lng: +legSl.longitude } : null,
        end_location: legEl ? { lat: +legEl.latitude, lng: +legEl.longitude } : null,
      };
    });
    return { routes: [{ overview_path: path, legs: legs }] };
  } catch (e) { return null; }
}
async function fetchRoutesApi(origin, dest, waypointStops) {
  await fetchBackendConfig();
  const key = MAPS_KEY || '';
  if (!key) return null;
  if (!origin || origin.lat == null || !dest || dest.lat == null) return null; // [GUARD]
  const ll = p => ({ latitude: +p.lat, longitude: +p.lng });
  const body = {
    origin: { location: { latLng: ll(origin) } },
    destination: { location: { latLng: ll(dest) } },
    travelMode: 'DRIVE',
    routingPreference: 'TRAFFIC_AWARE',
    languageCode: 'en',
    units: 'METRIC',
  };
  if (waypointStops && waypointStops.length) {
    body.intermediates = waypointStops
      .filter(s => s && s.lat != null && s.lng != null) // [GUARD]
      .map(s => ({ location: { latLng: ll(s) } }));
  }
  try {
    const res = await fetch('https://routes.googleapis.com/directions/v2:computeRoutes', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': key,
        'X-Goog-FieldMask': 'routes.duration,routes.distanceMeters,routes.polyline.encodedPolyline,routes.legs.duration,routes.legs.distanceMeters,routes.legs.steps,routes.legs.startLocation,routes.legs.endLocation',
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) return null;
    return normalizeRoutesResponse(await res.json());
  } catch (e) { return null; }
}
/* Draw the optimized route polyline on the Maps tab (no navigation mode).
   Called after renderMapStops when stops exist. */
let _routeLine = null, _routeGlow = null;
function addRouteGlow(gmap, path) {
  if (!gmap || !window.google || !path || !path.length) return null; // [GUARD]
  try {
    return new google.maps.Polyline({
      path: path, map: gmap,
      strokeColor: '#FFFFFF', strokeWeight: 12, strokeOpacity: 1.0, zIndex: 9, /* r98: preview route — opaque white casing under the ink line */
    });
  } catch (e) { return null; }
}
async function drawOptimizedRouteLine() {
  if (!map || !window.google) return; // [GUARD]
  try { if (_routeGlow) { _routeGlow.setMap(null); _routeGlow = null; } } catch (e) {}
  try { if (_routeLine) { _routeLine.setMap(null); _routeLine = null; } } catch (e) {}
  // r77: the full map now draws the same per-leg road polylines as the trip map.
  await drawTripLegRoutes(map);
}

/* ============================================================
   R77 — ROUTES API TRIP LEGS (real roads, not straight segments)
   One computeRoutes call per leg (rider → stop 1 → stop 2 → … → final
   drop), each leg drawn from its own returned encoded polyline.
   - Decoder: the app's own decodePolyline() — the Maps JS build loads
     WITHOUT the geometry library, so google.maps.geometry.encoding
     .decodePath is unavailable; no second Maps build is loaded.
   - Key: MAPS_KEY from backend /api/config (same path fetchRoutesApi
     uses) — never hardcoded.
   - Bounds fit the decoded paths so the whole road route is visible.
   - FALLBACK (mandatory): on ANY failure the leg falls back to a
     straight dashed segment and the exact failure is recorded in
     state._routesLastError (+ console.warn). Never a fake road route.
   ============================================================ */
async function fetchLegRoute(origin, dest) {
  await fetchBackendConfig();
  const key = MAPS_KEY || '';
  if (!key) return { ok: false, error: 'no Maps key from /api/config' };
  if (!origin || origin.lat == null || !dest || dest.lat == null) return { ok: false, error: 'missing leg endpoint coords' };
  const ll = pt => ({ latitude: +pt.lat, longitude: +pt.lng });
  const body = {
    origin: { location: { latLng: ll(origin) } },
    destination: { location: { latLng: ll(dest) } },
    travelMode: 'DRIVE',
  };
  let res;
  try {
    res = await fetch('https://routes.googleapis.com/directions/v2:computeRoutes', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': key,
        'X-Goog-FieldMask': 'routes.polyline.encodedPolyline,routes.distanceMeters,routes.duration',
      },
      body: JSON.stringify(body),
    });
  } catch (e) {
    return { ok: false, error: 'network error: ' + (e.message || e) };
  }
  let data = null;
  try { data = await res.json(); } catch (e) { /* non-JSON */ }
  if (!res.ok) {
    const msg = (data && data.error && (data.error.message || data.error.status)) || ('HTTP ' + res.status);
    return { ok: false, error: 'Routes API HTTP ' + res.status + ': ' + msg };
  }
  const r = data && data.routes && data.routes[0];
  if (!r) return { ok: false, error: 'empty routes array' };
  const enc = r.polyline && r.polyline.encodedPolyline;
  if (!enc) return { ok: false, error: 'route has no polyline.encodedPolyline' };
  const path = decodePolyline(enc);
  if (!path.length) return { ok: false, error: 'polyline decoded to 0 points' };
  return { ok: true, path: path, distanceMeters: r.distanceMeters || 0, duration: r.duration || '' };
}
/* r97: total road metres over a list of points (rider -> stops), one
   computeRoutes call per leg — the same legs the drawn route uses. A failed
   leg falls back to the straight haversine segment (honest: the distance is
   still the straight line, never a fake road). Returns null when there is
   nothing to sum. */
async function sumLegDistances(points) {
  if (!points || points.length < 2) return null;
  let total = 0;
  for (let i = 1; i < points.length; i++) {
    const from = points[i - 1], to = points[i];
    let leg = null;
    try { leg = await fetchLegRoute(from, to); } catch (e) { leg = null; }
    if (leg && leg.ok) total += Number(leg.distanceMeters || 0);
    else total += haversineM(from.lat, from.lng, to.lat, to.lng) || 0;
  }
  return total;
}
/* Per-map leg-line store (home mini-map and full map draw independently;
   clearing one must never wipe the other's lines). */
const _legLines = new WeakMap();
const _legState = new WeakMap();
function clearTripLegRoutes(gmap) {
  if (!gmap) return;
  const lines = _legLines.get(gmap) || [];
  lines.forEach(l => { try { l.setMap(null); } catch (e) {} });
  _legLines.set(gmap, []);
}
async function drawTripLegRoutes(gmap, force) {
  if (!gmap || !window.google) return false;
  /* r97 STAGE 1: no route line before accept — with no accepted trip there
     are no stops anyway, but say it explicitly: the offer view shows the
     restaurant-to-home distance as text, never a line. */
  if (!(state.active && state.active.length)) return false;
  /* r97: never draw the black legs on the MAIN map while navigating — they
     redraw on top of the white nav route (the watch's thick black line). */
  if (gmap === map && (navActive || window._navActive || state._navRequested)) return false;
  const stops = getOrderedStops().filter(s => s && s.lat != null && s.lng != null);
  if (!stops.length) return false;
  /* r97: the route starts at the RIDER (routeOriginPos: a rider-set pin
     first (r102), then live GPS fix, then the GPS-sourced last known
     position, then the FRESH backend position, then the last completed
     stop — never a city-centre guess) — never at the first stop while the
     rider sits elsewhere.
     No rider position yet: no line (never a fabricated origin);
     redrawRoutesOnFix / noteBackendPosition redraw when a position lands. */
  const points = routePointsForTrip(routeOriginPos(), stops);
  if (!points || points.length < 2) return false;
  // Throttle: same stops within 60 s — lines are already drawn, skip refetch.
  const sig = points.map(pt => pt.lat.toFixed(5) + ',' + pt.lng.toFixed(5)).join('|');
  const prev = _legState.get(gmap);
  if (!force && prev && prev.sig === sig && (Date.now() - prev.at) < 60000 && (_legLines.get(gmap) || []).length) {
    return prev.road;
  }
  clearTripLegRoutes(gmap);
  state._routesLastError = null;
  state._routesFallback = false;
  const bounds = new google.maps.LatLngBounds();
  const lines = [];
  let drewRoad = false;
  let totalM = 0; /* r97: this route's length, for the sheet distance */
  for (let i = 1; i < points.length; i++) {
    const from = points[i - 1], to = points[i];
    let leg = null;
    try { leg = await fetchLegRoute(from, to); } catch (e) { leg = { ok: false, error: 'exception: ' + (e.message || e) }; }
    /* r97: a legs draw can be in flight when navigation starts — re-check
       after the await, so a late leg never paints over the white nav route. */
    if (gmap === map && (navActive || window._navActive || state._navRequested)) { try { clearTripLegRoutes(gmap); } catch (e2) {} return false; }
    let path, road = false;
    if (leg && leg.ok) { path = leg.path; road = true; drewRoad = true; totalM += Number(leg.distanceMeters || 0); }
    else {
      const err = 'leg ' + i + ' (' + from.lat.toFixed(4) + ',' + from.lng.toFixed(4) + ' -> ' + to.lat.toFixed(4) + ',' + to.lng.toFixed(4) + '): ' + ((leg && leg.error) || 'unknown failure');
      state._routesLastError = err;
      state._routesFallback = true;
      try { console.warn('[r77 routes] fallback to straight segment —', err); } catch (e) {}
      path = [from, to]; /* straight-segment fallback, honestly drawn */
      totalM += haversineM(from.lat, from.lng, to.lat, to.lng) || 0;
    }
    try {
      const glow = new google.maps.Polyline({ path: path, map: gmap, strokeColor: '#000000', strokeWeight: 9, strokeOpacity: road ? 0.18 : 0.10 });
      /* r96: black route on the light map — a real road leg is a SOLID black
         line, the straight-line fallback is DASHED black (the two must never
         look alike). */
      const line = road
        ? new google.maps.Polyline({ path: path, map: gmap, strokeColor: '#000000', strokeWeight: 5, strokeOpacity: 1 })
        : new google.maps.Polyline({
            path: path, map: gmap, strokeColor: '#000000', strokeWeight: 4, strokeOpacity: 0,
            icons: [{ icon: { path: 'M 0,-1 0,1', strokeOpacity: 0.6, scale: 3 }, offset: '0', repeat: '12px' }],
          });
      lines.push(glow, line);
      path.forEach(pt => bounds.extend(pt));
    } catch (e) { /* one bad leg never breaks the map */ }
  }
  _legLines.set(gmap, lines);
  _legState.set(gmap, { sig: sig, at: Date.now(), road: drewRoad });
  /* r97: the trip's road distance IS this drawn route's length — the same
     legs just fetched (road distanceMeters, haversine for a straight
     fallback leg), so the sheet's "X km total" can never disagree with the
     line on the map. The rider's travel: current location -> pickups ->
     delivery (user correction: NOT restaurant->home alone). */
  state._tripLegsM = totalM;
  state._tripLegsSig = sig;
  try { paintTripKmLine(); } catch (e) {}
  /* r92: the mini-map fit must respect the trip sheet (see miniMapFitPadding); the full map keeps its proven 24px.
     r94 (c): skip the fit on the MAIN map while navigating — the viewport
     belongs to the current leg (fitMapToNavLeg); this whole-trip fit
     (called on the 30 s timer and every refreshTripUI) re-zoomed the map
     out and undid the Navigate zoom. The Home mini-map always keeps its
     whole-trip fit (it is the overview, never the nav view). Lines still
     draw either way — only the fit is skipped.
     r97 GAP 6: the same skip while a trip is live — the main map follows
     the rider (ticker panTo) and a whole-trip fit would yank it back. */
  if (!(gmap === map && (navActive || window._navActive || state._navRequested || state.tripMode))) {
    try { gmap.fitBounds(bounds, gmap === miniMap ? miniMapFitPadding() : 24); } catch (e) { try { gmap.fitBounds(bounds, gmap === miniMap ? 48 : 24); } catch (e2) {} }
  }
  state._routesRoadDrawn = drewRoad;
  return drewRoad;
}
/* Nearest point on a decoded road polyline (equirectangular projection).
   Used to snap the live-GPS marker onto the road path while navigating —
   the marker still follows real GPS; it is never animated along a scripted
   path and a map tap never skips a leg (delta §2.6). */
function nearestPointOnPath(pos, path) {
  if (!pos || !path || path.length < 2) return null;
  const kx = Math.cos(pos.lat * Math.PI / 180);
  let best = null, bestD = Infinity;
  for (let i = 1; i < path.length; i++) {
    const a = path[i - 1], b = path[i];
    const ax = (a.lng - pos.lng) * kx, ay = a.lat - pos.lat;
    const bx = (b.lng - pos.lng) * kx, by = b.lat - pos.lat;
    const dx = bx - ax, dy = by - ay;
    const len2 = dx * dx + dy * dy;
    let t = len2 ? ((0 - ax) * dx + (0 - ay) * dy) / len2 : 0;
    t = Math.max(0, Math.min(1, t));
    const px = ax + t * dx, py = ay + t * dy;
    const d = px * px + py * py;
    if (d < bestD) { bestD = d; best = { lat: pos.lat + py, lng: pos.lng + px / kx }; }
  }
  return best;
}

/* ---- Turn-by-turn navigation (adapted with crash guards) ---- */
let navActive = false;
let navRoutePath = null;
let lastRerouteAt = 0;
const OFF_ROUTE_THRESHOLD_M = 150;
const REROUTE_COOLDOWN_MS = 30000;
let navRouteLine = null, navGlow = null, navWatchId = null;
let navSteps = [], navCurrentStep = 0, navEtaInfo = null;
let navDestMarkers = [];
let navDestLabels = []; /* r97: nav destination name labels, cleared with the markers */
let navRerouting = false;
let _dirCache = null;
function clearNavDestMarkers() {
  navDestMarkers.forEach(m => { try { m.setMap(null); } catch (e) {} });
  navDestMarkers = [];
  navDestLabels.forEach(ov => { try { ov.setMap(null); } catch (e) {} });
  navDestLabels = [];
}
function haversineM(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLng = (lng2 - lng1) * Math.PI / 180;
  const a = Math.sin(dLat/2)**2 + Math.cos(lat1*Math.PI/180) * Math.cos(lat2*Math.PI/180) * Math.sin(dLng/2)**2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

// Auto-arrive: GPS proximity detection (user 2026-10-18: best rider app)
// When rider is within 100m of the next stop for 30+ seconds, auto-mark arrived
let _arriveCheckId = null;
let _arriveNearSince = 0;
function startAutoArrive() {
  if (_arriveCheckId) return;
  _arriveCheckId = setInterval(() => {
    try {
      if (!state.online || !state.active.length) return;
      const next = getNextStop();
      if (!next || !next.lat || !state.currentPos) return;
      const d = haversineKm(state.currentPos.lat, state.currentPos.lng, next.lat, next.lng) * 1000; // meters
      if (d < 100) {
        if (!_arriveNearSince) _arriveNearSince = Date.now();
        if (Date.now() - _arriveNearSince > 30000 && next.order) {
          // Auto-mark arrived
          const step = next.type === 'pickup' ? 'arrived-restaurant' : 'arrived-customer';
          _arriveNearSince = 0;
          toast('📍 Auto-arrived at ' + (next.type === 'pickup' ? 'restaurant' : 'customer'));
          stepAction(next.order.id, step);
        }
      } else _arriveNearSince = 0;
    } catch (e) {}
  }, 10000);
}
function stopAutoArrive() {
  if (_arriveCheckId) { clearInterval(_arriveCheckId); _arriveCheckId = null; }
  _arriveNearSince = 0;
}
function haversineKm(lat1, lon1, lat2, lon2) {
  const R = 6371, dLat = (lat2 - lat1) * Math.PI / 180, dLon = (lon2 - lon1) * Math.PI / 180;
  const a = Math.sin(dLat/2)**2 + Math.cos(lat1*Math.PI/180) * Math.cos(lat2*Math.PI/180) * Math.sin(dLon/2)**2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

let _navRetryCount = 0;
let _navGen = 0; /* r98: start generation — Stop bumps it, so a start that was awaiting GPS/fetch can never draw after the rider stopped */
let _navStarting = false; /* r80: dedupe concurrent starts (Home Navigate + Maps resume) */
let _navResumeStep = null; /* r80: turn-by-turn step to restore after a Maps-tab resume */
/* r95-routeorder: build the Routes request stop sequence in VISIT order.
   The Routes API visits origin -> intermediates in order -> destination
   (no optimizeWaypointOrder is set, so the order is preserved), so the
   CURRENT stop must be the FIRST intermediate and the LAST stop the
   destination. The old code sent dest = current stop + intermediates =
   later stops, so the road route ran rider -> stop2 -> ... -> current:
   the first turn-by-turn step guided toward the SECOND stop and the ETA
   was the long way around. Sequence = pending stops in trip order starting
   at `next` (the override case starts at the tapped stop, not at the first
   pending stop). Routes allows 25 intermediates; a rider trip has at most
   ~6 stops, and auto-advance re-fetches per leg anyway. Pure (harness). */
function buildNavRouteRequest(next, pendingStops) {
  const stops = (pendingStops || []).filter(s => s && s.lat != null && s.lng != null);
  let startIdx = 0;
  if (next && next.lat != null && next.lng != null) {
    for (let i = 0; i < stops.length; i++) {
      const st = stops[i];
      const sameType = !next.type || !st.type || st.type === next.type;
      let sameOrder = false;
      try { sameOrder = !!(next.order && st.order && next.order.id != null && String(next.order.id) === String(st.order.id)); } catch (e) {}
      let samePlace = false;
      try { samePlace = haversineM(+st.lat, +st.lng, +next.lat, +next.lng) < 50; } catch (e) {}
      if (sameType && (sameOrder || samePlace)) { startIdx = i; break; }
    }
  }
  const seq = stops.slice(startIdx);
  if (!seq.length) return null;
  const last = seq[seq.length - 1];
  return {
    dest: { lat: parseFloat(last.lat), lng: parseFloat(last.lng) },
    intermediates: seq.slice(0, -1).slice(0, 25).map(x => ({ lat: parseFloat(x.lat), lng: parseFloat(x.lng) })),
  };
}
/* r97: one fresh GPS fix, bounded — resolves null on timeout, denial, or no
   geolocation. Never blocks the navigation start: the caller falls back to
   the last known fix (with a toast) or refuses honestly. */
function freshGpsFix(timeoutMs) {
  return new Promise(resolve => {
    if (!navigator.geolocation) return resolve(null);
    let done = false;
    const ms = timeoutMs || 4000;
    const to = setTimeout(() => { if (!done) { done = true; resolve(null); } }, ms);
    try {
      navigator.geolocation.getCurrentPosition(pos => {
        if (done) return; done = true; clearTimeout(to);
        resolve({ lat: pos.coords.latitude, lng: pos.coords.longitude });
      }, () => { if (done) return; done = true; clearTimeout(to); resolve(null); },
      { enableHighAccuracy: true, timeout: ms, maximumAge: 0 });
    } catch (e) { if (!done) { done = true; clearTimeout(to); resolve(null); } }
  });
}
/* r98: retry the road route while on the straight-line fallback — at most
   once per 15 s, only while navigation is still active and still on the
   fallback. A success hands the nav over to the road route (the OK branch
   clears _navFallback); a failure simply stays on the straight line. */
let _navFallbackRetryAt = 0;
async function retryNavRoadRoute() {
  if (!navActive || !state._navFallback) return;
  if (Date.now() - _navFallbackRetryAt < 15000) return;
  _navFallbackRetryAt = Date.now();
  try {
    const next = getNextStop(); if (!next) return;
    const origin = navOriginFor(); if (!origin) return;
    const orderedStops = getOrderedStops();
    const pendingStops = orderedStops.filter(s => s && !isStopDone(s));
    const _req = buildNavRouteRequest(next, pendingStops)
      || { dest: { lat: +next.lat, lng: +next.lng }, intermediates: [] };
    const result = await Promise.race([fetchRoutesApi(origin, _req.dest, _req.intermediates), new Promise(res => setTimeout(() => res(null), 15000))]);
    if (!result || !result.routes || !result.routes[0]) return; /* stay on the fallback */
    if (!navActive || !state._navFallback) return; /* navigation ended (or already upgraded) meanwhile */
    _onDirectionsResult(result, 'OK', origin, _req.dest, _req.intermediates, next, orderedStops);
  } catch (e) {}
}
/* r102: the last distinct position for the zero-route fallback — a
   completed stop at least 50 m from `next` (the most recent confirmed
   position), else the previous leg's origin. */
function distinctNavOrigin(next) {
  try {
    const stops = getOrderedStops();
    for (let i = (stops || []).length - 1; i >= 0; i--) {
      const s = stops[i];
      if (s && s.lat != null && s.lng != null && isStopDone(s) && haversineM(+s.lat, +s.lng, +next.lat, +next.lng) >= 50) return { lat: +s.lat, lng: +s.lng };
    }
  } catch (e) {}
  try {
    const lo = state._lastNavOrigin;
    if (lo && lo.lat != null && lo.lng != null && haversineM(+lo.lat, +lo.lng, +next.lat, +next.lng) >= 50) return { lat: +lo.lat, lng: +lo.lng };
  } catch (e) {}
  return null;
}
/* r102: FOLLOW — during navigation, re-read the rider's position on a
   ticker so the marker moves, the map follows, and the turn figures count
   down live. The r101 trip proved the app read the position once at nav
   start and never again (figures frozen 20 s while the rider's backend
   position moved). GPS first (1.5 s bounded fix), backend fallback (a
   FORCED re-read — the fresh cache would hide a moved rider). Skipped
   while a GPS fix arrived in the last 8 s (the watch owns live updates
   then) and while a pin is set (the pin is the position — no GPS attempt
   to override it). One interval, owned by navigation. */
function ensureNavFollowTicker() {
  try {
    if (state._navFollowTimer) return;
    state._navFollowTimer = setInterval(() => { try { navFollowTick(); } catch (e) {} }, 5000);
  } catch (e) {}
}
function stopNavFollowTicker() {
  try { if (state._navFollowTimer) { clearInterval(state._navFollowTimer); state._navFollowTimer = null; } } catch (e) {}
}
async function navFollowTick() {
  try {
    /* r106: the tick owns the marker for the WHOLE trip, not only while
       turn-by-turn is running — between legs navigation is briefly
       inactive and the old early-return killed the ticker, so a moved
       rider never reached the marker until the next leg started. No trip
       at all: stop the ticker. */
    if (!(state.active && state.active.length) && !navActive) { stopNavFollowTicker(); return; }
    if (Date.now() - (state._lastGpsFixAt || 0) < 8000) return; /* a live GPS fix just arrived — the watch owns updates */
    let pos = null, src = null;
    if (!state._manualLoc) {
      try { pos = await freshGpsFix(1500); } catch (e) { pos = null; }
      if (pos) src = 'gps';
    }
    if (!pos) {
      try { pos = await fetchBackendPosition(4000, true); } catch (e) { pos = null; }
      if (pos) src = 'backend';
    }
    if (!pos || !src) return;
    /* r106: the marker + its YOU label move on EVERY tick, in every nav
       state — the turn figures only update while navigation is running. */
    try { showRiderMarkerAt({ lat: +pos.lat, lng: +pos.lng }); } catch (e) {}
    if (!navActive) return; /* between legs — the marker moved, the figures wait for the next leg */
    try { updateNavProgress({ lat: +pos.lat, lng: +pos.lng }, src); } catch (e) {}
  } catch (e) {}
}
async function startNavigation() {
  if (_navStarting) return; /* a start is already in flight — never stack two */
  _navStarting = true;
  const _gen = ++_navGen; /* this start's generation — checked after every await */
  /* r100: the previous leg's turn bar, route and ETA clear HERE, before
     the GPS wait and the route fetch. */
  try { resetNavUI(); } catch (e) {}
  const next = state._navDestOverride || getNextStop(); /* r93: an explicit Navigate tap targets its own stop */
  window._navActive = true;
  try { syncNavButtons(); } catch (e) {} /* r97: Start navigation hides at once */
  if (window._voiceNav === undefined) window._voiceNav = true;
  if (!next) { _navStarting = false; window._navActive = false; state._navDestOverride = null; state._navRequested = false; toast('No stops to navigate to', 'err'); return; } // [GUARD]
  if (!window.google || !map) {
    // Map still loading (slow network) — retry a few times before giving up
    if (_navRetryCount < 8) {
      _navRetryCount++;
      _navStarting = false; /* let the scheduled retry start fresh */
      setTimeout(() => { try { if (state._navRequested) startNavigation(); } catch (e) {} }, 1500); /* r98: a Stop cancels this retry */
      return;
    }
    _navRetryCount = 0;
    _navStarting = false;
    window._navActive = false;
    state._navRequested = false;
    state._navDestOverride = null;
    toast('Map not ready', 'err');
    return;
  }
  _navRetryCount = 0;
  /* r98: darken the nav map at ENTRY — r97 only darkened inside
     _onDirectionsResult, so when the origin/fetch failed the map stayed
     light AND blank. The map is dark from the moment navigation starts. */
  try { setNavDark(true); } catch (e) {}
  /* r97: origin = the rider's LIVE position. A fresh GPS fix first (bounded
     4 s — never the r81 silent death: the old code blocked on
     getCurrentPosition with no timeout). No fix: fall back to the last
     known GPS fix and SAY SO on screen; nothing known at all: refuse with
     a toast — never silently use the manual/city location ("Nellore") or
     the destination itself as the origin. This supersedes the r93
     destination-only fallback (which silently routed from the destination).
     Live position and turn-by-turn updates still arrive via the
     watchPosition started in _onDirectionsResult when GPS is available.
     r101: the fallback chain is fresh GPS -> navOriginFor (last known
     GPS, then the FRESH backend position, then the last completed stop)
     -> the backend read (started concurrently with the GPS attempt) ->
     refuse with a toast. The backend position is the rider's own
     reported fix, never a city-centre guess — and only while fresh
     (<= 15 min since this app last read it), with its age shown.
     r102: a pin the rider set is the origin FIRST — the GPS attempt below
     is skipped while a pin is set, so it can never override it. */
  state._navDestOverride = null; /* consumed — a resume uses getNextStop() */
  if (next.lat == null || next.lng == null) { _navStarting = false; window._navActive = false; state._navRequested = false; toast('No map location for this stop', 'err'); return; }
  /* r101: the GPS attempt and the backend-position read start CONCURRENTLY
     (same as drawAcceptRoute) — the backend read no longer waits for the
     4 s GPS attempt first. A live fix still wins outright. */
  let origin = null;
  let _bpP = null;
  try { _bpP = fetchBackendPosition(); } catch (e) { _bpP = null; }
  /* r102: no GPS attempt while a pin is set (see the comment above). */
  if (!state._manualLoc) { try { origin = await freshGpsFix(4000); } catch (e) { origin = null; } }
  if (_gen !== _navGen) { _navStarting = false; return; } /* r98: Stop was pressed while GPS was pending — never draw after it */
  if (origin) { try { state._gpsFix = origin; state._lastGpsFixAt = Date.now(); } catch (e) {} }
  else {
    origin = navOriginFor();
    /* r101: nothing in memory yet — await the backend read that has been
       running since the GPS attempt started. */
    if (!origin && _bpP) { try { origin = await _bpP; } catch (e) {} }
    if (origin) {
      /* r101: when the origin is the backend fallback, show its age —
         never a bare 'last known location' with no age. */
      const _bpAge = isBackendOrigin(origin) ? backendPosAgeText(freshBackendPos()) : null;
      toast(_bpAge ? ('Using your last known location \u00B7 ' + _bpAge + ' \u2014 GPS unavailable') : 'Using your last known location \u2014 GPS unavailable');
    }
  }
  if (!origin) { _navStarting = false; window._navActive = false; state._navRequested = false; toast("Can't find your location \u2014 turn on GPS to navigate", 'err'); return; }
  /* r102: origin == destination (the rider is already at the stop) must
     never produce an empty route — the r101 delivery leg drew no line and
     showed a degenerate '0 m — Head / Arriving now' card while the sheet
     said 'Arriving in ~25 min'. Fall back to the last distinct position
     (last completed stop, else the previous leg's origin). With no distinct
     position the rider is genuinely there and the 'Arriving now' card
     stands. */
  state._navOriginWasFallback = false;
  if (origin && next && next.lat != null && next.lng != null && haversineM(+origin.lat, +origin.lng, +next.lat, +next.lng) < 50) {
    const _fb = distinctNavOrigin(next);
    if (_fb) {
      state._navOriginWasFallback = true;
      origin = _fb;
      toast('Showing the route from your last stop — you are at ' + stopDisplayName(next));
    }
  }
  state._lastNavOrigin = origin ? { lat: +origin.lat, lng: +origin.lng } : null; /* r102: the previous leg's origin, for the next leg's fallback */
  const orderedStops = getOrderedStops();
  const pendingStops = orderedStops.filter(s => s && !isStopDone(s));
  /* r95-routeorder: dest = LAST pending stop, intermediates = the earlier
     stops in visit order (current stop first). The fallback (request
     builder found no pending stop — the override stop went done between
     tap and start) is a single-stop route straight to `next`. */
  const _navReq = buildNavRouteRequest(next, pendingStops)
    || { dest: { lat: +next.lat, lng: +next.lng }, intermediates: [] };
  const dest = _navReq.dest;
  const waypoints = _navReq.intermediates;
  /* r97: the fetch gets a 15 s timeout — a hung fetch used to leave
     _navStarting=true forever, so every later Navigate tap returned at
     once ("a start is already in flight") and nothing ever started. */
  try {
    const _timeout = new Promise(res => setTimeout(() => res(null), 15000));
    const result = await Promise.race([fetchRoutesApi(origin, dest, waypoints), _timeout]);
    if (_gen !== _navGen) { _navStarting = false; navRerouting = false; return; } /* r98: Stop was pressed mid-fetch — never draw after it */
    const ok = result && result.routes && result.routes[0];
    _onDirectionsResult(result, ok ? 'OK' : 'ERROR', origin, dest, waypoints, next, orderedStops, _gen);
  } catch (e) { _navStarting = false; navRerouting = false; state._navRequested = false; toast('Could not get directions', 'err'); } /* r98 (B10): a failed start clears the request, or the Maps resume timers re-fire it forever */
}
/* r94 (c): fit the map to the CURRENT LEG only (rider -> current stop),
   not the whole remaining trip. _onDirectionsResult used to fit origin +
   the full route path + every stop (the r79 whole-trip fit), which kept
   the map at the whole-trip zoom after Navigate: the route was a thin
   dashed orange line across the top third and the first turn ("70 m Head
   south, then 114 m • Turn left at TR FABRIC HOUSE") was a tiny segment
   the rider could not follow (r93 HOLD 3 watch). The route LINE still
   shows the whole remaining trip (overview polyline); only the VIEWPORT
   zooms to this leg, with padding that clears the turn-by-turn card at
   the top (110px) and the bottom stop card (170px). A degenerate leg
   (~0 m — the rider is already at the stop) centres on the destination
   at zoom 16 instead of fitting a zero-area bounds. Rotation: r95 wires
   mapId (MAP_ID 1ac58d9ddd2dde6153a1ba81, user-provided); with a
   mapId the map rotates to the GPS heading, without it the viewport stays
   north-up and only the bike icon rotates. The viewport updates per leg via
   auto-advance -> startNavigation -> a new fit. */
function _latOf(ll) { try { return typeof ll.lat === 'function' ? +ll.lat() : +ll.lat; } catch (e) { return NaN; } }
function _lngOf(ll) { try { return typeof ll.lng === 'function' ? +ll.lng() : +ll.lng; } catch (e) { return NaN; } }
function navLegBounds(origin, dest, legs) {
  if (!window.google || !google.maps || !google.maps.LatLngBounds) return null;
  const b = new google.maps.LatLngBounds();
  if (origin) b.extend(origin);
  if (dest) b.extend(dest);
  /* r95 (F1) + r95-routeorder: the CURRENT leg is the leg ENDING at the
     current stop — the `dest` argument here is the current stop (the fit
     call passes `next`, NOT the route's last stop). The Routes request is
     built in visit order (current stop first intermediate, last stop as
     destination), so the current leg is legs[0]: rider -> current stop, and
     its step geometry is what the viewport follows. When no leg ends at the
     current stop (endpoints missing from the response, or a degenerate
     route) the honest current-leg geometry is just origin + dest, the
     straight rider->next segment — never another stop's road. */
  let leg = null;
  try {
    (legs || []).forEach(function (l) {
      if (leg || !l || !l.start_location || !l.end_location || !origin || !dest) return;
      try {
        const dS = haversineM(_latOf(l.start_location), _lngOf(l.start_location), +origin.lat, +origin.lng);
        const dE = haversineM(_latOf(l.end_location), _lngOf(l.end_location), +dest.lat, +dest.lng);
        if (dS != null && isFinite(dS) && dS < 100 && dE != null && isFinite(dE) && dE < 100) leg = l;
      } catch (e) {}
    });
  } catch (e) {}
  const steps = leg && leg.steps ? leg.steps : [];
  steps.forEach(st => {
    try {
      if (st && st.start_location) b.extend({ lat: +st.start_location.lat(), lng: +st.start_location.lng() });
      if (st && st.end_location) b.extend({ lat: +st.end_location.lat(), lng: +st.end_location.lng() });
    } catch (e) {}
  });
  return b;
}
function fitMapToNavLeg(origin, dest, legs) {
  if (!map) return false;
  try {
    /* r103: a new leg resumes the street-level follow — the overview hold
       (if any) ends with the leg change. */
    try { state._navOverviewHoldUntil = 0; } catch (e) {}
    const b = navLegBounds(origin, dest, legs);
    if (!b) return false;
    if (b.isEmpty && b.isEmpty()) return false;
    /* r95 (F1/R6): assert the fit lands on the VISIBLE map object — the r94
       fit may have run against a stale map after a #/maps re-entry. */
    try {
      const vis = document.getElementById('maps-map');
      if (!vis || !map.getDiv || map.getDiv() !== vis) {
        try { console.warn('[r95 fit] map div mismatch — fit skipped'); } catch (e) {}
        try { state._viewportLog = state._viewportLog || []; state._viewportLog.push({ t: Date.now(), who: 'fitMapToNavLeg:DIV-MISMATCH', zoom: null, center: null, sameDiv: false }); } catch (e) {}
        return false;
      }
    } catch (e) {}
    const ne = b.getNorthEast(), sw = b.getSouthWest();
    const spanLat = Math.abs(ne.lat() - sw.lat());
    const spanLng = Math.abs(ne.lng() - sw.lng());
    /* Leg span under ~50 m (rider already at the stop): fitBounds on a
       near-zero bounds zooms wildly, so centre on the destination. */
    if (spanLat < 0.00045 && spanLng < 0.00045) {
      map.setCenter(dest || origin);
      map.setZoom(16);
      try { logViewport('fitMapToNavLeg:degenerate'); } catch (e) {}
      return true;
    }
    map.fitBounds(b, { top: 110, right: 48, bottom: 170, left: 48 });
    try { logViewport('fitMapToNavLeg'); } catch (e) {}
    return true;
  } catch (e) { return false; }
}
/* r102: the rider marker — a distinct marker (zIndex above the stop pins)
   + a YOU label, shown at nav start and moved by the follow ticker and by
   updateNavProgress. The r101 trip showed no marker at all: with GPS
   denied, updateNavProgress never ran, so the marker was never positioned
   on the nav map — and when the rider's position coincided with the Home
   stop pin, the pin painted over it. */
let riderMarkerLabel = null;
function showRiderMarkerAt(pos) {
  try {
    if (!pos || pos.lat == null || pos.lng == null) return;
    if (typeof riderMarker !== 'undefined' && riderMarker) {
      try { riderMarker.setPosition({ lat: +pos.lat, lng: +pos.lng }); } catch (e) {}
      try { riderMarker.setVisible(true); } catch (e) {}
      try { riderMarker.setZIndex(1000); } catch (e) {}
    }
    try {
      if (typeof map !== 'undefined' && map && window.google) {
        if (riderMarkerLabel) { try { riderMarkerLabel.setMap(null); } catch (e) {} riderMarkerLabel = null; }
        riderMarkerLabel = addMapLabel(map, { lat: +pos.lat, lng: +pos.lng }, 'YOU', 'rider');
      }
    } catch (e) {}
  } catch (e) {}
}
function moveRiderMarkerLabel(pos) {
  /* r102: the YOU label rides with the marker — reposition the existing
     overlay (draw() re-projects from this.position). */
  try {
    if (!riderMarkerLabel || !pos || pos.lat == null) return;
    riderMarkerLabel.position = { lat: +pos.lat, lng: +pos.lng };
    if (typeof riderMarkerLabel.draw === 'function') riderMarkerLabel.draw();
  } catch (e) {}
}
function _onDirectionsResult(result, status, origin, dest, waypoints, next, orderedStops, gen) {
  if (gen != null && gen !== _navGen) return; /* r98: a stale result (Stop pressed mid-fetch) must not draw */
  navRerouting = false;
  _navStarting = false;
  if (status !== 'OK' || !result || !result.routes || !result.routes[0]) {
    /* r98: never a blank nav — the Routes fetch failed (or timed out), so
       draw the straight origin -> waypoints -> dest route and show a
       minimal turn card from the haversine distance. The rider still sees
       the route, the destination and a direction; the road route replaces
       it on the next retry. */
    try { setNavDark(true); } catch (e) {}
    try {
      const fbPts = [];
      if (origin) fbPts.push({ lat: +origin.lat, lng: +origin.lng });
      (waypoints || []).forEach(w => { if (w && w.lat != null) fbPts.push({ lat: +w.lat, lng: +w.lng }); });
      if (dest) fbPts.push({ lat: +dest.lat, lng: +dest.lng });
      if (map && window.google && fbPts.length >= 2) {
        if (navRouteLine) { navRouteLine.setMap(null); navRouteLine = null; }
        if (navGlow) { navGlow.setMap(null); navGlow = null; }
        navRouteLine = new google.maps.Polyline({ path: fbPts, map: map, strokeColor: '#0B1F14', strokeWeight: 7, strokeOpacity: 1.0, zIndex: 10 }); /* r98: ink on the LIGHT nav map (preview) */
        try { clearTripLegRoutes(map); } catch (e) {}
        navRoutePath = fbPts.slice();
        try { fitMapToNavLeg(origin, dest, []); } catch (e) {}
      /* r106: centre on the rider at street level from the first frame
         (same as the OK branch) — the fallback fit frames the whole
         straight route and parks the rider at the edge. */
      try { if (map && origin) { centreMapOnRider(origin); map.setZoom(NAV_STREET_ZOOM); } } catch (e) {}
      }
      navSteps = [];
      navCurrentStep = 0;
      navActive = true;
      try { state._navCardStopKey = next ? (String((next.order && next.order.id) || '') + ':' + next.type) : null; } catch (e) {} /* r102: the stop this turn card was drawn for */
      try { ensureNavFollowTicker(); } catch (e) {} /* r102: FOLLOW starts with the route */
      try { state._navRiderPos = origin ? { lat: +origin.lat, lng: +origin.lng } : null; showRiderMarkerAt(origin); } catch (e) {} /* r102: the rider marker + YOU label, from the first frame */
      state._navFallback = true; /* r98: this is the straight-line fallback — the road route is retried, not forgotten */
      state._navFallbackDest = dest ? { lat: +dest.lat, lng: +dest.lng } : null;
      state._navRoadPath = fbPts.slice(); /* r98: the live marker snaps onto the fallback path too */
      /* r106: the fallback route's length is the trip total while the
         road route is unavailable (straight-line sum — the road total
         replaces it on retry). */
      try {
        let _fbM = 0;
        for (let _i = 1; _i < fbPts.length; _i++) _fbM += haversineM(fbPts[_i - 1].lat, fbPts[_i - 1].lng, fbPts[_i].lat, fbPts[_i].lng) || 0;
        state._navRouteTotalM = _fbM; state._navRouteTotalS = null;
      } catch (e) {}
      try { paintTripKmLine(); } catch (e) {}
      state._navRequested = false;
      try { syncNavButtons(); } catch (e) {}
      const _nm = (next && (next.type === 'pickup' ? (next.order && (next.order.restaurant_name || 'Restaurant')) : stopDisplayName(next))) || 'your stop';
      const _d = (origin && dest) ? haversineM(+origin.lat, +origin.lng, +dest.lat, +dest.lng) : null;
      const _card = document.getElementById('nav-turn-card');
      if (_card) _card.style.display = '';
      const _dist = document.getElementById('nav-dist');
      if (_dist) _dist.textContent = (_d != null) ? fmtDistText(_d) : '';
      const _instr = document.getElementById('nav-instr');
      if (_instr) _instr.textContent = 'Head toward ' + _nm;
      const _then = document.getElementById('nav-then');
      if (_then) _then.style.display = 'none';
      /* r98 (B7): the fallback turn card gets its ETA block too — never a stale/blank ETA. */
      const _etaT = document.getElementById('nav-eta-text');
      if (_etaT) _etaT.textContent = (_d != null) ? fmtDistText(_d) : '';
      const _etaS = document.getElementById('nav-eta-sub');
      if (_etaS) _etaS.textContent = 'Arriving at ' + _nm + ' · straight route';
      navEtaInfo = { etaTxt: (_d != null ? fmtDistText(_d) : ''), distTxt: '', remMin: null, remM: (_d != null ? Math.round(_d) : null) };
      /* r98 (B4): the fallback draws the destination pin + label, like the OK branch. */
      const _fSeq = (orderedStops || []).findIndex(s => s && s.lat === next.lat && s.lng === next.lng);
      try { drawNavStopMarkers(next, _fSeq >= 0 ? _fSeq + 1 : 1); } catch (e) {}
      try { updateNavBanner(); } catch (e) {}
      /* r98 (B3): the fallback is not static — the GPS watch follows the rider
         (updateNavProgress's tail runs with empty steps) and retries the road
         route on the next fix (throttled inside retryNavRoadRoute). */
      /* r102: no GPS watch while a pin is set (see the OK branch above). */
      if (!state._manualLoc && navigator.geolocation) {
        if (navWatchId !== null) { try { navigator.geolocation.clearWatch(navWatchId); } catch (e) {} }
        navWatchId = navigator.geolocation.watchPosition(
          p => {
            updateNavProgress({ lat: p.coords.latitude, lng: p.coords.longitude, speed: p.coords.speed, heading: p.coords.heading });
            if (state._navFallback && !_navStarting && !navRerouting) { try { retryNavRoadRoute(); } catch (e) {} }
          },
          () => {},
          { enableHighAccuracy: true }
        );
      } else navWatchId = null;
    } catch (e) {}
    toast('Road route unavailable \u2014 showing a straight route', 'err');
    return;
  }
  if (!map || !window.google) return; // [GUARD]
  try {
    if (navRouteLine) { navRouteLine.setMap(null); navRouteLine = null; }
    if (navGlow) { navGlow.setMap(null); navGlow = null; }
    const path = result.routes[0].overview_path || [];
    navGlow = addRouteGlow(map, path);
    navRouteLine = new google.maps.Polyline({
      path: path, map: map,
      strokeColor: '#0B1F14', strokeWeight: 7, strokeOpacity: 1.0, zIndex: 10, /* r98: NO blue route — ink on the light nav map (preview) */
    });
    /* r97: the black trip legs (drawTripLegRoutes on the main map) redraw on
       top of the nav route on every 30 s tick / refreshTripUI — the watch
       read a thick BLACK line. Clear them now; drawTripLegRoutes refuses
       the main map while navigating, and exitNavigation redraws them. */
    try { clearTripLegRoutes(map); } catch (e) {}
    const allLegs = result.routes[0].legs || [];
    navSteps = allLegs.reduce((acc, l) => acc.concat(l.steps || []), []);
    navCurrentStep = 0;
    state._navFallback = false; state._navFallbackDest = null; /* r98: the road route arrived — no longer the fallback */
    /* r80: resume the turn-by-turn step from before the tab switch. */
    if (_navResumeStep != null && _navResumeStep > 0 && _navResumeStep < navSteps.length) { navCurrentStep = _navResumeStep; }
    _navResumeStep = null;
    state._navRequested = false;
    navActive = true;
    try { state._navCardStopKey = next ? (String((next.order && next.order.id) || '') + ':' + next.type) : null; } catch (e) {} /* r102: the stop this turn card was drawn for */
    try { ensureNavFollowTicker(); } catch (e) {} /* r102: FOLLOW starts with the route */
    try { state._navRiderPos = origin ? { lat: +origin.lat, lng: +origin.lng } : null; showRiderMarkerAt(origin); } catch (e) {} /* r102: the rider marker + YOU label, from the first frame */
    try { syncNavButtons(); } catch (e) {} /* r97: Start navigation stays hidden while navigating */
    setNavDark(true); /* r96: navigation is dark — map + cards */
    const nh = document.getElementById('nav-turn-card');
    if (nh) nh.style.display = ''; /* r80: the card is rebuilt hidden on every Maps visit */
    updateNavBanner();
    const etaText = document.getElementById('nav-eta-text');
    const etaSub = document.getElementById('nav-eta-sub');
    let totSec = 0, totM = 0;
    allLegs.forEach(l => {
      if (l.duration && l.duration.value) totSec += l.duration.value;
      if (l.distance && l.distance.value) totM += l.distance.value;
    });
    /* r97: etaBanner was UNDECLARED (only usages, zero declarations) — with
       'use strict' this threw ReferenceError inside the giant try, skipping
       everything after it: ETA text/sub never set, drawNavStopMarkers never
       ran, navRoutePath never assigned, and the watchPosition GPS-follow
       setup never ran (no step advancement, no follow). The turn card
       content was already set before the throw, which is why the card
       appeared on the second tap but with no ETA and no follow. */
    /* r106: the drawn road route's total IS the trip total — the single
       source for the sheet, the bottom bar and the nav figures (the r105
       sheet read 16.5 / 2.5 / 3.7 km across legs while nav said
       16.7 / 4.0 / 2.1, from three different computations). */
    try { state._navRouteTotalM = totM; state._navRouteTotalS = totSec; } catch (e) {}
    try { paintTripKmLine(); } catch (e) {} /* the sheet total repaints at once */
    const etaBanner = document.getElementById('nav-turn-card');
    if (etaBanner && etaText) {
      /* r81: a ~0 m route (rider already at the stop) is "Arriving now", never
         a "0 min • 0 m" card that reads as a broken ETA. */
      const etaTxt = (totSec <= 0 && totM < 50) ? 'Arriving now'
        : (totSec >= 3600
          ? Math.floor(totSec / 3600) + 'h ' + Math.round((totSec % 3600) / 60) + 'm'
          : Math.round(totSec / 60) + ' min');
      const distTxt = (totSec <= 0 && totM < 50) ? '' : (totM >= 1000 ? (totM / 1000).toFixed(1) + ' km' : Math.round(totM) + ' m');
      etaText.textContent = distTxt ? etaTxt + ' • ' + distTxt : etaTxt;
      if (etaSub && next && next.order) {
        const isPickup = next.type === 'pickup';
        const destName = stopDisplayName(next); /* r97: the destination NAME, not "customer's location" */
        etaSub.textContent = isPickup ? 'Arriving at ' + destName + ' for pickup' : 'Arriving at ' + destName;
      }
      etaBanner.classList.add('show');
      navEtaInfo = { etaTxt: etaTxt, distTxt: distTxt, remMin: Math.round(totSec / 60), remM: Math.round(totM) };
    }
    const _seqIdx = (orderedStops || []).findIndex(s => s && s.lat === next.lat && s.lng === next.lng);
    drawNavStopMarkers(next, _seqIdx >= 0 ? _seqIdx + 1 : 1);
    try {
      navRoutePath = path.map(p => ({ lat: p.lat, lng: p.lng }));
      state._navRoadPath = navRoutePath; /* r77: live marker snaps onto this road path */
    } catch (e) { navRoutePath = null; state._navRoadPath = null; }
    lastRerouteAt = Date.now();
    /* r95 (F1): the leg fit moved OUT of this try (see below the catch) — a
       throw anywhere above used to skip it silently. The route line still
       shows the whole remaining trip; only the viewport zooms to this leg. */
    if (navWatchId !== null && navigator.geolocation) navigator.geolocation.clearWatch(navWatchId);
    /* r93: live position only when GPS exists — without it the route +
       destination + ETA already shown above ARE the navigation; the watch
       adds live updates when a fix becomes available. Never throw here. */
    /* r102: no GPS watch while a pin is set — the pin is the position, and
       the follow ticker reads it from the backend instead. */
    if (!state._manualLoc && navigator.geolocation) {
      navWatchId = navigator.geolocation.watchPosition(
        p => updateNavProgress({ lat: p.coords.latitude, lng: p.coords.longitude, speed: p.coords.speed, heading: p.coords.heading }),
        () => {},
        { enableHighAccuracy: true }
      );
    } else navWatchId = null;
  } catch (e) { navRerouting = false; }
  /* r95 (F1): the leg fit lives OUTSIDE the giant try above — any throw in
     the route-line / ETA / banner / marker writes used to skip it silently
     (the catch only reset navRerouting), which is the prime suspect for the
     r94 holds showing the zoom-13 creation view. The fit has its own guard
     + fallback (centre on the origin at zoom 16) and logs the viewport. */
  try {
    const _legs = (result && result.routes && result.routes[0] && result.routes[0].legs) || [];
    let _fitOk = false;
    /* r95-routeorder: fit the leg ending at the CURRENT stop (`next`).
       The route's destination is the LAST stop since the route-order fix,
       so fitting to `dest` would show the wrong end of the trip. */
    try { _fitOk = fitMapToNavLeg(origin, next, _legs); } catch (e) { _fitOk = false; }
    if (!_fitOk) { try { map.setCenter(origin); map.setZoom(16); logViewport('fitMapToNavLeg:FALLBACK'); } catch (e2) {} }
  } catch (e) { try { map.setCenter(origin); map.setZoom(16); } catch (e2) {} }
  /* r106: the rider arrow is CENTRED in active navigation (Apple Maps) —
     the leg fit above frames origin→dest, which parks the rider at the
     edge of the frame for a long leg (r105: rider at the right edge).
     Centre on the rider at street level from the first frame; the route
     ahead stays visible, and the whole-route view lives on the accept
     zoom + the overview button. */
  try { if (map && origin) { centreMapOnRider(origin); map.setZoom(NAV_STREET_ZOOM); } } catch (e) {}
}
// Voice navigation: speak turn-by-turn instructions (user 2026-10-18: best rider app)
let _lastSpokenStep = -1;
function speakInstruction(text) {
  try {
    if (!('speechSynthesis' in window)) return;
    if (!window._voiceNav) return; // voice toggle
    window.speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.rate = 1.1; u.volume = 1;
    window.speechSynthesis.speak(u);
  } catch (e) {}
}
/* r96: Share ETA — the live ETA as shareable text (navigator.share, else
   clipboard, else a toast). No URL: the rider has no customer track link. */
function shareEta() {
  try {
    const next = getNextStop();
    const eta = (typeof navEtaInfo !== 'undefined' && navEtaInfo) ? navEtaInfo : (next ? nextStopEtaInfo() : null);
    const name = next && next.order ? (next.type === 'pickup' ? (next.order.restaurant_name || 'the restaurant') : (next.order.customer_name || 'the customer')) : 'the next stop';
    const when = (eta && eta.etaTxt) ? eta.etaTxt : (eta && eta.min != null && eta.min > 0 ? eta.min + ' min' : 'soon');
    const text = 'Floop delivery — on the way to ' + name + ', arriving in ' + when + '.';
    if (navigator.share) { navigator.share({ text: text }).catch(() => {}); return; }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(() => toast('ETA copied — paste it anywhere')).catch(() => toast(text));
      return;
    }
    toast(text);
  } catch (e) {}
}
/* r103: Apple-Maps-style navigation (user 2026-11-29) — full-screen map,
   street-level riding zoom, turn card on top, bottom bar with arrival /
   minutes / distance + Share ETA, round buttons on the right. Layout and
   zoom match the screenshot; colours stay ours (ink route, light map,
   never blue, no orange except the logo). */
function arrivalClockText(min) {
  /* Arrival clock for the bottom bar ("1:30 AM arrival") — derived from
     the ETA minutes, never invented: now + min, in the rider's local time. */
  try {
    if (min == null || !isFinite(+min) || +min <= 0) return null;
    const d = new Date(Date.now() + Math.round(+min) * 60000);
    let h = d.getHours();
    const ap = h >= 12 ? 'PM' : 'AM';
    h = h % 12 || 12;
    return h + ':' + String(d.getMinutes()).padStart(2, '0') + ' ' + ap;
  } catch (e) { return null; }
}
function setMapsOrderExpanded(v) {
  try {
    state._mapsOrderExpanded = !!v;
    const w = document.getElementById('maps-wrap');
    if (w) w.classList.toggle('tripbar-expanded', !!v);
  } catch (e) {}
}
function toggleMapsOrderExpanded() { try { setMapsOrderExpanded(!state._mapsOrderExpanded); } catch (e) {} }
const NAV_STREET_ZOOM = 17; /* r103: street level (Apple Maps driving zoom) — a 390px phone shows ~450 m across */
/* r106: Apple-Maps framing (the user's 2026-11-30 screenshots, his car):
   the rider arrow sits centred horizontally but just BELOW the vertical
   middle (~57% down the screen), so the road ahead fills the upper screen
   and the route runs to the top. panTo alone parks the rider dead centre
   (50%); pan the map up by ~7% of its height after centring. Pixel-based,
   so it is zoom-independent. Used on every leg start AND on every follow
   tick — a plain panTo anywhere would re-centre the rider to 50%. */
function centreMapOnRider(pos) {
  try {
    if (!map || !pos || pos.lat == null) return false;
    map.panTo({ lat: +pos.lat, lng: +pos.lng });
    try {
      const div = map.getDiv ? map.getDiv() : null;
      const h = div ? (div.clientHeight || div.offsetHeight || 0) : 0;
      if (h > 0) map.panBy(0, -Math.round(h * 0.07));
    } catch (e) {}
    return true;
  } catch (e) { return false; }
}
function ensureNavStreetZoom() {
  /* r103: the riding view is street level with the rider centred and
     following. The accept sequence fits the whole route first; once the
     rider is moving, the follow owns the viewport at street level. Never
     zooms out, never fights a rider who zoomed in further, and respects
     the 30 s overview hold (the overview button is the escape hatch). */
  try {
    if (!navActive) return false;
    if (!map || !window.google) return false;
    if (state._navOverviewHoldUntil && Date.now() < state._navOverviewHoldUntil) return false;
    let z = null;
    try { z = map.getZoom(); } catch (e) {}
    if (z == null || !isFinite(z)) return false;
    if (z >= NAV_STREET_ZOOM) return false;
    map.setZoom(NAV_STREET_ZOOM);
    try { logViewport('ensureNavStreetZoom'); } catch (e) {}
    return true;
  } catch (e) { return false; }
}
function fitNavOverview() {
  /* r103: route overview — re-fit the WHOLE remaining route (the road
     path when drawn, else the stops + rider). Sets a 30 s hold so the
     street-level follow does not yank the viewport straight back. */
  try {
    if (!map || !window.google) { toast('Map is still loading', 'err'); return false; }
    const pts = [];
    try { (navRoutePath || []).forEach(p => { if (p && p.lat != null) pts.push(p); }); } catch (e) {}
    if (!pts.length) {
      try { (getOrderedStops() || []).forEach(s => { if (s && s.lat != null) pts.push({ lat: s.lat, lng: s.lng }); }); } catch (e) {}
      try { if (state.currentPos && state.currentPos.lat != null) pts.push(state.currentPos); } catch (e) {}
    }
    if (pts.length < 2) { toast('No route to show yet', 'err'); return false; }
    const b = new google.maps.LatLngBounds();
    pts.forEach(p => b.extend(p));
    if (b.isEmpty && b.isEmpty()) { toast('No route to show yet', 'err'); return false; }
    map.fitBounds(b, { top: 120, right: 64, bottom: 190, left: 64 });
    state._navOverviewHoldUntil = Date.now() + 30000;
    try { logViewport('fitNavOverview'); } catch (e) {}
    return true;
  } catch (e) { return false; }
}
/* r97: full step list — tapping the turn card shows every turn (instruction
   + distance each, current highlighted). Display only; tapping a step does
   not jump the navigation (the GPS follow owns the current step). */function openNavStepsSheet() {
  if (!navSteps.length) { toast(navActive ? 'No turn-by-turn steps — the straight route is showing. The road route will appear when it loads.' : 'No turns yet — directions are loading.', 'err'); return; } /* r98: "loading" is a lie once navigation is already running on the fallback */
  closeNavStepsSheet();
  const el = document.createElement('div');
  el.id = 'nav-steps-sheet';
  el.innerHTML = `<div class="nss-backdrop"></div><div class="nss-card">
    <div class="nss-head"><b>All turns</b><span>${navSteps.length} steps</span><button class="nss-close" id="nss-close" type="button">\u2715</button></div>
    <div class="nss-list">${navSteps.map((s, i) => {
      const instr = (s.instructions || '').replace(/<[^>]*>/g, '');
      const dist = s.distance ? s.distance.text : '';
      return `<div class="nss-row${i === navCurrentStep ? ' cur' : ''}${i < navCurrentStep ? ' done' : ''}"><span class="nss-n">${i + 1}</span><div class="grow"><div class="nss-i">${esc(instr) || 'Continue'}</div><div class="nss-d">${esc(dist)}</div></div>${i === navCurrentStep ? '<span class="nss-cur">NOW</span>' : ''}</div>`;
    }).join('')}</div></div>`;
  document.body.appendChild(el);
  const bd = el.querySelector('.nss-backdrop'); if (bd) bd.onclick = () => closeNavStepsSheet();
  const cb = document.getElementById('nss-close'); if (cb) cb.onclick = () => closeNavStepsSheet();
}
function closeNavStepsSheet() { try { const el = document.getElementById('nav-steps-sheet'); if (el) el.remove(); } catch (e) {} }
function updateNavBanner() {
  if (!navSteps.length || navCurrentStep >= navSteps.length) return;
  const step = navSteps[navCurrentStep];
  // Speak new steps aloud
  if (navCurrentStep !== _lastSpokenStep) {
    _lastSpokenStep = navCurrentStep;
    const dist = step.distance ? step.distance.text : '';
    const instr = step.instructions ? step.instructions.replace(/<[^>]*>/g, '') : '';
    if (instr) speakInstruction(dist ? ('In ' + dist + ', ' + instr) : instr);
  }
  if (!step) return; // [GUARD]
  const dist = step.distance ? step.distance.text : '';
  const instr = step.instructions ? step.instructions.replace(/<[^>]*>/g, '') : '';
  const dEl = document.getElementById('nav-dist');
  const iEl = document.getElementById('nav-instr');
  if (dEl) dEl.textContent = dist;
  if (iEl) iEl.textContent = instr;
  const tbbCard = document.getElementById('nav-turn-card');
  if (tbbCard) { tbbCard.classList.remove('tbb-swap'); void tbbCard.offsetWidth; tbbCard.classList.add('tbb-swap'); }
  const maneuver = step.maneuver || '';
  const icons = {
    'turn-left': '⬅️', 'turn-right': '➡️',
    'turn-slight-left': '↖️', 'turn-slight-right': '↗️',
    'turn-sharp-left': '⬅️', 'turn-sharp-right': '➡️',
    'uturn-left': '↩️', 'uturn-right': '↪️',
    'roundabout-left': '🔄', 'roundabout-right': '🔄',
    'fork-left': '↖️', 'fork-right': '↗️',
    'straight': '⬆️',
  };
  const icEl = document.getElementById('nav-turn-icon');
  if (icEl) icEl.textContent = icons[maneuver] || '⬆️';
  const thenEl = document.getElementById('nav-then');
  if (thenEl) {
    if (navCurrentStep + 1 < navSteps.length) {
      const ns = navSteps[navCurrentStep + 1];
      const ni = ns && ns.instructions ? ns.instructions.replace(/<[^>]*>/g, '').substring(0, 40) : '';
      thenEl.textContent = 'Then ' + (ns && ns.distance ? ns.distance.text : '') + ' • ' + ni;
      thenEl.style.display = 'block';
    } else thenEl.style.display = 'none';
  }
}
/* r102: the remaining distance/time for the current leg, recomputed live
   from the steps still ahead — the current step's remaining haversine to
   its end plus the full distance/duration of the steps after it. The
   current step's remaining time scales with its remaining distance. Only
   the ETA text + navEtaInfo are written, and only when the text changed. */
function updateNavRemaining(riderPos) {
  try {
    if (!navSteps || !navSteps.length || navCurrentStep >= navSteps.length) return;
    const cur = navSteps[navCurrentStep];
    if (!cur || !cur.end_location) return;
    if (!riderPos || riderPos.lat == null || riderPos.lng == null) return;
    let remM = 0, remS = 0;
    try { remM = haversineM(+riderPos.lat, +riderPos.lng, cur.end_location.lat(), cur.end_location.lng()); } catch (e) { return; }
    if (!isFinite(remM)) return;
    const curDist = (cur.distance && cur.distance.value) ? +cur.distance.value : 0;
    const curDur = (cur.duration && cur.duration.value) ? +cur.duration.value : 0;
    if (curDist > 0 && curDur > 0) remS += curDur * Math.min(1, remM / curDist);
    for (let i = navCurrentStep + 1; i < navSteps.length; i++) {
      const s = navSteps[i];
      if (!s) continue;
      if (s.distance && s.distance.value) remM += +s.distance.value;
      if (s.duration && s.duration.value) remS += +s.duration.value;
    }
    const etaTxt = (remS <= 0 && remM < 50) ? 'Arriving now' : (remS >= 3600 ? Math.floor(remS / 3600) + 'h ' + Math.round((remS % 3600) / 60) + 'm' : Math.round(remS / 60) + ' min');
    const distTxt = (remS <= 0 && remM < 50) ? '' : (remM >= 1000 ? (remM / 1000).toFixed(1) + ' km' : Math.round(remM) + ' m');
    const txt = distTxt ? etaTxt + ' \u2022 ' + distTxt : etaTxt;
    const etaText = document.getElementById('nav-eta-text');
    if (etaText && etaText.textContent !== txt) etaText.textContent = txt;
    navEtaInfo = { etaTxt: etaTxt, distTxt: distTxt, remMin: Math.round(remS / 60), remM: Math.round(remM) }; /* r106: the live remaining minutes/metres, for the bottom bar (liveNavEta) */
    /* r106: the bottom bar's ETA line updates on every tick too — the bar
       only repaints on a sig change (updateMapsPanels), so a tick between
       panel calls must still move the figures. */
    try {
      const _be = document.getElementById('rmaps-order-eta');
      if (_be) { const _lv = liveNavEta(); if (_lv && _lv.barTxt) _be.textContent = _lv.barTxt; }
    } catch (e) {}
  } catch (e) {}
}
function updateNavProgress(riderPos, src) {
  if (!navActive || !riderPos) return; // [GUARD]
  /* r98: the step logic below no-ops gracefully with empty steps (the
     fallback) — the marker-follow tail must still run, so the guard no
     longer requires steps. */
  let advanced = false;
  while (navCurrentStep + 1 < navSteps.length) {
    const ns = navSteps[navCurrentStep + 1];
    if (!ns || !ns.start_location) break;
    let dStart = Infinity;
    try { dStart = haversineM(riderPos.lat, riderPos.lng, ns.start_location.lat(), ns.start_location.lng()); } catch (e) {}
    if (dStart < 50) { navCurrentStep++; advanced = true; }
    else break;
  }
  if (!advanced) {
    const step = navSteps[navCurrentStep];
    if (step && step.end_location) {
      let distM = Infinity;
      try { distM = haversineM(riderPos.lat, riderPos.lng, step.end_location.lat(), step.end_location.lng()); } catch (e) {}
      if (distM < 30 && navCurrentStep + 1 < navSteps.length) { navCurrentStep++; advanced = true; }
    }
  }
  if (advanced) updateNavBanner();
  else {
    /* r97: count the current turn's distance down on every GPS fix — the
       step only advances at 50 m / 30 m, so without this the "70 m" sits
       frozen while the rider rides toward the turn. (A stationary rider
       correctly sees no countdown.) */
    try {
      const step = navSteps[navCurrentStep];
      if (step && step.end_location) {
        const dEl = document.getElementById('nav-dist');
        if (dEl) {
          let rem = Infinity;
          try { rem = haversineM(riderPos.lat, riderPos.lng, step.end_location.lat(), step.end_location.lng()); } catch (e) {}
          if (isFinite(rem)) dEl.textContent = fmtDistText(rem);
        }
      }
    } catch (e) {}
  }
  if (navRoutePath && navRoutePath.length > 0 && Date.now() - lastRerouteAt > REROUTE_COOLDOWN_MS) {
    let minDist = Infinity;
    for (const pt of navRoutePath) {
      if (!pt || pt.lat == null) continue; // [GUARD]
      const d = haversineM(riderPos.lat, riderPos.lng, pt.lat, pt.lng);
      if (d < minDist) minDist = d;
      if (minDist < OFF_ROUTE_THRESHOLD_M) break;
    }
    if (minDist >= OFF_ROUTE_THRESHOLD_M && !navRerouting) {
      navRerouting = true;
      startNavigation();
    }
  }
  // Glide the rider marker to the live position — snapped onto the decoded
  // road path when close to it (<= 60 m), so the marker rides the road, not
  // the straight line. A real detour still shows true GPS (no fake snap).
  if (riderMarker && riderPos.lat != null) {
    let target = { lat: +riderPos.lat, lng: +riderPos.lng };
    try {
      const snap = nearestPointOnPath(target, state._navRoadPath);
      if (snap && haversineM(target.lat, target.lng, snap.lat, snap.lng) <= 60) target = snap;
    } catch (e) {}
    glideMarkerTo(riderMarker, target, 900);
    riderMarker.setVisible(true);
    try { riderMarker.setZIndex(1000); } catch (e) {} /* r102: above the stop pins */
    try { moveRiderMarkerLabel(target); } catch (e) {} /* r102: the YOU label rides with the marker */
    /* r95 (F3): follow the rider — the map used to freeze at the Navigate
       viewport while the marker drove off-screen. centreMapOnRider keeps
       the rider framed just below the middle (no per-fix zoom; zoom
       changes only on leg change via F1). */
    try { centreMapOnRider(target); } catch (e) {}
    try { ensureNavStreetZoom(); } catch (e) {} /* r103: riding zooms to street level and follows (Apple Maps) */
    /* r95 (F4): rotate the map to the GPS heading — only on a vector map
       (MAP_ID set); on raster tiles setHeading is a no-op and is skipped. */
    try { if (MAP_ID && map && map.setHeading && riderPos.heading != null && isFinite(+riderPos.heading)) map.setHeading(+riderPos.heading); } catch (e) {}
  }
  state.currentPos = { lat: riderPos.lat, lng: riderPos.lng };
  /* r102: only a real GPS fix refreshes the GPS provenance — a backend
     position must never be stamped as GPS (it would then win the origin
     chain as a 'live' fix). The backend position is the rider's stored
     position, so currentPos is backend-sourced instead. */
  if (src === 'backend') { try { state._currentPosSource = 'backend'; } catch (e) {} }
  else { try { noteGpsFix({ lat: riderPos.lat, lng: riderPos.lng }); } catch (e) {} /* r97: keep the last GPS fix fresh while navigating */ }
  try { if (src !== 'backend') state._lastGpsFixAt = Date.now(); } catch (e) {}
  try { state._navRiderPos = { lat: +riderPos.lat, lng: +riderPos.lng }; } catch (e) {}
  try { updateNavRemaining(riderPos); } catch (e) {} /* r102: the turn figures count down live */
}
function drawNavStopMarkers(nextStop, stopNumber) {
  if (!nextStop || !window.google || !map) return; // [GUARD]
  clearNavDestMarkers();
  const isPickup = nextStop.type === 'pickup';
  const color = isPickup ? '#0B1F14' : '#E4572E'; /* r98: preview pins — ink pickup, red drop */
  const num = (stopNumber != null && stopNumber > 0) ? String(stopNumber) : '1';
  try {
    const marker = new google.maps.Marker({
      position: { lat: nextStop.lat, lng: nextStop.lng },
      map: map,
      title: 'Stop ' + num,
      label: { text: num, color: '#fff', fontWeight: 'bold', fontSize: '14px' },
      icon: {
        path: google.maps.SymbolPath.CIRCLE,
        scale: 16, fillColor: color, fillOpacity: 1,
        strokeColor: '#fff', strokeWeight: 3,
      }
    });
    navDestMarkers.push(marker);
    /* r97: the destination NAME on the pin, for the whole leg. */
    try { const lb = addMapLabel(map, { lat: nextStop.lat, lng: nextStop.lng }, stopDisplayName(nextStop), nextStop.type); if (lb) navDestLabels.push(lb); } catch (e) {}
    fadeMarkerIn(marker, 0);
  } catch (e) {}
}
/* r106: the turn card + route stay MOUNTED across a leg change — the old
   leg's card, route line and ETA remain visible until the new leg's data
   replaces them in _onDirectionsResult. The r100 clear-everything left
   the card empty, the route gone and the map on the whole-route overview
   for the whole GPS+fetch wait on every Start (the r105 flash, and the
   turn card that sat collapsed 18:39→21:09). A stale card for ~2 s beats
   a blank one. Only the card's stop key is forgotten (it is
   syncNavToCurrentStop's stage-change trigger). exitNavigation still does
   the real clear when navigation truly ends. */
function resetNavUI() {
  state._navCardStopKey = null; /* r102: the turn card's stop is forgotten with the card */
}

/* r106: repaint the turn card from the last-known leg (navSteps +
   navEtaInfo) after a Maps remount — renderMaps rebuilds the card hidden
   + empty, and the new leg's route fetch has not landed yet. Returns true
   when the card was restored. */
function restoreNavCardFromState() {
  try {
    if (!(navActive || window._navActive || state._navRequested)) return false;
    const card = document.getElementById('nav-turn-card');
    if (!card) return false;
    if (!navSteps || !navSteps.length || navCurrentStep >= navSteps.length) return false;
    try { updateNavBanner(); } catch (e) {}
    const etaText = document.getElementById('nav-eta-text');
    if (etaText && navEtaInfo) {
      const txt = navEtaInfo.distTxt ? navEtaInfo.etaTxt + ' \u2022 ' + navEtaInfo.distTxt : navEtaInfo.etaTxt;
      if (etaText.textContent !== txt) etaText.textContent = txt;
    }
    const etaSub = document.getElementById('nav-eta-sub');
    if (etaSub) {
      try {
        const nx = getNextStop();
        if (nx && nx.order) {
          const nm = stopDisplayName(nx);
          etaSub.textContent = nx.type === 'pickup' ? 'Arriving at ' + nm + ' for pickup' : 'Arriving at ' + nm;
        }
      } catch (e) {}
    }
    card.style.display = '';
    return true;
  } catch (e) { return false; }
}

function exitNavigation() {
  try { stopNavFollowTicker(); } catch (e) {} /* r102: FOLLOW ends with navigation */
  try { state._navOverviewHoldUntil = 0; } catch (e) {} /* r103: the overview hold ends with navigation */
  try { setMapsOrderExpanded(false); } catch (e) {} /* r103: the trip bar collapses with navigation */
  state._navCardStopKey = null; /* r102 */
  window._navActive = false;
  navActive = false;
  _navGen++; /* r98: invalidate any start still awaiting GPS/fetch */
  _navRetryCount = 0; /* r98 (B11): a stopped nav must not carry a spent retry budget into the next one */
  state._navFallback = false; state._navFallbackDest = null; /* r98: the fallback ends with the nav */
  state._navDestOverride = null;
  _navResumeStep = null;
  state._navRequested = false;
  state._navRoadPath = null; /* r77: drop the road path when navigation ends */
  navSteps = []; navCurrentStep = 0; navEtaInfo = null;
  try {
    if (navRouteLine) { navRouteLine.setMap(null); navRouteLine = null; }
    if (navGlow) { navGlow.setMap(null); navGlow = null; }
    if (navWatchId !== null && navigator.geolocation) { navigator.geolocation.clearWatch(navWatchId); navWatchId = null; }
  } catch (e) {}
  clearNavDestMarkers();
  setNavDark(false); /* r96: navigation ended — back to the light map */
  const nh = document.getElementById('nav-turn-card');
  if (nh) nh.style.display = 'none';
  try { syncNavButtons(); } catch (e) {} /* r97: the Start navigation button returns */
  /* r97: the black trip legs were cleared at nav start — redraw them now
     that the white nav route is gone (drawTripLegRoutes refuses the main
     map while navigating, so this is the only redraw path). */
  try { drawOptimizedRouteLine(); } catch (e) {}

}

/* ============================================================
   SELF-UPDATE (ported from the customer app, 2026-10-17)
   The rider app had no self-update: a stale cached build (like the one
   seen 2026-10-17 with the map gap + slow GPS) sat on the phone until the
   rider closed all of Safari. Now the app fetches version.txt on boot and
   whenever the tab becomes visible again; if the served build differs from
   APP_V it reloads — but never while an offer is on screen, turn-by-turn
   navigation is running, or the rider is in login/onboarding/approval.
   version.txt ships beside app.js in the deploy (no-store fetch so it is
   never itself stale).
   ============================================================ */
var _vCheckedAt = 0;

function _safeToAutoReload() {
  var tk = document.getElementById('takeover-root');
  if (tk && tk.firstChild) return false;            // incoming offer pill
  if (document.querySelector('.offer-sheet')) return false; // offer bottom sheet while riding
  if (document.getElementById('celebrate')) return false; // r77: celebration overlay open
  try { if (state.tripMode) return false; } catch (e) {} // r77: trip in progress
  try { if (document.querySelector('.otp-boxes input:focus')) return false; } catch (e) {} // r77: OTP step active
  var secOffer = document.getElementById('sec-offer');
  if (secOffer && secOffer.style.display !== 'none') return false; // r77: sheet offer open
  var secAddon = document.getElementById('sec-addon');
  if (secAddon && secAddon.style.display !== 'none') return false; // r77: add-on offer open
  try { if (typeof navActive !== 'undefined' && navActive) return false; } catch (e) {}
  var h = location.hash || '';
  if (h.indexOf('#/onboarding') === 0 || h.indexOf('#/approval') === 0 ||
      h.indexOf('#/login') === 0 || h.indexOf('#/register') === 0) return false;
  return true;
}

function checkAppVersion(force) {
  var t = Date.now();
  if (!force && t - _vCheckedAt < 60000) return;
  _vCheckedAt = t;
  fetch('version.txt?x=' + t, { cache: 'no-store' })
    .then(function (r) { if (!r.ok) throw 0; return r.text(); })
    .then(function (txt) {
      txt = (txt || '').trim();
      if (txt && txt !== APP_V && (force || _safeToAutoReload())) location.reload();
    })
    .catch(function () {});
}

document.addEventListener('DOMContentLoaded', function () { checkAppVersion(true); });
document.addEventListener('visibilitychange', function () {
  if (!document.hidden) checkAppVersion(false);
});
