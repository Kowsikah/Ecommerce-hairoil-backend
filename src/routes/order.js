import crypto from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import rateLimit from 'express-rate-limit';
import Razorpay from 'razorpay';
import { pool, query } from '../db/pool.js';
import { sendOrderEmails } from '../utils/mailer.js';
import { shipOrder, retryPendingShipments, syncTracking, applyTrackingUpdate, checkPincode } from '../utils/indiapost.js';

const router = Router();

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/* ── Razorpay client (created lazily so a missing key doesn't crash the server on boot) ── */
let razorpayClient;
const razorpay = () => {
  if (!process.env.RAZORPAY_KEY_ID || !process.env.RAZORPAY_KEY_SECRET) {
    throw new HttpError(503, 'Online payments are not available right now. Please try again later.');
  }
  razorpayClient ??= new Razorpay({
    key_id: process.env.RAZORPAY_KEY_ID,
    key_secret: process.env.RAZORPAY_KEY_SECRET,
  });
  return razorpayClient;
};

const hmac = (secret, data) => crypto.createHmac('sha256', secret).update(data).digest('hex');
const safeEqual = (a, b) => {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

/* How long an unpaid order holds its stock before it is released */
const UNPAID_HOLD_MINUTES = 30;

/* ── Shipping settings (from backend/.env, optional) ── */
const shippingConfig = () => ({
  shippingFee: Number(process.env.SHIPPING_FEE) || 0,
  freeShippingAbove: Number(process.env.FREE_SHIPPING_ABOVE) || 0,
});
const shippingFor = (subtotal) => {
  const { shippingFee, freeShippingAbove } = shippingConfig();
  return freeShippingAbove > 0 && subtotal >= freeShippingAbove ? 0 : shippingFee;
};

/* ── Validation ── */
const phone = z
  .string()
  .trim()
  .transform((s) => s.replace(/[\s-]/g, '').replace(/^(\+?91|0)(?=\d{10}$)/, ''))
  .pipe(z.string().regex(/^[6-9]\d{9}$/, 'Please enter a valid 10-digit mobile number.'));

const orderSchema = z.object({
  items: z
    .array(
      z.object({
        productId: z.string().uuid(),
        qty: z.number().int().min(1).max(10),
      })
    )
    .min(1)
    .max(20),
  customer: z.object({
    name: z.string().trim().min(2).max(100),
    phone,
    email: z.string().trim().toLowerCase().email('Please enter a valid email address.').max(200),
    address: z.string().trim().min(5).max(300),
    city: z.string().trim().min(2).max(100),
    state: z.string().trim().min(2).max(100),
    pincode: z.string().trim().regex(/^[1-9]\d{5}$/, 'Please enter a valid 6-digit pincode.'),
    notes: z.string().trim().max(500).optional().or(z.literal('')),
  }),
});

const verifySchema = z.object({
  orderId: z.string().uuid(),
  razorpay_order_id: z.string().min(1).max(100),
  razorpay_payment_id: z.string().min(1).max(100),
  razorpay_signature: z.string().min(1).max(200),
});

// Max 20 orders per IP per hour (raise or lower as you like)
const orderLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many orders from this connection. Please try again later.' },
});

const paymentLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests. Please try again later.' },
});

/* ── Helpers ── */

/** Cancel an unpaid order and put its stock back. Safe to call more than once. */
async function cancelUnpaid(orderId) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rowCount } = await client.query(
      `UPDATE orders SET status = 'cancelled' WHERE id = $1 AND status = 'awaiting_payment'`,
      [orderId]
    );
    if (rowCount) {
      await client.query(
        `UPDATE products p SET stock = p.stock + oi.quantity
         FROM order_items oi WHERE oi.order_id = $1 AND oi.product_id = p.id`,
        [orderId]
      );
    }
    await client.query('COMMIT');
    return rowCount > 0;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/** Email the customer + shop once an order is paid (never fails the request). */
async function sendConfirmation(orderId) {
  try {
    const { rows } = await query('SELECT * FROM orders WHERE id = $1', [orderId]);
    const o = rows[0];
    if (!o) return;
    const { rows: items } = await query(
      `SELECT oi.product_id, p.name, oi.quantity, oi.unit_price
       FROM order_items oi JOIN products p ON p.id = oi.product_id
       WHERE oi.order_id = $1`,
      [orderId]
    );
    await sendOrderEmails({
      orderId,
      customer: {
        name: o.shipping_name,
        phone: o.shipping_phone,
        email: o.email,
        address: o.shipping_address,
        city: o.city,
        state: o.state,
        pincode: o.pincode,
        notes: o.notes || '',
      },
      lines: items.map((i) => ({
        productId: i.product_id,
        name: i.name,
        qty: i.quantity,
        unitPrice: Number(i.unit_price),
      })),
      subtotal: Number(o.subtotal),
      shippingFee: Number(o.shipping_fee),
      total: Number(o.total),
    });
  } catch (err) {
    console.error('Order email failed:', err.message);
  }
}

/**
 * Mark an order as paid. Idempotent: the browser callback and the webhook can both call it.
 * Returns 'paid' | 'already' | 'refund_needed'.
 */
async function markPaid(orderId, paymentId) {
  const client = await pool.connect();
  let result = 'paid';
  try {
    await client.query('BEGIN');
    const { rows } = await client.query('SELECT status FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
    const status = rows[0]?.status;
    if (!status) throw new HttpError(404, 'Order not found');

    if (status !== 'awaiting_payment' && status !== 'cancelled') {
      await client.query('COMMIT');
      return 'already';
    }

    // The hold expired before the money arrived: try to take the stock again
    if (status === 'cancelled') {
      const { rows: its } = await client.query(
        'SELECT product_id, quantity FROM order_items WHERE order_id = $1',
        [orderId]
      );
      for (const it of its) {
        const r = await client.query(
          'UPDATE products SET stock = stock - $1 WHERE id = $2 AND stock >= $1',
          [it.quantity, it.product_id]
        );
        if (!r.rowCount) {
          result = 'refund_needed';
          break;
        }
      }
    }

    if (result === 'paid') {
      await client.query(
        `UPDATE orders SET status = 'pending', razorpay_payment_id = $2, paid_at = now() WHERE id = $1`,
        [orderId, paymentId]
      );
      await client.query('COMMIT');
    } else {
      await client.query('ROLLBACK');
      await query('UPDATE orders SET razorpay_payment_id = $2 WHERE id = $1', [orderId, paymentId]);
      console.error(`⚠️ REFUND NEEDED: order ${orderId} was paid (${paymentId}) but stock is gone.`);
      return result;
    }
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }

  console.log(`✅ Order ${orderId} paid (${paymentId})`);
  sendConfirmation(orderId); // fire and forget
  shipOrder(orderId); // fire and forget: Delhivery (does nothing unless DELHIVERY_AUTO_SHIP=true)
  return result;
}

/* Free the stock of abandoned checkouts (runs on boot, then every 5 minutes) */
async function sweepUnpaid() {
  try {
    const { rows } = await query(
      `SELECT id FROM orders
       WHERE status = 'awaiting_payment'
         AND created_at < now() - ($1 || ' minutes')::interval`,
      [String(UNPAID_HOLD_MINUTES)]
    );
    for (const { id } of rows) await cancelUnpaid(id);
    await retryPendingShipments();
    await syncTracking();
  } catch (e) {
    console.error('Unpaid order sweep failed:', e.message);
  }
}
sweepUnpaid();
setInterval(sweepUnpaid, 5 * 60 * 1000).unref();

/* GET /api/orders/config: shipping settings for the checkout page */
router.get('/config', (_req, res) => res.json(shippingConfig()));

/* GET /api/orders/pincode/:pin: is this pincode deliverable? (checkout calls this) */
router.get('/pincode/:pin', paymentLimiter, async (req, res) => {
  if (!/^[1-9]\d{5}$/.test(req.params.pin)) return res.status(400).json({ error: 'Invalid pincode.' });
  try {
    const r = await checkPincode(req.params.pin);
    res.json({ serviceable: r.prepaid, city: r.city, state: r.state });
  } catch (e) {
    console.error('Pincode check failed:', e.message);
    res.json({ serviceable: true, unknown: true }); // fail open: never block a sale because Delhivery is down
  }
});

/* POST /api/orders: reserve stock, create the Razorpay order, return what the checkout popup needs */
router.post('/', orderLimiter, async (req, res, next) => {
  const parsed = orderSchema.safeParse(req.body);
  if (!parsed.success) {
    const msg = parsed.error.issues[0]?.message;
    return res.status(400).json({
      error: msg && !msg.startsWith('Invalid') ? msg : 'Please check your details and try again.',
    });
  }
  const { items, customer: c } = parsed.data;

  let rzp;
  try {
    rzp = razorpay();
  } catch (e) {
    return res.status(e.status || 500).json({ error: e.message });
  }

  // Merge duplicate products
  const wanted = new Map();
  for (const { productId, qty } of items) {
    wanted.set(productId, Math.min(10, (wanted.get(productId) || 0) + qty));
  }

  const client = await pool.connect();
  let orderId, subtotal, shippingFee, total;
  try {
    await client.query('BEGIN');

    // Lock the product rows so two customers can't buy the last bottle together
    const { rows: products } = await client.query(
      `SELECT id, name, price, stock FROM products
       WHERE id = ANY($1::uuid[]) AND is_active = true FOR UPDATE`,
      [[...wanted.keys()]]
    );
    if (products.length !== wanted.size) {
      throw new HttpError(400, 'A product in your cart is no longer available. Please refresh your cart.');
    }

    // Prices always come from the database, never from the browser
    subtotal = 0;
    const lines = products.map((p) => {
      const qty = wanted.get(p.id);
      if (p.stock < qty) {
        throw new HttpError(
          409,
          p.stock === 0
            ? `Sorry, ${p.name} is out of stock.`
            : `Sorry, only ${p.stock} of ${p.name} left in stock.`
        );
      }
      subtotal += Number(p.price) * qty;
      return { productId: p.id, name: p.name, qty, unitPrice: Number(p.price) };
    });

    shippingFee = shippingFor(subtotal);
    total = subtotal + shippingFee;

    const { rows } = await client.query(
      `INSERT INTO orders
         (status, subtotal, shipping_fee, total, payment_method,
          shipping_name, shipping_phone, shipping_address, city, state, pincode, email, notes)
       VALUES ('awaiting_payment', $1, $2, $3, 'razorpay', $4, $5, $6, $7, $8, $9, $10, $11)
       RETURNING id`,
      [
        subtotal, shippingFee, total,
        c.name, c.phone, c.address, c.city, c.state, c.pincode,
        c.email, c.notes || null,
      ]
    );
    orderId = rows[0].id;

    // Hold the stock while the customer pays
    for (const l of lines) {
      await client.query(
        'INSERT INTO order_items (order_id, product_id, quantity, unit_price) VALUES ($1, $2, $3, $4)',
        [orderId, l.productId, l.qty, l.unitPrice]
      );
      await client.query('UPDATE products SET stock = stock - $1 WHERE id = $2', [l.qty, l.productId]);
    }

    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    if (e instanceof HttpError) return res.status(e.status).json({ error: e.message });
    console.error('❌ Order failed:', e);
    return next(e);
  } finally {
    client.release();
  }

  // Create the matching Razorpay order (amount is in paise)
  try {
    const amount = Math.round(total * 100);
    const rzpOrder = await rzp.orders.create({
      amount,
      currency: 'INR',
      receipt: orderId,
      notes: { orderId },
    });
    await query('UPDATE orders SET razorpay_order_id = $2 WHERE id = $1', [orderId, rzpOrder.id]);

    return res.status(201).json({
      id: orderId,
      razorpayOrderId: rzpOrder.id,
      keyId: process.env.RAZORPAY_KEY_ID,
      amount,
      currency: 'INR',
      subtotal,
      shippingFee,
      total,
    });
  } catch (e) {
    console.error('❌ Razorpay order creation failed:', e?.error || e);
    await cancelUnpaid(orderId).catch(() => {});
    return res.status(502).json({ error: 'Could not start the payment. Please try again in a moment.' });
  }
});

/* POST /api/orders/verify: the browser calls this after the customer pays */
router.post('/verify', paymentLimiter, async (req, res, next) => {
  const parsed = verifySchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Invalid payment details.' });
  const { orderId, razorpay_order_id, razorpay_payment_id, razorpay_signature } = parsed.data;

  try {
    const { rows } = await query('SELECT razorpay_order_id FROM orders WHERE id = $1', [orderId]);
    if (!rows[0] || rows[0].razorpay_order_id !== razorpay_order_id) {
      return res.status(404).json({ error: 'Order not found' });
    }

    const expected = hmac(process.env.RAZORPAY_KEY_SECRET, `${razorpay_order_id}|${razorpay_payment_id}`);
    if (!safeEqual(expected, razorpay_signature)) {
      return res.status(400).json({ error: 'Payment could not be verified.' });
    }

    const result = await markPaid(orderId, razorpay_payment_id);
    if (result === 'refund_needed') {
      return res.status(409).json({
        error: 'Your payment was received, but the item sold out. We will refund you shortly.',
      });
    }
    res.json({ id: orderId, ok: true });
  } catch (e) {
    next(e);
  }
});

/* POST /api/orders/:id/cancel: customer closed the payment popup without paying */
router.post('/:id/cancel', paymentLimiter, async (req, res, next) => {
  try {
    if (!z.string().uuid().safeParse(req.params.id).success) {
      return res.status(404).json({ error: 'Order not found' });
    }
    await cancelUnpaid(req.params.id); // only affects orders still awaiting payment
    res.json({ ok: true });
  } catch (e) {
    next(e);
  }
});

/* POST /api/orders/webhook/razorpay: safety net if the customer pays but closes the tab */
router.post('/webhook/razorpay', async (req, res) => {
  const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
  const signature = req.get('x-razorpay-signature');
  if (!secret || !signature || !req.rawBody) return res.status(400).end();
  if (!safeEqual(hmac(secret, req.rawBody), signature)) return res.status(400).end();

  const { event, payload } = req.body || {};
  if (event !== 'payment.captured' && event !== 'order.paid') return res.json({ ok: true });

  try {
    const payment = payload?.payment?.entity;
    if (!payment?.order_id) return res.json({ ok: true });

    const { rows } = await query(
      'SELECT id, total FROM orders WHERE razorpay_order_id = $1',
      [payment.order_id]
    );
    const order = rows[0];
    if (!order) return res.json({ ok: true });

    if (payment.amount !== Math.round(Number(order.total) * 100)) {
      console.error(`⚠️ Amount mismatch on order ${order.id}: paid ${payment.amount} paise`);
      return res.json({ ok: true });
    }

    await markPaid(order.id, payment.id);
    res.json({ ok: true });
  } catch (e) {
    console.error('Webhook failed:', e);
    res.status(500).end(); // Razorpay will retry
  }
});

/* POST /api/orders/webhook/courier-updates?token=...: scan updates pushed by Delhivery */
router.post('/webhook/courier-updates', async (req, res) => {
  const expected = process.env.DELHIVERY_WEBHOOK_TOKEN;
  const given = req.get('x-api-key') || String(req.query.token || '');
  if (!expected || !safeEqual(given, expected)) return res.status(401).end();
  try {
    await applyTrackingUpdate(req.body);
  } catch (e) {
    console.error('Tracking webhook failed:', e.message);
  }
  res.json({ ok: true });
});

/* GET /api/orders/:id: order confirmation page (the long random id acts as the access key) */
router.get('/:id', async (req, res, next) => {
  try {
    if (!z.string().uuid().safeParse(req.params.id).success) {
      return res.status(404).json({ error: 'Order not found' });
    }
    const { rows } = await query(
      `SELECT id, status, subtotal, shipping_fee, total, payment_method,
              shipping_name, city, created_at, awb_code, courier_name, tracking_url, shipping_status
       FROM orders WHERE id = $1`,
      [req.params.id]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Order not found' });

    const { rows: items } = await query(
      `SELECT p.name, oi.quantity, oi.unit_price
       FROM order_items oi JOIN products p ON p.id = oi.product_id
       WHERE oi.order_id = $1`,
      [req.params.id]
    );
    res.json({ ...rows[0], items });
  } catch (e) {
    next(e);
  }
});

export default router;