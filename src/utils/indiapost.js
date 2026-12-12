// server/services/indiapost.js
// India Post (CEPT) API client: token caching + authenticated fetch.
// Credentials come from env vars, never hard-code them.
//
//   INDIAPOST_BASE_URL=https://test.cept.gov.in/beextcustomer   (sandbox)
//   INDIAPOST_USERNAME=...
//   INDIAPOST_PASSWORD=...

const BASE = process.env.INDIAPOST_BASE_URL || 'https://test.cept.gov.in/beextcustomer';
const REFRESH_MARGIN_MS = 90 * 1000; // refresh 90s before expiry (token lives ~15 min)

let cached = { token: null, expiresAt: 0 };
let inflight = null; // avoids several parallel logins when the token expires

async function login() {
  const res = await fetch(`${BASE}/v1/access/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: process.env.INDIAPOST_USERNAME,
      password: process.env.INDIAPOST_PASSWORD,
    }),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json?.data?.access_token) {
    throw new Error(`India Post login failed (${res.status}): ${JSON.stringify(json).slice(0, 300)}`);
  }
  const ttlSec = Number(json.data.expires_in) || 900;
  cached = {
    token: json.data.access_token,
    expiresAt: Date.now() + ttlSec * 1000,
  };
  return cached.token;
}

export async function getToken() {
  if (cached.token && Date.now() < cached.expiresAt - REFRESH_MARGIN_MS) {
    return cached.token;
  }
  if (!inflight) inflight = login().finally(() => { inflight = null; });
  return inflight;
}

// Authenticated request helper. Retries once with a fresh token on 401.
export async function ipFetch(path, options = {}, retry = true) {
  const token = await getToken();
  const res = await fetch(`${BASE}${path}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(options.headers || {}),
      Authorization: `Bearer ${token}`,
    },
  });
  if (res.status === 401 && retry) {
    cached = { token: null, expiresAt: 0 };
    return ipFetch(path, options, false);
  }
  return res;
}

// Step 2 helper: pincode / post office lookup
export async function searchPincode(pincode) {
  if (!/^\d{6}$/.test(String(pincode))) throw new Error('Pincode must be 6 digits');
  const res = await ipFetch(`/v1/pincode-search?pincode=${pincode}&office-type=post`);
  return res.json();
}

/* ───────────────────────────────────────────────────────────────
   Exports expected by routes/order.js
   shipOrder / retryPendingShipments / syncTracking / applyTrackingUpdate
   are PLACEHOLDERS (safe no-ops) until the India Post booking and
   tracking payloads are confirmed from the docs. Orders still work;
   they just aren't booked or tracked automatically yet.
   ─────────────────────────────────────────────────────────────── */

const warned = new Set();
const notYet = (name) => {
  if (!warned.has(name)) {
    warned.add(name);
    console.warn(`[indiapost] ${name}() is not implemented yet; skipping.`);
  }
};

// Called by order.js after payment: will book the article (Step 4) + label (Step 5)
export async function shipOrder(_orderId) {
  notYet('shipOrder');
}

// Called every 5 min: will retry orders whose booking failed earlier
export async function retryPendingShipments() {
  notYet('retryPendingShipments');
}

// Called every 5 min: will poll /v1/tracking/bulk (Step 6) and update orders
export async function syncTracking() {
  notYet('syncTracking');
}

// Called by the webhook route: will map India Post push updates to orders
export async function applyTrackingUpdate(_body) {
  notYet('applyTrackingUpdate');
}

// Used by GET /api/orders/pincode/:pin. Must return { prepaid, city, state }.
// Per the India Post docs the response is a list of post offices, each with
// pincode, office_id, office_type_code, delivery_office_flag, city_name, state_name.
// A pincode is treated as deliverable if some office has delivery_office_flag === true
// and office_type_code !== 'BPO'.
export async function checkPincode(pincode) {
  const json = await searchPincode(pincode);
  const offices = Array.isArray(json) ? json : Array.isArray(json?.data) ? json.data : [];
  const deliverable = offices.filter(
    (o) => o?.delivery_office_flag === true && o?.office_type_code !== 'BPO'
  );
  const first = deliverable[0] || offices[0] || {};
  return {
    prepaid: deliverable.length > 0,
    city: first.city_name || undefined,
    state: first.state_name || undefined,
    officeId: deliverable[0]?.office_id, // handy later for booking (delivery office)
  };
}