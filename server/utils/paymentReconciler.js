// The safety net under the browser verify step and the webhook: finds orders whose payment we missed,
// and expires orders that were never paid (giving their stock back).
//
// Safe to run any time, as often as you like, from several processes at once: every change below is
// a conditional update or goes through the idempotent finalizer. It NEVER expires an order it could
// not check with Razorpay - if the gateway is unreachable the order is left alone until the next run.

const Order = require('../models/Order');
const Payment = require('../models/Payment');
const { finalizeCapturedPayment } = require('./razorpayFinalizer');
const { expireAwaitingOrder } = require('./awaitingOrders');
const { releaseOrderStock } = require('./orderCancellation');
const { refundPayment, refundOrderPayment, STALE_CLAIM_MS } = require('./razorpayRefunds');
const {
  AWAITING_PAYMENT_STATUS, EXPIRED_ORDER_STATUS, PAYMENT_TTL_MS, OPEN_RAZORPAY_STATUSES
} = require('./paymentConstants');

// Wait this long after the payment window closes before expiring: a payment started at the last
// second can still be captured and its webhook may be a little late.
const EXPIRY_GRACE_MS = 5 * 60 * 1000;
// Start asking Razorpay about an unpaid order once it is this old (webhook/browser normally settle sooner).
const CHECK_AFTER_MS = 5 * 60 * 1000;
const BATCH = 100;

const emptyReport = () => ({ checked: 0, paid: 0, recovered: 0, expired: 0, skipped: 0, stockReleased: 0, refunded: 0, errors: 0 });

// One awaiting order. Returns 'recovered' | 'paid' | 'expired' | 'skipped' | 'waiting'.
async function reconcileAwaitingOrder(order, { client, now }) {
  // 1. A capture we already recorded but never turned into a paid order (crash between the two steps).
  const captured = await Payment.findOne({ order: order._id, provider: 'razorpay', status: 'Captured' });
  if (captured) {
    await finalizeCapturedPayment({
      payment: captured,
      gatewayPayment: { id: captured.gatewayPaymentId, order_id: captured.gatewayOrderId, amount: captured.gatewayAmountPaise, currency: captured.currency }
    });
    return 'recovered';
  }

  // 2. A payment that happened at the gateway while we were not told.
  const open = await Payment.findOne({ order: order._id, provider: 'razorpay', status: { $in: OPEN_RAZORPAY_STATUSES } });
  if (open) {
    if (!client) return 'skipped';
    let attempts;
    try {
      attempts = await client.fetchOrderPayments(open.gatewayOrderId);
    } catch (err) {
      console.error(`[reconcile] could not check ${order.orderNumber} with Razorpay: ${err.message}`);
      return 'skipped'; // cannot be sure it is unpaid, so do not expire it
    }
    const paid = attempts.find(a => a && a.status === 'captured' && typeof a.id === 'string');
    if (paid) {
      await finalizeCapturedPayment({ payment: open, gatewayPayment: paid });
      return 'paid';
    }
  }

  // 3. Genuinely unpaid and past its window (plus grace): give the stock back.
  const overdue = order.paymentExpiresAt && order.paymentExpiresAt.getTime() <= now.getTime() - EXPIRY_GRACE_MS;
  if (!overdue) return 'waiting';
  const expiredNow = await expireAwaitingOrder(order, new Date(now.getTime() - EXPIRY_GRACE_MS));
  if (expiredNow && open) {
    await Payment.updateOne({ _id: open._id, status: { $in: OPEN_RAZORPAY_STATUSES } }, { $set: { status: 'Expired' } });
  }
  return expiredNow ? 'expired' : 'waiting';
}

async function reconcilePayments({ client = null, now = new Date(), limit = BATCH } = {}) {
  const report = emptyReport();

  // Awaiting orders old enough to be worth checking (includes every overdue one).
  const horizon = new Date(now.getTime() + PAYMENT_TTL_MS - CHECK_AFTER_MS);
  const awaiting = await Order.find({
    orderStatus: AWAITING_PAYMENT_STATUS, paymentStatus: 'Pending', paymentExpiresAt: { $lte: horizon }
  }).sort({ paymentExpiresAt: 1 }).limit(limit);

  for (const order of awaiting) {
    report.checked += 1;
    try {
      const outcome = await reconcileAwaitingOrder(order, { client, now });
      if (outcome === 'paid') report.paid += 1;
      else if (outcome === 'recovered') report.recovered += 1;
      else if (outcome === 'expired') report.expired += 1;
      else if (outcome === 'skipped') report.skipped += 1;
    } catch (err) {
      report.errors += 1;
      console.error(`[reconcile] ${order.orderNumber} failed: ${err.message}`);
    }
  }

  // Orders that expired but whose stock never came back (the release failed half-way).
  const stuck = await Order.find({ orderStatus: EXPIRED_ORDER_STATUS, stockReleased: { $ne: true } }).limit(limit);
  for (const order of stuck) {
    try {
      if (await releaseOrderStock(order)) report.stockReleased += 1;
    } catch (err) {
      report.errors += 1;
      console.error(`[reconcile] stock release for ${order.orderNumber} failed: ${err.message}`);
    }
  }

  // Refunds that never completed: cancelled orders whose real payment is still 'Paid', and refunds
  // that were claimed but whose worker died. refundPayment first asks Razorpay what refunds exist,
  // so an already-created refund is adopted, never duplicated.
  if (client) {
    const unrefunded = await Order.find({ orderStatus: 'Cancelled', paymentStatus: 'Paid', paymentSimulated: false }).limit(limit);
    for (const order of unrefunded) {
      try {
        if (await refundOrderPayment(order, { client, reason: 'reconciler', now }) === 'refunded') report.refunded += 1;
      } catch (err) {
        report.errors += 1;
        console.error(`[reconcile] refund for ${order.orderNumber} failed: ${err.message}`);
      }
    }
    const stale = await Payment.find({
      provider: 'razorpay', status: 'Captured', refundStatus: 'Requested',
      refundRequestedAt: { $lte: new Date(now.getTime() - STALE_CLAIM_MS) }
    }).limit(limit);
    for (const payment of stale) {
      try {
        if (await refundPayment(payment, { client, reason: 'reconciler', now }) === 'refunded') report.refunded += 1;
      } catch (err) {
        report.errors += 1;
        console.error(`[reconcile] refund for payment ${payment.reference} failed: ${err.message}`);
      }
    }
  }
  return report;
}

module.exports = { reconcilePayments, reconcileAwaitingOrder, EXPIRY_GRACE_MS, CHECK_AFTER_MS };
