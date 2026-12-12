import { query } from '../db/pool.js';

/**
 * Shiprocket integration (ships via India Post when SHIPROCKET_COURIER_ID is set to its courier id).
 * Needs Node 18+ (built-in fetch).
 *
 * Env vars:
 *   SHIPROCKET_EMAIL, SHIPROCKET_PASSWORD   API user (Settings → API → Configure → Create an API User)
 *   SHIPROCKET_PICKUP_LOCATION              pickup address nickname from Settings → Pickup Addresses
 *   SHIPROCKET_COURIER_ID                   India Post courier id (see scripts/shiprocket-couriers.js)
 *   SHIPROCKET_AUTO_SHIP=true               turn automatic shipping on (off by default)
 *   SHIPROCKET_ITEM_WEIGHT_KG               weight of one bottle incl. packaging (default 0.4)
 *   SHIPROCKET_LENGTH_CM / _BREADTH_CM / _HEIGHT_CM   parcel size (default 12 / 8 / 18)
 *   SHIPROCKET_WEBHOOK_TOKEN                token you set on the Shiprocket webhook
 */

const BASE = 'https://apiv2.shiprocket.in/v1/external';
const MAX_ATTEMPTS = 5;

/* ── API client (the login token lasts 10 days; we refresh after 9) ── */
let token = null;
let tokenExpiresAt = 0;

async function login() {
  const { SHIPROCKET_EMAIL: email, SHIPROCKET_PASSWORD: password } = process.env;
  if (!email || !password) throw new Error('SHIPROCKET_EMAIL / SHIPROCKET_PASSWORD are not set');
  const res = await fetch(`${BASE}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.token) throw new Error(`Shiprocket login failed: ${data.message || res.status}`);
  token = data.token;
  tokenExpiresAt = Date.now() + 9 * 24 * 60 * 60 * 1000;
}

async function sr(method, path, body, retry = true) {
  if (!token || Date.now() > tokenExpiresAt) await login();
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401 && retry) {
    token = null;
    return sr(method, path, body, false);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const detail = data.errors ? JSON.stringify(data.errors) : data.message || '';
    throw new Error(`Shiprocket ${res.status}: ${detail}`);
  }
  return data;
}

/** Couriers that can deliver between two pincodes (used by the helper script). */
export async function serviceability({ from, to, weight = 0.5 }) {
  const qs = new URLSearchParams({
    pickup_postcode: from,
    delivery_postcode: to,
    weight: String(weight),
    cod: '0',
  });
  const data = await sr('GET', `/courier/serviceability/?${qs}`);
  return data?.data?.available_courier_companies || [];
}

/* ── Shipping flow ── */
const inFlight = new Set();
const num = (v, fallback) => Number(v) || fallback;

async function buildPayload(o) {
  const { rows: items } = await query(
    `SELECT oi.product_id, p.name, oi.quantity, oi.unit_price
     FROM order_items oi JOIN products p ON p.id = oi.product_id
     WHERE oi.order_id = $1`,
    [o.id]
  );
  const [first, ...rest] = String(o.shipping_name).trim().split(/\s+/);
  const units = items.reduce((n, i) => n + i.quantity, 0);

  return {
    order_id: `BIL-${String(o.id).slice(0, 8).toUpperCase()}`,
    order_date: new Date(o.created_at).toISOString().slice(0, 16).replace('T', ' '),
    pickup_location: process.env.SHIPROCKET_PICKUP_LOCATION || 'Primary',
    billing_customer_name: first,
    ...(rest.length ? { billing_last_name: rest.join(' ') } : {}),
    billing_address: o.shipping_address,
    billing_city: o.city,
    billing_pincode: o.pincode,
    billing_state: o.state,
    billing_country: 'India',
    billing_email: o.email,
    billing_phone: o.shipping_phone,
    shipping_is_billing: true,
    order_items: items.map((i) => ({
      name: i.name,
      sku: String(i.product_id).slice(0, 8),
      units: i.quantity,
      selling_price: Number(i.unit_price),
    })),
    payment_method: 'Prepaid', // everything is paid online now
    shipping_charges: Number(o.shipping_fee),
    sub_total: Number(o.subtotal),
    length: num(process.env.SHIPROCKET_LENGTH_CM, 12),
    breadth: num(process.env.SHIPROCKET_BREADTH_CM, 8),
    height: num(process.env.SHIPROCKET_HEIGHT_CM, 18),
    weight: Math.max(0.05, units * num(process.env.SHIPROCKET_ITEM_WEIGHT_KG, 0.4)),
  };
}

/**
 * Create the Shiprocket order, assign India Post, and schedule pickup.
 * Safe to call repeatedly: it resumes from the step that failed. Never throws.
 */
export async function shipOrder(orderId) {
  if (process.env.SHIPROCKET_AUTO_SHIP !== 'true') return;
  if (inFlight.has(orderId)) return;
  inFlight.add(orderId);

  try {
    const { rows } = await query('SELECT * FROM orders WHERE id = $1', [orderId]);
    const o = rows[0];
    if (!o || !o.paid_at || o.status === 'cancelled' || o.pickup_requested_at) return;

    await query('UPDATE orders SET shipping_attempts = shipping_attempts + 1 WHERE id = $1', [orderId]);

    // 1. Order in Shiprocket
    let shipmentId = o.shiprocket_shipment_id;
    if (!shipmentId) {
      const created = await sr('POST', '/orders/create/adhoc', await buildPayload(o));
      if (!created.shipment_id) throw new Error(`Order not created: ${created.message || 'no shipment id'}`);
      shipmentId = created.shipment_id;
      await query(
        `UPDATE orders SET shiprocket_order_id = $2, shiprocket_shipment_id = $3, shipping_status = 'created'
         WHERE id = $1`,
        [orderId, created.order_id, shipmentId]
      );
    }

    // 2. Assign India Post. Without a courier id we stop here and you pick the courier in the panel.
    const courierId = process.env.SHIPROCKET_COURIER_ID;
    if (!courierId) {
      console.log(`📦 Order ${orderId} created in Shiprocket. Set SHIPROCKET_COURIER_ID to assign automatically.`);
      return;
    }
    if (!o.awb_code) {
      const awb = await sr('POST', '/courier/assign/awb', {
        shipment_id: shipmentId,
        courier_id: Number(courierId),
      });
      const info = awb?.response?.data;
      if (awb.awb_assign_status === 0 || !info?.awb_code) {
        throw new Error(`AWB not assigned: ${awb?.message || 'check wallet balance and courier id'}`);
      }
      await query(
        `UPDATE orders
            SET awb_code = $2, courier_name = $3, shipping_status = 'awb_assigned',
                courier = $3, tracking_number = $2, tracking_url = $4, status_updated_at = now()
          WHERE id = $1`,
        [
          orderId,
          String(info.awb_code),
          info.courier_name || 'India Post',
          `https://shiprocket.co/tracking/${encodeURIComponent(info.awb_code)}`,
        ]
      );
    }

    // 3. Pickup
    await sr('POST', '/courier/generate/pickup', { shipment_id: [shipmentId] });
    await query(
      `UPDATE orders SET pickup_requested_at = now(), shipping_status = 'pickup_scheduled', shipping_error = NULL
       WHERE id = $1`,
      [orderId]
    );
    console.log(`🚚 Order ${orderId} handed to Shiprocket (pickup requested)`);
  } catch (e) {
    console.error(`❌ Shipping failed for order ${orderId}:`, e.message);
    await query('UPDATE orders SET shipping_error = $2 WHERE id = $1', [orderId, e.message.slice(0, 500)]).catch(() => {});
  } finally {
    inFlight.delete(orderId);
  }
}

/** Retry paid orders whose shipping did not finish (runs from the 5-minute sweep). */
export async function retryPendingShipments() {
  if (process.env.SHIPROCKET_AUTO_SHIP !== 'true' || !process.env.SHIPROCKET_COURIER_ID) return;
  const { rows } = await query(
    `SELECT id FROM orders
     WHERE paid_at IS NOT NULL AND pickup_requested_at IS NULL AND status <> 'cancelled'
       AND shipping_attempts < $1 AND paid_at > now() - interval '3 days'
     ORDER BY paid_at LIMIT 10`,
    [MAX_ATTEMPTS]
  );
  for (const { id } of rows) await shipOrder(id);
}

/* Order statuses your admin/Track Order page use. Check yours with: SELECT DISTINCT status FROM orders; */
const STATUS_SHIPPED = 'shipped';
const STATUS_DELIVERED = 'delivered';

function mapStatus(text) {
  const t = String(text).toUpperCase();
  if (t.includes('RTO') || t.includes('UNDELIVERED') || t.includes('CANCEL')) return null;
  if (t.includes('DELIVERED')) return STATUS_DELIVERED;
  if (['PICKED UP', 'IN TRANSIT', 'OUT FOR DELIVERY', 'SHIPPED'].some((k) => t.includes(k))) return STATUS_SHIPPED;
  return null;
}

/** Save a tracking status sent by Shiprocket's webhook. */
export async function applyTrackingUpdate(body) {
  const awb = body?.awb ? String(body.awb) : null;
  const status = body?.current_status || body?.shipment_status;
  if (!awb || !status) return;

  await query(
    'UPDATE orders SET shipping_status = $2, status_updated_at = now() WHERE awb_code = $1',
    [awb, String(status).slice(0, 100)]
  );

  // Move the order status forward (never backwards, never for delivered/cancelled orders)
  const next = mapStatus(status);
  if (next) {
    await query(
      `UPDATE orders SET status = $2
       WHERE awb_code = $1 AND status NOT IN ('delivered', 'cancelled') AND status <> $2`,
      [awb, next]
    ).catch((e) => console.error('Order status not updated (check your status values):', e.message));
  }
}

/**
 * Backup for the webhook: every 30 minutes, ask Shiprocket for the latest status of orders in transit
 * and apply it the same way. Means delivery is picked up even if the webhook is missing or failing.
 */
let lastSync = 0;
export async function syncTracking() {
  if (process.env.SHIPROCKET_AUTO_SHIP !== 'true') return;
  if (Date.now() - lastSync < 30 * 60 * 1000) return;
  lastSync = Date.now();

  const { rows } = await query(
    `SELECT awb_code FROM orders
     WHERE awb_code IS NOT NULL AND status NOT IN ('delivered', 'cancelled')
       AND paid_at > now() - interval '30 days'
     ORDER BY paid_at LIMIT 30`
  );
  for (const { awb_code } of rows) {
    try {
      const data = await sr('GET', `/courier/track/awb/${encodeURIComponent(awb_code)}`);
      const t = data?.tracking_data;
      const current = t?.shipment_track?.[0]?.current_status;
      if (current) await applyTrackingUpdate({ awb: awb_code, current_status: current });
    } catch (e) {
      console.error(`Tracking sync failed for ${awb_code}:`, e.message);
    }
  }
}