// Razorpay Phase 4: POST /api/payment/razorpay/order and the Razorpay REST client.
// Real controller + helper code against in-memory fakes and an injected fake gateway (NOT real
// MongoDB, NOT the real Razorpay API - the sandbox cannot reach either).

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

const fake = require('./helpers/fakeModels');
const razorpayClient = require('../../utils/razorpayClient');
const { startOnlineOrder } = require('../../controllers/orderController');
const { createRazorpayOrder } = require('../../controllers/paymentController');
const { toPaise } = require('../../utils/razorpayOrders');
const paymentRoutes = require('../../routes/paymentRoutes');

const RZP_ENV = { RAZORPAY_ENABLED: 'true', RAZORPAY_KEY_ID: 'rzp_test_AbCdEf123456', RAZORPAY_KEY_SECRET: 'secretsecretsecret1', RAZORPAY_WEBHOOK_SECRET: 'webhooksecret-abcdef' };
const saved = { ...process.env };
let user; let addressId; let gateway; let seq; let orderId;

beforeEach(async () => {
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  process.env = { ...saved, ...RZP_ENV };
  fake.reset();
  seq = 0;
  ({ user, addressId } = fake.seedUser());
  const p1 = fake.seedProduct({ name: 'Widget', price: 500, mrp: 600, stock: 5 });
  const p2 = fake.seedProduct({ name: 'Gadget', price: 300, mrp: 300, stock: 4 });
  fake.setCart(user._id, [{ product: p1, quantity: 2 }, { product: p2, quantity: 1 }]); // 1300
  gateway = { createOrder: jest.fn(async ({ amountPaise }) => ({ id: `order_${++seq}`, amount: amountPaise, currency: 'INR' })) };
  razorpayClient.createRazorpayClient.mockReturnValue(gateway);
  const r = await call(startOnlineOrder, { addressId, clientRequestId: 'req-00000001' });
  orderId = r.body.order._id;
});
afterEach(() => { process.env = { ...saved }; jest.restoreAllMocks(); });

async function call(handler, body, asUser = user) {
  const res = { statusCode: 200, status: jest.fn(c => { res.statusCode = c; return res; }), json: jest.fn(b => { res.body = b; return res; }) };
  const next = jest.fn();
  await handler({ user: asUser, body, params: {}, query: {} }, res, next);
  const error = next.mock.calls[0]?.[0];
  return { status: error ? error.statusCode : res.statusCode, error, body: res.body };
}
const pay = (body = { orderId }, u) => call(createRazorpayOrder, body, u);
const order = () => fake.store.orders.find(o => o._id === orderId);

describe('creating the gateway order', () => {
  test('sends the server-calculated amount in paise and records a Created, non-simulated payment', async () => {
    const r = await pay();
    expect(r.status).toBe(201);
    expect(gateway.createOrder).toHaveBeenCalledTimes(1);
    expect(gateway.createOrder.mock.calls[0][0]).toMatchObject({ amountPaise: 130000, notes: { orderId } });
    expect(gateway.createOrder.mock.calls[0][0].receipt).toBe(order().orderNumber);
    expect(fake.store.payments).toHaveLength(1);
    expect(fake.store.payments[0]).toMatchObject({
      provider: 'razorpay', method: 'Razorpay', simulated: false, status: 'Created', amount: 1300,
      gatewayAmountPaise: 130000, gatewayOrderId: 'order_1', currency: 'INR'
    });
    expect(String(fake.store.payments[0].order)).toBe(orderId);
    expect(String(fake.store.payments[0].user)).toBe(String(user._id));
    expect(fake.store.payments[0].expiresAt).toBe(order().paymentExpiresAt);
    expect(fake.store.payments[0].reference).toMatch(/^RZP-[0-9a-f]{24}$/);
  });

  test('returns what Checkout needs and never the secret', async () => {
    const r = await pay();
    expect(r.body).toMatchObject({
      success: true, keyId: 'rzp_test_AbCdEf123456', razorpayOrderId: 'order_1', amount: 130000,
      currency: 'INR', orderId, orderNumber: order().orderNumber
    });
    const text = JSON.stringify(r.body);
    expect(text).not.toContain(RZP_ENV.RAZORPAY_KEY_SECRET);
    expect(text).not.toContain(RZP_ENV.RAZORPAY_WEBHOOK_SECRET);
  });

  test('ignores any amount, status or payment id in the request', async () => {
    await pay({ orderId, amount: 1, amountPaise: 100, total: 1, status: 'Captured', gatewayOrderId: 'order_evil' });
    expect(gateway.createOrder.mock.calls[0][0].amountPaise).toBe(130000);
    expect(fake.store.payments[0]).toMatchObject({ status: 'Created', gatewayOrderId: 'order_1' });
  });

  test('does not touch the order, the stock or mark anything paid', async () => {
    const before = JSON.stringify(order());
    await pay();
    expect(JSON.stringify(order())).toBe(before);
    expect(order()).toMatchObject({ orderStatus: 'Awaiting Payment', paymentStatus: 'Pending' });
  });

  test('a retry returns the same gateway order and calls Razorpay only once', async () => {
    const a = await pay();
    const b = await pay();
    expect(b.status).toBe(200);
    expect(b.body.razorpayOrderId).toBe(a.body.razorpayOrderId);
    expect(gateway.createOrder).toHaveBeenCalledTimes(1);
    expect(fake.store.payments).toHaveLength(1);
  });

  test('after the earlier attempt failed, a new gateway order is made', async () => {
    await pay();
    fake.store.payments[0].status = 'Failed';
    const r = await pay();
    expect(r.status).toBe(201);
    expect(r.body.razorpayOrderId).toBe('order_2');
    expect(fake.store.payments).toHaveLength(2);
  });

  test('two simultaneous requests end with ONE open payment and both get the same gateway order', async () => {
    const [a, b] = await Promise.all([pay(), pay()]);
    expect(fake.store.payments.filter(p => p.status === 'Created')).toHaveLength(1);
    expect(a.status).toBeLessThan(300);
    expect(b.status).toBeLessThan(300);
    expect(a.body.razorpayOrderId).toBe(b.body.razorpayOrderId);
  });
});

describe('who and what may be paid for', () => {
  test('Razorpay disabled -> 403 and no gateway call', async () => {
    process.env = { ...saved, RAZORPAY_ENABLED: 'false' };
    const r = await pay();
    expect(r.status).toBe(403);
    expect(gateway.createOrder).not.toHaveBeenCalled();
  });

  test.each([[undefined], [null], [123], [{ $ne: null }], [['x']], ['abc'], ['']])('invalid orderId %p -> 400', async bad => {
    const r = await pay({ orderId: bad });
    expect(r.status).toBe(400);
    expect(gateway.createOrder).not.toHaveBeenCalled();
  });

  test("someone else's order -> 404, no gateway call", async () => {
    const other = fake.seedUser({ email: 'other@example.com' });
    const r = await pay({ orderId }, other.user);
    expect(r.status).toBe(404);
    expect(gateway.createOrder).not.toHaveBeenCalled();
    expect(fake.store.payments).toHaveLength(0);
  });

  test('unknown order -> 404', async () => {
    expect((await pay({ orderId: 'a'.repeat(24) })).status).toBe(404);
  });

  test.each([['Cancelled', 'Pending'], ['Expired', 'Expired'], ['Placed', 'Paid']])('order %s/%s -> 409', async (orderStatus, paymentStatus) => {
    Object.assign(order(), { orderStatus, paymentStatus });
    const r = await pay();
    expect(r.status).toBe(409);
    expect(gateway.createOrder).not.toHaveBeenCalled();
  });

  test('an Awaiting order whose payment side already says Paid is refused', async () => {
    order().paymentStatus = 'Paid';
    expect((await pay()).status).toBe(409);
    expect(gateway.createOrder).not.toHaveBeenCalled();
  });

  test('a COD order is refused', async () => {
    order().paymentMethod = 'Cash on Delivery';
    expect((await pay()).status).toBe(409);
    expect(gateway.createOrder).not.toHaveBeenCalled();
  });

  test('overdue order -> 410, order expired and stock given back, no gateway call', async () => {
    order().paymentExpiresAt = new Date(Date.now() - 1000);
    const r = await pay();
    expect(r.status).toBe(410);
    expect(order()).toMatchObject({ orderStatus: 'Expired', paymentStatus: 'Expired', stockReleased: true });
    expect(fake.store.products.map(p => p.stock)).toEqual([5, 4]);
    expect(gateway.createOrder).not.toHaveBeenCalled();
  });

  test('"Razorpay" is still not accepted by the demo endpoints', async () => {
    const { ALL_METHODS } = require('../../utils/paymentConstants');
    expect(ALL_METHODS).not.toContain('Razorpay');
  });

  test('the route needs login and the payment rate limiter', () => {
    const layer = paymentRoutes.stack.find(l => l.route && l.route.path === '/razorpay/order');
    expect(layer.route.methods.post).toBe(true);
    expect(layer.route.stack).toHaveLength(3);
  });
});

describe('gateway failures', () => {
  test('a gateway error leaves no payment record and surfaces the error', async () => {
    const AppError = require('../../utils/AppError');
    gateway.createOrder.mockRejectedValueOnce(new AppError('Payment gateway is unreachable. Please try again.', 502));
    const r = await pay();
    expect(r.status).toBe(502);
    expect(fake.store.payments).toHaveLength(0);
    // ...and the customer can simply try again.
    expect((await pay()).status).toBe(201);
  });
});

describe('toPaise', () => {
  test.each([[1300, 130000], [499.99, 49999], [0.29, 29], [19.9, 1990]])('%p rupees -> %p paise', (r, p) => {
    expect(toPaise(r)).toBe(p);
  });
  test.each([[0], [-5], [NaN], [Infinity], [undefined], ['abc']])('%p is rejected', bad => {
    expect(() => toPaise(bad)).toThrow(/not payable/);
  });
});

describe('the Razorpay REST client', () => {
  const { createRazorpayClient } = jest.requireActual('../../utils/razorpayClient');
  const okResponse = body => ({ ok: true, status: 200, json: async () => body });

  test('POSTs to the Orders API with Basic auth, INR and the exact paise amount', async () => {
    const fetchImpl = jest.fn(async () => okResponse({ id: 'order_X', amount: 130000 }));
    const c = createRazorpayClient({ keyId: 'rzp_test_AbCdEf123456', keySecret: 'secretsecretsecret1', fetchImpl });
    const o = await c.createOrder({ amountPaise: 130000, receipt: 'SN-1', notes: { orderId: 'abc' } });
    expect(o.id).toBe('order_X');
    const [url, opts] = fetchImpl.mock.calls[0];
    expect(url).toBe('https://api.razorpay.com/v1/orders');
    expect(opts.method).toBe('POST');
    expect(opts.headers.Authorization).toBe(`Basic ${Buffer.from('rzp_test_AbCdEf123456:secretsecretsecret1').toString('base64')}`);
    expect(JSON.parse(opts.body)).toEqual({ amount: 130000, currency: 'INR', receipt: 'SN-1', notes: { orderId: 'abc' } });
  });

  test('a non-2xx reply becomes a 502 that carries no secret and no gateway text', async () => {
    const fetchImpl = jest.fn(async () => ({ ok: false, status: 401, json: async () => ({ error: { code: 'BAD_REQUEST_ERROR', description: 'Authentication failed secretsecretsecret1' } }) }));
    const c = createRazorpayClient({ keyId: 'rzp_test_AbCdEf123456', keySecret: 'secretsecretsecret1', fetchImpl });
    const err = await c.createOrder({ amountPaise: 100, receipt: 'r' }).catch(e => e);
    expect(err.statusCode).toBe(502);
    expect(err.message).toMatch(/rejected the request/);
    expect(err.message).not.toMatch(/secret|Authentication/);
    expect(console.error).toHaveBeenCalledWith('Razorpay API error', { path: '/orders', status: 401, code: 'BAD_REQUEST_ERROR' });
    expect(JSON.stringify(console.error.mock.calls)).not.toContain('secretsecretsecret1');
  });

  test('a network error becomes a 502 without the original message', async () => {
    const fetchImpl = jest.fn(async () => { throw new Error('connect failed Authorization: Basic xyz'); });
    const c = createRazorpayClient({ keyId: 'k', keySecret: 's', fetchImpl });
    const err = await c.createOrder({ amountPaise: 100, receipt: 'r' }).catch(e => e);
    expect(err.statusCode).toBe(502);
    expect(err.message).not.toMatch(/Basic|connect failed/);
  });

  test('a hung request is aborted after the timeout', async () => {
    const fetchImpl = jest.fn((url, { signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')))));
    const c = createRazorpayClient({ keyId: 'k', keySecret: 's', fetchImpl, timeoutMs: 20 });
    const err = await c.createOrder({ amountPaise: 100, receipt: 'r' }).catch(e => e);
    expect(err.statusCode).toBe(502);
  });

  test.each([[{ id: 'order_X', amount: 999 }], [{ amount: 100 }], [null]])('an unexpected reply %j is rejected', async body => {
    const fetchImpl = jest.fn(async () => okResponse(body));
    const c = createRazorpayClient({ keyId: 'k', keySecret: 's', fetchImpl });
    const err = await c.createOrder({ amountPaise: 100, receipt: 'r' }).catch(e => e);
    expect(err.statusCode).toBe(502);
  });
});
