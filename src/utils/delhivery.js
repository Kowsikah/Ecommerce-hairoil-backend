import { pool, query } from '../db/pool.js';

/* ──────────────────────────────────────────────────────────────
   Delhivery B2C integration
   Flow: paid order → create shipment (get AWB) → [pickup] → tracking
         via webhook (push) + polling (fallback) → delivered.
   Env is read lazily so it works regardless of when dotenv loads.
   ────────────────────────────────────────────────────────────── */

const env = (k, d = '') => process.env[k] ?? d;
const base = () => env('DELHIVERY_BASE_URL', 'https://track.delhivery.com'); // staging: https://staging-express.delhivery.com
export const delhiveryEnabled = () => !!env('DELHIVERY_API_TOKEN');
const autoShip = () => env('DELHIVERY_AUTO_SHIP') === 'true';

const MAX_ATTEMPTS = 5;
const RETRY_AFTER_MIN = 5;

/* ── HTTP helper ── */
async function dlv(path, { method = 'GET', params, form, json } = {}) {
  const url = new URL(path, base());
  if (params) for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);

  const headers = { Authorization: `Token ${env('DELHIVERY_API_TOKEN')}`, Accept: 'application/json' };
  let body;
  if (form) {
    headers['Content-Type'] = 'application/x-www-form-urlencoded';
    body = new URLSearchParams(form).toString();
  } else if (json) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(json);
  }

  const res = await fetch(url, { method, headers, body, signal: AbortSignal.timeout(20_000) });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = { raw: text }; }
  if (!res.ok) {
    const err = new Error(`Delhivery ${res.status}: ${text.slice(0, 300)}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

/* ── 1. Pincode serviceability (use at checkout) ── */
export async function checkPincode(pin) {
  if (!delhiveryEnabled()) return { serviceable: true, prepaid: true, cod: false, unknown: true };
  const data = await dlv('/c/api/pin-codes/json/', { params: { filter_codes: pin } });
  const p = data?.delivery_codes?.[0]?.postal_code;
  if (!p) return { serviceable: false, prepaid: false, cod: false };
  return {
    serviceable: p.pre_paid === 'Y' || p.cod === 'Y',
    prepaid: p.pre_paid === 'Y',
    cod: p.cod === 'Y',
    city: p.district,
    state: p.state_code,
  };
}

/* ── 2. Create shipment → AWB ── */
async function createShipment(o, items) {
  const qty = items.reduce((n, i) => n + i.quantity, 0);
  const perItemG = Number(env('DELHIVERY_ITEM_WEIGHT_G', 500));
  const weightG = Math.max(100, qty * perItemG);

  const payload = {
    shipments: [
      {
        name: o.shipping_name,
        add: o.shipping_address,
        pin: o.pincode,
        city: o.city,
        state: o.state,
        country: 'India',
        phone: o.shipping_phone,
        order: o.id,                                   // our reference; Delhivery rejects duplicates
        payment_mode: 'Prepaid',                       // orders here are always paid via Razorpay
        cod_amount: '0',
        total_amount: String(o.total),
        order_date: new Date(o.created_at).toISOString(),
        products_desc: items.map((i) => `${i.name} x${i.quantity}`).join(', ').slice(0, 200),
        hsn_code: env('DELHIVERY_HSN_CODE'),
        quantity: String(qty),
        weight: String(weightG),                       // grams
        shipment_length: env('DELHIVERY_PKG_L_CM', '20'),
        shipment_width: env('DELHIVERY_PKG_W_CM', '15'),
        shipment_height: env('DELHIVERY_PKG_H_CM', '10'),
        seller_name: env('DELHIVERY_SELLER_NAME'),
        seller_add: env('DELHIVERY_SELLER_ADDRESS'),
        seller_inv: o.id.slice(0, 8).toUpperCase(),
        shipping_mode: 'Surface',                      // or 'Express'
        address_type: 'home',
      },
    ],
    pickup_location: { name: env('DELHIVERY_PICKUP_LOCATION') }, // must match the warehouse name in your Delhivery panel EXACTLY
  };

  const res = await dlv('/api/cmu/create.json', {
    method: 'POST',
    form: { format: 'json', data: JSON.stringify(payload) },
  });

  const pkg = res?.packages?.[0];
  if (!res?.success || !pkg?.waybill) {
    const why = pkg?.remarks?.join?.('; ') || pkg?.remarks || res?.rmk || JSON.stringify(res).slice(0, 300);
    throw new Error(`Delhivery rejected shipment: ${why}`);
  }
  return pkg.waybill;
}

/**
 * Create the Delhivery shipment for a paid order. Safe to call repeatedly / concurrently:
 * the UPDATE below "claims" the order, so only one caller proceeds.
 * Does nothing unless DELHIVERY_API_TOKEN is set and DELHIVERY_AUTO_SHIP=true (or force).
 */
export async function shipOrder(orderId, { force = false } = {}) {
  if (!delhiveryEnabled() || (!autoShip() && !force)) return null;

  try {
    const { rows } = await query(
      `UPDATE orders
          SET shipping_locked_at = now(), shipping_attempts = shipping_attempts + 1
        WHERE id = $1 AND awb_code IS NULL AND status = 'pending' AND paid_at IS NOT NULL
          AND shipping_attempts < $2
          AND (shipping_locked_at IS NULL
               OR shipping_locked_at < now() - ($3 || ' minutes')::interval)
      RETURNING *`,
      [orderId, MAX_ATTEMPTS, String(RETRY_AFTER_MIN)]
    );
    const o = rows[0];
    if (!o) return null; // already shipped, in progress elsewhere, or out of attempts

    const { rows: items } = await query(
      `SELECT p.name, oi.quantity FROM order_items oi
         JOIN products p ON p.id = oi.product_id WHERE oi.order_id = $1`,
      [orderId]
    );

    try {
      const awb = await createShipment(o, items);
      await query(
        `UPDATE orders
            SET awb_code = $2, tracking_number = $2, courier_name = 'Delhivery', courier = 'Delhivery',
                tracking_url = $3, shipping_status = 'Manifested', status_updated_at = now(),
                shipping_error = NULL
          WHERE id = $1`,
        [orderId, awb, `https://www.delhivery.com/track/package/${awb}`]
      );
      console.log(`📦 Order ${orderId} → Delhivery AWB ${awb}`);
      return awb;
    } catch (e) {
      await query('UPDATE orders SET shipping_error = $2 WHERE id = $1', [orderId, e.message.slice(0, 500)]);
      console.error(`❌ Delhivery shipment failed for ${orderId}:`, e.message);
      return null;
    }
  } catch (e) {
    console.error('shipOrder error:', e.message);
    return null;
  }
}

/** Sweep: retry paid orders that still have no AWB (called every 5 min from order.js). */
export async function retryPendingShipments() {
  if (!delhiveryEnabled() || !autoShip()) return;
  const { rows } = await query(
    `SELECT id FROM orders
      WHERE status = 'pending' AND awb_code IS NULL AND paid_at IS NOT NULL
        AND shipping_attempts < $1
        AND (shipping_locked_at IS NULL OR shipping_locked_at < now() - ($2 || ' minutes')::interval)
      ORDER BY created_at LIMIT 20`,
    [MAX_ATTEMPTS, String(RETRY_AFTER_MIN)]
  );
  for (const { id } of rows) await shipOrder(id);
}

/* ── 3. Tracking ── */

// Delhivery timestamps come without a timezone and are IST
const toIso = (s) => {
  if (!s) return null;
  return /Z|[+-]\d\d:?\d\d$/.test(s) ? s : `${s}+05:30`;
};

const NOT_YET_PICKED = /^(manifested|not picked|pickup (scheduled|pending)|pending pickup)/i;

/** Write one status update for an AWB. Used by both the webhook and the poller. */
async function applyStatus(awb, st) {
  if (!awb || !st?.Status) return;
  const text = String(st.Status);
  const type = String(st.StatusType || '').toUpperCase();
  const delivered = type === 'DL' || /^delivered$/i.test(text);
  const moving = !delivered && !NOT_YET_PICKED.test(text);

  await query(
    `UPDATE orders
        SET shipping_status   = $2,
            status_updated_at = COALESCE($3::timestamptz, now()),
            tracking_synced_at = now(),
            status = CASE WHEN $4 THEN 'delivered'
                          WHEN $5 AND status = 'pending' THEN 'shipped'
                          ELSE status END,
            delivered_at = CASE WHEN $4 THEN COALESCE(delivered_at, now()) ELSE delivered_at END
      WHERE awb_code = $1 AND status NOT IN ('delivered', 'cancelled')`,
    [awb, text, toIso(st.StatusDateTime), delivered, moving]
  );
}

/** Webhook body from Delhivery. Shape: { Shipment: { AWB, Status: { Status, StatusType, StatusDateTime, ... } } } */
export async function applyTrackingUpdate(body) {
  const s = body?.Shipment || body?.shipment || body;
  const awb = s?.AWB || s?.awb || s?.Waybill;
  await applyStatus(awb, s?.Status || s?.status);
}

/** Poll Delhivery for orders in transit (fallback for missed webhooks). 50 AWBs per call. */
export async function syncTracking() {
  if (!delhiveryEnabled()) return;
  const { rows } = await query(
    `SELECT awb_code FROM orders
      WHERE awb_code IS NOT NULL AND courier_name = 'Delhivery'
        AND status IN ('pending', 'shipped')
        AND (tracking_synced_at IS NULL OR tracking_synced_at < now() - interval '30 minutes')
      ORDER BY tracking_synced_at NULLS FIRST LIMIT 100`
  );
  const awbs = rows.map((r) => r.awb_code);

  for (let i = 0; i < awbs.length; i += 50) {
    const chunk = awbs.slice(i, i + 50);
    try {
      const data = await dlv('/api/v1/packages/json/', { params: { waybill: chunk.join(',') } });
      for (const row of data?.ShipmentData || []) {
        await applyStatus(row?.Shipment?.AWB, row?.Shipment?.Status);
      }
      await query('UPDATE orders SET tracking_synced_at = now() WHERE awb_code = ANY($1)', [chunk]);
    } catch (e) {
      console.error('Delhivery tracking sync failed:', e.message);
    }
  }
}

/* ── 4. Extras: pickup, label, cancel (call from an admin route or script) ── */

/** Ask Delhivery to pick up N packages from your warehouse. Skip if you have a recurring pickup set up. */
export async function requestPickup({ date, time = '15:00:00', packages }) {
  const r = await dlv('/fm/request/new/', {
    method: 'POST',
    json: {
      pickup_location: env('DELHIVERY_PICKUP_LOCATION'),
      pickup_date: date,               // 'YYYY-MM-DD'
      pickup_time: time,               // 'HH:MM:SS'
      expected_package_count: packages,
    },
  });
  await query(
    `UPDATE orders SET pickup_requested_at = now()
      WHERE courier_name = 'Delhivery' AND status = 'pending' AND pickup_requested_at IS NULL AND awb_code IS NOT NULL`
  );
  return r;
}

/** Shipping label (PDF URL(s) in the response). */
export async function getLabel(awb, size = 'A4') {
  return dlv('/api/p/packing_slip', { params: { wbns: awb, pdf: 'true', pdf_size: size } });
}

/** Cancel a shipment that has not been picked up yet. */
export async function cancelShipment(awb) {
  const r = await dlv('/api/p/edit', { method: 'POST', json: { waybill: awb, cancellation: 'true' } });
  await query(`UPDATE orders SET shipping_status = 'Cancelled' WHERE awb_code = $1`, [awb]);
  return r;
}
