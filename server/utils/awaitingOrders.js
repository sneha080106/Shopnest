// Orders waiting for an online payment ('Awaiting Payment') hold stock that nobody has paid for yet.
// When the payment window closes without payment the order expires and the stock goes back.

const Order = require('../models/Order');
const { releaseOrderStock } = require('./orderCancellation');
const { AWAITING_PAYMENT_STATUS, EXPIRED_ORDER_STATUS } = require('./paymentConstants');

// Expires ONE order if (and only if) it is still awaiting payment and its window has closed, then
// gives its stock back exactly once. Returns true when this call expired it, false otherwise
// (already paid, already expired, or the window has not closed yet).
//
// The status change is a single conditional update, so an order that gets paid at the same moment
// can never be expired: whichever update runs first wins and the other finds nothing to change.
// If returning the stock fails, the order stays Expired with stockReleased=false and the error is
// thrown; calling this (or releaseOrderStock) again finishes the job without double-restocking.
async function expireAwaitingOrder(order, now = new Date()) {
  const expired = await Order.findOneAndUpdate(
    {
      _id: order._id,
      orderStatus: AWAITING_PAYMENT_STATUS,
      paymentStatus: 'Pending',
      paymentExpiresAt: { $lte: now }
    },
    { $set: { orderStatus: EXPIRED_ORDER_STATUS, paymentStatus: 'Expired' } },
    { new: true }
  );
  if (!expired) return false;
  await releaseOrderStock(expired);
  return true;
}

module.exports = { expireAwaitingOrder };
