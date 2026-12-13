// Checkout signature: HMAC-SHA256 (hex) of "<razorpay_order_id>|<razorpay_payment_id>" keyed with the
// key SECRET. Proves the browser's success callback came from Razorpay for this order.

const crypto = require('crypto');

function verifyCheckoutSignature({ razorpayOrderId, razorpayPaymentId, signature, keySecret }) {
  if (![razorpayOrderId, razorpayPaymentId, signature, keySecret].every(v => typeof v === 'string' && v.length > 0)) return false;
  const expected = crypto.createHmac('sha256', keySecret).update(`${razorpayOrderId}|${razorpayPaymentId}`).digest('hex');
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(signature, 'utf8');
  // timingSafeEqual throws on different lengths, so compare lengths first (length is not secret).
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

module.exports = { verifyCheckoutSignature };
