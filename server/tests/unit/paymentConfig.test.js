// Phase 2: payment settings (demo-payments switch, Razorpay keys) are validated in one place and the
// switch really blocks demo payments. No Razorpay API calls exist yet; this is configuration only.

const { loadPaymentConfig, publicPaymentConfig } = require('../../utils/paymentConfig');

const KEY = 'rzp_test_AbCdEf123456';
const SECRET = 'secretsecretsecret1';
const WEBHOOK = 'webhooksecret-abcdef';
const razorpayEnv = over => ({ RAZORPAY_ENABLED: 'true', RAZORPAY_KEY_ID: KEY, RAZORPAY_KEY_SECRET: SECRET, RAZORPAY_WEBHOOK_SECRET: WEBHOOK, ...over });

describe('demo payments switch', () => {
  test.each([
    [{}, true],
    [{ NODE_ENV: 'development' }, true],
    [{ NODE_ENV: 'test' }, true],
    [{ NODE_ENV: 'production' }, false],
    [{ NODE_ENV: 'production', ENABLE_DEMO_PAYMENTS: '' }, false],
    [{ NODE_ENV: 'production', ENABLE_DEMO_PAYMENTS: 'true' }, true],
    [{ NODE_ENV: 'production', ENABLE_DEMO_PAYMENTS: ' TRUE ' }, true],
    [{ NODE_ENV: 'development', ENABLE_DEMO_PAYMENTS: 'false' }, false]
  ])('%j -> %p', (env, expected) => expect(loadPaymentConfig(env).demoPaymentsEnabled).toBe(expected));

  test.each([['yes'], ['1'], ['on']])('invalid ENABLE_DEMO_PAYMENTS=%p stops startup', value => {
    expect(() => loadPaymentConfig({ ENABLE_DEMO_PAYMENTS: value })).toThrow(/ENABLE_DEMO_PAYMENTS must be "true" or "false"/);
  });

  test('demo ON in production is allowed but warns loudly; off in production is silent', () => {
    expect(loadPaymentConfig({ NODE_ENV: 'production', ENABLE_DEMO_PAYMENTS: 'true' }).warnings.join()).toMatch(/Demo payments are ON in production/);
    expect(loadPaymentConfig({ NODE_ENV: 'production' }).warnings).toEqual([]);
    expect(loadPaymentConfig({ NODE_ENV: 'development' }).warnings).toEqual([]);
  });

  test('demo + Razorpay together in production is refused (it would let anyone get goods for free)', () => {
    expect(() => loadPaymentConfig(razorpayEnv({ NODE_ENV: 'production', ENABLE_DEMO_PAYMENTS: 'true', RAZORPAY_KEY_ID: 'rzp_live_AbCdEf123456' })))
      .toThrow(/cannot be combined/);
  });

  test('demo + Razorpay together in development is fine (test keys, fake money)', () => {
    const c = loadPaymentConfig(razorpayEnv({ NODE_ENV: 'development' }));
    expect(c.demoPaymentsEnabled).toBe(true);
    expect(c.razorpay.enabled).toBe(true);
  });
});

describe('Razorpay settings', () => {
  test('off by default, and its secrets are not required then', () => {
    expect(loadPaymentConfig({}).razorpay).toEqual({ enabled: false });
    expect(loadPaymentConfig({ RAZORPAY_ENABLED: 'false', RAZORPAY_KEY_ID: 'garbage' }).razorpay.enabled).toBe(false);
  });

  test('valid test settings load, with the mode taken from the key', () => {
    expect(loadPaymentConfig(razorpayEnv()).razorpay).toEqual({ enabled: true, mode: 'test', keyId: KEY, keySecret: SECRET, webhookSecret: WEBHOOK });
  });

  test('values are trimmed', () => {
    expect(loadPaymentConfig(razorpayEnv({ RAZORPAY_KEY_ID: `  ${KEY} `, RAZORPAY_KEY_SECRET: ` ${SECRET}\n` })).razorpay).toMatchObject({ keyId: KEY, keySecret: SECRET });
  });

  test.each([['RAZORPAY_KEY_ID'], ['RAZORPAY_KEY_SECRET'], ['RAZORPAY_WEBHOOK_SECRET']])('enabled but %s missing -> names it', name => {
    expect(() => loadPaymentConfig(razorpayEnv({ [name]: '' }))).toThrow(new RegExp(name));
    expect(() => loadPaymentConfig(razorpayEnv({ [name]: undefined }))).toThrow(new RegExp(name));
  });

  test.each([['rzp_prod_abcdef123'], ['rzp_test_'], ['rzp_test_ab'], ['xrzp_test_abcdef123'], ['rzp_test_abc def123'], ['key_abcdef123456']])('malformed key id %p is refused', id => {
    expect(() => loadPaymentConfig(razorpayEnv({ RAZORPAY_KEY_ID: id }))).toThrow(/RAZORPAY_KEY_ID must look like/);
  });

  test('a short key secret or webhook secret is refused', () => {
    expect(() => loadPaymentConfig(razorpayEnv({ RAZORPAY_KEY_SECRET: 'short' }))).toThrow(/KEY_SECRET looks too short/);
    expect(() => loadPaymentConfig(razorpayEnv({ RAZORPAY_WEBHOOK_SECRET: 'short' }))).toThrow(/WEBHOOK_SECRET must be at least/);
  });

  test('the webhook secret must differ from the key secret', () => {
    expect(() => loadPaymentConfig(razorpayEnv({ RAZORPAY_WEBHOOK_SECRET: SECRET }))).toThrow(/must be different/);
  });

  test('a LIVE key is refused outside production, accepted in production', () => {
    const live = { RAZORPAY_KEY_ID: 'rzp_live_AbCdEf123456' };
    expect(() => loadPaymentConfig(razorpayEnv({ ...live, NODE_ENV: 'development' }))).toThrow(/only allowed when NODE_ENV=production/);
    expect(() => loadPaymentConfig(razorpayEnv({ ...live }))).toThrow(/only allowed when NODE_ENV=production/);
    const c = loadPaymentConfig(razorpayEnv({ ...live, NODE_ENV: 'production' }));
    expect(c.razorpay.mode).toBe('live');
    expect(c.demoPaymentsEnabled).toBe(false);
    expect(c.warnings).toEqual([]);
  });

  test('a TEST key in production works but warns', () => {
    expect(loadPaymentConfig(razorpayEnv({ NODE_ENV: 'production' })).warnings.join()).toMatch(/TEST key in production/);
  });

  test('an invalid RAZORPAY_ENABLED value stops startup', () => {
    expect(() => loadPaymentConfig({ RAZORPAY_ENABLED: 'maybe' })).toThrow(/RAZORPAY_ENABLED must be/);
  });

  test('error messages never contain the secrets', () => {
    for (const bad of [{ RAZORPAY_KEY_SECRET: 'short-secret' }, { RAZORPAY_WEBHOOK_SECRET: SECRET }, { RAZORPAY_KEY_ID: 'rzp_live_AbCdEf123456', RAZORPAY_KEY_SECRET: 'topsecretvalue12345' }]) {
      try { loadPaymentConfig(razorpayEnv(bad)); } catch (err) {
        Object.values(bad).concat([SECRET, WEBHOOK]).forEach(v => { if (String(v).length >= 12) expect(err.message).not.toContain(v); });
      }
    }
  });

  test('the config object cannot be modified afterwards', () => {
    const c = loadPaymentConfig(razorpayEnv());
    expect(Object.isFrozen(c) && Object.isFrozen(c.razorpay)).toBe(true);
  });
});

describe('what the browser may see', () => {
  test('only whether demo / Razorpay payments are on: never keys, secrets or warnings', () => {
    const shown = publicPaymentConfig(loadPaymentConfig(razorpayEnv()));
    expect(shown).toEqual({ demoPaymentsEnabled: true, razorpayEnabled: true });
    expect(JSON.stringify(shown)).not.toMatch(/secret|rzp_|webhook/i);
  });
});

describe('the switch really blocks demo payments', () => {
  const saved = { ...process.env };
  afterEach(() => { process.env = { ...saved }; jest.resetModules(); jest.dontMock('../../models/Payment'); });

  function loadControllers() {
    jest.resetModules();
    jest.doMock('../../models/Payment', () => ({}));
    jest.doMock('../../models/Order', () => ({}));
    jest.doMock('../../utils/sendEmail', () => jest.fn());
    jest.doMock('../../models/Cart', () => ({}));
    jest.doMock('../../models/Product', () => ({}));
    jest.doMock('../../utils/cart', () => ({ getOrCreateCart: jest.fn(), populateCart: jest.fn(), hasInvalidQuantity: jest.fn() }), { virtual: true });
    return { payment: require('../../controllers/paymentController'), order: require('../../controllers/orderController') };
  }
  const call = async (handler, body) => {
    const res = { json: jest.fn(), status: jest.fn(() => res) };
    const next = jest.fn();
    await handler({ body, user: { _id: 'u1' } }, res, next);
    return { res, error: next.mock.calls[0]?.[0] };
  };

  test.each([['Demo UPI'], ['Demo Card']])('with demo payments OFF, %s is refused by /payment/demo with 403', async method => {
    process.env.ENABLE_DEMO_PAYMENTS = 'false';
    const { payment } = loadControllers();
    const r = await call(payment.simulatePayment, { method, upiId: 'a@b' });
    expect(r.error).toMatchObject({ statusCode: 403, message: 'Demo payments are not available' });
  });

  test.each([['Demo UPI'], ['Demo Card']])('with demo payments OFF, an order paid with %s is refused with 403', async paymentMethod => {
    process.env.ENABLE_DEMO_PAYMENTS = 'false';
    const { order } = loadControllers();
    const r = await call(order.createOrder, { addressId: 'a'.repeat(24), paymentMethod, transactionId: 'DEMO-x' });
    expect(r.error).toMatchObject({ statusCode: 403, message: 'Demo payments are not available' });
  });

  test('production with nothing set behaves the same: demo refused', async () => {
    process.env.NODE_ENV = 'production';
    delete process.env.ENABLE_DEMO_PAYMENTS;
    const { payment } = loadControllers();
    expect((await call(payment.simulatePayment, { method: 'Demo UPI' })).error.statusCode).toBe(403);
  });

  test('Cash on Delivery still works through /payment/demo when demo payments are off', async () => {
    process.env.ENABLE_DEMO_PAYMENTS = 'false';
    const { payment } = loadControllers();
    const r = await call(payment.simulatePayment, { method: 'Cash on Delivery' });
    expect(r.error).toBeUndefined();
    expect(r.res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true, status: 'Pending' }));
  });

  test('an unknown method is still "Invalid payment method" (400), not a 403', async () => {
    process.env.ENABLE_DEMO_PAYMENTS = 'false';
    const { payment } = loadControllers();
    expect((await call(payment.simulatePayment, { method: 'Bitcoin' })).error).toMatchObject({ statusCode: 400, message: 'Invalid payment method' });
  });

  test('"Razorpay" is still rejected as an invalid method (nothing is built for it yet)', async () => {
    process.env.ENABLE_DEMO_PAYMENTS = 'true';
    const { payment } = loadControllers();
    expect((await call(payment.simulatePayment, { method: 'Razorpay' })).error).toMatchObject({ statusCode: 400 });
  });

  test('GET /payment/config reports the switch, per request, from the environment', () => {
    const { payment } = loadControllers();
    const ask = () => { const res = { json: jest.fn() }; payment.getPaymentConfig({}, res); return res.json.mock.calls[0][0]; };
    process.env.ENABLE_DEMO_PAYMENTS = 'false';
    expect(ask()).toEqual({ success: true, demoPaymentsEnabled: false, razorpayEnabled: false });
    process.env.ENABLE_DEMO_PAYMENTS = 'true';
    expect(ask()).toEqual({ success: true, demoPaymentsEnabled: true, razorpayEnabled: false });
    Object.assign(process.env, { RAZORPAY_ENABLED: 'true', RAZORPAY_KEY_ID: 'rzp_test_AbCdEf123456', RAZORPAY_KEY_SECRET: 'secretsecretsecret1', RAZORPAY_WEBHOOK_SECRET: 'webhooksecret-abcdef' });
    expect(ask()).toEqual({ success: true, demoPaymentsEnabled: true, razorpayEnabled: true });
  });

  test('the config route is public (no login) and GET only', () => {
    loadControllers();
    const router = require('../../routes/paymentRoutes');
    const route = router.stack.find(l => l.route && l.route.path === '/config');
    expect(route.route.methods).toEqual({ get: true });
    expect(route.route.stack.map(l => l.name)).not.toContain('protect');
  });
});

describe('startup', () => {
  const saved = { ...process.env };
  afterEach(() => { process.env = { ...saved }; jest.resetModules(); });

  test('server.js checks the payment settings at load (and throws under test instead of exiting)', () => {
    process.env.NODE_ENV = 'test';
    process.env.RAZORPAY_ENABLED = 'true';
    delete process.env.RAZORPAY_KEY_ID;
    expect(() => { jest.isolateModules(() => require('../../server')); }).toThrow(/RAZORPAY_KEY_ID/);
  });
});
