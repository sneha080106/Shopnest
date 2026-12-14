// Razorpay Phase 9: refunds (customer/admin cancellation, admin review refunds, retries, reconciler,
// refund.failed webhook). Real code against in-memory fakes and a fake gateway (NOT MongoDB, NOT Razorpay).

jest.mock('../../models/Cart', () => require('./helpers/fakeModels').Cart);
jest.mock('../../models/Product', () => require('./helpers/fakeModels').Product);
jest.mock('../../models/Order', () => require('./helpers/fakeModels').Order);
jest.mock('../../models/User', () => require('./helpers/fakeModels').User);
jest.mock('../../models/Payment', () => require('./helpers/fakeModels').Payment);
jest.mock('../../models/WebhookEvent', () => require('./helpers/fakeModels').WebhookEvent);
jest.mock('../../controllers/cartController', () => require('./helpers/fakeModels').cartController);
jest.mock('../../utils/sendEmail', () => jest.fn(async () => ({ sent: true })));
jest.mock('../../utils/orderEmailTemplate', () => () => '<p>order</p>');
jest.mock('../../utils/razorpayClient', () => {
  const actual = jest.requireActual('../../utils/razorpayClient');
  return { ...actual, createRazorpayClient: jest.fn() };
});

const crypto = require('crypto');
const express = require('express');
const request = require('supertest');
const fake = require('./helpers/fakeModels');
const razorpayClient = require('../../utils/razorpayClient');
const { startOnlineOrder, cancelMyOrder } = require('../../controllers/orderController');
const { createRazorpayOrder } = require('../../controllers/paymentController');
const { adminUpdateOrderStatus, adminGetReviewPayments, adminRefundReviewPayment } = require('../../controllers/adminController');
const { finalizeCapturedPayment } = require('../../utils/razorpayFinalizer');
const { refundPayment, STALE_CLAIM_MS } = require('../../utils/razorpayRefunds');
const { reconcilePayments } = require('../../utils/paymentReconciler');
const adminRoutes = require('../../routes/adminRoutes');
const webhookRoutes = require('../../routes/webhookRoutes');

const WH_SECRET = 'webhooksecret-abcdef';
const RZP_ENV = { RAZORPAY_ENABLED: 'true', RAZORPAY_KEY_ID: 'rzp_test_AbCdEf123456', RAZORPAY_KEY_SECRET: 'secretsecretsecret1', RAZORPAY_WEBHOOK_SECRET: WH_SECRET };
const saved = { ...process.env };
let user; let admin; let addressId; let client; let seq; let n;

async function call(handler, { body = {}, params = {}, asUser = user } = {}) {
  const res = { statusCode: 200, status: jest.fn(c => { res.statusCode = c; return res; }), json: jest.fn(b => { res.body = b; return res; }) };
  const next = jest.fn();
  await handler({ user: asUser, body, params, query: {} }, res, next);
  const error = next.mock.calls[0]?.[0];
  return { status: error ? error.statusCode : res.statusCode, error, body: res.body };
}

// An online order that has been paid through the real finalizer: Placed/Paid with a Captured payment.
async function paidOrder({ stockQty = 2 } = {}) {
  const p = fake.seedProduct({ name: `Thing${++seq}`, price: 500, mrp: 500, stock: 5 });
  fake.setCart(user._id, [{ product: p, quantity: stockQty }]);
  const started = await call(startOnlineOrder, { body: { addressId, clientRequestId: `req-${String(++seq).padStart(8, '0')}` } });
  const order = fake.store.orders.find(o => o._id === started.body.order._id);
  await call(createRazorpayOrder, { body: { orderId: order._id } });
  const payment = fake.store.payments.find(x => String(x.order) === String(order._id));
  const id = `pay_PAID${++n}`;
  await finalizeCapturedPayment({
    payment, gatewayPayment: { id, order_id: payment.gatewayOrderId, amount: payment.gatewayAmountPaise, currency: 'INR', status: 'captured' }
  });
  return { order, payment, product: p, paymentId: id };
}
const stockOf = p => fake.store.products.find(x => x._id === p._id).stock;
const cancelAsCustomer = o => call(cancelMyOrder, { params: { id: o._id } });
const adminCancel = o => call(adminUpdateOrderStatus, { params: { id: o._id }, body: { orderStatus: 'Cancelled' }, asUser: admin });

beforeEach(() => {
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  process.env = { ...saved, ...RZP_ENV };
  fake.reset(); seq = 0; n = 0;
  ({ user, addressId } = fake.seedUser());
  ({ user: admin } = fake.seedUser({ role: 'admin', email: 'admin@example.com' }));
  let r = 0;
  client = {
    createOrder: jest.fn(async ({ amountPaise }) => ({ id: `order_REF${++n}`, amount: amountPaise })),
    fetchOrderPayments: jest.fn(async () => []),
    fetchPaymentRefunds: jest.fn(async () => []),
    createRefund: jest.fn(async (paymentId, { amountPaise }) => ({ id: `rfnd_${++r}`, payment_id: paymentId, amount: amountPaise, status: 'processed' }))
  };
  razorpayClient.createRazorpayClient.mockReturnValue(client);
});
afterEach(() => { process.env = { ...saved }; jest.restoreAllMocks(); });

describe('cancelling a paid online order', () => {
  test('customer: cancelled, stock back, full refund created with the exact captured amount, records updated', async () => {
    const { order, payment, product, paymentId } = await paidOrder();
    expect(stockOf(product)).toBe(3);
    const r = await cancelAsCustomer(order);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ success: true, refunded: true, replay: false });
    expect(r.body.refundPending).toBeUndefined();
    expect(order).toMatchObject({ orderStatus: 'Cancelled', paymentStatus: 'Refunded', cancelledBy: 'customer' });
    expect(stockOf(product)).toBe(5);
    expect(client.createRefund).toHaveBeenCalledTimes(1);
    const [calledId, args] = client.createRefund.mock.calls[0];
    expect(calledId).toBe(paymentId);
    expect(args).toMatchObject({ amountPaise: 100000, receipt: payment.reference, notes: { orderId: order._id, reason: 'cancelled_by_customer' } });
    expect(payment).toMatchObject({ status: 'Refunded', refundStatus: 'Accepted', gatewayRefundId: 'rfnd_1' });
    expect(payment.refundedAt).toBeInstanceOf(Date);
  });

  test('admin: same result, reason recorded as admin', async () => {
    const { order, payment, product } = await paidOrder();
    const r = await adminCancel(order);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ refunded: true });
    expect(client.createRefund.mock.calls[0][1].notes.reason).toBe('cancelled_by_admin');
    expect(order).toMatchObject({ orderStatus: 'Cancelled', paymentStatus: 'Refunded' });
    expect(payment.status).toBe('Refunded');
    expect(stockOf(product)).toBe(5);
  });

  test('repeating the cancel never refunds twice or returns stock twice', async () => {
    const { order, product } = await paidOrder();
    await cancelAsCustomer(order);
    const again = await cancelAsCustomer(order);
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ refunded: true, replay: true });
    expect(client.createRefund).toHaveBeenCalledTimes(1);
    expect(stockOf(product)).toBe(5);
  });

  test('two simultaneous cancels create ONE refund', async () => {
    const { order } = await paidOrder();
    const [a, b] = await Promise.all([cancelAsCustomer(order), cancelAsCustomer(order)]);
    expect([a.status, b.status].every(s => s === 200 || s === 409)).toBe(true);
    expect(client.createRefund).toHaveBeenCalledTimes(1);
    expect(fake.store.payments[0].status).toBe('Refunded');
  });

  test('a gateway failure still cancels the order; the refund is pending, not hidden, and a retry completes it once', async () => {
    const { order, payment } = await paidOrder();
    client.createRefund.mockRejectedValueOnce(new Error('gateway down'));
    const r = await cancelAsCustomer(order);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ refunded: false, refundPending: true });
    expect(r.body.message).toMatch(/refund/i);
    expect(order).toMatchObject({ orderStatus: 'Cancelled', paymentStatus: 'Paid' });
    expect(payment).toMatchObject({ status: 'Captured', refundStatus: 'Failed' });

    const retry = await cancelAsCustomer(order);
    expect(retry.body).toMatchObject({ refunded: true, replay: true });
    expect(order.paymentStatus).toBe('Refunded');
    expect(client.createRefund).toHaveBeenCalledTimes(2); // first failed, second succeeded
    expect(payment.status).toBe('Refunded');
  });

  test('Razorpay switched off: the order is cancelled, the refund stays pending for later', async () => {
    const { order, payment, product } = await paidOrder();
    process.env = { ...saved, RAZORPAY_ENABLED: 'false' };
    const r = await cancelAsCustomer(order);
    expect(r.body).toMatchObject({ refunded: false, refundPending: true });
    expect(order).toMatchObject({ orderStatus: 'Cancelled', paymentStatus: 'Paid' });
    expect(payment.status).toBe('Captured');
    expect(stockOf(product)).toBe(5);
    expect(client.createRefund).not.toHaveBeenCalled();
  });

  test('an order that has shipped cannot be cancelled by the customer, so no refund is attempted', async () => {
    const { order } = await paidOrder();
    order.orderStatus = 'Shipped';
    const r = await cancelAsCustomer(order);
    expect(r.status).toBe(400);
    expect(client.createRefund).not.toHaveBeenCalled();
    expect(order.paymentStatus).toBe('Paid');
  });

  test("another customer's order cannot be cancelled (and so not refunded)", async () => {
    const { order } = await paidOrder();
    const other = fake.seedUser({ email: 'x@example.com' });
    const r = await call(cancelMyOrder, { params: { id: order._id }, asUser: other.user });
    expect(r.status).toBe(403);
    expect(client.createRefund).not.toHaveBeenCalled();
  });

  test('a really-paid order with no payment record at all stays cancelled and pending (no crash)', async () => {
    const o = await fake.Order.create({
      orderNumber: 'LEGACY1', user: user._id, items: [], paymentMethod: 'Razorpay', paymentStatus: 'Paid',
      paymentSimulated: false, orderStatus: 'Placed', total: 100
    });
    const r = await cancelAsCustomer(o);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ refunded: false, refundPending: true });
    expect(client.createRefund).not.toHaveBeenCalled();
  });

  test('demo-paid orders still cancel the old way, with no gateway call', async () => {
    const o = await fake.Order.create({
      orderNumber: 'DEMO1', user: user._id, items: [], paymentMethod: 'Demo UPI', paymentStatus: 'Paid',
      paymentSimulated: true, orderStatus: 'Placed', total: 100
    });
    const r = await cancelAsCustomer(o);
    expect(r.body).toMatchObject({ refunded: true });
    expect(r.body.refundPending).toBeUndefined();
    expect(client.fetchPaymentRefunds).not.toHaveBeenCalled();
  });
});

describe('refundPayment: never refund twice', () => {
  test('a refund Razorpay already has for the full amount is adopted, not created again (crash recovery)', async () => {
    const { payment, order } = await paidOrder();
    client.fetchPaymentRefunds.mockResolvedValue([{ id: 'rfnd_EXISTING', amount: 100000, status: 'pending' }]);
    expect(await refundPayment(payment, { client })).toBe('refunded');
    expect(client.createRefund).not.toHaveBeenCalled();
    expect(payment).toMatchObject({ status: 'Refunded', gatewayRefundId: 'rfnd_EXISTING' });
    expect(order.paymentStatus).toBe('Refunded');
  });

  test('a FAILED earlier refund is not adopted: a new one is created', async () => {
    const { payment } = await paidOrder();
    client.fetchPaymentRefunds.mockResolvedValue([{ id: 'rfnd_BAD', amount: 100000, status: 'failed' }]);
    await refundPayment(payment, { client });
    expect(client.createRefund).toHaveBeenCalledTimes(1);
    expect(payment.gatewayRefundId).toBe('rfnd_1');
  });

  test('a refund for a different (partial) amount is not adopted', async () => {
    const { payment } = await paidOrder();
    client.fetchPaymentRefunds.mockResolvedValue([{ id: 'rfnd_PART', amount: 5000, status: 'processed' }]);
    await refundPayment(payment, { client });
    expect(client.createRefund).toHaveBeenCalledTimes(1);
  });

  test('if the refund list cannot be read, nothing is created (it might already exist)', async () => {
    const { payment } = await paidOrder();
    client.fetchPaymentRefunds.mockRejectedValue(new Error('timeout'));
    expect(await refundPayment(payment, { client })).toBe('failed');
    expect(client.createRefund).not.toHaveBeenCalled();
    expect(payment).toMatchObject({ status: 'Captured', refundStatus: 'Failed' });
  });

  test('a refund claimed a moment ago by someone else is left to them', async () => {
    const { payment } = await paidOrder();
    Object.assign(payment, { refundStatus: 'Requested', refundRequestedAt: new Date() });
    expect(await refundPayment(payment, { client })).toBe('in_progress');
    expect(client.fetchPaymentRefunds).not.toHaveBeenCalled();
  });

  test('a claim abandoned by a crashed worker is taken over', async () => {
    const { payment } = await paidOrder();
    Object.assign(payment, { refundStatus: 'Requested', refundRequestedAt: new Date(Date.now() - STALE_CLAIM_MS - 1000) });
    expect(await refundPayment(payment, { client })).toBe('refunded');
    expect(client.createRefund).toHaveBeenCalledTimes(1);
  });

  test('an already refunded payment is reported as refunded without any call', async () => {
    const { payment } = await paidOrder();
    await refundPayment(payment, { client });
    client.fetchPaymentRefunds.mockClear();
    expect(await refundPayment(fake.store.payments[0], { client })).toBe('refunded');
    expect(client.fetchPaymentRefunds).not.toHaveBeenCalled();
  });

  test('a worker that lost the claim to one that already finished reports refunded', async () => {
    const { payment } = await paidOrder();
    const stale = { ...payment }; // still says Captured
    await refundPayment(payment, { client });
    expect(stale.status).toBe('Captured');
    client.fetchPaymentRefunds.mockClear();
    expect(await refundPayment(stale, { client })).toBe('refunded');
    expect(client.fetchPaymentRefunds).not.toHaveBeenCalled();
  });

  test('crash between "payment refunded" and "order refunded" is repaired by the next cancel retry, with no second refund', async () => {
    const { order, payment } = await paidOrder();
    await cancelAsCustomer(order);
    order.paymentStatus = 'Paid'; // the order update was lost
    expect(payment.status).toBe('Refunded');
    const r = await cancelAsCustomer(order);
    expect(r.body).toMatchObject({ refunded: true, replay: true });
    expect(order.paymentStatus).toBe('Refunded');
    expect(client.createRefund).toHaveBeenCalledTimes(1);
  });

  test('the same repair happens when refundPayment is handed the already-Refunded payment', async () => {
    const { order, payment } = await paidOrder();
    await refundPayment(payment, { client });
    order.paymentStatus = 'Paid';
    expect(await refundPayment(fake.store.payments[0], { client })).toBe('refunded');
    expect(order.paymentStatus).toBe('Refunded');
  });

  test.each([
    ['a demo payment', p => { p.provider = 'demo'; }],
    ['a payment that was never captured', p => { p.status = 'Created'; }],
    ['a payment with no gateway payment id', p => { p.gatewayPaymentId = undefined; }]
  ])('%s is not refundable', async (_, mutate) => {
    const { payment } = await paidOrder();
    mutate(payment);
    expect(await refundPayment(payment, { client })).toBe('not_refundable');
    expect(client.createRefund).not.toHaveBeenCalled();
  });

  test('without a client the refund is reported failed and nothing is claimed', async () => {
    const { payment } = await paidOrder();
    expect(await refundPayment(payment, { client: null })).toBe('failed');
    expect(payment.refundStatus).toBeUndefined();
  });

  test('the order is only marked Refunded when THIS payment paid it', async () => {
    const { payment, order } = await paidOrder();
    order.payment = 'someone-elses-payment-id';
    await refundPayment(payment, { client });
    expect(payment.status).toBe('Refunded');
    expect(order.paymentStatus).toBe('Paid');
  });
});

describe('the reconciler finishes refunds', () => {
  test('a cancelled order whose refund failed is refunded on the next run', async () => {
    const { order, payment } = await paidOrder();
    client.createRefund.mockRejectedValueOnce(new Error('down'));
    await cancelAsCustomer(order);
    expect(order.paymentStatus).toBe('Paid');
    const report = await reconcilePayments({ client });
    expect(report.refunded).toBe(1);
    expect(order.paymentStatus).toBe('Refunded');
    expect(payment.status).toBe('Refunded');
    expect((await reconcilePayments({ client })).refunded).toBe(0);
    expect(client.createRefund).toHaveBeenCalledTimes(2);
  });

  test('a refund whose worker died after claiming it is completed', async () => {
    const { payment, order } = await paidOrder();
    order.orderStatus = 'Placed'; // not cancelled: this is the admin review-refund path
    Object.assign(payment, { needsReview: true, reviewReason: 'second_capture', refundStatus: 'Requested', refundRequestedAt: new Date(Date.now() - STALE_CLAIM_MS - 1000) });
    const report = await reconcilePayments({ client });
    expect(report.refunded).toBe(1);
    expect(payment.status).toBe('Refunded');
  });

  test('with no gateway client it refunds nothing', async () => {
    const { order } = await paidOrder();
    Object.assign(order, { orderStatus: 'Cancelled' });
    const report = await reconcilePayments({ client: null });
    expect(report.refunded).toBe(0);
    expect(order.paymentStatus).toBe('Paid');
  });

  test('an error on one refund is counted and does not stop the run', async () => {
    const { order } = await paidOrder();
    Object.assign(order, { orderStatus: 'Cancelled' });
    const Payment = require('../../models/Payment');
    jest.spyOn(Payment, 'findOne').mockRejectedValueOnce(new Error('db blip'));
    const report = await reconcilePayments({ client });
    expect(report.errors).toBe(1);
  });
});

describe('admin review refunds', () => {
  // A payment that arrived after its order expired: Captured + flagged, order never paid.
  async function lateCapture(reason = 'paid_after_order_closed') {
    const { payment, order } = await paidOrder();
    Object.assign(order, { orderStatus: 'Expired', paymentStatus: 'Expired', payment: undefined });
    Object.assign(payment, { needsReview: true, reviewReason: reason });
    return { payment, order };
  }
  const refund = (id, asUser = admin) => call(adminRefundReviewPayment, { params: { id }, asUser });

  test.each(['paid_after_order_closed', 'second_capture'])('refunds a flagged %s payment in full and clears the flag', async reason => {
    const { payment } = await lateCapture(reason);
    const r = await refund(payment._id);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ success: true, status: 'refunded' });
    expect(payment).toMatchObject({ status: 'Refunded', needsReview: false, gatewayRefundId: 'rfnd_1' });
    expect(client.createRefund.mock.calls[0][1]).toMatchObject({ amountPaise: 100000, notes: { reason: 'admin_review_refund' } });
  });

  test('doing it twice is a safe replay', async () => {
    const { payment } = await lateCapture();
    await refund(payment._id);
    const again = await refund(payment._id);
    expect(again.body).toMatchObject({ status: 'refunded', replay: true });
    expect(client.createRefund).toHaveBeenCalledTimes(1);
  });

  test('the payment that paid a live order cannot be refunded this way', async () => {
    const { payment, order } = await paidOrder();
    Object.assign(payment, { needsReview: true, reviewReason: 'second_capture' });
    const r = await refund(payment._id);
    expect(r.status).toBe(409);
    expect(order.paymentStatus).toBe('Paid');
    expect(client.createRefund).not.toHaveBeenCalled();
  });

  test.each([
    ['not flagged for review', p => { p.needsReview = false; }],
    ['flagged for another reason', p => { p.reviewReason = 'gateway_mismatch'; }],
    ['not captured', p => { p.status = 'Created'; }]
  ])('a payment that is %s -> 409', async (_, mutate) => {
    const { payment } = await lateCapture();
    mutate(payment);
    expect((await refund(payment._id)).status).toBe(409);
    expect(client.createRefund).not.toHaveBeenCalled();
  });

  test.each([['zzz'], [undefined], [{ $ne: 1 }]])('invalid id %p -> 400', async id => {
    expect((await refund(id)).status).toBe(400);
  });

  test('unknown payment -> 404', async () => {
    expect((await refund('a'.repeat(24))).status).toBe(404);
  });

  test('Razorpay disabled -> 409, nothing sent', async () => {
    const { payment } = await lateCapture();
    process.env = { ...saved, RAZORPAY_ENABLED: 'false' };
    expect((await refund(payment._id)).status).toBe(409);
    expect(client.createRefund).not.toHaveBeenCalled();
  });

  test('a gateway failure -> 502, the payment stays refundable and keeps its flag', async () => {
    const { payment } = await lateCapture();
    client.createRefund.mockRejectedValueOnce(new Error('down'));
    expect((await refund(payment._id)).status).toBe(502);
    expect(payment).toMatchObject({ status: 'Captured', needsReview: true, refundStatus: 'Failed' });
    expect((await refund(payment._id)).status).toBe(200);
  });

  test('a refund already in progress -> 202', async () => {
    const { payment } = await lateCapture();
    Object.assign(payment, { refundStatus: 'Requested', refundRequestedAt: new Date() });
    expect((await refund(payment._id)).status).toBe(202);
    expect(client.createRefund).not.toHaveBeenCalled();
  });

  test('the list shows only flagged Razorpay payments, with no secrets, and what is refundable', async () => {
    const a = await lateCapture();
    const b = await paidOrder(); // not flagged
    const c = await paidOrder();
    Object.assign(c.payment, { needsReview: true, reviewReason: 'refund_failed', status: 'Refunded' });
    const r = await call(adminGetReviewPayments, { asUser: admin });
    expect(r.status).toBe(200);
    const ids = r.body.payments.map(p => p._id);
    expect(ids).toEqual(expect.arrayContaining([a.payment._id, c.payment._id]));
    expect(ids).not.toContain(b.payment._id);
    expect(r.body.payments.find(p => p._id === a.payment._id)).toMatchObject({ refundable: true, reviewReason: 'paid_after_order_closed' });
    expect(r.body.payments.find(p => p._id === c.payment._id).refundable).toBe(false);
    expect(JSON.stringify(r.body)).not.toMatch(/reference|signature|RZP-/);
  });

  test('both routes sit behind login and admin-only', () => {
    for (const [path, method] of [['/payments/review', 'get'], ['/payments/:id/refund', 'post']]) {
      const layer = adminRoutes.stack.find(l => l.route && l.route.path === path);
      expect(layer.route.methods[method]).toBe(true);
    }
    // router.use(protect, adminOnly) is registered before every route
    const firstRoute = adminRoutes.stack.findIndex(l => l.route);
    expect(firstRoute).toBeGreaterThanOrEqual(2);
  });
});

describe('refund.failed webhook', () => {
  let app;
  const sig = body => crypto.createHmac('sha256', WH_SECRET).update(body).digest('hex');
  const post = body => request(app).post('/api/payment/razorpay/webhook').set('Content-Type', 'application/json')
    .set('x-razorpay-signature', sig(body)).set('x-razorpay-event-id', `evt_${++seq}`).send(body);
  beforeEach(() => { app = express(); app.use('/api/payment/razorpay/webhook', webhookRoutes); app.use(express.json()); });

  test('flags the payment for a human; does not retry or change its status', async () => {
    const { payment } = await paidOrder();
    await refundPayment(payment, { client });
    const res = await post(JSON.stringify({ event: 'refund.failed', payload: { refund: { entity: { id: 'rfnd_1', payment_id: payment.gatewayPaymentId, status: 'failed' } } } }));
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('processed');
    expect(payment).toMatchObject({ needsReview: true, reviewReason: 'refund_failed', status: 'Refunded' });
    expect(client.createRefund).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['no refund entity', { payload: {} }],
    ['a bad payment id', { payload: { refund: { entity: { payment_id: '../x' } } } }]
  ])('malformed (%s) is ignored', async (_, rest) => {
    const res = await post(JSON.stringify({ event: 'refund.failed', ...rest }));
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ignored');
  });

  test('refund.processed is still just acknowledged', async () => {
    const res = await post(JSON.stringify({ event: 'refund.processed', payload: {} }));
    expect(res.body.status).toBe('ignored');
  });
});

describe('the refund client calls', () => {
  const { createRazorpayClient } = jest.requireActual('../../utils/razorpayClient');
  const mk = fetchImpl => createRazorpayClient({ keyId: 'rzp_test_AbCdEf123456', keySecret: 'secretsecretsecret1', fetchImpl });
  const ok = body => jest.fn(async () => ({ ok: true, status: 200, json: async () => body }));

  test('createRefund POSTs the exact amount to /payments/<id>/refund', async () => {
    const f = ok({ id: 'rfnd_1', payment_id: 'pay_A1', amount: 100000 });
    await mk(f).createRefund('pay_A1', { amountPaise: 100000, receipt: 'RZP-x', notes: { orderId: 'o' } });
    expect(f.mock.calls[0][0]).toBe('https://api.razorpay.com/v1/payments/pay_A1/refund');
    expect(f.mock.calls[0][1].method).toBe('POST');
    expect(JSON.parse(f.mock.calls[0][1].body)).toEqual({ amount: 100000, receipt: 'RZP-x', notes: { orderId: 'o' } });
  });

  test.each([
    ['a refund for another payment', { id: 'rfnd_1', payment_id: 'pay_OTHER', amount: 100000 }],
    ['a different amount', { id: 'rfnd_1', payment_id: 'pay_A1', amount: 5 }],
    ['no id', { payment_id: 'pay_A1', amount: 100000 }]
  ])('%s is rejected', async (_, body) => {
    const err = await mk(ok(body)).createRefund('pay_A1', { amountPaise: 100000, receipt: 'r' }).catch(e => e);
    expect(err.statusCode).toBe(502);
  });

  test.each([['../x', 100], ['pay_A1', 0], ['pay_A1', 1.5], ['pay_A1', -1], ['pay_A1', '100']])('createRefund(%p, %p) is refused before any request', async (id, amountPaise) => {
    const f = jest.fn();
    expect((await mk(f).createRefund(id, { amountPaise, receipt: 'r' }).catch(e => e)).statusCode).toBe(400);
    expect(f).not.toHaveBeenCalled();
  });

  test('fetchPaymentRefunds GETs /payments/<id>/refunds and returns the items; bad replies and ids are rejected', async () => {
    const f = ok({ items: [{ id: 'rfnd_1' }] });
    expect(await mk(f).fetchPaymentRefunds('pay_A1')).toEqual([{ id: 'rfnd_1' }]);
    expect(f.mock.calls[0][0]).toBe('https://api.razorpay.com/v1/payments/pay_A1/refunds');
    expect((await mk(ok({ x: 1 })).fetchPaymentRefunds('pay_A1').catch(e => e)).statusCode).toBe(502);
    const g = jest.fn();
    expect((await mk(g).fetchPaymentRefunds('nope').catch(e => e)).statusCode).toBe(400);
    expect(g).not.toHaveBeenCalled();
  });
});
