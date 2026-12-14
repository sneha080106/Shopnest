// Razorpay Phase 8: the reconciler (missed payments, expiry, stock) and its timer.
// Real code against in-memory fakes and a fake gateway client (NOT MongoDB, NOT Razorpay).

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
const sendEmail = require('../../utils/sendEmail');
const razorpayClient = require('../../utils/razorpayClient');
const { startOnlineOrder } = require('../../controllers/orderController');
const { createRazorpayOrder } = require('../../controllers/paymentController');
const { reconcilePayments, EXPIRY_GRACE_MS } = require('../../utils/paymentReconciler');
const { startPaymentJobs } = require('../../utils/paymentJobs');

const RZP_ENV = { RAZORPAY_ENABLED: 'true', RAZORPAY_KEY_ID: 'rzp_test_AbCdEf123456', RAZORPAY_KEY_SECRET: 'secretsecretsecret1', RAZORPAY_WEBHOOK_SECRET: 'webhooksecret-abcdef' };
const saved = { ...process.env };
const MIN = 60 * 1000;
let user; let addressId; let client; let seq;

async function call(handler, body, asUser = user) {
  const res = { status: jest.fn(() => res), json: jest.fn(b => { res.body = b; return res; }) };
  const next = jest.fn();
  await handler({ user: asUser, body, params: {}, query: {} }, res, next);
  return { body: res.body, error: next.mock.calls[0]?.[0] };
}

// A started online order with a gateway order, optionally fully "expired" by moving its deadline.
async function makeOrder({ minutesPastDeadline = null, withGateway = true, asUser = user, addr = addressId, items } = {}) {
  const p = fake.seedProduct({ name: `Thing${++seq}`, price: 500, mrp: 500, stock: 5 });
  fake.setCart(asUser._id, items || [{ product: p, quantity: 2 }]);
  const started = await call(startOnlineOrder, { addressId: addr, clientRequestId: `req-${String(++seq).padStart(8, '0')}` }, asUser);
  const order = fake.store.orders.find(o => o._id === started.body.order._id);
  if (withGateway) await call(createRazorpayOrder, { orderId: order._id }, asUser);
  if (minutesPastDeadline !== null) order.paymentExpiresAt = new Date(Date.now() - minutesPastDeadline * MIN);
  return { order, product: p };
}
const payments = () => fake.store.payments;
const stockOf = p => fake.store.products.find(x => x._id === p._id).stock;
const gwPayment = (over = {}) => ({ id: 'pay_REC1', order_id: payments()[0].gatewayOrderId, amount: 100000, currency: 'INR', status: 'captured', ...over });

beforeEach(() => {
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  process.env = { ...saved, ...RZP_ENV };
  fake.reset(); sendEmail.mockClear(); seq = 0;
  ({ user, addressId } = fake.seedUser());
  let n = 0;
  client = {
    createOrder: jest.fn(async ({ amountPaise }) => ({ id: `order_REC${++n}`, amount: amountPaise })),
    fetchOrderPayments: jest.fn(async () => [])
  };
  razorpayClient.createRazorpayClient.mockReturnValue(client);
});
afterEach(() => { process.env = { ...saved }; jest.restoreAllMocks(); });

describe('expiry', () => {
  test('an unpaid order past deadline + grace is expired, its stock returned once, its payment closed', async () => {
    const { order, product } = await makeOrder({ minutesPastDeadline: 6 });
    expect(stockOf(product)).toBe(3);
    const report = await reconcilePayments({ client });
    expect(report).toMatchObject({ checked: 1, expired: 1, paid: 0, errors: 0 });
    expect(order).toMatchObject({ orderStatus: 'Expired', paymentStatus: 'Expired', stockReleased: true });
    expect(stockOf(product)).toBe(5);
    expect(payments()[0].status).toBe('Expired');
  });

  test('running it again changes nothing (stock is not returned twice)', async () => {
    const { product } = await makeOrder({ minutesPastDeadline: 6 });
    await reconcilePayments({ client });
    const second = await reconcilePayments({ client });
    expect(second).toMatchObject({ checked: 0, expired: 0, stockReleased: 0 });
    expect(stockOf(product)).toBe(5);
  });

  test('inside the grace period nothing is expired', async () => {
    const { order, product } = await makeOrder({ minutesPastDeadline: 4 });
    const report = await reconcilePayments({ client });
    expect(report.expired).toBe(0);
    expect(order.orderStatus).toBe('Awaiting Payment');
    expect(stockOf(product)).toBe(3);
  });

  test('exactly at the end of the grace period it is expired', async () => {
    const { order } = await makeOrder({ minutesPastDeadline: 0 });
    const now = new Date(order.paymentExpiresAt.getTime() + EXPIRY_GRACE_MS);
    expect((await reconcilePayments({ client, now })).expired).toBe(1);
  });

  test('an order still inside its payment window is asked about but left alone', async () => {
    const { order } = await makeOrder();
    order.paymentExpiresAt = new Date(Date.now() + 14 * MIN); // only 1 minute old
    const report = await reconcilePayments({ client });
    expect(report.checked).toBe(0);
    expect(order.orderStatus).toBe('Awaiting Payment');
  });

  test('an order 6 minutes old is asked about at the gateway, but not expired', async () => {
    const { order } = await makeOrder();
    order.paymentExpiresAt = new Date(Date.now() + 9 * MIN);
    const report = await reconcilePayments({ client });
    expect(report.checked).toBe(1);
    expect(client.fetchOrderPayments).toHaveBeenCalledTimes(1);
    expect(report.expired).toBe(0);
    expect(order.orderStatus).toBe('Awaiting Payment');
  });

  test('an expired order without any gateway order (reserved but never paid) is expired without a gateway call', async () => {
    const { order, product } = await makeOrder({ minutesPastDeadline: 6, withGateway: false });
    const report = await reconcilePayments({ client });
    expect(report.expired).toBe(1);
    expect(client.fetchOrderPayments).not.toHaveBeenCalled();
    expect(order.orderStatus).toBe('Expired');
    expect(stockOf(product)).toBe(5);
  });

  test('if the order changed under us (not expirable any more), its payment record is not closed', async () => {
    const { order } = await makeOrder({ minutesPastDeadline: 10 });
    const Order = require('../../models/Order');
    jest.spyOn(Order, 'findOneAndUpdate').mockResolvedValueOnce(null);
    const report = await reconcilePayments({ client });
    expect(report.expired).toBe(0);
    expect(order.orderStatus).toBe('Awaiting Payment');
    expect(payments()[0].status).toBe('Created');
  });

  test('an Awaiting order whose payment side is not Pending is not touched', async () => {
    const { order } = await makeOrder({ minutesPastDeadline: 10 });
    order.paymentStatus = 'Paid';
    expect((await reconcilePayments({ client })).checked).toBe(0);
  });

  test('already paid, cancelled and COD orders are never touched', async () => {
    const a = await makeOrder({ minutesPastDeadline: 6 });
    a.order.orderStatus = 'Cancelled';
    const b = await makeOrder({ minutesPastDeadline: 6 });
    Object.assign(b.order, { orderStatus: 'Placed', paymentStatus: 'Paid' });
    const report = await reconcilePayments({ client });
    expect(report.checked).toBe(0);
    expect(a.order.orderStatus).toBe('Cancelled');
    expect(b.order.paymentStatus).toBe('Paid');
  });

  test('works through a batch, oldest deadline first, up to the limit', async () => {
    const other = fake.seedUser({ email: 'o@example.com' });
    const b = await makeOrder({ minutesPastDeadline: 20, asUser: other.user, addr: other.addressId }); // created first, due later
    const a = await makeOrder({ minutesPastDeadline: 30 });
    const report = await reconcilePayments({ client, limit: 1 });
    expect(report.checked).toBe(1);
    expect(a.order.orderStatus).toBe('Expired');
    expect(b.order.orderStatus).toBe('Awaiting Payment');
  });
});

describe('payments we were never told about', () => {
  test('a captured payment at the gateway pays the order even after its deadline', async () => {
    const { order, product } = await makeOrder({ minutesPastDeadline: 10 });
    client.fetchOrderPayments.mockResolvedValue([{ id: 'pay_FAIL1', status: 'failed' }, gwPayment()]);
    const report = await reconcilePayments({ client });
    expect(report).toMatchObject({ paid: 1, expired: 0 });
    expect(order).toMatchObject({ orderStatus: 'Placed', paymentStatus: 'Paid', transactionId: 'pay_REC1' });
    expect(payments()[0]).toMatchObject({ status: 'Captured', gatewayPaymentId: 'pay_REC1' });
    expect(stockOf(product)).toBe(3);
    expect(sendEmail).toHaveBeenCalledTimes(1);
  });

  test('failed / authorized attempts do not count as paid, and the order is expired as normal', async () => {
    const { order } = await makeOrder({ minutesPastDeadline: 10 });
    client.fetchOrderPayments.mockResolvedValue([{ id: 'pay_A', status: 'authorized' }, { id: 'pay_B', status: 'failed' }]);
    const report = await reconcilePayments({ client });
    expect(report).toMatchObject({ paid: 0, expired: 1 });
    expect(order.orderStatus).toBe('Expired');
  });

  test('a payment with the wrong amount is flagged for review, the order is not paid', async () => {
    const { order } = await makeOrder({ minutesPastDeadline: 10 });
    client.fetchOrderPayments.mockResolvedValue([gwPayment({ amount: 1 })]);
    await reconcilePayments({ client });
    expect(payments()[0]).toMatchObject({ needsReview: true, reviewReason: 'gateway_mismatch' });
    expect(order.paymentStatus).not.toBe('Paid');
  });

  test('if Razorpay cannot be reached the order is NOT expired (it might have been paid)', async () => {
    const { order, product } = await makeOrder({ minutesPastDeadline: 10 });
    client.fetchOrderPayments.mockRejectedValue(new Error('gateway down'));
    const report = await reconcilePayments({ client });
    expect(report).toMatchObject({ skipped: 1, expired: 0 });
    expect(order.orderStatus).toBe('Awaiting Payment');
    expect(stockOf(product)).toBe(3);
    // ...and the next run, with the gateway back, finishes the job.
    client.fetchOrderPayments.mockResolvedValue([]);
    expect((await reconcilePayments({ client })).expired).toBe(1);
  });

  test('with no gateway client at all, orders that have a payment are skipped, never expired', async () => {
    const { order } = await makeOrder({ minutesPastDeadline: 10 });
    const report = await reconcilePayments({ client: null });
    expect(report.skipped).toBe(1);
    expect(order.orderStatus).toBe('Awaiting Payment');
  });

  test('a capture we recorded but never turned into a paid order is finished without asking Razorpay', async () => {
    const { order } = await makeOrder({ minutesPastDeadline: 10 });
    Object.assign(payments()[0], { status: 'Captured', gatewayPaymentId: 'pay_HALF', capturedAt: new Date() });
    const report = await reconcilePayments({ client });
    expect(report).toMatchObject({ recovered: 1, expired: 0 });
    expect(client.fetchOrderPayments).not.toHaveBeenCalled();
    expect(order).toMatchObject({ orderStatus: 'Placed', paymentStatus: 'Paid', transactionId: 'pay_HALF' });
    expect(String(order.payment)).toBe(String(payments()[0]._id));
  });

  test('one failing order does not stop the others', async () => {
    const other = fake.seedUser({ email: 'o2@example.com' });
    const a = await makeOrder({ minutesPastDeadline: 30 });
    const b = await makeOrder({ minutesPastDeadline: 20, asUser: other.user, addr: other.addressId });
    const Payment = require('../../models/Payment');
    jest.spyOn(Payment, 'findOne').mockImplementationOnce(async () => { throw new Error('db blip'); });
    const report = await reconcilePayments({ client });
    expect(report.errors).toBe(1);
    expect(report.expired).toBe(1);
    expect([a.order.orderStatus, b.order.orderStatus].sort()).toEqual(['Awaiting Payment', 'Expired']);
  });
});

describe('stock that never came back', () => {
  test('an Expired order whose stock release failed gets its stock back, once', async () => {
    const { order, product } = await makeOrder();
    Object.assign(order, { orderStatus: 'Expired', paymentStatus: 'Expired', stockReleased: false });
    const report = await reconcilePayments({ client });
    expect(report.stockReleased).toBe(1);
    expect(stockOf(product)).toBe(5);
    expect(order.stockReleased).toBe(true);
    expect((await reconcilePayments({ client })).stockReleased).toBe(0);
    expect(stockOf(product)).toBe(5);
  });

  test('an Expired order whose stock is already back is left alone', async () => {
    const { order, product } = await makeOrder();
    Object.assign(order, { orderStatus: 'Expired', paymentStatus: 'Expired', stockReleased: true });
    await reconcilePayments({ client });
    expect(stockOf(product)).toBe(3);
  });
});

describe('the timer', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  test('does nothing when Razorpay is disabled or jobs are switched off', () => {
    expect(startPaymentJobs({ ...RZP_ENV, RAZORPAY_ENABLED: 'false' })).toBeNull();
    expect(startPaymentJobs({ ...RZP_ENV, PAYMENT_JOBS: 'false' })).toBeNull();
  });

  test('runs on the interval with a real client, and stops', async () => {
    const run = jest.fn(async () => ({ paid: 0, recovered: 0, expired: 0, stockReleased: 0, errors: 0 }));
    const jobs = startPaymentJobs(RZP_ENV, { run, intervalMs: 1000 });
    await jest.advanceTimersByTimeAsync(3100);
    expect(run).toHaveBeenCalledTimes(3);
    expect(run.mock.calls[0][0].client).toBe(client);
    jobs.stop();
    await jest.advanceTimersByTimeAsync(3000);
    expect(run).toHaveBeenCalledTimes(3);
  });

  test('never overlaps with a run that is still going', async () => {
    let release;
    const run = jest.fn(() => new Promise(r => { release = r; }));
    const jobs = startPaymentJobs(RZP_ENV, { run, intervalMs: 1000 });
    await jest.advanceTimersByTimeAsync(3500);
    expect(run).toHaveBeenCalledTimes(1);
    release({ errors: 0 });
    await jest.advanceTimersByTimeAsync(1000);
    expect(run).toHaveBeenCalledTimes(2);
    jobs.stop();
  });

  test('a crashing run is logged and the timer keeps going', async () => {
    const run = jest.fn().mockRejectedValueOnce(new Error('x')).mockResolvedValue({ errors: 0 });
    const jobs = startPaymentJobs(RZP_ENV, { run, intervalMs: 1000 });
    await jest.advanceTimersByTimeAsync(2100);
    expect(run).toHaveBeenCalledTimes(2);
    expect(console.error).toHaveBeenCalledWith('[reconcile] run failed:', 'x');
    jobs.stop();
  });

  test('prints a line only when something happened', async () => {
    const run = jest.fn().mockResolvedValueOnce({ paid: 0, recovered: 0, expired: 0, stockReleased: 0, errors: 0 })
      .mockResolvedValueOnce({ paid: 1, recovered: 0, expired: 0, stockReleased: 0, errors: 0 });
    const jobs = startPaymentJobs(RZP_ENV, { run, intervalMs: 1000 });
    await jest.advanceTimersByTimeAsync(2100);
    expect(console.log.mock.calls.filter(c => c[0] === '[reconcile]')).toHaveLength(1);
    jobs.stop();
  });
});

describe('client.fetchOrderPayments', () => {
  const { createRazorpayClient } = jest.requireActual('../../utils/razorpayClient');
  const mk = fetchImpl => createRazorpayClient({ keyId: 'rzp_test_AbCdEf123456', keySecret: 'secretsecretsecret1', fetchImpl });
  test('GETs /orders/<id>/payments and returns the items', async () => {
    const fetchImpl = jest.fn(async () => ({ ok: true, status: 200, json: async () => ({ items: [{ id: 'pay_1' }] }) }));
    expect(await mk(fetchImpl).fetchOrderPayments('order_ABC')).toEqual([{ id: 'pay_1' }]);
    expect(fetchImpl.mock.calls[0][0]).toBe('https://api.razorpay.com/v1/orders/order_ABC/payments');
    expect(fetchImpl.mock.calls[0][1].method).toBe('GET');
  });
  test.each([['../x'], ['order_a/b'], [''], [undefined], ['pay_1']])('refuses id %p before any request', async id => {
    const fetchImpl = jest.fn();
    expect((await mk(fetchImpl).fetchOrderPayments(id).catch(e => e)).statusCode).toBe(400);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
  test('a reply without an items list is rejected', async () => {
    const fetchImpl = jest.fn(async () => ({ ok: true, status: 200, json: async () => ({ nope: 1 }) }));
    expect((await mk(fetchImpl).fetchOrderPayments('order_ABC').catch(e => e)).statusCode).toBe(502);
  });
});
