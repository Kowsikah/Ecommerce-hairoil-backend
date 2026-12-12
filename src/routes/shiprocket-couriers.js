// Run once to find India Post's courier id:
//   node scripts/shiprocket-couriers.js <your pickup pincode> <a customer pincode> [weight kg]
//   e.g. node scripts/shiprocket-couriers.js 636003 600001 0.5
import 'dotenv/config';
import { serviceability } from '../utils/shiprocket.js';

const [, , from, to, weight = '0.5'] = process.argv;
if (!from || !to) {
  console.log('Usage: node scripts/shiprocket-couriers.js <pickup pincode> <delivery pincode> [weight kg]');
  process.exit(1);
}

const couriers = await serviceability({ from, to, weight });
if (!couriers.length) {
  console.log('No couriers returned. Check the pincodes, your Shiprocket wallet and KYC status.');
} else {
  console.table(
    couriers.map((c) => ({
      courier_id: c.courier_company_id,
      name: c.courier_name,
      rate: c.rate,
      days: c.estimated_delivery_days,
    }))
  );
  console.log('Put the India Post courier_id in SHIPROCKET_COURIER_ID.');
}
process.exit(0);
