// Minimal Razorpay REST client (Orders API only for now) using Node's built-in fetch - no SDK.
// The key secret is only ever used for the Authorization header. It is never logged, never put in an
// error message and never returned to a caller.

const AppError = require('./AppError');

const API_BASE = 'https://api.razorpay.com/v1';
const TIMEOUT_MS = 10000;

function createRazorpayClient({ keyId, keySecret, fetchImpl = globalThis.fetch, timeoutMs = TIMEOUT_MS }) {
  const auth = `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString('base64')}`;

  async function request(method, path, body) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response;
    try {
      response = await fetchImpl(`${API_BASE}${path}`, {
        method,
        headers: { Authorization: auth, 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
        signal: controller.signal
      });
    } catch (err) {
      // Network failure or timeout. Say nothing about the cause beyond that - it could echo headers.
      throw new AppError('Payment gateway is unreachable. Please try again.', 502);
    } finally {
      clearTimeout(timer);
    }
    let data = null;
    try { data = await response.json(); } catch (err) { data = null; }
    if (!response.ok) {
      // Log only the gateway's status and its short error code, never the request or credentials.
      console.error('Razorpay API error', { path, status: response.status, code: data?.error?.code });
      throw new AppError('Payment gateway rejected the request. Please try again.', 502);
    }
    return data;
  }

  return {
    // amountPaise: positive integer. Returns Razorpay's order object (id, amount, currency, ...).
    async createOrder({ amountPaise, receipt, notes }) {
      const order = await request('POST', '/orders', { amount: amountPaise, currency: 'INR', receipt, notes });
      if (!order || typeof order.id !== 'string' || order.amount !== amountPaise) {
        throw new AppError('Payment gateway returned an unexpected response', 502);
      }
      return order;
    },

    // Refunds already made on a payment (looked at BEFORE creating one, so a retry never refunds twice).
    async fetchPaymentRefunds(paymentId) {
      if (typeof paymentId !== 'string' || !/^pay_[A-Za-z0-9]{1,60}$/.test(paymentId)) throw new AppError('Invalid payment id', 400);
      const result = await request('GET', `/payments/${paymentId}/refunds`);
      if (!result || !Array.isArray(result.items)) throw new AppError('Payment gateway returned an unexpected response', 502);
      return result.items;
    },

    // Full refund of a captured payment. amountPaise must be the exact captured amount.
    async createRefund(paymentId, { amountPaise, receipt, notes }) {
      if (typeof paymentId !== 'string' || !/^pay_[A-Za-z0-9]{1,60}$/.test(paymentId)) throw new AppError('Invalid payment id', 400);
      if (!Number.isSafeInteger(amountPaise) || amountPaise <= 0) throw new AppError('Invalid refund amount', 400);
      const refund = await request('POST', `/payments/${paymentId}/refund`, { amount: amountPaise, receipt, notes });
      if (!refund || typeof refund.id !== 'string' || refund.payment_id !== paymentId || refund.amount !== amountPaise) {
        throw new AppError('Payment gateway returned an unexpected response', 502);
      }
      return refund;
    },

    // Every payment attempt on one gateway order (used to find a payment whose confirmation we missed).
    async fetchOrderPayments(gatewayOrderId) {
      if (typeof gatewayOrderId !== 'string' || !/^order_[A-Za-z0-9]{1,60}$/.test(gatewayOrderId)) {
        throw new AppError('Invalid gateway order id', 400);
      }
      const result = await request('GET', `/orders/${gatewayOrderId}/payments`);
      if (!result || !Array.isArray(result.items)) {
        throw new AppError('Payment gateway returned an unexpected response', 502);
      }
      return result.items;
    },

    // Reads one payment back from Razorpay. The browser's word is never enough: the server asks the
    // gateway what really happened (status, amount, which order) before marking anything paid.
    async fetchPayment(paymentId) {
      if (typeof paymentId !== 'string' || !/^pay_[A-Za-z0-9]{1,60}$/.test(paymentId)) {
        throw new AppError('Invalid payment id', 400);
      }
      const payment = await request('GET', `/payments/${paymentId}`);
      if (!payment || payment.id !== paymentId) {
        throw new AppError('Payment gateway returned an unexpected response', 502);
      }
      return payment;
    }
  };
}

module.exports = { createRazorpayClient };
