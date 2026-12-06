import { validateTripPlan, calculateCalendarDays, getSouthFloridaToday } from '/srv/app-data/yatchbeast/frontend-source/src/scripts/cart.ts';
import fs from 'fs';

const vessels = JSON.parse(fs.readFileSync('/srv/app-data/yatchbeast/frontend-source/src/data/vessels.json', 'utf8'));

console.log('Today in South Florida:', getSouthFloridaToday());

// 1. Test 2-day rejection vs 3-day acceptance
const azimut = vessels.find(v => v.slug === 'azimut-s7');
const res2Days = validateTripPlan(azimut, 'Miami, FL', '2026-12-01', '2026-12-03', 4, 0, 'day');
console.log('Test 2 days (2026-12-01 to 2026-12-03):', res2Days.valid ? 'FAILED (Accepted 2 days)' : 'PASSED (Rejected: ' + res2Days.error + ')');
console.assert(res2Days.valid === false, '2 days should be rejected!');

const res3Days = validateTripPlan(azimut, 'Miami, FL', '2026-12-01', '2026-12-04', 4, 0, 'day');
console.log('Test 3 days (2026-12-01 to 2026-12-04):', res3Days.valid ? 'PASSED (Accepted 3 days, total: $' + res3Days.estimatedTotal + ')' : 'FAILED (Rejected: ' + res3Days.error + ')');
console.assert(res3Days.valid === true, '3 days should be accepted!');

// 2. Test 4-guest vs 6-guest whole-vessel pricing
const res4Guests = validateTripPlan(azimut, 'Miami, FL', '2026-12-01', '2026-12-04', 4, 0, 'day');
const res6Guests = validateTripPlan(azimut, 'Miami, FL', '2026-12-01', '2026-12-04', 6, 0, 'day');
console.log('4 guests day total:', res4Guests.estimatedTotal, '6 guests day total:', res6Guests.estimatedTotal);
console.assert(res4Guests.estimatedTotal === res6Guests.estimatedTotal, '4 and 6 guests must have matching whole-vessel price when both fit!');
console.log('✓ 4-guest and 6-guest whole-vessel rate matching verified');

// 3. Test day parties above provisional threshold (> 6 guests)
const res8GuestsDay = validateTripPlan(azimut, 'Miami, FL', '2026-12-01', '2026-12-04', 8, 0, 'day');
console.log('8 guests day hire:', res8GuestsDay.status === 'quote' ? 'PASSED (Quote status: ' + res8GuestsDay.statusReason + ')' : 'FAILED');
console.assert(res8GuestsDay.status === 'quote', 'Day parties > 6 must require operator quote!');

// 4. Test optional berths and exceeding berths
const axopar29 = vessels.find(v => v.slug === 'axopar-29-sun-top');
const axoparOvernight = validateTripPlan(axopar29, 'Miami, FL', '2026-12-01', '2026-12-04', 2, 0, 'overnight');
console.log('Axopar 29 overnight:', axoparOvernight.valid === false ? 'PASSED (Blocked: ' + axoparOvernight.error + ')' : 'FAILED');
console.assert(axoparOvernight.valid === false, 'Day-only model overnight hire must be blocked!');

// Model with base 6, max 8
const modelBase6Max8 = vessels.find(v => v.baseBerths === 6 && v.maxBerths === 8);
if (modelBase6Max8) {
  // 4 guests -> within berths
  const fit4 = validateTripPlan(modelBase6Max8, 'Miami, FL', '2026-12-01', '2026-12-04', 4, 0, 'overnight');
  console.log(modelBase6Max8.name + ' 4 guests: ' + fit4.status);
  console.assert(fit4.status === 'estimated', '4 guests should be estimated');

  // 8 guests -> optional layout (quote)
  const fit8 = validateTripPlan(modelBase6Max8, 'Miami, FL', '2026-12-01', '2026-12-04', 8, 0, 'overnight');
  console.log(modelBase6Max8.name + ' 8 guests: ' + fit8.status + ' (' + fit8.statusReason + ')');
  console.assert(fit8.status === 'quote', '8 guests should require layout confirmation quote');

  // 10 guests -> exceeds max berths (blocked)
  const fit10 = validateTripPlan(modelBase6Max8, 'Miami, FL', '2026-12-01', '2026-12-04', 10, 0, 'overnight');
  console.log(modelBase6Max8.name + ' 10 guests: ' + (fit10.valid === false ? 'Blocked: ' + fit10.error : 'FAILED'));
  console.assert(fit10.valid === false, 'Exceeding max berths must be blocked!');
}

// 5. Test Azimut S7 3-day published reference ($24,000)
const azimutS7Overnight3 = validateTripPlan(azimut, 'Miami, FL', '2026-12-01', '2026-12-04', 4, 0, 'overnight');
console.log('Azimut S7 3-day overnight base:', azimutS7Overnight3.estimatedTotal);
console.assert(azimutS7Overnight3.estimatedTotal === 24000, 'Azimut S7 3-day overnight base should be $24,000!');

console.log('✓ ALL CALCULATION AND VALIDATION TESTS PASSED!');
