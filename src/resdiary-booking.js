/**
 * Online table booking for the app's public What's on page
 * (events.theagorahotel.com/whats-on, owner 10-12-2026: "book a table from
 * there rather than click and go to an external site").
 *
 *   POST /resdiary/availability { date, partySize, promotionId? }
 *        → { ok, slots: [{ time, promotionIds, areaIds, fees?, standardFee? }], areas: [{ id, name }],
 *            promotions: [{ id, name, price, payUpFront }], cardRequired, raw? }
 *   POST /resdiary/book { date, time, partySize, promotionId?, areaId?, customer, specialRequests? }
 *        → 200 { ok, reference, status }                       booked
 *        → 402 { ok: false, reason: 'payment_required', payment } take the card (mode 'method') or pay the hold
 *        → 402 { ok: false, reason: 'authentication_required', payment } 3-D Secure, then book again with paymentIntentId
 *        → 402 { ok: false, reason: 'payment_failed' }          card declined
 *        (send paymentMethodId / paymentIntentId / setupIntentId back with the same booking)
 *   POST /resdiary/booking-status { reference } → { ok, reference, status }
 *   POST /resdiary/standby-times { date, partySize } → { ok, accepting, times | null }
 *   POST /resdiary/standby { date, time, partySize, customer, specialRequests? }
 *        → 200 { ok, reference } on the waitlist · 409 reason 'no_standby' | 'not_enabled' · 422 'refused' 
 *
 * ── Areas: asked one by one ───────────────────────────────────────────────
 * AvailabilitySearch names no areas (proven live 11-12-2026), so the page had
 * no Area picker. ResDiary's own booking page reads the areas from Setup and
 * asks AvailabilitySearch once per area (AreaId); /availability does the
 * same (availabilityWithAreas). On a night with a promotion, an area that
 * never offers it (Sunbed for 2 on NYE) is left out, not greyed.
 *
 * ── Paid up front: the table is HELD until the guest pays ────────────────
 * A promotion with a fee (NYE Dinner: €185 a head) answers the booking with
 * Status "PaymentRequired" (a deposit) or "CreditCardRequired" (a card
 * guarantee): a held table, not a booking — nothing in the diary, no email
 * until it is paid. Live 11-12-2026 the page took such a hold for a booking
 * and said thank you (BR3TDNVY). Now the hold's Stripe details go back to
 * the page, which takes the card with ResDiary's own key and account
 * (Stripe.js, bank check included) exactly as ResDiary's booking page does
 * (its widget-jquery.js, read 11-12-2026): PaymentIntentSecret is paid with
 * confirmCardPayment, SetupIntentClientSecret saved with confirmCardSetup,
 * and ResDiary confirms the table itself. /booking-status reads it back.
 *
 * Both go through the Consumer API with the same credentials as every other
 * call here (only this service's static egress is whitelisted).
 *
 * ── What is NOT proven yet ───────────────────────────────────────────────
 * The shapes below follow ResDiary's Consumer API docs (AvailabilitySearch,
 * BookingWithStripeToken), not a live probe like the customer-note work was.
 * So both answers carry `raw` when `?raw=1` is asked, and the normalisers read
 * defensively. Prove availability first (read-only) before the first booking.
 *
 * ── Writes land in the REAL diary ────────────────────────────────────────
 * There is one diary wired up (see resdiary-sync.js). /book is never retried:
 * a timeout after ResDiary took the booking would book the table twice.
 */
const rd = require('./resdiary');

const CHANNEL = process.env.RESDIARY_ONLINE_CHANNEL || 'ONLINE';
const PUBLIC_BOOKING = (process.env.RESDIARY_PUBLIC_BOOKING_URL || 'https://booking.resdiary.com').replace(/\/$/, '');

const isDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
const isTime = (s) => typeof s === 'string' && /^\d{2}:\d{2}$/.test(s);

/** "2026-12-11T19:30:00" | "19:30:00" | "19:30" → "19:30" */
function hhmm(v) {
  if (typeof v !== 'string') return null;
  const m = v.match(/(?:T|^)(\d{2}):(\d{2})/);
  return m ? `${m[1]}:${m[2]}` : null;
}

const idsOf = (v) => (Array.isArray(v) ? v.map((x) => (x && typeof x === 'object' ? x.Id ?? x.AreaId : x)).filter((x) => x != null) : null);

/** The diary's areas (Restaurant, Pergola …) as the answer lists them. */
function areasOf(body) {
  const list = body?.Areas ?? body?.AvailableAreas ?? [];
  if (!Array.isArray(list)) return [];
  return list
    .map((a) => ({ id: a?.Id ?? a?.AreaId, name: a?.Name ?? a?.AreaName }))
    .filter((a) => a.id != null && typeof a.name === 'string' && a.name.trim())
    .map((a) => ({ id: String(a.id), name: a.name.trim() }));
}

/** The day's promotions as ResDiary lists them; internal-only ones left out. */
function promotionsOf(body) {
  const list = Array.isArray(body?.Promotions) ? body.Promotions : [];
  return list
    .filter((p) => p && p.Id != null && p.IsInternalOnly !== true)
    .map((p) => ({
      id: String(p.Id),
      name: String(p.Name ?? '').trim(),
      price: typeof p.FullPrice === 'number' ? p.FullPrice : null,
      payUpFront: p.MayRequireDeposit === true || p.MayRequireCreditCard === true,
    }))
    .filter((p) => p.name);
}

/** AvailabilitySearch answer → the slots a guest can pick. */
function normaliseAvailability(body, promotionId) {
  const list = Array.isArray(body?.TimeSlots) ? body.TimeSlots : Array.isArray(body) ? body : [];
  const areas = areasOf(body);
  const slots = [];
  for (const s of list) {
    const time = hhmm(s?.TimeSlot ?? s?.Time ?? s?.VisitTime);
    if (!time) continue;
    // A slot can be listed but closed for online booking.
    if (s?.IsAvailable === false || s?.Available === false) continue;
    const promos = Array.isArray(s?.AvailablePromotions) ? s.AvailablePromotions : [];
    // Which areas still have a table at this time; a slot that doesn't say has them all.
    const areaIds = (idsOf(s?.AvailableAreaIds) ?? idsOf(s?.AreaIds) ?? idsOf(s?.AvailableAreas) ?? idsOf(s?.Areas) ?? areas.map((a) => a.id)).map(String);
    // What each promotion charges up front at this time (FeeAmount, for the whole party).
    const fees = {};
    for (const p of promos) {
      const id = p?.Id ?? p?.PromotionId;
      if (id != null && typeof p?.FeeAmount === 'number' && p.FeeAmount > 0) fees[String(id)] = p.FeeAmount;
    }
    const standardFee = typeof s?.StandardAvailabilityFeeAmount === 'number' && s.StandardAvailabilityFeeAmount > 0 ? s.StandardAvailabilityFeeAmount : 0;
    slots.push({
      time,
      promotionIds: promos.map((p) => p?.Id ?? p?.PromotionId).filter((x) => x != null),
      areaIds,
      ...(Object.keys(fees).length ? { fees } : {}),
      ...(standardFee ? { standardFee } : {}),
    });
  }
  slots.sort((a, b) => a.time.localeCompare(b.time));
  const promotions = promotionsOf(body);
  const asked = promotionId != null && promotionId !== '' ? String(promotionId) : null;
  const cardRequired =
    body?.StandardAvailabilityMayRequireCreditCard === true ||
    body?.PromotionsRequireCreditCard === true ||
    body?.CreditCardRequired === true ||
    (asked != null && (promotions.some((p) => p.id === asked && p.payUpFront) || slots.some((sl) => sl.fees?.[asked] > 0)));
  return { slots, areas, promotions, cardRequired };
}

/** One area's slots, as a key: identical keys for every area mean AreaId was ignored. */
const slotKey = (norm) => norm.slots.map((sl) => `${sl.time}:${sl.promotionIds.join("+")}`).join(",");

/** An area has this time (under the promotion, when there is one). */
function areaHas(norm, time, promotionId) {
  const sl = norm.slots.find((x) => x.time === time);
  if (!sl) return false;
  return promotionId ? sl.promotionIds.map(String).includes(String(promotionId)) : true;
}

/**
 * The whole-diary answer plus one answer per area (asked with AreaId) → each
 * slot's areas. Pure, for tests.
 *   base     normaliseAvailability of the search without an area
 *   perArea  [{ area: { id, name }, norm }] at the party's size
 *   offers   ids of the areas that offer the promotion at all (null = all)
 * When every area answered the same, AreaId was not honoured: no areas.
 */
function mergeAreas(base, perArea, promotionId, offers) {
  if (!perArea.length) return base;
  const keys = new Set(perArea.map((p) => slotKey(p.norm)));
  if (perArea.length > 1 && keys.size === 1) return { ...base, areas: [], slots: base.slots.map((sl) => ({ ...sl, areaIds: [] })) };
  const shown = perArea.filter((p) => !offers || offers.has(p.area.id));
  const slots = base.slots.map((sl) => ({
    ...sl,
    areaIds: shown.filter((p) => areaHas(p.norm, sl.time, promotionId)).map((p) => p.area.id),
  }));
  return { ...base, areas: shown.map((p) => p.area), slots };
}

/** "+357 99 123456" → { MobileCountryCode: "+357", Mobile: "99123456" } (best effort). */
function splitMobile(phone) {
  const raw = String(phone || '').replace(/[^\d+]/g, '');
  if (!raw) return {};
  if (raw.startsWith('+357')) return { MobileCountryCode: '+357', Mobile: raw.slice(4) };
  if (raw.startsWith('+44')) return { MobileCountryCode: '+44', Mobile: raw.slice(3) };
  if (raw.startsWith('+')) return { Mobile: raw };
  return { MobileCountryCode: '+357', Mobile: raw };
}

/** A Stripe id the page sends back (pm_…, pi_…, seti_…), or nothing. */
const stripeId = (v, prefix) => (typeof v === 'string' && new RegExp(`^${prefix}_[A-Za-z0-9]{6,200}$`).test(v) ? v : null);

/** The customer as ResDiary takes it (bookings and the standby list alike). */
function customerPayload(customer) {
  return {
    FirstName: String(customer.firstName).trim().slice(0, 60),
    Surname: String(customer.lastName).trim().slice(0, 60),
    Email: String(customer.email).trim().slice(0, 200),
    ...splitMobile(customer.phone),
    ReceiveEmailMarketing: customer.marketing === true,
    ReceiveSmsMarketing: false,
  };
}

/** The booking body. Pure, so it can be tested without ResDiary. */
function bookingPayload({ date, time, partySize, promotionId, areaId, customer, specialRequests, paymentMethodId, paymentIntentId, setupIntentId }) {
  const pm = stripeId(paymentMethodId, 'pm');
  const pi = stripeId(paymentIntentId, 'pi');
  const si = stripeId(setupIntentId, 'seti');
  return {
    VisitDate: date,
    VisitTime: `${time}:00`,
    PartySize: partySize,
    ChannelCode: CHANNEL,
    ...(promotionId ? { PromotionId: Number(promotionId) } : {}),
    ...(areaId ? { AreaId: Number(areaId) } : {}),
    ...(specialRequests ? { SpecialRequests: String(specialRequests).slice(0, 500) } : {}),
    IsLeaveTimeConfirmed: true,
    ...(pm ? { PaymentMethodId: pm } : {}),
    ...(pi ? { PaymentIntentId: pi } : {}),
    ...(si ? { SetupIntentId: si } : {}),
    Customer: customerPayload(customer),
  };
}

// ── The standby list (ResDiary's waitlist) ──────────────────────────────────
// A sold-out night (owner, 11-12-2026: "prompt to get on the waitlist (theres
// a resdiary function)"). The Consumer API adds to it (AddToStandbyList) but
// cannot say WHICH times take standby; ResDiary's own booking page reads that
// from its public StandbyAvailabilityForDateRange, so this does too (read-only,
// no credentials). A close-out takes no standby: no times, no waitlist.

/** The AddToStandbyList body. Pure, for tests. */
function standbyPayload({ date, time, partySize, customer, specialRequests }) {
  return {
    VisitDate: date,
    VisitTime: `${time}:00`,
    PartySize: partySize,
    ChannelCode: CHANNEL,
    ...(specialRequests ? { SpecialRequests: String(specialRequests).slice(0, 500) } : {}),
    Customer: customerPayload(customer),
  };
}

/** StandbyAvailabilityForDateRange's answer → that date's standby times ("HH:MM", sorted). Pure. */
function standbyTimesOf(body, date) {
  const day = (Array.isArray(body?.AvailableDates) ? body.AvailableDates : []).find((d) => String(d?.Date ?? '').slice(0, 10) === date);
  const times = (Array.isArray(day?.AvailableTimes) ? day.AvailableTimes : []).map((t) => hhmm(t?.TimeSlot)).filter(Boolean);
  return [...new Set(times)].sort();
}

/** AddToStandbyList's answer → what /standby replies. Pure, for tests. */
function standbyOutcome(httpOk, httpStatus, body) {
  const status = body?.Status ?? null;
  if (httpOk && status === 'Success') return { http: 200, body: { ok: true, reference: body?.Booking?.Reference ?? null, status } };
  if (status === 'NoAvailability') return { http: 409, body: { ok: false, reason: 'no_standby', error: 'No waitlist for that time', status } };
  if (status === 'OnlineStandbylistNotEnabled') return { http: 409, body: { ok: false, reason: 'not_enabled', error: 'The online waitlist is off', status } };
  return { http: httpOk ? 422 : 502, body: { ok: false, reason: 'refused', error: `ResDiary did not add it (HTTP ${httpStatus}${status ? `, ${status}` : ''})`, status } };
}

function validBooking(b) {
  if (!b || typeof b !== 'object') return 'expected a JSON body';
  if (!isDate(b.date)) return 'date must be YYYY-MM-DD';
  if (!isTime(b.time)) return 'time must be HH:MM';
  const n = Number(b.partySize);
  if (!Number.isInteger(n) || n < 1 || n > 20) return 'partySize must be 1–20';
  if (b.areaId != null && !/^\d{1,12}$/.test(String(b.areaId))) return 'areaId must be a ResDiary area id';
  const c = b.customer || {};
  if (!c.firstName || !c.lastName) return 'customer.firstName and customer.lastName are required';
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(c.email || ''))) return 'customer.email is not an email';
  if (!c.phone) return 'customer.phone is required';
  return null;
}

/** The reference of a created booking, wherever this answer keeps it. */
function bookingReference(body) {
  return body?.Booking?.Reference ?? body?.Reference ?? body?.BookingReference ?? null;
}

/** A booking ResDiary holds until it is paid ("PaymentRequired" …) is not a booking. */
function awaitingPayment(body) {
  const status = String(body?.Status ?? body?.Booking?.Status ?? body?.BookingStatus ?? '');
  return /pend|await|unpaid|payment ?required|credit ?card ?required|authentication ?required/i.test(status);
}

/**
 * BookingWithStripeToken's answer → what /book replies. Pure, for tests.
 * Statuses are ResDiary's own (widget BookingStatus): Success, NoAvailability,
 * CustomerBlocked, InvalidPromotion, InvalidBooking, PaymentRequired,
 * CreditCardRequired, Failure, StripeError, PaymentFailed,
 * StripeAuthenticationRequired.
 */
function bookingOutcome(httpOk, httpStatus, body) {
  const status = body?.Status ?? null;
  const reference = bookingReference(body);
  if (httpOk && reference && (status === 'Success' || status == null) && !awaitingPayment(body)) {
    return { http: 200, body: { ok: true, reference, status } };
  }
  if (httpOk && (status === 'PaymentRequired' || status === 'CreditCardRequired')) {
    const setup = status === 'CreditCardRequired';
    const clientSecret = setup ? body?.SetupIntentClientSecret : body?.PaymentIntentSecret;
    const stripe = {
      publishableKey: body?.StripePublishableKey ?? null,
      accountId: body?.StripeAccountId ?? null,
      amount: typeof body?.PaymentAmount === 'number' ? body.PaymentAmount : null,
    };
    // A table hold's answer: the intent exists, the page pays it.
    if (reference && stripe.publishableKey && clientSecret) {
      return { http: 402, body: { ok: false, reason: 'payment_required', payment: { reference, mode: setup ? 'setup' : 'payment', clientSecret, ...stripe } } };
    }
    // BookingWithStripeToken's first answer (proven live 11-12-2026): only the
    // key and the restaurant's Stripe account. The page turns the card into a
    // PaymentMethod on that account and books again with its id — exactly
    // ResDiary's own widget (createPaymentMethod → PaymentMethodId).
    if (stripe.publishableKey && stripe.accountId) {
      return { http: 402, body: { ok: false, reason: 'payment_required', payment: { reference: reference ?? null, mode: 'method', clientSecret: null, ...stripe } } };
    }
    return { http: 402, body: { ok: false, reason: 'card_required', error: 'ResDiary wants a card but sent no card details', status } };
  }
  // The bank wants 3-D Secure: the page authenticates the intent, then books
  // again with its id (the widget's handleCardAction → PaymentIntentId).
  if (httpOk && status === 'StripeAuthenticationRequired' && body?.PaymentIntentSecret) {
    return {
      http: 402,
      body: {
        ok: false,
        reason: 'authentication_required',
        payment: { reference: reference ?? null, mode: 'action', clientSecret: body.PaymentIntentSecret, publishableKey: body?.StripePublishableKey ?? null, accountId: body?.StripeAccountId ?? null, amount: typeof body?.PaymentAmount === 'number' ? body.PaymentAmount : null },
      },
    };
  }
  if (status === 'PaymentFailed' || status === 'StripeError') {
    return { http: 402, body: { ok: false, reason: 'payment_failed', error: 'The card was not accepted', status } };
  }
  if (status === 'NoAvailability') return { http: 409, body: { ok: false, reason: 'taken', error: 'That time has gone', status } };
  if (httpOk && reference && awaitingPayment(body)) {
    return { http: 402, body: { ok: false, reason: 'card_required', error: 'ResDiary is holding it for payment', status } };
  }
  const cardRequired = /credit ?card|stripe|deposit/i.test(JSON.stringify(body ?? ''));
  return {
    http: httpOk ? 502 : httpStatus === 400 ? 409 : 502,
    body: { ok: false, reason: cardRequired ? 'card_required' : 'refused', error: `ResDiary did not take the booking (HTTP ${httpStatus}${status ? `, ${status}` : ''})`, status },
  };
}

const AREAS_TTL_MS = 10 * 60 * 1000;
const areasCache = new Map(); // date → { at, areas }
const offersCache = new Map(); // date|promotion → { at, ids }
const fresh = (hit) => hit && Date.now() - hit.at < AREAS_TTL_MS;

/**
 * /availability's answer with each slot's areas, from three kinds of read
 * passed in (so a test or a stand-in can feed them): search(areaId?, partySize)
 * → an AvailabilitySearch body, setup() → a Setup body. Areas and which of
 * them offer the night's promotion (asked for 2) are kept 10 minutes.
 */
async function availabilityWithAreas({ date, partySize, promotionId, search, setup }) {
  const baseBody = await search(null, partySize);
  const base = normaliseAvailability(baseBody, promotionId);
  let areas = fresh(areasCache.get(date)) ? areasCache.get(date).areas : null;
  if (!areas) {
    try {
      areas = areasOf(await setup());
    } catch (err) {
      console.warn('[resdiary-booking] setup failed, no areas:', err.message);
      areas = [];
    }
    areasCache.set(date, { at: Date.now(), areas });
  }
  if (!areas.length) return { base, baseBody, out: base };
  const perArea = await Promise.all(areas.map(async (area) => ({ area, norm: normaliseAvailability(await search(area.id, partySize), promotionId) })));
  let offers = null;
  const anyPromos = base.slots.some((sl) => sl.promotionIds.length);
  if (promotionId && anyPromos) {
    const key = `${date}|${promotionId}`;
    let hit = offersCache.get(key);
    if (!fresh(hit)) {
      const atTwo = partySize === 2 ? perArea : await Promise.all(areas.map(async (area) => ({ area, norm: normaliseAvailability(await search(area.id, 2), promotionId) })));
      hit = { at: Date.now(), ids: atTwo.filter((p) => p.norm.slots.some((sl) => sl.promotionIds.map(String).includes(String(promotionId)))).map((p) => p.area.id) };
      offersCache.set(key, hit);
    }
    offers = new Set(hit.ids);
  }
  return { base, baseBody, out: mergeAreas(base, perArea, promotionId, offers) };
}

function registerBookingRoutes(app, { authorized }) {
  const guard = (req, res) => {
    if (!authorized(req)) { res.status(403).json({ error: 'forbidden' }); return null; }
    if (!rd.hasCreds()) { res.status(503).json({ error: 'resdiary_creds_not_configured' }); return null; }
    const site = rd.micrositeName();
    if (!site) { res.status(503).json({ error: 'RESDIARY_MICROSITE_NAME not set' }); return null; }
    return site;
  };

  app.post('/resdiary/availability', async (req, res) => {
    const site = guard(req, res);
    if (!site) return;
    const { date, partySize, promotionId } = req.body || {};
    const n = Number(partySize);
    if (!isDate(date) || !Number.isInteger(n) || n < 1 || n > 20) {
      return res.status(400).json({ error: 'expected { date: YYYY-MM-DD, partySize: 1–20, promotionId? }' });
    }
    const base = `/api/ConsumerApi/v1/Restaurant/${encodeURIComponent(site)}`;
    const search = async (areaId, size) => {
      const r = await rd.rdSendJson(
        'POST',
        `${base}/AvailabilitySearch`,
        { VisitDate: date, PartySize: size, ChannelCode: CHANNEL, ...(promotionId ? { PromotionId: Number(promotionId) } : {}), ...(areaId ? { AreaId: Number(areaId) } : {}) },
        { maxAttempts: 2 }, // a read: safe to retry
      );
      if (!r.ok) throw Object.assign(new Error(`ResDiary answered ${r.status}`), { status: r.status, body: r.body });
      return r.body;
    };
    try {
      const { baseBody, out } = await availabilityWithAreas({
        date, partySize: n, promotionId, search,
        setup: () => rd.rdGet(`${base}/Setup`, { query: { date, channelCode: CHANNEL } }),
      });
      return res.json({ ok: true, ...out, ...(req.query.raw ? { raw: baseBody } : {}) });
    } catch (err) {
      if (err.status) return res.status(502).json({ ok: false, error: err.message, status: err.status, body: err.body });
      const blocked = err instanceof rd.CloudflareBlockedError;
      return res.status(502).json({ ok: false, error: err.message, ...(blocked ? { hint: 'This egress IP is not whitelisted by ResDiary.' } : {}) });
    }
  });

  app.post('/resdiary/book', async (req, res) => {
    const site = guard(req, res);
    if (!site) return;
    const invalid = validBooking(req.body);
    if (invalid) return res.status(400).json({ error: invalid });
    const b = req.body;
    try {
      const r = await rd.rdSendJson(
        'POST',
        `/api/ConsumerApi/v1/Restaurant/${encodeURIComponent(site)}/BookingWithStripeToken`,
        bookingPayload({ ...b, partySize: Number(b.partySize) }),
        { maxAttempts: 1 }, // never replay a booking
      );
      const out = bookingOutcome(r.ok, r.status, r.body);
      // The answer's shape, never its values (a client secret is in there).
      if (!out.body.ok) {
        const has = (k) => (r.body?.[k] ? 1 : 0);
        console.warn('[resdiary-booking] not booked:', r.status, r.body?.Status ?? null, '→', out.body.reason,
          `ref=${bookingReference(r.body) ? 1 : 0} pk=${has('StripePublishableKey')} acct=${has('StripeAccountId')} pi=${has('PaymentIntentSecret')} seti=${has('SetupIntentClientSecret')} sent:pm=${b.paymentMethodId ? 1 : 0},pi=${b.paymentIntentId ? 1 : 0}`);
      }
      return res.status(out.http).json(out.body);
    } catch (err) {
      const blocked = err instanceof rd.CloudflareBlockedError;
      // Unknown outcome: the booking MAY exist. Say so rather than inviting a retry.
      return res.status(502).json({ ok: false, reason: 'unknown', error: err.message, ...(blocked ? { hint: 'This egress IP is not whitelisted by ResDiary.' } : {}) });
    }
  });

  // Which times the night takes standby for, and whether the list is on at all.
  app.post('/resdiary/standby-times', async (req, res) => {
    const site = guard(req, res);
    if (!site) return;
    const { date, partySize } = req.body || {};
    const n = Number(partySize);
    if (!isDate(date) || !Number.isInteger(n) || n < 1 || n > 20) return res.status(400).json({ error: 'expected { date: YYYY-MM-DD, partySize: 1–20 }' });
    const [setup, open] = await Promise.allSettled([
      rd.rdGet(`/api/ConsumerApi/v1/Restaurant/${encodeURIComponent(site)}/Setup`, { query: { date, channelCode: CHANNEL } }),
      fetch(`${PUBLIC_BOOKING}/api/Restaurant/${encodeURIComponent(site)}/StandbyAvailabilityForDateRange`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': 'Mozilla/5.0 (compatible; AgoraWhatsOn/1.0)' },
        body: JSON.stringify({ DateFrom: `${date}T00:00:00`, DateTo: `${date}T00:00:00`, PartySize: n, ChannelCode: CHANNEL }),
        signal: AbortSignal.timeout(15_000),
      }).then(async (r) => (r.ok ? r.json() : Promise.reject(new Error(`public standby ${r.status}`)))),
    ]);
    const accepting = setup.status === 'fulfilled' ? setup.value?.AcceptStandbyBookings !== false : null;
    if (open.status === 'rejected') console.warn('[resdiary-booking] standby times unknown:', open.reason?.message);
    return res.json({ ok: true, accepting, times: open.status === 'fulfilled' ? standbyTimesOf(open.value, date) : null });
  });

  // A guest onto the standby list. Never retried: a timeout may have added them.
  app.post('/resdiary/standby', async (req, res) => {
    const site = guard(req, res);
    if (!site) return;
    const invalid = validBooking(req.body);
    if (invalid) return res.status(400).json({ error: invalid });
    const b = req.body;
    try {
      const r = await rd.rdSendJson(
        'POST',
        `/api/ConsumerApi/v1/Restaurant/${encodeURIComponent(site)}/AddToStandbyList`,
        standbyPayload({ ...b, partySize: Number(b.partySize) }),
        { maxAttempts: 1 },
      );
      const out = standbyOutcome(r.ok, r.status, r.body);
      if (!out.body.ok) console.warn('[resdiary-booking] not on standby:', r.status, r.body?.Status ?? null, (r.body?.Errors || []).join('; ').slice(0, 200));
      return res.status(out.http).json(out.body);
    } catch (err) {
      const blocked = err instanceof rd.CloudflareBlockedError;
      return res.status(502).json({ ok: false, reason: 'unknown', error: err.message, ...(blocked ? { hint: 'This egress IP is not whitelisted by ResDiary.' } : {}) });
    }
  });

  // A booking as the diary has it now — after a held table is paid, proof it
  // was confirmed. Read-only; answers its status and nothing personal.
  app.post('/resdiary/booking-status', async (req, res) => {
    const site = guard(req, res);
    if (!site) return;
    const reference = String((req.body || {}).reference || '').trim();
    if (!/^[A-Z0-9]{4,16}$/i.test(reference)) return res.status(400).json({ error: 'expected { reference }' });
    try {
      const body = await rd.rdGet(`/api/ConsumerApi/v1/Restaurant/${encodeURIComponent(site)}/Booking/${encodeURIComponent(reference)}`);
      const status = body?.Status ?? body?.BookingStatus ?? body?.Booking?.Status ?? null;
      return res.json({ ok: true, reference, status, keys: Object.keys(body || {}) });
    } catch (err) {
      return res.status(502).json({ ok: false, reference, error: String(err.message).slice(0, 200) });
    }
  });
}

module.exports = {
  registerBookingRoutes,
  availabilityWithAreas,
  _internal: { normaliseAvailability, areasOf, promotionsOf, mergeAreas, bookingPayload, validBooking, bookingReference, awaitingPayment, bookingOutcome, splitMobile, hhmm, standbyPayload, standbyTimesOf, standbyOutcome },
};
