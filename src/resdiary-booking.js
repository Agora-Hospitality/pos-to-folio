/**
 * Online table booking for the app's public What's on page
 * (events.theagorahotel.com/whats-on, owner 10-12-2026: "book a table from
 * there rather than click and go to an external site").
 *
 *   POST /resdiary/availability { date, partySize, promotionId? }
 *        → { ok, slots: [{ time, promotionIds, areaIds, fees?, standardFee? }], areas: [{ id, name }],
 *            promotions: [{ id, name, price, payUpFront }], cardRequired, raw? }
 *   POST /resdiary/book { date, time, partySize, promotionId?, areaId?, customer, specialRequests? }
 *        → { ok, reference, status, raw? }
 *
 * ── Paid up front: never booked here ──────────────────────────────────────
 * A promotion with a fee (NYE Dinner: €185 a head, live 11-12-2026) needs a
 * card. Booked here without one, ResDiary returned a reference for a booking
 * waiting on payment that never reached the diary or sent an email, and the
 * page said thank you. So /book first asks AvailabilitySearch what the time
 * costs and refuses (402 card_required) anything that is not free.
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

/**
 * What ResDiary charges up front for this time: the promotion's fee, else a
 * plain table's. 0 = free; null = the time isn't offered (under the promotion).
 * A promotion marked deposit/card with no fee listed still counts as paid.
 */
function upFrontFee(norm, time, promotionId) {
  const slot = norm.slots.find((sl) => sl.time === time);
  if (!slot) return null;
  if (promotionId != null && promotionId !== '') {
    const id = String(promotionId);
    if (!slot.promotionIds.map(String).includes(id)) return null;
    if (slot.fees?.[id] > 0) return slot.fees[id];
    const promo = norm.promotions.find((p) => p.id === id);
    return promo?.payUpFront ? promo.price || 1 : 0;
  }
  return slot.standardFee || 0;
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

/** The booking body. Pure, so it can be tested without ResDiary. */
function bookingPayload({ date, time, partySize, promotionId, areaId, customer, specialRequests }) {
  return {
    VisitDate: date,
    VisitTime: `${time}:00`,
    PartySize: partySize,
    ChannelCode: CHANNEL,
    ...(promotionId ? { PromotionId: Number(promotionId) } : {}),
    ...(areaId ? { AreaId: Number(areaId) } : {}),
    ...(specialRequests ? { SpecialRequests: String(specialRequests).slice(0, 500) } : {}),
    IsLeaveTimeConfirmed: true,
    Customer: {
      FirstName: String(customer.firstName).trim().slice(0, 60),
      Surname: String(customer.lastName).trim().slice(0, 60),
      Email: String(customer.email).trim().slice(0, 200),
      ...splitMobile(customer.phone),
      ReceiveEmailMarketing: customer.marketing === true,
      ReceiveSmsMarketing: false,
    },
  };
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

/** A booking ResDiary holds until it is paid ("PendingPayment" …) is not a booking. */
function awaitingPayment(body) {
  const status = String(body?.Booking?.Status ?? body?.Status ?? body?.BookingStatus ?? '');
  return /pend|await|unpaid|payment ?required/i.test(status);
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
    try {
      const r = await rd.rdSendJson(
        'POST',
        `/api/ConsumerApi/v1/Restaurant/${encodeURIComponent(site)}/AvailabilitySearch`,
        { VisitDate: date, PartySize: n, ChannelCode: CHANNEL, ...(promotionId ? { PromotionId: Number(promotionId) } : {}) },
        { maxAttempts: 2 }, // a read: safe to retry
      );
      if (!r.ok) return res.status(502).json({ ok: false, error: `ResDiary answered ${r.status}`, status: r.status, body: r.body });
      const out = normaliseAvailability(r.body, promotionId);
      return res.json({ ok: true, ...out, ...(req.query.raw ? { raw: r.body } : {}) });
    } catch (err) {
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
    // Paid up front → never booked here (see the header).
    try {
      const check = await rd.rdSendJson(
        'POST',
        `/api/ConsumerApi/v1/Restaurant/${encodeURIComponent(site)}/AvailabilitySearch`,
        { VisitDate: b.date, PartySize: Number(b.partySize), ChannelCode: CHANNEL, ...(b.promotionId ? { PromotionId: Number(b.promotionId) } : {}) },
        { maxAttempts: 2 }, // a read: safe to retry
      );
      if (!check.ok) return res.status(502).json({ ok: false, reason: 'refused', error: `ResDiary answered ${check.status} to the price check` });
      const fee = upFrontFee(normaliseAvailability(check.body, b.promotionId), b.time, b.promotionId);
      if (fee === null) return res.status(409).json({ ok: false, reason: 'taken', error: 'That time is no longer offered' });
      if (fee > 0) return res.status(402).json({ ok: false, reason: 'card_required', fee, error: 'Paid up front: book it on ResDiary' });
    } catch (err) {
      const blocked = err instanceof rd.CloudflareBlockedError;
      return res.status(502).json({ ok: false, reason: 'refused', error: err.message, ...(blocked ? { hint: 'This egress IP is not whitelisted by ResDiary.' } : {}) });
    }
    try {
      const r = await rd.rdSendJson(
        'POST',
        `/api/ConsumerApi/v1/Restaurant/${encodeURIComponent(site)}/BookingWithStripeToken`,
        bookingPayload({ ...b, partySize: Number(b.partySize) }),
        { maxAttempts: 1 }, // never replay a booking
      );
      const reference = bookingReference(r.body);
      if (r.ok && reference && awaitingPayment(r.body)) {
        console.warn('[resdiary-booking] held for payment, not booked:', reference, r.body?.Booking?.Status ?? r.body?.Status);
        return res.status(402).json({ ok: false, reason: 'card_required', error: 'ResDiary is holding it for payment', status: r.status });
      }
      if (!r.ok || !reference) {
        const cardRequired = /credit ?card|stripe|deposit/i.test(JSON.stringify(r.body ?? ''));
        return res.status(r.ok ? 502 : r.status === 400 ? 409 : 502).json({
          ok: false,
          reason: cardRequired ? 'card_required' : 'refused',
          error: `ResDiary did not take the booking (HTTP ${r.status})`,
          status: r.status,
          body: r.body,
        });
      }
      return res.json({ ok: true, reference, status: r.body?.Status ?? null, ...(req.query.raw ? { raw: r.body } : {}) });
    } catch (err) {
      const blocked = err instanceof rd.CloudflareBlockedError;
      // Unknown outcome: the booking MAY exist. Say so rather than inviting a retry.
      return res.status(502).json({ ok: false, reason: 'unknown', error: err.message, ...(blocked ? { hint: 'This egress IP is not whitelisted by ResDiary.' } : {}) });
    }
  });
}

module.exports = {
  registerBookingRoutes,
  _internal: { normaliseAvailability, areasOf, promotionsOf, upFrontFee, bookingPayload, validBooking, bookingReference, awaitingPayment, splitMobile, hhmm },
};
