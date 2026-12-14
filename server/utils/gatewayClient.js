// A Razorpay client for request handlers, or null when online payments are switched off.
const { loadPaymentConfig } = require('./paymentConfig');
const { createRazorpayClient } = require('./razorpayClient');

function getGatewayClient(env = process.env) {
  const { razorpay } = loadPaymentConfig(env);
  if (!razorpay.enabled) return null;
  return createRazorpayClient({ keyId: razorpay.keyId, keySecret: razorpay.keySecret });
}

module.exports = { getGatewayClient };
