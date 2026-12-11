const { test } = require('node:test');
const assert = require('node:assert/strict');
const { _internal: b } = require('./resdiary-booking');

test('availability: slots sorted, closed ones dropped, promotions kept', () => {
  const out = b.normaliseAvailability({
    TimeSlots: [
      { TimeSlot: '2026-12-11T20:00:00', AvailablePromotions: [{ Id: 222848 }] },
      { TimeSlot: '2026-12-11T19:30:00', AvailablePromotions: [] },
      { TimeSlot: '2026-12-11T21:00:00', IsAvailable: false },
    ],
    PromotionsRequireCreditCard: false,
  });
  assert.deepEqual(out.slots, [
    { time: '19:30', promotionIds: [], areaIds: [] },
    { time: '20:00', promotionIds: [222848], areaIds: [] },
  ]);
  assert.equal(out.cardRequired, false);
});

test('availability: card flag read from either field', () => {
  assert.equal(b.normaliseAvailability({ TimeSlots: [], StandardAvailabilityMayRequireCreditCard: true }).cardRequired, true);
  assert.deepEqual(b.normaliseAvailability(null).slots, []);
});

test('booking body: time padded, promotion numeric, Cyprus mobile split', () => {
  const p = b.bookingPayload({
    date: '2026-12-11', time: '19:30', partySize: 2, promotionId: '222848',
    customer: { firstName: ' Anna ', lastName: 'Georgiou', email: 'a@example.com', phone: '+357 99 123 456' },
  });
  assert.equal(p.VisitTime, '19:30:00');
  assert.equal(p.PromotionId, 222848);
  assert.equal(p.Customer.FirstName, 'Anna');
  assert.equal(p.Customer.MobileCountryCode, '+357');
  assert.equal(p.Customer.Mobile, '99123456');
  assert.equal(p.Customer.ReceiveEmailMarketing, false);
});

test('booking validation names the first problem', () => {
  const ok = { date: '2026-12-11', time: '19:30', partySize: 2, customer: { firstName: 'A', lastName: 'B', email: 'a@b.co', phone: '99' } };
  assert.equal(b.validBooking(ok), null);
  assert.match(b.validBooking({ ...ok, time: '7pm' }), /time/);
  assert.match(b.validBooking({ ...ok, partySize: 0 }), /partySize/);
  assert.match(b.validBooking({ ...ok, customer: { ...ok.customer, email: 'nope' } }), /email/);
});

test('reference read from the shapes ResDiary uses', () => {
  assert.equal(b.bookingReference({ Booking: { Reference: 'B4CJVLKW' } }), 'B4CJVLKW');
  assert.equal(b.bookingReference({ Reference: 'X1' }), 'X1');
  assert.equal(b.bookingReference({}), null);
});

test('availability: areas listed, each slot keeps the areas still free', () => {
  const out = b.normaliseAvailability({
    Areas: [{ Id: 315305, Name: 'Restaurant (Indoor)' }, { Id: 315306, Name: 'Pergola (Outdoor)' }],
    TimeSlots: [
      { TimeSlot: '2026-12-11T19:30:00', AvailableAreaIds: [315305] },
      { TimeSlot: '2026-12-11T20:00:00' },
    ],
  });
  assert.deepEqual(out.areas, [{ id: '315305', name: 'Restaurant (Indoor)' }, { id: '315306', name: 'Pergola (Outdoor)' }]);
  assert.deepEqual(out.slots.map((s) => s.areaIds), [['315305'], ['315305', '315306']]);
});

test('booking body: area sent as a number; a bad area id is refused', () => {
  const ok = { date: '2026-12-11', time: '19:30', partySize: 2, customer: { firstName: 'A', lastName: 'B', email: 'a@b.co', phone: '99' } };
  assert.equal(b.bookingPayload({ ...ok, areaId: '315306' }).AreaId, 315306);
  assert.equal('AreaId' in b.bookingPayload(ok), false);
  assert.equal(b.validBooking({ ...ok, areaId: '315306' }), null);
  assert.match(b.validBooking({ ...ok, areaId: 'pergola' }), /areaId/);
});
