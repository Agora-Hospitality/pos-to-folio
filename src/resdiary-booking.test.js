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

// The shapes ResDiary returned live for 31/12/2026 (11-12-2026), trimmed.
const NYE = {
  TimeSlots: [
    { TimeSlot: '2026-12-31T20:00:00.0000000', HasStandardAvailability: true, StandardAvailabilityFeeAmount: 0,
      AvailablePromotions: [{ Id: 230475, FeeAmount: 370, LeaveTime: '21:25:00', BasePrice: 185 }] },
    { TimeSlot: '2026-12-31T09:00:00.0000000', HasStandardAvailability: true, StandardAvailabilityFeeAmount: 0, AvailablePromotions: [] },
  ],
  Promotions: [
    { Id: 230475, Name: "New Year's Eve Dinner\t", MayRequireCreditCard: false, MayRequireDeposit: true, FullPrice: 185, IsInternalOnly: false },
    { Id: 222848, Name: 'Jazz Night', MayRequireCreditCard: false, MayRequireDeposit: false, FullPrice: 0, IsInternalOnly: false },
    { Id: 1, Name: 'Staff only', MayRequireDeposit: false, IsInternalOnly: true },
  ],
  StandardAvailabilityMayRequireCreditCard: false,
};

test('availability: promotions listed by name and price, internal ones left out', () => {
  const out = b.normaliseAvailability(NYE);
  assert.deepEqual(out.promotions, [
    { id: '230475', name: "New Year's Eve Dinner", price: 185, payUpFront: true },
    { id: '222848', name: 'Jazz Night', price: 0, payUpFront: false },
  ]);
  assert.deepEqual(out.slots.find((s) => s.time === '20:00').fees, { 230475: 370 });
});

test('availability: a paid promotion asked for reads as card required', () => {
  assert.equal(b.normaliseAvailability(NYE, '230475').cardRequired, true);
  assert.equal(b.normaliseAvailability(NYE, '222848').cardRequired, false);
  assert.equal(b.normaliseAvailability(NYE).cardRequired, false);
});

test('a booking held for payment is not a booking', () => {
  assert.equal(b.awaitingPayment({ Booking: { Reference: 'BR3TDNVY', Status: 'PendingPayment' } }), true);
  assert.equal(b.awaitingPayment({ Status: 'AwaitingDeposit' }), true);
  assert.equal(b.awaitingPayment({ Booking: { Reference: 'B4CJVLKW', Status: 'Confirmed' } }), false);
  assert.equal(b.awaitingPayment({ Reference: 'X1' }), false);
});

test('booking outcome: success, held for payment, card guarantee, gone', () => {
  assert.deepEqual(b.bookingOutcome(true, 200, { Status: 'Success', Booking: { Reference: 'B4CJVLKW' } }),
    { http: 200, body: { ok: true, reference: 'B4CJVLKW', status: 'Success' } });

  // The NYE answer of 11-12-2026 (BR3TDNVY) as ResDiary's widget reads it.
  const held = b.bookingOutcome(true, 200, {
    Status: 'PaymentRequired', Booking: { Reference: 'BR3TDNVY' },
    StripePublishableKey: 'pk_live_x', StripeAccountId: 'acct_1', PaymentIntentSecret: 'pi_1_secret_2', PaymentAmount: 370,
  });
  assert.equal(held.http, 402);
  assert.deepEqual(held.body.payment, { reference: 'BR3TDNVY', mode: 'payment', publishableKey: 'pk_live_x', accountId: 'acct_1', clientSecret: 'pi_1_secret_2', amount: 370 });

  const guarantee = b.bookingOutcome(true, 200, { Status: 'CreditCardRequired', Booking: { Reference: 'X1' }, StripePublishableKey: 'pk', SetupIntentClientSecret: 'seti_secret' });
  assert.equal(guarantee.body.payment.mode, 'setup');
  assert.equal(guarantee.body.payment.clientSecret, 'seti_secret');

  // Held but no card details: never a booking.
  assert.equal(b.bookingOutcome(true, 200, { Status: 'PaymentRequired', Booking: { Reference: 'X2' } }).body.reason, 'card_required');
  assert.equal(b.bookingOutcome(true, 200, { Status: 'NoAvailability' }).body.reason, 'taken');
  assert.equal(b.bookingOutcome(true, 200, { Status: 'Failure' }).body.ok, false);
  // An older answer with a reference and no status still books.
  assert.equal(b.bookingOutcome(true, 200, { Reference: 'OLD1' }).body.ok, true);
});

test('booking outcome: the first answer asks for a card; the page books again with it', () => {
  // NYE, 11-12-2026 15:18: PaymentRequired with the key and account, nothing to confirm yet.
  const ask = b.bookingOutcome(true, 200, {
    Status: 'PaymentRequired', Booking: null, Errors: [], PaymentAmount: 740, FormattedPaymentAmount: '€740.00',
    StripePublishableKey: 'pk_live_x', StripeAccountId: 'acct_1', PaymentIntentSecret: null, SetupIntentClientSecret: null,
  });
  assert.equal(ask.http, 402);
  assert.deepEqual(ask.body, {
    ok: false, reason: 'payment_required',
    payment: { reference: null, mode: 'method', clientSecret: null, publishableKey: 'pk_live_x', accountId: 'acct_1', amount: 740 },
  });

  // Their bank wants 3-D Secure: authenticate, then book again with the intent.
  const sca = b.bookingOutcome(true, 200, { Status: 'StripeAuthenticationRequired', PaymentIntentSecret: 'pi_9_secret_1', StripePublishableKey: 'pk', StripeAccountId: 'acct_1' });
  assert.equal(sca.body.reason, 'authentication_required');
  assert.equal(sca.body.payment.mode, 'action');
  assert.equal(sca.body.payment.clientSecret, 'pi_9_secret_1');

  assert.equal(b.bookingOutcome(true, 200, { Status: 'PaymentFailed' }).body.reason, 'payment_failed');
  assert.equal(b.bookingOutcome(true, 200, { Status: 'StripeError' }).body.reason, 'payment_failed');
  assert.equal(b.bookingOutcome(true, 200, { Status: 'Success', Booking: { Reference: 'NYE1' } }).body.ok, true);
});

test('booking payload carries the card only as Stripe ids', () => {
  const base = { date: '2026-12-31', time: '20:00', partySize: 2, customer: { firstName: 'A', lastName: 'B', email: 'a@b.co', phone: '+35799000000' } };
  const p = b.bookingPayload({ ...base, paymentMethodId: 'pm_1Abc234567', paymentIntentId: 'pi_3Xyz987654' });
  assert.equal(p.PaymentMethodId, 'pm_1Abc234567');
  assert.equal(p.PaymentIntentId, 'pi_3Xyz987654');
  assert.equal('SetupIntentId' in p, false);
  // Anything that is not an id of the right kind is dropped, never forwarded.
  const junk = b.bookingPayload({ ...base, paymentMethodId: 'pi_wrongkind123', paymentIntentId: 'pi_1_secret_abc', setupIntentId: '<script>' });
  assert.equal('PaymentMethodId' in junk, false);
  assert.equal('PaymentIntentId' in junk, false); // a client secret is not an id
  assert.equal('SetupIntentId' in junk, false);
});

// NYE 31/12/2026 per area, as ResDiary answered live 11-12-2026 (trimmed).
const slot = (t, promos = []) => ({ TimeSlot: `2026-12-31T${t}:00`, HasStandardAvailability: true, AvailablePromotions: promos.map((Id) => ({ Id })) });
const AREA = { indoor: { id: '317570', name: 'Restaurant (Indoor)' }, pergola: { id: '317572', name: 'Pergola (Outdoor)' }, sunbed: { id: '317574', name: 'Sunbed for 2' } };

test('areas: each slot lists the areas that offer the promotion then; an area that never does is left out', () => {
  const base = b.normaliseAvailability({ TimeSlots: [slot('19:00', [230475]), slot('20:00', [230475]), slot('22:00')] }, '230475');
  const perArea = [
    { area: AREA.indoor, norm: b.normaliseAvailability({ TimeSlots: [slot('19:00', [230475]), slot('20:00', [230475])] }, '230475') },
    { area: AREA.pergola, norm: b.normaliseAvailability({ TimeSlots: [slot('20:00', [230475])] }, '230475') },
    { area: AREA.sunbed, norm: b.normaliseAvailability({ TimeSlots: [slot('19:00'), slot('20:00'), slot('22:00')] }, '230475') },
  ];
  const out = b.mergeAreas(base, perArea, '230475', new Set(['317570', '317572']));
  assert.deepEqual(out.areas.map((a) => a.name), ['Restaurant (Indoor)', 'Pergola (Outdoor)']);
  assert.deepEqual(Object.fromEntries(out.slots.map((s) => [s.time, s.areaIds])), { '19:00': ['317570'], '20:00': ['317570', '317572'], '22:00': [] });
});

test('areas: every area answering the same means AreaId was ignored — no areas', () => {
  const same = b.normaliseAvailability({ TimeSlots: [slot('20:00')] });
  const out = b.mergeAreas(same, [{ area: AREA.indoor, norm: same }, { area: AREA.pergola, norm: same }], null, null);
  assert.deepEqual(out.areas, []);
});

test('areas: read from Setup, asked per area, offers kept', async () => {
  const asked = [];
  const bodies = {
    any: { TimeSlots: [slot('20:00', [230475])] },
    317570: { TimeSlots: [slot('20:00', [230475])] },
    317572: { TimeSlots: [] },
    317574: { TimeSlots: [slot('20:00')] },
  };
  const { out } = await require('./resdiary-booking').availabilityWithAreas({
    date: '2099-12-31', partySize: 2, promotionId: '230475',
    search: async (areaId, size) => { asked.push(`${areaId ?? 'any'}@${size}`); return bodies[areaId ?? 'any']; },
    setup: async () => ({ Areas: [{ Id: 317570, Name: 'Restaurant (Indoor)' }, { Id: 317572, Name: 'Pergola (Outdoor)' }, { Id: 317574, Name: 'Sunbed for 2' }] }),
  });
  assert.deepEqual(out.areas.map((a) => a.id), ['317570']);
  assert.deepEqual(out.slots[0].areaIds, ['317570']);
  assert.deepEqual(asked, ['any@2', '317570@2', '317572@2', '317574@2']);
});

test('standby: the night\'s waitlist times, the body, and ResDiary\'s answers', () => {
  // NYE 31/12/2026 as ResDiary's public StandbyAvailabilityForDateRange answered, 11-12-2026 (trimmed).
  const open = { AvailableDates: [{ Date: '2026-12-31T00:00:00', AvailableTimes: [{ TimeSlot: '20:00:00' }, { TimeSlot: '19:00:00' }, { TimeSlot: '19:00:00' }] }, { Date: '2027-01-01T00:00:00', AvailableTimes: [{ TimeSlot: '08:00:00' }] }] };
  assert.deepEqual(b.standbyTimesOf(open, '2026-12-31'), ['19:00', '20:00']);
  assert.deepEqual(b.standbyTimesOf(open, '2026-12-30'), []);
  assert.deepEqual(b.standbyTimesOf(null, '2026-12-31'), []);

  const p = b.standbyPayload({ date: '2026-12-31', time: '20:00', partySize: 2, customer: { firstName: ' Maria ', lastName: 'Georgiou', email: 'm@x.co', phone: '+357 99 123456' }, specialRequests: 'Any time' });
  assert.equal(p.VisitTime, '20:00:00');
  assert.equal(p.PartySize, 2);
  assert.equal(p.Customer.FirstName, 'Maria');
  assert.equal(p.Customer.Mobile, '99123456');
  assert.equal(p.SpecialRequests, 'Any time');
  assert.equal('PromotionId' in p, false);

  assert.deepEqual(b.standbyOutcome(true, 200, { Status: 'Success', Booking: { Reference: 'SBY1' } }).body, { ok: true, reference: 'SBY1', status: 'Success' });
  assert.equal(b.standbyOutcome(true, 200, { Status: 'NoAvailability' }).body.reason, 'no_standby');
  assert.equal(b.standbyOutcome(true, 200, { Status: 'OnlineStandbylistNotEnabled' }).body.reason, 'not_enabled');
  assert.equal(b.standbyOutcome(true, 200, { Status: 'CustomerBlocked' }).body.reason, 'refused');
  assert.equal(b.standbyOutcome(false, 500, null).http, 502);
});
