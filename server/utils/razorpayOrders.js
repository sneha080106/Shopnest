// Razorpay Phase 4: attach a Razorpay (gateway) order to an 'Awaiting Payment' ShopNest order.
// Nothing here marks anything paid - that only happens after signature/webhook verification.

const crypto = require('crypto');
const AppError = require('./AppError');
const Order = require('../models/Order');
const Payment = require('../models/Payment');
const { createRazorpayClient } = require('./razorpayClient');
const { expireAwaitingOrder } = require('./awaitingOrders');
const { AWAITING_PAYMENT_STATUS, RAZORPAY_METHOD, OPEN_RAZORPAY_STATUSES } = require('./paymentConstants');

// Rupees (what Order.total holds) -> integer paise, with no floating-point drift.
function toPaise(rupees) {
  const paise = Math.round(Number(rupees) * 100);
  if (!Number.isSafeInteger(paise) || paise <= 0) throw new AppError('Order total is not payable online', 400);
  return paise;
}

const openFilter = orderId => ({ order: orderId, provider: 'razorpay', status: { $in: OPEN_RAZORPAY_STATUSES } });

function checkoutPayload(payment, order, keyId) {
  return {
    keyId, // public key id only - the secret never leaves the server
    razorpayOrderId: payment.gatewayOrderId,
    amount: payment.gatewayAmountPaise,
    currency: payment.currency,
    orderId: order._id,
    orderNumber: order.orderNumber,
    expiresAt: order.paymentExpiresAt
  };
}

// `client` is injectable so tests never touch the network.
async function createGatewayOrder({ orderId, userId, razorpayConfig, client, now = new Date() }) {
  const order = await Order.findOne({ _id: orderId, user: userId });
  if (!order) throw new AppError('Order not found', 404);
  if (order.orderStatus !== AWAITING_PAYMENT_STATUS || order.paymentStatus !== 'Pending' || order.paymentMethod !== RAZORPAY_METHOD) {
    throw new AppError('This order is not waiting for an online payment', 409);
  }
  if (!order.paymentExpiresAt || order.paymentExpiresAt <= now) {
    await expireAwaitingOrder(order, now);
    throw new AppError('The payment window for this order has closed. Please place the order again.', 410);
  }

  // A retry (page refresh, double click) gets the same gateway order back instead of a second one.
  const existing = await Payment.findOne(openFilter(order._id));
  if (existing) return { payment: existing, order, created: false };

  const amountPaise = toPaise(order.total);
  const gateway = client || createRazorpayClient({ keyId: razorpayConfig.keyId, keySecret: razorpayConfig.keySecret });
  const gatewayOrder = await gateway.createOrder({
    amountPaise,
    receipt: String(order.orderNumber).slice(0, 40),
    notes: { orderId: String(order._id) }
  });

  try {
    const payment = await Payment.create({
      user: userId,
      order: order._id,
      amount: order.total,
      currency: 'INR',
      method: RAZORPAY_METHOD,
      provider: 'razorpay',
      simulated: false,
      status: 'Created',
      reference: `RZP-${crypto.randomBytes(12).toString('hex')}`,
      gatewayOrderId: gatewayOrder.id,
      gatewayAmountPaise: amountPaise,
      expiresAt: order.paymentExpiresAt
    });
    return { payment, order, created: true };
  } catch (err) {
    // Two requests raced: the database's one-open-payment-per-order index let only one in.
    // Ours loses; the Razorpay order we just made is unpaid and simply goes unused.
    if (err && err.code === 11000) {
      const winner = await Payment.findOne(openFilter(order._id));
      if (winner) return { payment: winner, order, created: false };
    }
    throw err;
  }
}

module.exports = { createGatewayOrder, checkoutPayload, toPaise };
