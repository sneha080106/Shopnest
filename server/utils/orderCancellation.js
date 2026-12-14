// Cancelling an order: change its status AND give the reserved stock back, exactly once.
//
// There is no multi-document transaction here (a plain local MongoDB can't run one), so the safety
// comes from atomic single-document steps in a deliberate order:
//   1. Claim the cancellation: one conditional update that only succeeds if the order is still in a
//      cancellable status. Two racing requests (customer + admin, or a double click) -> one wins.
//   2. Release the stock behind a `stockReleased` flag that is claimed atomically BEFORE any stock is
//      added, so stock can never be returned twice, however many times this runs.
//   3. If adding stock fails part-way, what was added is taken back and the flag is cleared, so the
//      next cancel request on the (already Cancelled) order finishes the job.

const Order = require('../models/Order');
const Product = require('../models/Product');
const AppError = require('./AppError');
const { refundOrderPayment } = require('./razorpayRefunds');
const { CANCELLED, CUSTOMER_CANCELLABLE, ADMIN_CANCELLABLE, hasRealPayment } = require('./orderTransitions');

// Returns the stock of every item to the shop, once. Safe to call repeatedly.
async function releaseOrderStock(order) {
  const claimed = await Order.findOneAndUpdate(
    { _id: order._id, stockReleased: { $ne: true } },
    { $set: { stockReleased: true, stockReleasedAt: new Date() } },
    { new: true }
  );
  if (!claimed) return false; // already released

  const done = [];
  try {
    for (const item of order.items) {
      await Product.updateOne({ _id: item.product }, { $inc: { stock: item.quantity } });
      done.push(item);
    }
  } catch (err) {
    for (const item of done) {
      try { await Product.updateOne({ _id: item.product }, { $inc: { stock: -item.quantity } }); } catch (_) { /* best effort */ }
    }
    try {
      await Order.updateOne({ _id: order._id }, { $set: { stockReleased: false }, $unset: { stockReleasedAt: 1 } });
    } catch (e) {
      console.error(`[order] Could not clear stockReleased for ${order.orderNumber}: ${e.message}`);
    }
    throw err;
  }
  return true;
}

// Gateway refund for an order that is already Cancelled but whose real payment is still 'Paid'.
// Never throws for a gateway problem: the order stays cancelled, the refund is retried by the reconciler.
async function refundCancelledOrder(order, refundClient, actor) {
  const outcome = await refundOrderPayment(order, { client: refundClient, reason: `cancelled_by_${actor}` });
  const fresh = await Order.findById(order._id);
  return { order: fresh, refunded: fresh.paymentStatus === 'Refunded', refundPending: outcome !== 'refunded' };
}

// actor: 'customer' | 'admin'. refundClient: a gateway client (or null when online payments are off).
// Returns { order, replay, refunded, refundPending }.
async function cancelOrder(order, actor, { refundClient = null } = {}) {
  const allowed = actor === 'admin' ? ADMIN_CANCELLABLE : CUSTOMER_CANCELLABLE;

  // Already cancelled (a retry, or an earlier attempt that stopped before the stock came back):
  // make sure the stock is back and report success.
  if (order.orderStatus === CANCELLED) {
    await releaseOrderStock(order);
    // A real online payment whose refund has not gone through yet: this retry finishes it.
    if (hasRealPayment(order)) return { ...(await refundCancelledOrder(order, refundClient, actor)), replay: true };
    return { order: await Order.findById(order._id), replay: true, refunded: order.paymentStatus === 'Refunded' };
  }
  if (!allowed.includes(order.orderStatus)) {
    throw new AppError(
      actor === 'admin'
        ? `An order that is ${order.orderStatus} cannot be cancelled`
        : `This order can no longer be cancelled online because it is ${order.orderStatus}. Please contact support.`,
      400
    );
  }
  if (hasRealPayment(order)) return cancelPaidOnlineOrder(order, actor, allowed, refundClient);

  // A paid (demo) order is marked Refunded; anything else keeps its payment status.
  const wasPaid = order.paymentStatus === 'Paid';
  const claimed = await Order.findOneAndUpdate(
    {
      _id: order._id,
      orderStatus: { $in: allowed },
      paymentStatus: wasPaid ? 'Paid' : { $ne: 'Paid' }
    },
    { $set: { orderStatus: CANCELLED, cancelledAt: new Date(), cancelledBy: actor, ...(wasPaid && { paymentStatus: 'Refunded' }) } },
    { new: true }
  );

  if (!claimed) {
    // Lost a race: look at what it is now.
    const current = await Order.findById(order._id);
    if (current && current.orderStatus === CANCELLED) {
      await releaseOrderStock(current);
      return { order: await Order.findById(order._id), replay: true, refunded: current.paymentStatus === 'Refunded' };
    }
    throw new AppError('The order was just updated. Please refresh and try again.', 409);
  }

  await releaseOrderStock(claimed);
  return { order: await Order.findById(order._id), replay: false, refunded: wasPaid };
}

// Cancel an order that was really paid online: cancel + stock back first (atomic), then the refund.
// paymentStatus stays 'Paid' until Razorpay has accepted the refund, so a failed refund is never hidden.
async function cancelPaidOnlineOrder(order, actor, allowed, refundClient) {
  const claimed = await Order.findOneAndUpdate(
    { _id: order._id, orderStatus: { $in: allowed }, paymentStatus: 'Paid', paymentSimulated: false },
    { $set: { orderStatus: CANCELLED, cancelledAt: new Date(), cancelledBy: actor } },
    { new: true }
  );
  if (!claimed) {
    const current = await Order.findById(order._id);
    if (current && current.orderStatus === CANCELLED) {
      await releaseOrderStock(current);
      return { ...(await refundCancelledOrder(current, refundClient, actor)), replay: true };
    }
    throw new AppError('The order was just updated. Please refresh and try again.', 409);
  }
  await releaseOrderStock(claimed);
  return { ...(await refundCancelledOrder(claimed, refundClient, actor)), replay: false };
}

module.exports = { cancelOrder, releaseOrderStock };
