// Razorpay webhooks: the gateway tells US what happened, independent of the customer's browser.
// Order of operations (each step can end the request):
//   1. feature enabled?  2. signature over the RAW body (webhook secret)  3. parse + event id
//   4. dedupe by event id (database unique index)  5. act (idempotent)  6. record the outcome.
// Anything unsigned or malformed is rejected before it touches the database.

const crypto = require('crypto');
const WebhookEvent = require('../models/WebhookEvent');
const Payment = require('../models/Payment');
const { loadPaymentConfig } = require('../utils/paymentConfig');
const { finalizeCapturedPayment } = require('../utils/razorpayFinalizer');

const CLAIM_STALE_MS = 2 * 60 * 1000;

function signatureMatches(rawBody, signature, secret) {
  if (typeof signature !== 'string' || !signature || !secret) return false;
  const expected = Buffer.from(crypto.createHmac('sha256', secret).update(rawBody).digest('hex'), 'utf8');
  const given = Buffer.from(signature, 'utf8');
  return expected.length === given.length && crypto.timingSafeEqual(expected, given);
}

// The payment object inside payment.* and order.paid events, or null if it is not shaped as expected.
function paymentEntity(event) {
  const e = event && event.payload && event.payload.payment && event.payload.payment.entity;
  if (!e || typeof e !== 'object') return null;
  if (typeof e.id !== 'string' || !/^pay_[A-Za-z0-9]{1,60}$/.test(e.id)) return null;
  if (typeof e.order_id !== 'string' || !e.order_id || e.order_id.length > 100) return null;
  if (!Number.isSafeInteger(e.amount) || typeof e.currency !== 'string' || typeof e.status !== 'string') return null;
  return e;
}

// Take the event for processing. Returns the claimed row, or null when someone else has it / it is done.
async function claim(eventId, now) {
  const base = { provider: 'razorpay', eventId };
  const taken = await WebhookEvent.findOneAndUpdate(
    { ...base, status: { $in: ['received', 'failed'] } },
    { $set: { status: 'processing', claimedAt: now } },
    { new: true }
  );
  if (taken) return taken;
  // A worker that took it and then crashed: its claim goes stale, and the redelivery may take over.
  return WebhookEvent.findOneAndUpdate(
    { ...base, status: 'processing', claimedAt: { $lte: new Date(now.getTime() - CLAIM_STALE_MS) } },
    { $set: { claimedAt: now } },
    { new: true }
  );
}

// Returns { status: 'processed' | 'ignored', errorCode? }. Throws only for unexpected (retryable) failures.
async function handleEvent(event) {
  const type = event.event;
  if (type === 'payment.captured' || type === 'order.paid') {
    const entity = paymentEntity(event);
    if (!entity) return { status: 'ignored', errorCode: 'malformed_payload' };
    if (entity.status !== 'captured') return { status: 'ignored', errorCode: 'not_captured' };
    const payment = await Payment.findOne({ gatewayOrderId: entity.order_id, provider: 'razorpay' });
    if (!payment) return { status: 'ignored', errorCode: 'unknown_order' };
    const result = await finalizeCapturedPayment({ payment, gatewayPayment: entity });
    // 'review' still counts as handled: it is saved for a human, and retrying would change nothing.
    return { status: 'processed', ...(result.state === 'review' ? { errorCode: 'needs_review' } : {}) };
  }
  if (type === 'payment.authorized' || type === 'payment.failed') {
    const entity = paymentEntity(event);
    if (!entity) return { status: 'ignored', errorCode: 'malformed_payload' };
    // Authorized: money reserved, not collected. Failed: the customer may retry on the same gateway
    // order, so the record stays open ('Attempted'). Neither marks anything paid.
    const next = type === 'payment.authorized' ? 'Authorized' : 'Attempted';
    const from = type === 'payment.authorized' ? ['Created', 'Attempted'] : ['Created'];
    await Payment.updateOne({ gatewayOrderId: entity.order_id, provider: 'razorpay', status: { $in: from } }, { $set: { status: next } });
    return { status: 'processed' };
  }
  if (type === 'refund.failed') {
    // Razorpay accepted our refund and later could not pay it out. Only a human can fix that (wrong or
    // closed bank account), so flag it; retrying automatically would just create more failing refunds.
    const refund = event.payload && event.payload.refund && event.payload.refund.entity;
    if (!refund || typeof refund.payment_id !== 'string' || !/^pay_[A-Za-z0-9]{1,60}$/.test(refund.payment_id)) {
      return { status: 'ignored', errorCode: 'malformed_payload' };
    }
    await Payment.updateOne(
      { gatewayPaymentId: refund.payment_id, provider: 'razorpay' },
      { $set: { needsReview: true, reviewReason: 'refund_failed' } }
    );
    return { status: 'processed' };
  }
  return { status: 'ignored', errorCode: 'unhandled_event' };
}

async function razorpayWebhook(req, res) {
  const { razorpay } = loadPaymentConfig(process.env);
  if (!razorpay.enabled) return res.status(404).json({ success: false, message: 'Not available' });

  const raw = req.body;
  if (!Buffer.isBuffer(raw) || raw.length === 0) return res.status(400).json({ success: false, message: 'Invalid request' });
  if (!signatureMatches(raw, req.get('x-razorpay-signature'), razorpay.webhookSecret)) {
    return res.status(400).json({ success: false, message: 'Invalid signature' });
  }

  let event;
  try { event = JSON.parse(raw.toString('utf8')); } catch (err) { event = null; }
  const eventId = req.get('x-razorpay-event-id');
  if (!event || typeof event !== 'object' || typeof event.event !== 'string'
    || typeof eventId !== 'string' || eventId.length === 0 || eventId.length > 100) {
    return res.status(400).json({ success: false, message: 'Invalid request' });
  }

  const now = new Date();
  const entity = event.payload && event.payload.payment && event.payload.payment.entity;
  try {
    await WebhookEvent.create({
      provider: 'razorpay', eventId, eventType: event.event.slice(0, 60),
      gatewayOrderId: typeof entity?.order_id === 'string' ? entity.order_id : undefined,
      gatewayPaymentId: typeof entity?.id === 'string' ? entity.id : undefined,
      payloadHash: crypto.createHash('sha256').update(raw).digest('hex'),
      eventCreatedAt: Number.isFinite(event.created_at) ? new Date(event.created_at * 1000) : undefined,
      receivedAt: now
    });
  } catch (err) {
    if (!(err && err.code === 11000)) {
      console.error('[webhook] could not record event:', err.message);
      return res.status(500).json({ success: false });
    }
    await WebhookEvent.updateOne({ provider: 'razorpay', eventId }, { $inc: { deliveries: 1 } });
  }

  let claimed;
  try {
    claimed = await claim(eventId, now);
    if (!claimed) {
      // Done already, or being handled right now by another delivery.
      const row = await WebhookEvent.findOne({ provider: 'razorpay', eventId });
      return res.status(200).json({ success: true, duplicate: true, status: row ? row.status : 'unknown' });
    }
    const outcome = await handleEvent(event);
    await WebhookEvent.updateOne(
      { _id: claimed._id },
      { $set: { status: outcome.status, processedAt: new Date(), ...(outcome.errorCode ? { errorCode: outcome.errorCode } : {}) } }
    );
    return res.status(200).json({ success: true, status: outcome.status });
  } catch (err) {
    // Unexpected failure: say "failed" so Razorpay's retry gets another go (500 triggers its retries).
    console.error(`[webhook] ${event.event} ${eventId} failed: ${err.message}`);
    try {
      if (claimed) await WebhookEvent.updateOne({ _id: claimed._id }, { $set: { status: 'failed', errorCode: 'handler_error' } });
    } catch (inner) { /* nothing more to do */ }
    return res.status(500).json({ success: false });
  }
}

module.exports = { razorpayWebhook, signatureMatches, paymentEntity };
