// Run from the backend folder:
//   node --env-file=.env test-indiapost.mjs
// The token is never printed.
import { getToken, searchPincode } from './src/utils/indiapost.js';

const base = process.env.INDIAPOST_BASE_URL || 'https://test.cept.gov.in/beextcustomer';
console.log('Base URL      :', base);
console.log('Username set  :', Boolean(process.env.INDIAPOST_USERNAME));
console.log('Password set  :', Boolean(process.env.INDIAPOST_PASSWORD));

// Raw reachability check, to separate network problems from login problems
try {
  const r = await fetch(base, { method: 'GET' });
  console.log('Reach check   : server answered with HTTP', r.status);
} catch (e) {
  console.error('Reach check   : FAILED ->', e.message);
  console.error('  cause code  :', e.cause?.code);
  console.error('  cause detail:', e.cause?.message);
  process.exit(1);
}

try {
  const token = await getToken();
  console.log('Step 1 OK: login worked (token length', token.length + ')');
  const result = await searchPincode('570001');
  console.log('Step 2 result:');
  console.log(JSON.stringify(result, null, 2));
} catch (e) {
  console.error('FAILED:', e.message);
  if (e.cause) console.error('  cause:', e.cause.code, e.cause.message);
  process.exit(1);
}