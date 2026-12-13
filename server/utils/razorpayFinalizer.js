// Turns a CAPTURED Razorpay payment into a paid, placed order - exactly once, however many times it is
// called (verify endpoint, webhook, a retry). Shared by every path that can learn "money was collected".
//
// Every state change is a single conditional update, so two callers racing cannot both win, and a
// payment that cannot be honoured (order already expired/cancelled, wrong amount, second capture) is
// flagged needsReview instead of being silently dropped or silently accepted.

const AppError = require('./AppError');
const Order = require('../models/Order');
const Payment = require('../models/Payment');
const User = require('../models/User');
const sendEmail = require('./sendEmail');
const orderEmailTemplate = require('./orderEmailTemplate');
const { getOrCreateCart } = require('../controllers/cartController');
const { AWAITING_PAYMENT_STATUS } = require('./paymentConstants');

async function flagForReview(paymentId, reason) {
  await Payment.updateOne({ _id: paymentId }, { $set: { needsReview: true, reviewReason: reason } });
}

// gatewayPayment: the object Razorpay returned for the payment (fetched server-side, or from a signed webhook).
// Returns { state: 'paid' | 'review', order, payment, newlyPaid }.
async function finalizeCapturedPayment({ payment, gatewayPayment, signatureVerified = false, now = new Date() }) {
  if (!payment || payment.provider !== 'razorpay') throw new AppError('Not a Razorpay payment', 400);

  // 1. The gateway's facts must match what we asked for. Anything else is a human's problem.
  if (gatewayPayment.order_id !== payment.gatewayOrderId
    || gatewayPayment.amount !== payment.gatewayAmountPaise
    || gatewayPayment.currency !== payment.currency) {
    await flagForReview(payment._id, 'gateway_mismatch');
    return { state: 'review', payment, order: null, newlyPaid: false };
  }

  // 2. Claim the payment: open (or failed/expired - money still arrived) -> Captured, once.
  let current;
  try {
    current = await Payment.findOneAndUpdate(
      { _id: payment._id, status: { $nin: ['Captured', 'Refunded'] } },
      {
        $set: {
          status: 'Captured', gatewayPaymentId: gatewayPayment.id, capturedAt: now,
          ...(signatureVerified ? { signatureVerifiedAt: now } : {})
        }
      },
      { new: true }
    );
  } catch (err) {
    // A different payment is already captured for this order (or this gateway payment id is already
    // used): the database refused a second capture. Keep the evidence and flag it for a refund.
    if (err && err.code === 11000) {
      await flagForReview(payment._id, 'second_capture');
      return { state: 'review', payment, order: null, newlyPaid: false };
    }
    throw err;
  }
  if (!current) {
    const latest = await Payment.findOne({ _id: payment._id });
    if (!latest || latest.status !== 'Captured' || latest.gatewayPaymentId !== gatewayPayment.id) {
      await flagForReview(payment._id, 'second_capture');
      return { state: 'review', payment: latest || payment, order: null, newlyPaid: false };
    }
    current = latest; // already captured by an earlier call: carry on, the next step is idempotent too
  }

  // 3. Mark the order paid - only if it is still waiting for this payment.
  const order = await Order.findOneAndUpdate(
    { _id: current.order, orderStatus: AWAITING_PAYMENT_STATUS, paymentStatus: 'Pending' },
    {
      $set: {
        orderStatus: 'Placed', paymentStatus: 'Paid', payment: current._id,
        transactionId: current.gatewayPaymentId, paymentSimulated: false, paidAt: now
      }
    },
    { new: true }
  );
  if (!order) {
    const existing = await Order.findOne({ _id: current.order });
    if (existing && existing.paymentStatus === 'Paid' && String(existing.payment) === String(current._id)) {
      return { state: 'paid', payment: current, order: existing, newlyPaid: false };
    }
    // Paid for an order that expired or was cancelled in the meantime: money is in, no order to give.
    await flagForReview(current._id, 'paid_after_order_closed');
    return { state: 'review', payment: current, order: existing, newlyPaid: false };
  }

  await afterPaid(order);
  return { state: 'paid', payment: current, order, newlyPaid: true };
}

// Best-effort extras: the order is already paid, so none of these may fail the request.
async function afterPaid(order) {
  try {
    const cart = await getOrCreateCart(order.user);
    cart.items = [];
    await cart.save();
  } catch (err) {
    console.error(`[razorpay] Could not empty cart after ${order.orderNumber}: ${err.message}`);
  }
  try {
    const user = await User.findById(order.user);
    if (user) {
      const result = await sendEmail({
        to: user.email,
        subject: `Order Confirmed — ShopNest #${order.orderNumber}`,
        html: orderEmailTemplate(order, user)
      });
      if (result.sent) {
        order.emailSent = true;
        await order.save();
      } else {
        console.warn(`[razorpay] Confirmation email not sent for ${order.orderNumber}: ${result.error}`);
      }
    }
  } catch (err) {
    console.error(`[razorpay] Confirmation email failed for ${order.orderNumber}: ${err.message}`);
  }
}

module.exports = { finalizeCapturedPayment };
