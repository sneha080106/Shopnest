// Razorpay Phase 5: POST /api/payment/razorpay/verify, the checkout-signature check and the idempotent
// finalizer. Real code against in-memory fakes + an injected fake gateway (NOT MongoDB, NOT Razorpay).

jest.mock('../../models/Cart', () => require('./helpers/fakeModels').Cart);
jest.mock('../../models/Product', () => require('./helpers/fakeModels').Product);
jest.mock('../../models/Order', () => require('./helpers/fakeModels').Order);
jest.mock('../../models/User', () => require('./helpers/fakeModels').User);
jest.mock('../../models/Payment', () => require('./helpers/fakeModels').Payment);
jest.mock('../../controllers/cartController', () => require('./helpers/fakeModels').cartController);
jest.mock('../../utils/sendEmail', () => jest.fn(async () => ({ sent: true })));
jest.mock('../../utils/orderEmailTemplate', () => () => '<p>order</p>');
jest.mock('../../utils/razorpayClient', () => {
  const actual = jest.requireActual('../../utils/razorpayClient');
  return { ...actual, createRazorpayClient: jest.fn() };
});

const crypto = require('crypto');
const fake = require('./helpers/fakeModels');
const sendEmail = require('../../utils/sendEmail');
const razorpayClient = require('../../utils/razorpayClient');
const { startOnlineOrder } = require('../../controllers/orderController');
const { createRazorpayOrder, verifyRazorpayPayment } = require('../../controllers/paymentController');
const { verifyCheckoutSignature } = require('../../utils/razorpaySignature');
const { finalizeCapturedPayment } = require('../../utils/razorpayFinalizer');
const { expireAwaitingOrder } = require('../../utils/awaitingOrders');
const paymentRoutes = require('../../routes/paymentRoutes');

const SECRET = 'secretsecretsecret1';
const RZP_ENV = { RAZORPAY_ENABLED: 'true', RAZORPAY_KEY_ID: 'rzp_test_AbCdEf123456', RAZORPAY_KEY_SECRET: SECRET, RAZORPAY_WEBHOOK_SECRET: 'webhooksecret-abcdef' };
const saved = { ...process.env };
const sign = (o, p, key = SECRET) => crypto.createHmac('sha256', key).update(`${o}|${p}`).digest('hex');
let user; let addressId; let gateway; let orderId; let gwOrderId; let p1; let p2;

const captured = (over = {}) => ({ id: 'pay_ABC123', order_id: gwOrderId, amount: 130000, currency: 'INR', status: 'captured', ...over });

async function call(handler, body, asUser = user) {
  const res = { statusCode: 200, status: jest.fn(c => { res.statusCode = c; return res; }), json: jest.fn(b => { res.body = b; return res; }) };
  const next = jest.fn();
  await handler({ user: asUser, body, params: {}, query: {} }, res, next);
  const error = next.mock.calls[0]?.[0];
  return { status: error ? error.statusCode : res.statusCode, error, body: res.body };
}
const verifyBody = (over = {}) => ({
  orderId, razorpay_order_id: gwOrderId, razorpay_payment_id: 'pay_ABC123',
  razorpay_signature: sign(gwOrderId, 'pay_ABC123'), ...over
});
const verify = (over, u) => call(verifyRazorpayPayment, verifyBody(over), u);
const order = () => fake.store.orders.find(o => o._id === orderId);
const payment = () => fake.store.payments[0];

beforeEach(async () => {
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  process.env = { ...saved, ...RZP_ENV };
  fake.reset();
  sendEmail.mockClear();
  ({ user, addressId } = fake.seedUser());
  p1 = fake.seedProduct({ name: 'Widget', price: 500, mrp: 600, stock: 5 });
  p2 = fake.seedProduct({ name: 'Gadget', price: 300, mrp: 300, stock: 4 });
  fake.setCart(user._id, [{ product: p1, quantity: 2 }, { product: p2, quantity: 1 }]);
  gateway = {
    createOrder: jest.fn(async ({ amountPaise }) => ({ id: 'order_TEST1', amount: amountPaise, currency: 'INR' })),
    fetchPayment: jest.fn(async () => captured())
  };
  razorpayClient.createRazorpayClient.mockReturnValue(gateway);
  const r = await call(startOnlineOrder, { addressId, clientRequestId: 'req-00000001' });
  orderId = r.body.order._id;
  const g = await call(createRazorpayOrder, { orderId });
  gwOrderId = g.body.razorpayOrderId;
});
afterEach(() => { process.env = { ...saved }; jest.restoreAllMocks(); });

describe('checkout signature', () => {
  const ok = { razorpayOrderId: 'order_1', razorpayPaymentId: 'pay_1', keySecret: SECRET };
  test('accepts the genuine HMAC-SHA256 of "order|payment"', () => {
    expect(verifyCheckoutSignature({ ...ok, signature: sign('order_1', 'pay_1') })).toBe(true);
  });
  test('rejects a signature made with another key, for another payment, or for another order', () => {
    expect(verifyCheckoutSignature({ ...ok, signature: sign('order_1', 'pay_1', 'another-secret-key') })).toBe(false);
    expect(verifyCheckoutSignature({ ...ok, signature: sign('order_1', 'pay_2') })).toBe(false);
    expect(verifyCheckoutSignature({ ...ok, signature: sign('order_2', 'pay_1') })).toBe(false);
  });
  test('rejects wrong length, upper-case, empty and non-string input without throwing', () => {
    const good = sign('order_1', 'pay_1');
    expect(verifyCheckoutSignature({ ...ok, signature: good.slice(1) })).toBe(false);
    expect(verifyCheckoutSignature({ ...ok, signature: `${good}00` })).toBe(false);
    expect(verifyCheckoutSignature({ ...ok, signature: good.toUpperCase() })).toBe(false);
    expect(verifyCheckoutSignature({ ...ok, signature: '' })).toBe(false);
    expect(verifyCheckoutSignature({ ...ok, signature: undefined })).toBe(false);
    expect(verifyCheckoutSignature({ ...ok, signature: { $ne: 1 } })).toBe(false);
    expect(verifyCheckoutSignature({ ...ok, keySecret: '', signature: good })).toBe(false);
  });
  test('uses a constant-time comparison', () => {
    const spy = jest.spyOn(crypto, 'timingSafeEqual');
    verifyCheckoutSignature({ ...ok, signature: sign('order_1', 'pay_1') });
    expect(spy).toHaveBeenCalled();
  });
});

describe('a genuine, captured payment', () => {
  test('marks the order Placed/Paid, links the payment and records the capture', async () => {
    const r = await verify();
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ success: true, status: 'paid' });
    expect(order()).toMatchObject({
      orderStatus: 'Placed', paymentStatus: 'Paid', paymentSimulated: false, transactionId: 'pay_ABC123'
    });
    expect(order().paidAt).toBeInstanceOf(Date);
    expect(String(order().payment)).toBe(String(payment()._id));
    expect(payment()).toMatchObject({ status: 'Captured', gatewayPaymentId: 'pay_ABC123' });
    expect(payment().capturedAt).toBeInstanceOf(Date);
    expect(payment().signatureVerifiedAt).toBeInstanceOf(Date);
    expect(payment().needsReview).toBeFalsy();
  });

  test('keeps the stock reserved, empties the cart and sends one confirmation email', async () => {
    await verify();
    expect(fake.store.products.map(p => p.stock)).toEqual([3, 3]);
    expect(order().stockReleased).toBeFalsy();
    expect(fake.store.carts.find(c => c.user === String(user._id)).items).toEqual([]);
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(order().emailSent).toBe(true);
  });

  test('asks Razorpay about the payment id the browser sent', async () => {
    await verify();
    expect(gateway.fetchPayment).toHaveBeenCalledWith('pay_ABC123');
  });

  test('is idempotent: verifying again changes nothing and sends no second email', async () => {
    await verify();
    const snapshot = JSON.stringify([order(), payment()]);
    const again = await verify();
    expect(again.status).toBe(200);
    expect(again.body.status).toBe('paid');
    expect(JSON.stringify([order(), payment()])).toBe(snapshot);
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(fake.store.products.map(p => p.stock)).toEqual([3, 3]);
  });

  test('two simultaneous verifications pay the order once', async () => {
    const [a, b] = await Promise.all([verify(), verify()]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(fake.store.payments.filter(p => p.status === 'Captured')).toHaveLength(1);
  });

  test('a failed email does not fail the request', async () => {
    sendEmail.mockResolvedValueOnce({ sent: false, error: 'smtp down' });
    const r = await verify();
    expect(r.status).toBe(200);
    expect(order().emailSent).toBeFalsy();
  });

  test('a cart that cannot be emptied does not fail the request', async () => {
    const cart = fake.store.carts.find(c => c.user === String(user._id));
    cart.save = async () => { throw new Error('db down'); };
    expect((await verify()).status).toBe(200);
    expect(order().paymentStatus).toBe('Paid');
  });
});

describe('what is refused', () => {
  test('a bad signature -> 400, Razorpay is not even asked, nothing changes', async () => {
    const r = await verify({ razorpay_signature: sign(gwOrderId, 'pay_ABC123', 'wrong-key-wrong-key') });
    expect(r.status).toBe(400);
    expect(gateway.fetchPayment).not.toHaveBeenCalled();
    expect(order()).toMatchObject({ orderStatus: 'Awaiting Payment', paymentStatus: 'Pending' });
    expect(payment().status).toBe('Created');
  });

  test('a signature for a different payment id -> 400', async () => {
    expect((await verify({ razorpay_signature: sign(gwOrderId, 'pay_OTHER9') })).status).toBe(400);
  });

  test.each([['xyz'], ['pay_../x'], ['pay_'], ['order_1']])('payment id %p is refused even with a matching signature -> 400, no gateway call', async id => {
    const r = await verify({ razorpay_payment_id: id, razorpay_signature: sign(gwOrderId, id) });
    expect(r.status).toBe(400);
    expect(gateway.fetchPayment).not.toHaveBeenCalled();
  });

  test("an order id that is not the payment's own order -> 404 even with a genuine signature", async () => {
    const r = await verify({ orderId: 'b'.repeat(24) });
    expect(r.status).toBe(404);
    expect(order().paymentStatus).toBe('Pending');
    expect(gateway.fetchPayment).not.toHaveBeenCalled();
  });

  test.each([
    ['orderId', undefined], ['orderId', 'zzz'], ['orderId', { $ne: null }],
    ['razorpay_order_id', undefined], ['razorpay_order_id', { $ne: null }], ['razorpay_order_id', ''],
    ['razorpay_payment_id', undefined], ['razorpay_payment_id', 'xyz'], ['razorpay_payment_id', 'pay_../x'],
    ['razorpay_signature', undefined], ['razorpay_signature', 5]
  ])('invalid %s=%p -> 400', async (key, value) => {
    const r = await verify({ [key]: value });
    expect(r.status).toBe(400);
    expect(gateway.fetchPayment).not.toHaveBeenCalled();
  });

  test('another customer cannot verify (even with a genuine signature) -> 404', async () => {
    const other = fake.seedUser({ email: 'other@example.com' });
    const r = await verify({}, other.user);
    expect(r.status).toBe(404);
    expect(order().paymentStatus).toBe('Pending');
  });

  test('a gateway order id that belongs to another order -> 404', async () => {
    const r = await verify({ razorpay_order_id: 'order_SOMEONE_ELSE', razorpay_signature: sign('order_SOMEONE_ELSE', 'pay_ABC123') });
    expect(r.status).toBe(404);
  });

  test('Razorpay disabled -> 403', async () => {
    process.env = { ...saved, RAZORPAY_ENABLED: 'false' };
    expect((await verify()).status).toBe(403);
  });

  test('the route needs login and the rate limiter', () => {
    const layer = paymentRoutes.stack.find(l => l.route && l.route.path === '/razorpay/verify');
    expect(layer.route.methods.post).toBe(true);
    expect(layer.route.stack).toHaveLength(3);
  });
});

describe('the gateway says it is not (yet) money', () => {
  test.each(['authorized', 'created'])('status %s -> 202 pending, order untouched', async status => {
    gateway.fetchPayment.mockResolvedValue(captured({ status }));
    const r = await verify();
    expect(r.status).toBe(202);
    expect(r.body.status).toBe('pending');
    expect(order()).toMatchObject({ orderStatus: 'Awaiting Payment', paymentStatus: 'Pending' });
    expect(sendEmail).not.toHaveBeenCalled();
  });

  test('authorized moves the payment record to Authorized (still open)', async () => {
    gateway.fetchPayment.mockResolvedValue(captured({ status: 'authorized' }));
    await verify();
    expect(payment().status).toBe('Authorized');
  });

  test('an authorized reply never downgrades a payment that is already Captured', async () => {
    payment().status = 'Captured';
    gateway.fetchPayment.mockResolvedValue(captured({ status: 'authorized' }));
    await verify();
    expect(payment().status).toBe('Captured');
  });

  test('failed -> 409 and the order stays payable', async () => {
    gateway.fetchPayment.mockResolvedValue(captured({ status: 'failed' }));
    const r = await verify();
    expect(r.status).toBe(409);
    expect(order().orderStatus).toBe('Awaiting Payment');
    expect(payment().status).toBe('Created');
  });

  test('a gateway outage surfaces as 502 and changes nothing', async () => {
    const AppError = require('../../utils/AppError');
    gateway.fetchPayment.mockRejectedValue(new AppError('Payment gateway is unreachable. Please try again.', 502));
    expect((await verify()).status).toBe(502);
    expect(order().paymentStatus).toBe('Pending');
  });
});

describe('payments that cannot be honoured are flagged, never silently accepted', () => {
  test.each([
    ['a different amount', { amount: 100 }],
    ['a different currency', { currency: 'USD' }],
    ['a different gateway order', { order_id: 'order_OTHER' }]
  ])('%s -> 409 review, order NOT paid, payment flagged', async (_, over) => {
    gateway.fetchPayment.mockResolvedValue(captured(over));
    const r = await verify();
    expect(r.status).toBe(409);
    expect(r.body.status).toBe('review');
    expect(order()).toMatchObject({ orderStatus: 'Awaiting Payment', paymentStatus: 'Pending' });
    expect(payment()).toMatchObject({ needsReview: true, reviewReason: 'gateway_mismatch' });
    expect(payment().status).not.toBe('Captured');
    expect(sendEmail).not.toHaveBeenCalled();
  });

  test('paid after the order expired -> 409 review; money recorded, order stays Expired, stock stays released', async () => {
    order().paymentExpiresAt = new Date(Date.now() - 1000);
    await expireAwaitingOrder(order());
    const r = await verify();
    expect(r.status).toBe(409);
    expect(order()).toMatchObject({ orderStatus: 'Expired', paymentStatus: 'Expired' });
    expect(payment()).toMatchObject({ status: 'Captured', needsReview: true, reviewReason: 'paid_after_order_closed' });
    expect(fake.store.products.map(p => p.stock)).toEqual([5, 4]);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  test('paid after the customer cancelled -> review, order stays Cancelled', async () => {
    Object.assign(order(), { orderStatus: 'Cancelled' });
    const r = await verify();
    expect(r.status).toBe(409);
    expect(order().orderStatus).toBe('Cancelled');
    expect(payment()).toMatchObject({ status: 'Captured', needsReview: true, reviewReason: 'paid_after_order_closed' });
  });

  test('a second, different captured payment for an already-paid order is flagged for refund', async () => {
    await verify();
    gateway.fetchPayment.mockResolvedValue(captured({ id: 'pay_SECOND9' }));
    const r = await verify({ razorpay_payment_id: 'pay_SECOND9', razorpay_signature: sign(gwOrderId, 'pay_SECOND9') });
    expect(r.status).toBe(409);
    expect(payment()).toMatchObject({ status: 'Captured', gatewayPaymentId: 'pay_ABC123', needsReview: true, reviewReason: 'second_capture' });
    expect(order()).toMatchObject({ paymentStatus: 'Paid', transactionId: 'pay_ABC123' });
  });
});

describe('late payment on an earlier, abandoned gateway order', () => {
  test('a second capture for an already-paid order is refused by the database rule and flagged', async () => {
    // Payment A (this one) was marked Failed; the customer got a fresh payment B and paid that.
    const A = payment();
    A.status = 'Failed';
    fake.store.payments.push({ ...A, _id: 'bbbbbbbbbbbbbbbbbbbbbbbb', reference: 'RZP-b', gatewayOrderId: 'order_B', status: 'Created' });
    const B = fake.store.payments[1];
    await finalizeCapturedPayment({ payment: B, gatewayPayment: captured({ id: 'pay_BBB', order_id: 'order_B' }) });
    expect(order().paymentStatus).toBe('Paid');
    // ...and now A's gateway order turns out to have been paid too.
    const r = await finalizeCapturedPayment({ payment: A, gatewayPayment: captured({ id: 'pay_AAA' }) });
    expect(r.state).toBe('review');
    expect(fake.store.payments[0]).toMatchObject({ needsReview: true, reviewReason: 'second_capture', status: 'Failed' });
    expect(order()).toMatchObject({ transactionId: 'pay_BBB', paymentStatus: 'Paid' });
  });

  test('an order paid by a DIFFERENT payment is never reported as paid for this one', async () => {
    const A = payment();
    const other = { ...A, _id: 'cccccccccccccccccccccccc', reference: 'RZP-c', gatewayOrderId: 'order_C', status: 'Refunded' };
    fake.store.payments.push(other);
    Object.assign(order(), { orderStatus: 'Placed', paymentStatus: 'Paid', payment: other._id });
    const r = await finalizeCapturedPayment({ payment: A, gatewayPayment: captured() });
    expect(r.state).toBe('review');
    expect(fake.store.payments[0]).toMatchObject({ needsReview: true, reviewReason: 'paid_after_order_closed' });
  });
});

describe('finalizer used directly (webhook path)', () => {
  test('works without a browser signature and does not record signatureVerifiedAt', async () => {
    const r = await finalizeCapturedPayment({ payment: payment(), gatewayPayment: captured() });
    expect(r).toMatchObject({ state: 'paid', newlyPaid: true });
    expect(payment().signatureVerifiedAt).toBeUndefined();
    expect(order().paymentStatus).toBe('Paid');
  });
  test('refuses a payment that is not a Razorpay one', async () => {
    await expect(finalizeCapturedPayment({ payment: { provider: 'demo' }, gatewayPayment: captured() })).rejects.toThrow(/Not a Razorpay/);
  });
  test('a second call reports newlyPaid=false', async () => {
    await finalizeCapturedPayment({ payment: payment(), gatewayPayment: captured() });
    const r = await finalizeCapturedPayment({ payment: payment(), gatewayPayment: captured() });
    expect(r).toMatchObject({ state: 'paid', newlyPaid: false });
  });
});

describe('the client fetchPayment', () => {
  const { createRazorpayClient } = jest.requireActual('../../utils/razorpayClient');
  const mk = fetchImpl => createRazorpayClient({ keyId: 'rzp_test_AbCdEf123456', keySecret: SECRET, fetchImpl });
  test('GETs /payments/<id> with Basic auth', async () => {
    const fetchImpl = jest.fn(async () => ({ ok: true, status: 200, json: async () => ({ id: 'pay_ABC123', status: 'captured' }) }));
    const p = await mk(fetchImpl).fetchPayment('pay_ABC123');
    expect(p.status).toBe('captured');
    expect(fetchImpl.mock.calls[0][0]).toBe('https://api.razorpay.com/v1/payments/pay_ABC123');
    expect(fetchImpl.mock.calls[0][1].method).toBe('GET');
    expect(fetchImpl.mock.calls[0][1].headers.Authorization).toMatch(/^Basic /);
    expect(fetchImpl.mock.calls[0][1].body).toBeUndefined();
  });
  test.each([['../orders'], ['pay_a/b'], [''], [undefined], ['order_1']])('refuses id %p before any request', async id => {
    const fetchImpl = jest.fn();
    const err = await mk(fetchImpl).fetchPayment(id).catch(e => e);
    expect(err.statusCode).toBe(400);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
  test('a reply for a different payment id is rejected', async () => {
    const fetchImpl = jest.fn(async () => ({ ok: true, status: 200, json: async () => ({ id: 'pay_OTHER', status: 'captured' }) }));
    const err = await mk(fetchImpl).fetchPayment('pay_ABC123').catch(e => e);
    expect(err.statusCode).toBe(502);
  });
});
