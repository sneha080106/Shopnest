// Razorpay Phase 7: POST /api/payment/razorpay/webhook. A real Express app + real raw-body parser +
// real HTTP requests (supertest) against the real controller, with in-memory fakes for the database
// (NOT MongoDB) and no real Razorpay.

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

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const request = require('supertest');
const fake = require('./helpers/fakeModels');
const sendEmail = require('../../utils/sendEmail');
const razorpayClient = require('../../utils/razorpayClient');
const { startOnlineOrder } = require('../../controllers/orderController');
const { createRazorpayOrder } = require('../../controllers/paymentController');
const webhookRoutes = require('../../routes/webhookRoutes');
const { signatureMatches, paymentEntity } = require('../../controllers/webhookController');

const WH_SECRET = 'webhooksecret-abcdef';
const RZP_ENV = { RAZORPAY_ENABLED: 'true', RAZORPAY_KEY_ID: 'rzp_test_AbCdEf123456', RAZORPAY_KEY_SECRET: 'secretsecretsecret1', RAZORPAY_WEBHOOK_SECRET: WH_SECRET };
const saved = { ...process.env };
let app; let user; let orderId; let gwOrderId; let seq;

const sig = (body, key = WH_SECRET) => crypto.createHmac('sha256', key).update(body).digest('hex');
const entity = (over = {}) => ({ id: 'pay_WH1', order_id: gwOrderId, amount: 130000, currency: 'INR', status: 'captured', email: 'x@y.z', contact: '+910000000000', ...over });
const eventBody = (type = 'payment.captured', ent = entity()) => JSON.stringify({ entity: 'event', event: type, created_at: 1790000000, payload: { payment: { entity: ent } } });
function post(body, { eventId = `evt_${++seq}`, signature, headers = {} } = {}) {
  const raw = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
  let r = request(app).post('/api/payment/razorpay/webhook').set('Content-Type', 'application/json');
  r = r.set('x-razorpay-signature', signature === undefined ? sig(raw) : signature);
  if (eventId !== null) r = r.set('x-razorpay-event-id', eventId);
  Object.entries(headers).forEach(([k, v]) => { r = r.set(k, v); });
  // A string (not a Buffer): superagent would JSON-encode a Buffer. Razorpay sends the JSON text as-is.
  return r.send(raw.toString('utf8'));
}
const order = () => fake.store.orders.find(o => o._id === orderId);
const payment = () => fake.store.payments[0];
const events = () => fake.store.webhookEvents;

async function call(handler, body) {
  const res = { status: jest.fn(() => res), json: jest.fn(b => { res.body = b; return res; }) };
  const next = jest.fn();
  await handler({ user, body, params: {}, query: {} }, res, next);
  return res.body;
}

beforeEach(async () => {
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  process.env = { ...saved, ...RZP_ENV };
  fake.reset(); sendEmail.mockClear(); seq = 0;
  app = express();
  app.use('/api/payment/razorpay/webhook', webhookRoutes);
  app.use(express.json());
  ({ user } = fake.seedUser());
  const addressId = user.addresses[0]._id;
  const p1 = fake.seedProduct({ name: 'Widget', price: 500, mrp: 600, stock: 5 });
  const p2 = fake.seedProduct({ name: 'Gadget', price: 300, mrp: 300, stock: 4 });
  fake.setCart(user._id, [{ product: p1, quantity: 2 }, { product: p2, quantity: 1 }]);
  razorpayClient.createRazorpayClient.mockReturnValue({ createOrder: jest.fn(async ({ amountPaise }) => ({ id: 'order_WH', amount: amountPaise })) });
  const r = await call(startOnlineOrder, { addressId, clientRequestId: 'req-00000001' });
  orderId = r.order._id;
  gwOrderId = (await call(createRazorpayOrder, { orderId })).razorpayOrderId;
});
afterEach(() => { process.env = { ...saved }; jest.restoreAllMocks(); });

describe('signature', () => {
  test('a genuine payment.captured pays the order, once, with no browser involved', async () => {
    const res = await post(eventBody());
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, status: 'processed' });
    expect(order()).toMatchObject({ orderStatus: 'Placed', paymentStatus: 'Paid', transactionId: 'pay_WH1', paymentSimulated: false });
    expect(payment()).toMatchObject({ status: 'Captured', gatewayPaymentId: 'pay_WH1' });
    expect(payment().signatureVerifiedAt).toBeUndefined();
    expect(sendEmail).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['a missing signature', ''],
    ['a wrong signature', 'a'.repeat(64)],
    ['a signature made with the key SECRET instead of the webhook secret', undefined]
  ])('%s -> 400, nothing recorded, nothing paid', async (_, signature) => {
    const body = eventBody();
    const s = signature === undefined ? sig(body, RZP_ENV.RAZORPAY_KEY_SECRET) : signature;
    const res = await post(body, { signature: s });
    expect(res.status).toBe(400);
    expect(events()).toHaveLength(0);
    expect(order().paymentStatus).toBe('Pending');
  });

  test('no signature header at all -> 400', async () => {
    const res = await request(app).post('/api/payment/razorpay/webhook').set('Content-Type', 'application/json').set('x-razorpay-event-id', 'e1').send(eventBody());
    expect(res.status).toBe(400);
    expect(events()).toHaveLength(0);
  });

  test('the signature covers the exact bytes: a re-serialised body does not verify', async () => {
    const body = eventBody();
    const pretty = JSON.stringify(JSON.parse(body), null, 2);
    expect((await post(pretty, { signature: sig(body) })).status).toBe(400);
    expect((await post(pretty)).status).toBe(200); // signed over its own bytes, whitespace and all
  });

  test('a body tampered with after signing -> 400', async () => {
    const body = eventBody();
    const res = await post(body.replace('130000', '100'), { signature: sig(body) });
    expect(res.status).toBe(400);
    expect(order().paymentStatus).toBe('Pending');
  });

  test('non-ASCII bodies verify over their raw bytes', async () => {
    const body = JSON.stringify({ event: 'payment.authorized', payload: { payment: { entity: entity({ description: 'चाय ☕' }) } } });
    expect((await post(body)).status).toBe(200);
  });

  test('signatureMatches rejects wrong length, empty and non-string input without throwing', () => {
    const raw = Buffer.from('x');
    const good = sig(raw);
    expect(signatureMatches(raw, good, WH_SECRET)).toBe(true);
    expect(signatureMatches(raw, good.slice(1), WH_SECRET)).toBe(false);
    expect(signatureMatches(raw, `${good}0`, WH_SECRET)).toBe(false);
    expect(signatureMatches(raw, '', WH_SECRET)).toBe(false);
    expect(signatureMatches(raw, undefined, WH_SECRET)).toBe(false);
    expect(signatureMatches(raw, ['x'], WH_SECRET)).toBe(false);
    expect(signatureMatches(raw, good, '')).toBe(false);
  });

  test('uses a constant-time comparison', async () => {
    const spy = jest.spyOn(crypto, 'timingSafeEqual');
    await post(eventBody());
    expect(spy).toHaveBeenCalled();
  });
});

describe('request shape', () => {
  test('Razorpay disabled -> 404, nothing processed', async () => {
    process.env = { ...saved, RAZORPAY_ENABLED: 'false' };
    const res = await post(eventBody());
    expect(res.status).toBe(404);
    expect(events()).toHaveLength(0);
  });

  test.each([['missing', null], ['empty', ''], ['too long', 'e'.repeat(101)]])('%s event id -> 400', async (_, eventId) => {
    const res = await post(eventBody(), { eventId });
    expect(res.status).toBe(400);
    expect(events()).toHaveLength(0);
  });

  test.each([['not JSON', 'hello'], ['JSON but not an object', '"x"'], ['no event name', '{"payload":{}}'], ['event name not text', '{"event":5}']])('signed but %s -> 400', async (_, body) => {
    expect((await post(body)).status).toBe(400);
    expect(events()).toHaveLength(0);
  });

  test('an empty body -> 400', async () => {
    const res = await request(app).post('/api/payment/razorpay/webhook').set('x-razorpay-signature', sig('')).set('x-razorpay-event-id', 'e').send();
    expect(res.status).toBe(400);
  });

  test('the raw parser accepts any content type (the signature is the gate)', async () => {
    const text = eventBody();
    const res = await request(app).post('/api/payment/razorpay/webhook').set('Content-Type', 'text/plain')
      .set('x-razorpay-signature', sig(text)).set('x-razorpay-event-id', 'ct1').send(text);
    expect(res.status).toBe(200);
  });

  test('only POST is routed', async () => {
    expect((await request(app).get('/api/payment/razorpay/webhook')).status).toBe(404);
  });

  test('server.js mounts the webhook BEFORE the JSON body parser', () => {
    const src = fs.readFileSync(path.join(__dirname, '../../server.js'), 'utf8');
    const hook = src.indexOf("app.use('/api/payment/razorpay/webhook', webhookRoutes)");
    const json = src.indexOf('app.use(express.json');
    expect(hook).toBeGreaterThan(-1);
    expect(hook).toBeLessThan(json);
  });
});

describe('deduplication', () => {
  test('stores identifiers and a hash only - never the payload, email or phone', async () => {
    await post(eventBody(), { eventId: 'evt_keep' });
    const row = events()[0];
    expect(row).toMatchObject({ provider: 'razorpay', eventId: 'evt_keep', eventType: 'payment.captured', status: 'processed', gatewayOrderId: gwOrderId, gatewayPaymentId: 'pay_WH1', deliveries: 1 });
    expect(row.payloadHash).toMatch(/^[0-9a-f]{64}$/);
    expect(row.processedAt).toBeInstanceOf(Date);
    expect(row.eventCreatedAt).toEqual(new Date(1790000000 * 1000));
    expect(JSON.stringify(row)).not.toMatch(/x@y\.z|\+9100|payload"/);
  });

  test('the same event delivered twice is handled once: second answer is 200 duplicate', async () => {
    const body = eventBody();
    await post(body, { eventId: 'evt_dup' });
    const again = await post(body, { eventId: 'evt_dup' });
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ duplicate: true, status: 'processed' });
    expect(events()).toHaveLength(1);
    expect(events()[0].deliveries).toBe(2);
    expect(sendEmail).toHaveBeenCalledTimes(1);
  });

  test('a DIFFERENT event id for the same payment (payment.captured then order.paid) still pays once', async () => {
    await post(eventBody('payment.captured'));
    const second = await post(eventBody('order.paid'));
    expect(second.status).toBe(200);
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(fake.store.payments.filter(p => p.status === 'Captured')).toHaveLength(1);
    expect(order()).toMatchObject({ paymentStatus: 'Paid', transactionId: 'pay_WH1' });
  });

  test('simultaneous deliveries of one event process it once', async () => {
    const body = eventBody();
    const [a, b] = await Promise.all([post(body, { eventId: 'evt_race' }), post(body, { eventId: 'evt_race' })]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(events()).toHaveLength(1);
  });

  test('a duplicate that arrives while the first is still processing is answered, not re-run', async () => {
    const body = eventBody();
    await post(body, { eventId: 'evt_busy' });
    Object.assign(events()[0], { status: 'processing', claimedAt: new Date() });
    const res = await post(body, { eventId: 'evt_busy' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ duplicate: true, status: 'processing' });
  });

  test('a claim abandoned by a crashed worker is taken over by the redelivery', async () => {
    const body = eventBody();
    await post(body, { eventId: 'evt_crash' });
    Object.assign(events()[0], { status: 'processing', claimedAt: new Date(Date.now() - 5 * 60 * 1000) });
    const res = await post(body, { eventId: 'evt_crash' });
    expect(res.body).toMatchObject({ success: true, status: 'processed' });
    expect(res.body.duplicate).toBeUndefined();
  });

  test('a failed event is retried on redelivery', async () => {
    const body = eventBody();
    await post(body, { eventId: 'evt_retry' });
    Object.assign(events()[0], { status: 'failed' });
    const res = await post(body, { eventId: 'evt_retry' });
    expect(res.body.status).toBe('processed');
  });

  test('a database error while recording the event -> 500 (Razorpay retries)', async () => {
    fake.hooks.failWebhookCreate = new Error('db down');
    expect((await post(eventBody())).status).toBe(500);
    expect(order().paymentStatus).toBe('Pending');
  });

  test('an unexpected failure while acting -> 500, event marked failed, then a retry succeeds', async () => {
    const Order = require('../../models/Order');
    const spy = jest.spyOn(Order, 'findOneAndUpdate').mockRejectedValueOnce(new Error('db hiccup'));
    const body = eventBody();
    const first = await post(body, { eventId: 'evt_flaky' });
    expect(first.status).toBe(500);
    expect(events()[0]).toMatchObject({ status: 'failed', errorCode: 'handler_error' });
    expect(JSON.stringify(events()[0])).not.toContain('db hiccup');
    spy.mockRestore();
    const retry = await post(body, { eventId: 'evt_flaky' });
    expect(retry.status).toBe(200);
    expect(order().paymentStatus).toBe('Paid');
    expect(payment().status).toBe('Captured');
  });
});

describe('what each event type does', () => {
  test.each(['authorized'])('payment.%s only marks the payment Authorized - not paid', async () => {
    const res = await post(eventBody('payment.authorized', entity({ status: 'authorized' })));
    expect(res.body.status).toBe('processed');
    expect(payment().status).toBe('Authorized');
    expect(order().paymentStatus).toBe('Pending');
    expect(sendEmail).not.toHaveBeenCalled();
  });

  test('payment.failed keeps the payment open (Attempted) so the customer can retry', async () => {
    await post(eventBody('payment.failed', entity({ status: 'failed' })));
    expect(payment().status).toBe('Attempted');
    expect(order()).toMatchObject({ orderStatus: 'Awaiting Payment', paymentStatus: 'Pending' });
  });

  test('a late payment.failed never downgrades a Captured payment', async () => {
    await post(eventBody('payment.captured'));
    await post(eventBody('payment.failed', entity({ id: 'pay_OLDTRY', status: 'failed' })));
    expect(payment().status).toBe('Captured');
  });

  test('payment.authorized never downgrades a Captured payment', async () => {
    await post(eventBody('payment.captured'));
    await post(eventBody('payment.authorized', entity({ status: 'authorized' })));
    expect(payment().status).toBe('Captured');
  });

  test('payment.captured whose entity says it is not captured is ignored', async () => {
    const res = await post(eventBody('payment.captured', entity({ status: 'authorized' })));
    expect(res.body.status).toBe('ignored');
    expect(order().paymentStatus).toBe('Pending');
    expect(events()[0].errorCode).toBe('not_captured');
  });

  test('an order we do not know -> 200 ignored (retrying would never help)', async () => {
    const res = await post(eventBody('payment.captured', entity({ order_id: 'order_UNKNOWN' })));
    expect(res.status).toBe(200);
    expect(events()[0]).toMatchObject({ status: 'ignored', errorCode: 'unknown_order' });
  });

  // Bodies are built inside the test (gwOrderId only exists once beforeEach has run).
  test.each([
    ['no payment entity', () => JSON.stringify({ event: 'payment.captured', payload: {} })],
    ['a bad payment id', () => eventBody('payment.captured', entity({ id: 'nope' }))],
    ['a non-string order id', () => eventBody('payment.captured', entity({ order_id: { $ne: null } }))],
    ['a fractional amount', () => eventBody('payment.captured', entity({ amount: 1.5 }))]
  ])('malformed payload (%s) -> 200 ignored, nothing paid', async (_, makeBody) => {
    const res = await post(makeBody());
    expect(res.status).toBe(200);
    expect(events()[0]).toMatchObject({ status: 'ignored', errorCode: 'malformed_payload' });
    expect(order().paymentStatus).toBe('Pending');
    expect(payment().status).toBe('Created');
  });

  test('order.paid on its own also pays the order', async () => {
    const res = await post(eventBody('order.paid'));
    expect(res.body.status).toBe('processed');
    expect(order().paymentStatus).toBe('Paid');
  });

  test.each(['refund.processed', 'payment.dispute.created', 'settlement.processed'])('%s is acknowledged and ignored', async type => {
    const res = await post(JSON.stringify({ event: type, payload: {} }));
    expect(res.status).toBe(200);
    expect(events()[0]).toMatchObject({ status: 'ignored', errorCode: 'unhandled_event' });
  });

  test('a captured amount that differs from what we asked for is flagged, not paid', async () => {
    const res = await post(eventBody('payment.captured', entity({ amount: 100 })));
    expect(res.status).toBe(200);
    expect(order().paymentStatus).toBe('Pending');
    expect(payment()).toMatchObject({ needsReview: true, reviewReason: 'gateway_mismatch' });
    expect(events()[0]).toMatchObject({ status: 'processed', errorCode: 'needs_review' });
  });

  test('captured after the order expired -> money recorded and flagged for refund', async () => {
    const { expireAwaitingOrder } = require('../../utils/awaitingOrders');
    order().paymentExpiresAt = new Date(Date.now() - 1000);
    await expireAwaitingOrder(order());
    const res = await post(eventBody());
    expect(res.status).toBe(200);
    expect(order().orderStatus).toBe('Expired');
    expect(payment()).toMatchObject({ status: 'Captured', needsReview: true, reviewReason: 'paid_after_order_closed' });
  });

  test('browser verify and webhook together pay the order once', async () => {
    const { verifyRazorpayPayment } = require('../../controllers/paymentController');
    razorpayClient.createRazorpayClient.mockReturnValue({ fetchPayment: jest.fn(async () => entity()) });
    const body = { orderId, razorpay_order_id: gwOrderId, razorpay_payment_id: 'pay_WH1', razorpay_signature: crypto.createHmac('sha256', RZP_ENV.RAZORPAY_KEY_SECRET).update(`${gwOrderId}|pay_WH1`).digest('hex') };
    await Promise.all([call(verifyRazorpayPayment, body), post(eventBody())]);
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(order().paymentStatus).toBe('Paid');
    expect(fake.store.payments.filter(p => p.status === 'Captured')).toHaveLength(1);
  });
});

describe('paymentEntity', () => {
  test('returns the entity only when well formed', () => {
    const e = entity();
    expect(paymentEntity({ payload: { payment: { entity: e } } })).toBe(e);
    expect(paymentEntity(null)).toBeNull();
    expect(paymentEntity({ payload: { payment: { entity: 'x' } } })).toBeNull();
    expect(paymentEntity({ payload: { payment: { entity: entity({ currency: 5 }) } } })).toBeNull();
    expect(paymentEntity({ payload: { payment: { entity: entity({ status: undefined }) } } })).toBeNull();
    expect(paymentEntity({ payload: { payment: { entity: entity({ order_id: 'o'.repeat(101) }) } } })).toBeNull();
  });
});
