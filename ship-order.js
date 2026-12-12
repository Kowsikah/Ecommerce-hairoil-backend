// Usage (from the backend folder):  node ship-order.js 9AE66505
// Accepts the short ID (first 8+ chars, with or without #) or the full UUID.
import 'dotenv/config';
import { query } from './src/db/pool.js';
import { shipOrder } from './src/utils/delhivery.js';

const arg = String(process.argv[2] || '').trim().replace(/^#/, '').toLowerCase();
if (!/^[0-9a-f-]{8,36}$/.test(arg)) {
  console.error('Give the order ID, e.g. node ship-order.js 9AE66505');
  process.exit(1);
}

const { rows } = await query(
  `SELECT id, status, paid_at, awb_code, shipping_attempts FROM orders WHERE id::text LIKE $1 LIMIT 3`,
  [`${arg}%`]
);
if (rows.length !== 1) {
  console.error(rows.length ? 'More than one order matches, use more characters.' : 'No order found.');
  process.exit(1);
}
const o = rows[0];
console.log('Order:', o.id, '| status:', o.status, '| paid:', !!o.paid_at, '| AWB:', o.awb_code || '-');

if (o.awb_code) { console.log('Already has an AWB. Nothing to do.'); process.exit(0); }
if (!o.paid_at) { console.log('Order is not paid, so it will not be shipped.'); process.exit(1); }
if (o.status !== 'pending') { console.log(`Status is "${o.status}", but only "pending" orders are shipped.`); process.exit(1); }

// Manual run: clear the retry counter/lock for THIS order so the 5-attempt limit doesn't skip it
await query('UPDATE orders SET shipping_attempts = 0, shipping_locked_at = NULL, shipping_error = NULL WHERE id = $1', [o.id]);

const awb = await shipOrder(o.id, { force: true });
if (awb) {
  console.log('✅ AWB:', awb);
} else {
  const { rows: r } = await query('SELECT shipping_error, shipping_attempts FROM orders WHERE id = $1', [o.id]);
  console.log('❌ Not shipped. Attempts:', r[0]?.shipping_attempts, '| Error:', r[0]?.shipping_error || '(none saved, see server log above)');
}
process.exit(0);