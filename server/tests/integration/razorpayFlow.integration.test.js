// Needs a REAL MongoDB. Point MONGO_URI_TEST at a throwaway database (it is dropped at the end):
//
//   MONGO_URI_TEST=mongodb://127.0.0.1:27017/shopnest_test npx jest tests/integration/razorpayFlow --runInBand
//
// The whole online-payment flow over real HTTP against the real Express app and real MongoDB:
// reserve -> gateway order -> verify / webhook -> paid, then expiry, cancellation and refunds, including
// RACES (parallel requests), which the in-memory fakes can only imitate. Only Razorpay itself is faked
// (an in-process stand-in for its API); signatures are real HMACs.
//
// This sandbox has no MongoDB, so this file was syntax-checked and shown to SKIP cleanly, but it has
// NEVER been executed against a database. Treat the first run as unverified: a failure may be a bug
// in the code OR in this test, so read each failure before deciding which.

process.env.RATE_LIMIT_PAYMENT_MAX = '100000';
process.env.RATE_LIMIT_AUTH_MAX = '100000';

jest.mock('../../utils/razorpayClient', () => {
  const actual = jest.requireActual('../../utils/razorpayClient');
  return { ...actual, createRazorpayClient: jest.fn() };
});

const crypto = require('crypto');
const mongoose = require('mongoose');

const TEST_URI = process.env.MONGO_URI_TEST;
const describeIfDb = TEST_URI ? describe : describe.skip;
if (!TEST_URI) {
  // eslint-disable-next-line no-console
  console.warn('\n[razorpay flow tests skipped] Set MONGO_URI_TEST to a throwaway MongoDB database to run these.\n');
}

const KEY_SECRET = 'secretsecretsecret1';
const WH_SECRET = 'webhooksecret-abcdef';

describeIfDb('Razorpay flow against a real MongoDB', () => {
  let app; let request; let razorpayClient;
  let User; let Product; let Order; let Payment; let Cart; let WebhookEvent;
  let token; let product; let addressId; let gateway; let refundSeq; let counter;

  beforeAll(async () => {
    Object.assign(process.env, {
      MONGO_URI: TEST_URI, JWT_SECRET: process.env.JWT_SECRET || 'integration-test-secret', NODE_ENV: 'test',
      RAZORPAY_ENABLED: 'true', RAZORPAY_KEY_ID: 'rzp_test_AbCdEf123456', RAZORPAY_KEY_SECRET: KEY_SECRET, RAZORPAY_WEBHOOK_SECRET: WH_SECRET
    });
    await mongoose.connect(TEST_URI);
    request = require('supertest');
    razorpayClient = require('../../utils/razorpayClient');
    app = require('../../server');
    User = require('../../models/User');
    Product = require('../../models/Product');
    Order = require('../../models/Order');
    Payment = require('../../models/Payment');
    Cart = require('../../models/Cart');
    WebhookEvent = require('../../models/WebhookEvent');
    await Promise.all([User.init(), Product.init(), Order.init(), Payment.init(), Cart.init(), WebhookEvent.init()]);
  });

  afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.connection.close();
  });

  beforeEach(async () => {
    await Promise.all([User, Product, Order, Payment, Cart, WebhookEvent].map(M => M.deleteMany({})));
    counter = 0; refundSeq = 0;
    // A stand-in for Razorpay's API, with just enough memory to be consistent with itself.
    const gwOrders = new Map(); const gwPayments = new Map(); const gwRefunds = new Map();
    gateway = {
      gwOrders, gwPayments, gwRefunds,
      createOrder: jest.fn(async ({ amountPaise }) => {
        const id = `order_IT${++counter}`;
        gwOrders.set(id, { id, amount: amountPaise });
        return { id, amount: amountPaise, currency: 'INR' };
      }),
      fetchPayment: jest.fn(async id => {
        if (!gwPayments.has(id)) throw Object.assign(new Error('not found'), { statusCode: 502 });
        return gwPayments.get(id);
      }),
      fetchOrderPayments: jest.fn(async orderId => [...gwPayments.values()].filter(p => p.order_id === orderId)),
      fetchPaymentRefunds: jest.fn(async paymentId => [...gwRefunds.values()].filter(r => r.payment_id === paymentId)),
      createRefund: jest.fn(async (paymentId, { amountPaise }) => {
        const r = { id: `rfnd_IT${++refundSeq}`, payment_id: paymentId, amount: amountPaise, status: 'processed' };
        gwRefunds.set(r.id, r);
        return r;
      })
    };
    razorpayClient.createRazorpayClient.mockReturnValue(gateway);

    await request(app).post('/api/auth/register').send({ name: 'Sneha Rao', email: 'rz@example.com', password: 'password123', confirmPassword: 'password123' });
    token = (await request(app).post('/api/auth/login').send({ email: 'rz@example.com', password: 'password123' })).body.token;
    const addr = await api('post', '/api/addresses', { fullName: 'Sneha Rao', phone: '9999999999', houseNumber: '1', street: 'Main St', city: 'Pune', state: 'MH', pincode: '411001' });
    addressId = addr.body.addresses[0]._id;
    product = await Product.create({ name: 'Widget', slug: 'widget', description: 'x', category: 'Electronics', brand: 'B', price: 500, mrp: 600, images: ['x.jpg'], stock: 5 });
    await api('post', '/api/cart', { productId: String(product._id), quantity: 2 }); // 1000 rupees = 100000 paise
  });

  function api(method, url, body, as = () => token) {
    const req = request(app)[method](url).set('Authorization', `Bearer ${as()}`);
    return body === undefined ? req : req.send(body);
  }
  const stock = async () => (await Product.findById(product._id)).stock;
  const startOrder = (id = 'req-00000001') => api('post', '/api/orders/online', { addressId, clientRequestId: id, expectedTotal: 1000 });
  const createGatewayOrder = orderId => api('post', '/api/payment/razorpay/order', { orderId });
  const sign = (o, p) => crypto.createHmac('sha256', KEY_SECRET).update(`${o}|${p}`).digest('hex');

  // Drives start -> gateway order, then makes Razorpay "capture" a payment for it.
  async function reserved() {
    const started = await startOrder();
    expect(started.status).toBe(201);
    const orderId = started.body.order._id;
    const gw = await createGatewayOrder(orderId);
    expect(gw.status).toBe(201);
    const paymentId = `pay_IT${++counter}`;
    gateway.gwPayments.set(paymentId, { id: paymentId, order_id: gw.body.razorpayOrderId, amount: 100000, currency: 'INR', status: 'captured' });
    return { orderId, gwOrderId: gw.body.razorpayOrderId, paymentId };
  }
  const verify = ({ orderId, gwOrderId, paymentId }) => api('post', '/api/payment/razorpay/verify', {
    orderId, razorpay_order_id: gwOrderId, razorpay_payment_id: paymentId, razorpay_signature: sign(gwOrderId, paymentId)
  });
  const webhook = (event, eventId) => {
    const body = JSON.stringify(event);
    return request(app).post('/api/payment/razorpay/webhook').set('Content-Type', 'application/json')
      .set('x-razorpay-signature', crypto.createHmac('sha256', WH_SECRET).update(body).digest('hex'))
      .set('x-razorpay-event-id', eventId).send(body);
  };
  const capturedEvent = ({ gwOrderId, paymentId }) => ({
    event: 'payment.captured', created_at: 1790000000,
    payload: { payment: { entity: gateway.gwPayments.get(paymentId) || { id: paymentId, order_id: gwOrderId, amount: 100000, currency: 'INR', status: 'captured' } } }
  });

  test('reserve: stock is held, the order awaits payment, the cart is kept', async () => {
    const r = await startOrder();
    expect(r.status).toBe(201);
    expect(r.body.order).toMatchObject({ orderStatus: 'Awaiting Payment', paymentStatus: 'Pending', paymentMethod: 'Razorpay' });
    expect(await stock()).toBe(3);
    expect((await Cart.findOne()).items).toHaveLength(1);
  });

  test('a second online order while one is awaiting is refused, and a retry of the same request replays', async () => {
    const first = await startOrder('req-00000001');
    const second = await startOrder('req-00000002');
    expect(second.status).toBe(409);
    expect(second.body.pendingOrder).toBeTruthy();
    const replay = await startOrder('req-00000001');
    expect([200, 201]).toContain(replay.status);
    expect(replay.body.order._id).toBe(first.body.order._id);
    expect(await Order.countDocuments()).toBe(1);
    expect(await stock()).toBe(3);
  });

  test('parallel starts with the same request id make ONE order and reserve stock ONCE', async () => {
    const results = await Promise.all([1, 2, 3, 4, 5].map(() => startOrder('req-parallel1')));
    expect(await Order.countDocuments()).toBe(1);
    expect(await stock()).toBe(3);
    // Duplicates may be answered with the original order (200/201), "already awaiting" (409), or - because
    // the parallel attempts briefly hold stock at the same time - "Only N left in stock" (400). All are
    // harmless; what matters (checked above) is one order and one reservation, and no stock left stuck.
    for (const r of results) {
      expect([200, 201, 400, 409]).toContain(r.status);
      if (r.status === 400) expect(r.body.message).toMatch(/in stock/);
    }
    expect(results.some(r => r.status === 201)).toBe(true);
  });

  test('gateway order: parallel calls give ONE open payment and the same Razorpay order', async () => {
    const orderId = (await startOrder()).body.order._id;
    const results = await Promise.all([1, 2, 3, 4].map(() => createGatewayOrder(orderId)));
    expect(results.every(r => r.status < 300)).toBe(true);
    expect(new Set(results.map(r => r.body.razorpayOrderId)).size).toBe(1);
    expect(await Payment.countDocuments({ order: orderId, status: 'Created' })).toBe(1);
    expect(results[0].body.amount).toBe(100000);
  });

  test('verify marks the order paid, keeps the stock, empties the cart, and is repeatable', async () => {
    const r = await reserved();
    const res = await verify(r);
    expect(res.status).toBe(200);
    const order = await Order.findById(r.orderId);
    expect(order).toMatchObject({ orderStatus: 'Placed', paymentStatus: 'Paid', paymentSimulated: false, transactionId: r.paymentId });
    expect(await stock()).toBe(3);
    expect((await Cart.findOne()).items).toHaveLength(0);
    expect((await verify(r)).status).toBe(200);
    expect(await Payment.countDocuments({ status: 'Captured' })).toBe(1);
  });

  test('verify with a wrong signature changes nothing', async () => {
    const r = await reserved();
    const res = await api('post', '/api/payment/razorpay/verify', {
      orderId: r.orderId, razorpay_order_id: r.gwOrderId, razorpay_payment_id: r.paymentId, razorpay_signature: 'a'.repeat(64)
    });
    expect(res.status).toBe(400);
    expect((await Order.findById(r.orderId)).paymentStatus).toBe('Pending');
  });

  test('RACE: 5 verifies + 3 webhooks (2 event ids) at once pay the order exactly once', async () => {
    const r = await reserved();
    const ev = capturedEvent(r);
    const results = await Promise.all([
      ...[1, 2, 3, 4, 5].map(() => verify(r)),
      webhook(ev, 'evt_it_1'), webhook(ev, 'evt_it_1'), webhook({ ...ev, event: 'order.paid' }, 'evt_it_2')
    ]);
    expect(results.every(x => x.status === 200)).toBe(true);
    expect(await Payment.countDocuments({ order: r.orderId, status: 'Captured' })).toBe(1);
    const order = await Order.findById(r.orderId);
    expect(order).toMatchObject({ orderStatus: 'Placed', paymentStatus: 'Paid' });
    expect(await WebhookEvent.countDocuments({ eventId: 'evt_it_1' })).toBe(1);
    expect(await stock()).toBe(3);
  });

  test('webhook alone (browser closed) pays the order; an unsigned one does not', async () => {
    const r = await reserved();
    const bad = await request(app).post('/api/payment/razorpay/webhook').set('Content-Type', 'application/json')
      .set('x-razorpay-signature', 'a'.repeat(64)).set('x-razorpay-event-id', 'evt_bad').send(JSON.stringify(capturedEvent(r)));
    expect(bad.status).toBe(400);
    expect((await Order.findById(r.orderId)).paymentStatus).toBe('Pending');
    expect((await webhook(capturedEvent(r), 'evt_good')).status).toBe(200);
    expect((await Order.findById(r.orderId)).paymentStatus).toBe('Paid');
  });

  test('reconciler: an overdue unpaid order is expired and its stock returned once (real queries)', async () => {
    const { reconcilePayments } = require('../../utils/paymentReconciler');
    const r = await reserved();
    gateway.gwPayments.clear(); // nothing was paid at the gateway
    await Order.updateOne({ _id: r.orderId }, { $set: { paymentExpiresAt: new Date(Date.now() - 20 * 60 * 1000) } });
    const report = await reconcilePayments({ client: gateway });
    expect(report.expired).toBe(1);
    expect(await Order.findById(r.orderId)).toMatchObject({ orderStatus: 'Expired', paymentStatus: 'Expired', stockReleased: true });
    expect(await stock()).toBe(5);
    expect((await Payment.findOne({ order: r.orderId })).status).toBe('Expired');
    expect((await reconcilePayments({ client: gateway })).expired).toBe(0);
    expect(await stock()).toBe(5);
  });

  test('reconciler: a payment missed by both browser and webhook is found at the gateway even after the deadline', async () => {
    const { reconcilePayments } = require('../../utils/paymentReconciler');
    const r = await reserved();
    await Order.updateOne({ _id: r.orderId }, { $set: { paymentExpiresAt: new Date(Date.now() - 20 * 60 * 1000) } });
    const report = await reconcilePayments({ client: gateway });
    expect(report.paid).toBe(1);
    expect((await Order.findById(r.orderId)).paymentStatus).toBe('Paid');
    expect(await stock()).toBe(3);
  });

  test('cancel a paid order: ONE refund even with 5 parallel cancels; stock back; records updated', async () => {
    const r = await reserved();
    await verify(r);
    const results = await Promise.all([1, 2, 3, 4, 5].map(() => api('put', `/api/orders/${r.orderId}/cancel`)));
    expect(results.every(x => x.status === 200 || x.status === 409)).toBe(true);
    expect(gateway.createRefund).toHaveBeenCalledTimes(1);
    expect(gateway.createRefund.mock.calls[0][1].amountPaise).toBe(100000);
    expect(await Order.findById(r.orderId)).toMatchObject({ orderStatus: 'Cancelled', paymentStatus: 'Refunded', stockReleased: true });
    expect(await Payment.findOne({ order: r.orderId })).toMatchObject({ status: 'Refunded', refundStatus: 'Accepted' });
    expect(await stock()).toBe(5);
  });

  test('a failed refund keeps the order Paid+Cancelled; the reconciler completes it exactly once', async () => {
    const { reconcilePayments } = require('../../utils/paymentReconciler');
    const r = await reserved();
    await verify(r);
    gateway.createRefund.mockRejectedValueOnce(new Error('gateway down'));
    const res = await api('put', `/api/orders/${r.orderId}/cancel`);
    expect(res.status).toBe(200);
    expect(res.body.refundPending).toBe(true);
    expect(await Order.findById(r.orderId)).toMatchObject({ orderStatus: 'Cancelled', paymentStatus: 'Paid' });
    expect(await Payment.findOne({ order: r.orderId })).toMatchObject({ status: 'Captured', refundStatus: 'Failed' });
    expect((await reconcilePayments({ client: gateway })).refunded).toBe(1);
    expect(await Order.findById(r.orderId)).toMatchObject({ paymentStatus: 'Refunded' });
    expect((await reconcilePayments({ client: gateway })).refunded).toBe(0);
    expect(gateway.gwRefunds.size).toBe(1);
  });

  test('admin review: a payment that arrived after the order expired can be refunded in full', async () => {
    await User.create({ name: 'Admin', email: 'admin@example.com', password: 'password123', role: 'admin' });
    const adminToken = (await request(app).post('/api/auth/login').send({ email: 'admin@example.com', password: 'password123' })).body.token;
    const r = await reserved();
    await Order.updateOne({ _id: r.orderId }, { $set: { paymentExpiresAt: new Date(Date.now() - 1000) } });
    const { expireAwaitingOrder } = require('../../utils/awaitingOrders');
    await expireAwaitingOrder(await Order.findById(r.orderId));
    expect((await verify(r)).status).toBe(409); // money arrived, order is gone -> flagged
    const list = await api('get', '/api/admin/payments/review', undefined, () => adminToken);
    expect(list.status).toBe(200);
    const flagged = list.body.payments.find(p => p.order === r.orderId);
    expect(flagged).toMatchObject({ reviewReason: 'paid_after_order_closed', refundable: true });
    const refund = await api('post', `/api/admin/payments/${flagged._id}/refund`, undefined, () => adminToken);
    expect(refund.status).toBe(200);
    expect(await Payment.findById(flagged._id)).toMatchObject({ status: 'Refunded', needsReview: false });
    expect(gateway.createRefund).toHaveBeenCalledTimes(1);
  });
});
