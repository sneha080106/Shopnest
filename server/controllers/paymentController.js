const crypto = require('crypto');
const AppError = require('../utils/AppError');
const asyncHandler = require('../middleware/asyncHandler');
const Payment = require('../models/Payment');
const { getOrCreateCart, populateCart } = require('./cartController');
const { cartFingerprint } = require('../utils/cartFingerprint');
const { hasInvalidQuantity } = require('../utils/quantity');
const { loadPaymentConfig, publicPaymentConfig } = require('../utils/paymentConfig');
const { createGatewayOrder, checkoutPayload } = require('../utils/razorpayOrders');
const { createRazorpayClient } = require('../utils/razorpayClient');
const { verifyCheckoutSignature } = require('../utils/razorpaySignature');
const { finalizeCapturedPayment } = require('../utils/razorpayFinalizer');
const { COD_METHOD, ALL_METHODS, PAYMENT_TTL_MS } = require('../utils/paymentConstants');

// DEMO payment simulator. No real payment gateway is contacted and no money moves.
// What it does do is create a server-side Payment record - for the amount the SERVER calculated
// from the user's cart - that order creation later verifies. A "Succeeded" record from this
// endpoint only means "the simulator accepted the fake details"; it is never proof of a real
// payment, and the record says so (simulated: true).
//
// Card numbers are only ever compared against the fixed demo value below and are never stored.
const DEMO_CARD_NUMBER = '4111111111111111';

function validateDemoDetails(method, { card, upiId }) {
  if (method === 'Demo Card') {
    const cleaned = String(card?.number ?? '').replace(/\s/g, '');
    if (cleaned !== DEMO_CARD_NUMBER) {
      return { code: 'invalid_card', message: 'Invalid demo card. Use 4111 1111 1111 1111.' };
    }
    if (!card?.expiry || !card?.cvv || !card?.name) {
      return { code: 'incomplete_card', message: 'Please fill in all card details' };
    }
    if (!/^\d{3,4}$/.test(String(card.cvv))) {
      return { code: 'invalid_cvv', message: 'CVV must be 3 or 4 digits' };
    }
  }
  if (method === 'Demo UPI') {
    if (typeof upiId !== 'string' || !upiId.includes('@')) {
      return { code: 'invalid_upi', message: 'Please enter a valid demo UPI ID (e.g. name@upi)' };
    }
  }
  return null;
}

function newReference() {
  return `DEMO-${crypto.randomBytes(12).toString('hex')}`;
}

function paymentResponse(payment, extra = {}) {
  return {
    success: true,
    // Kept under this name for API compatibility; the client sends it back to POST /orders, where
    // it is only ever looked up in our own Payment records.
    transactionId: payment.reference,
    paymentId: payment._id,
    // 'Paid' here means "the simulator accepted it" - see `simulated`.
    status: 'Paid',
    amount: payment.amount,
    currency: payment.currency,
    simulated: true,
    note: 'Simulated payment - no real money was charged.',
    ...extra
  };
}

// Public: which payment options the checkout page may show.
const getPaymentConfig = (req, res) => {
  res.json({ success: true, ...publicPaymentConfig(loadPaymentConfig(process.env)) });
};

const simulatePayment = asyncHandler(async (req, res, next) => {
  // Only these fields are read. Anything else the client sends (amount, status, user, ...) is ignored.
  const { method, card, upiId } = req.body;
  const requestId = typeof req.body.clientRequestId === 'string' && req.body.clientRequestId.length <= 100
    ? req.body.clientRequestId
    : undefined;

  if (!ALL_METHODS.includes(method)) {
    return next(new AppError('Invalid payment method', 400));
  }

  // Simulated payments can be switched off (they are off by default in production).
  if (method !== COD_METHOD && !loadPaymentConfig(process.env).demoPaymentsEnabled) {
    return next(new AppError('Demo payments are not available', 403));
  }

  // Cash on Delivery has no online payment step: no record, nothing to verify later.
  if (method === COD_METHOD) {
    return res.json({
      success: true,
      status: 'Pending',
      simulated: true,
      message: 'No online payment is needed for Cash on Delivery.'
    });
  }

  // Retry after the order already went through (e.g. the response was lost): the cart is empty by
  // now, but this checkout attempt's payment exists and is already attached to an order. Hand it
  // back so the client's follow-up POST /orders can return that original order.
  if (requestId) {
    const used = await Payment.findOne({ user: req.user._id, clientRequestId: requestId, method, status: 'Consumed' });
    if (used) return res.json(paymentResponse(used, { replay: true }));
  }

  // The amount comes from the database cart and the shared pricing code - never from the request.
  const cart = await getOrCreateCart(req.user._id);
  const populated = await populateCart(cart);
  if (populated.items.length === 0) {
    return next(new AppError('Your cart is empty', 400));
  }
  if (hasInvalidQuantity(populated.items)) {
    return next(new AppError('An item in your cart has an invalid quantity. Please review your cart.', 400));
  }
  const amount = populated.total;
  const cartHash = cartFingerprint(
    populated.items.map(i => ({ product: i.product._id, variant: i.variant, quantity: i.quantity, price: i.product.price }))
  );

  const failure = validateDemoDetails(method, { card, upiId });
  if (failure) {
    // Keep a record of the failed attempt (static reason code only - no card or UPI details).
    try {
      await Payment.create({
        user: req.user._id,
        amount,
        method,
        status: 'Failed',
        reference: newReference(),
        cartHash,
        clientRequestId: requestId,
        failureReason: failure.code
      });
    } catch (err) {
      console.warn(`[payment] Could not record failed attempt: ${err.message}`);
    }
    return next(new AppError(failure.message, 400));
  }

  // Retry safety: if this checkout attempt already has an unused successful payment for the same
  // method, amount and cart, hand that one back instead of creating a second payment.
  if (requestId) {
    const existing = await Payment.findOne({
      user: req.user._id, clientRequestId: requestId, method, amount, cartHash,
      status: 'Succeeded', expiresAt: { $gt: new Date() }
    });
    if (existing) return res.json(paymentResponse(existing, { replay: true }));
  }

  // Simulate processing delay
  await new Promise(resolve => setTimeout(resolve, 1200));

  const payment = await Payment.create({
    user: req.user._id,
    amount,
    method,
    status: 'Succeeded',
    reference: newReference(),
    cartHash,
    clientRequestId: requestId,
    expiresAt: new Date(Date.now() + PAYMENT_TTL_MS)
  });

  res.json(paymentResponse(payment));
});

// POST /api/payment/razorpay/order  { orderId }
// Creates (or returns the existing) Razorpay order for the caller's own Awaiting Payment order. The
// amount comes from the stored order total - nothing about money is read from the request.
const createRazorpayOrder = asyncHandler(async (req, res, next) => {
  const { razorpay } = loadPaymentConfig(process.env);
  if (!razorpay.enabled) return next(new AppError('Online payments are not available', 403));
  const { orderId } = req.body;
  if (typeof orderId !== 'string' || !/^[0-9a-fA-F]{24}$/.test(orderId)) {
    return next(new AppError('Invalid orderId', 400));
  }
  const { payment, order, created } = await createGatewayOrder({ orderId, userId: req.user._id, razorpayConfig: razorpay });
  res.status(created ? 201 : 200).json({ success: true, ...checkoutPayload(payment, order, razorpay.keyId) });
});

// POST /api/payment/razorpay/verify
// { orderId, razorpay_order_id, razorpay_payment_id, razorpay_signature } - what Checkout hands the browser.
// The signature proves the callback is genuine; the server then ASKS Razorpay for the payment and only
// a 'captured' payment of exactly the expected amount marks the order paid.
const verifyRazorpayPayment = asyncHandler(async (req, res, next) => {
  const { razorpay } = loadPaymentConfig(process.env);
  if (!razorpay.enabled) return next(new AppError('Online payments are not available', 403));
  const { orderId, razorpay_order_id: gatewayOrderId, razorpay_payment_id: gatewayPaymentId, razorpay_signature: signature } = req.body;
  const text = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max;
  if (typeof orderId !== 'string' || !/^[0-9a-fA-F]{24}$/.test(orderId)
    || !text(gatewayOrderId, 100) || !/^pay_[A-Za-z0-9]{1,60}$/.test(gatewayPaymentId || '') || !text(signature, 200)) {
    return next(new AppError('Invalid payment details', 400));
  }

  // Only the caller's own payment for that exact order and gateway order.
  const payment = await Payment.findOne({ gatewayOrderId, order: orderId, user: req.user._id, provider: 'razorpay' });
  if (!payment) return next(new AppError('Payment not found', 404));

  const genuine = verifyCheckoutSignature({
    razorpayOrderId: gatewayOrderId, razorpayPaymentId: gatewayPaymentId, signature, keySecret: razorpay.keySecret
  });
  if (!genuine) return next(new AppError('Payment verification failed', 400));

  const client = createRazorpayClient({ keyId: razorpay.keyId, keySecret: razorpay.keySecret });
  const gatewayPayment = await client.fetchPayment(gatewayPaymentId);

  if (gatewayPayment.status !== 'captured') {
    if (gatewayPayment.status === 'failed') return next(new AppError('The payment did not go through. You can try again.', 409));
    // authorized / created: not money yet. The webhook (later phase) completes it.
    if (gatewayPayment.status === 'authorized') {
      await Payment.updateOne({ _id: payment._id, status: { $in: ['Created', 'Attempted'] } }, { $set: { status: 'Authorized' } });
    }
    return res.status(202).json({ success: true, status: 'pending', message: 'Payment is being confirmed' });
  }

  const result = await finalizeCapturedPayment({ payment, gatewayPayment, signatureVerified: true });
  if (result.state === 'review') {
    return res.status(409).json({
      success: false, status: 'review',
      message: 'We received your payment but could not complete the order automatically. Our team will contact you; you will not be charged twice.'
    });
  }
  res.status(200).json({ success: true, status: 'paid', order: result.order });
});

module.exports = { simulatePayment, getPaymentConfig, createRazorpayOrder, verifyRazorpayPayment };