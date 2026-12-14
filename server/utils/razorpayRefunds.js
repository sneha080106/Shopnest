// Full refunds of captured Razorpay payments - exactly once, however often this is called.
//
// Order of operations (each step is a single conditional update or a gateway call):
//   1. CLAIM the refund on our side (Payment.refundStatus -> 'Requested'). Two callers racing: one wins.
//   2. Ask Razorpay what refunds this payment already has. A refund for the full amount that has not
//      failed is ADOPTED instead of creating another one (this is what makes a retry after a crash safe).
//   3. Otherwise create the refund.
//   4. Record it: Payment -> Refunded, and the order's payment status -> Refunded.
// A gateway failure leaves refundStatus 'Failed' so the reconciler tries again; it never loses the money trail.

const Order = require('../models/Order');
const Payment = require('../models/Payment');

const STALE_CLAIM_MS = 2 * 60 * 1000; // a 'Requested' claim older than this is a crashed worker

async function claimRefund(payment, now) {
  const base = { _id: payment._id, status: 'Captured' };
  const fresh = await Payment.findOneAndUpdate(
    { ...base, refundStatus: { $nin: ['Requested', 'Accepted'] } },
    { $set: { refundStatus: 'Requested', refundRequestedAt: now } },
    { new: true }
  );
  if (fresh) return fresh;
  return Payment.findOneAndUpdate(
    { ...base, refundStatus: 'Requested', refundRequestedAt: { $lte: new Date(now.getTime() - STALE_CLAIM_MS) } },
    { $set: { refundRequestedAt: now } },
    { new: true }
  );
}

// Marks the order this payment paid for as Refunded. Idempotent, and it also repairs the case where an
// earlier run recorded the Payment as Refunded but stopped before updating the order.
async function markOrderRefunded(payment) {
  await Order.updateOne(
    { _id: payment.order, payment: payment._id, paymentStatus: 'Paid' },
    { $set: { paymentStatus: 'Refunded' } }
  );
}

// payment: a Razorpay payment document. Returns 'refunded' | 'in_progress' | 'failed' | 'not_refundable'.
async function refundPayment(payment, { client, reason = 'order_cancelled', now = new Date() }) {
  if (!payment || payment.provider !== 'razorpay') return 'not_refundable';
  if (payment.status === 'Refunded') { await markOrderRefunded(payment); return 'refunded'; }
  if (payment.status !== 'Captured' || typeof payment.gatewayPaymentId !== 'string') return 'not_refundable';
  if (!client) return 'failed'; // nothing to call the gateway with right now; the reconciler will retry

  const claimed = await claimRefund(payment, now);
  if (!claimed) {
    const latest = await Payment.findOne({ _id: payment._id });
    if (latest && latest.status === 'Refunded') { await markOrderRefunded(latest); return 'refunded'; }
    return 'in_progress';
  }

  let refund;
  try {
    const existing = await client.fetchPaymentRefunds(claimed.gatewayPaymentId);
    refund = existing.find(r => r && r.amount === claimed.gatewayAmountPaise && r.status !== 'failed' && typeof r.id === 'string');
    if (!refund) {
      refund = await client.createRefund(claimed.gatewayPaymentId, {
        amountPaise: claimed.gatewayAmountPaise,
        receipt: String(claimed.reference).slice(0, 40),
        notes: { orderId: String(claimed.order), reason }
      });
    }
  } catch (err) {
    console.error(`[refund] gateway call failed for payment ${claimed.reference}: ${err.message}`);
    await Payment.updateOne({ _id: claimed._id, status: 'Captured' }, { $set: { refundStatus: 'Failed' } });
    return 'failed';
  }

  await Payment.updateOne(
    { _id: claimed._id, status: 'Captured' },
    { $set: { status: 'Refunded', refundStatus: 'Accepted', refundedAt: now, gatewayRefundId: refund.id, needsReview: false } }
  );
  // Only the order this payment actually paid for; a stray/duplicate payment has no such order.
  await markOrderRefunded(claimed);
  return 'refunded';
}

// Convenience for a cancelled order: find its captured payment and refund it.
async function refundOrderPayment(order, { client, reason }) {
  const payment = await Payment.findOne({ order: order._id, provider: 'razorpay', status: { $in: ['Captured', 'Refunded'] } });
  if (!payment) return 'not_refundable';
  return refundPayment(payment, { client, reason });
}

module.exports = { refundPayment, refundOrderPayment, STALE_CLAIM_MS };
