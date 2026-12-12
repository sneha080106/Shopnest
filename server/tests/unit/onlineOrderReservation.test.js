// Razorpay Phase 3: POST /api/orders/online reserves an 'Awaiting Payment' order (stock held, deadline set)
// WITHOUT any payment, Razorpay call or emptied cart; expired ones give the stock back exactly once.
// Real controller + expiry code against the in-memory fakes (NOT MongoDB).

jest.mock('../../models/Cart', () => require('./helpers/fakeModels').Cart);
jest.mock('../../models/Product', () => require('./helpers/fakeModels').Product);
jest.mock('../../models/Order', () => require('./helpers/fakeModels').Order);
jest.mock('../../models/User', () => require('./helpers/fakeModels').User);
jest.mock('../../models/Payment', () => require('./helpers/fakeModels').Payment);
jest.mock('../../controllers/cartController', () => require('./helpers/fakeModels').cartController);
jest.mock('../../utils/sendEmail', () => jest.fn(async () => ({ sent: true })));
jest.mock('../../utils/orderEmailTemplate', () => () => '<p>order</p>');

const fake = require('./helpers/fakeModels');
const sendEmail = require('../../utils/sendEmail');
const { startOnlineOrder, createOrder, cancelMyOrder } = require('../../controllers/orderController');
const { expireAwaitingOrder } = require('../../utils/awaitingOrders');
const { adminUpdateOrderStatus } = require('../../controllers/adminController');

const RZP_ENV = { RAZORPAY_ENABLED: 'true', RAZORPAY_KEY_ID: 'rzp_test_AbCdEf123456', RAZORPAY_KEY_SECRET: 'secretsecretsecret1', RAZORPAY_WEBHOOK_SECRET: 'webhooksecret-abcdef' };
const saved = { ...process.env };
let user; let addressId; let p1; let p2; let seq;

beforeEach(() => {
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  process.env = { ...saved, ...RZP_ENV };
  fake.reset();
  seq = 0;
  ({ user, addressId } = fake.seedUser());
  p1 = fake.seedProduct({ name: 'Widget', price: 500, mrp: 600, stock: 5 });
  p2 = fake.seedProduct({ name: 'Gadget', price: 300, mrp: 300, stock: 4 });
  fake.setCart(user._id, [{ product: p1, quantity: 2 }, { product: p2, quantity: 1 }]); // 1300 -> free delivery
});
afterEach(() => { process.env = { ...saved }; jest.restoreAllMocks(); });

const stock = p => fake.store.products.find(x => x._id === p._id).stock;
const rid = () => `req-${String(++seq).padStart(6, '0')}`;
async function call(handler, { body = {}, params = {}, asUser = user } = {}) {
  const res = { statusCode: 200, status: jest.fn(c => { res.statusCode = c; return res; }), json: jest.fn(b => { res.body = b; return res; }) };
  const next = jest.fn();
  await handler({ user: asUser, body, params, query: {} }, res, next);
  const error = next.mock.calls[0]?.[0];
  return { status: error ? error.statusCode : res.statusCode, error, body: res.body };
}
const start = (extra = {}, opts) => call(startOnlineOrder, { body: { addressId, clientRequestId: rid(), ...extra }, ...opts });

describe('what a reservation does', () => {
  test('creates an Awaiting Payment Razorpay order for the server-calculated total, with a deadline', async () => {
    const before = Date.now();
    const r = await start();
    expect(r.status).toBe(201);
    const order = fake.store.orders[0];
    expect(order).toMatchObject({ paymentMethod: 'Razorpay', paymentStatus: 'Pending', orderStatus: 'Awaiting Payment', total: 1300 });
    expect(order.paymentExpiresAt.getTime()).toBeGreaterThanOrEqual(before + 15 * 60 * 1000);
    expect(order.paymentExpiresAt.getTime()).toBeLessThanOrEqual(Date.now() + 15 * 60 * 1000);
    expect(r.body.expiresAt).toBe(order.paymentExpiresAt);
    expect(order.items.map(i => [i.name, i.quantity, i.price])).toEqual([['Widget', 2, 500], ['Gadget', 1, 300]]);
    expect(order.shippingAddress).toMatchObject({ city: 'Pune', pincode: '411001' });
  });

  test('stock is reserved (taken off the shelf) straight away', async () => {
    await start();
    expect([stock(p1), stock(p2)]).toEqual([3, 3]);
  });

  test('no payment is recorded, nothing is marked paid, the cart is NOT emptied, no email is sent', async () => {
    await start();
    expect(fake.store.payments).toHaveLength(0);
    const order = fake.store.orders[0];
    expect(order.paidAt).toBeUndefined();
    expect(order.payment).toBeUndefined();
    expect(order.transactionId).toBeUndefined();
    expect(fake.store.carts[0].items).toHaveLength(2);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  test('nothing in the request can change the price, status, payment fields or owner', async () => {
    await start({ total: 1, subtotal: 1, orderStatus: 'Placed', paymentStatus: 'Paid', paymentMethod: 'Cash on Delivery', user: 'someone-else', paymentExpiresAt: '2099-01-01', transactionId: 'x' });
    expect(fake.store.orders[0]).toMatchObject({ total: 1300, orderStatus: 'Awaiting Payment', paymentStatus: 'Pending', paymentMethod: 'Razorpay', user: user._id });
    expect(fake.store.orders[0].paymentExpiresAt.getFullYear()).toBeLessThan(2090);
  });
});

describe('who may use it', () => {
  test('refused with 403 while Razorpay is not enabled; nothing reserved', async () => {
    process.env.RAZORPAY_ENABLED = 'false';
    const r = await start();
    expect(r.error).toMatchObject({ statusCode: 403, message: 'Online payments are not available' });
    expect(fake.store.orders).toHaveLength(0);
    expect(stock(p1)).toBe(5);
  });

  test.each([
    [{ addressId: undefined }, 400], [{ addressId: { $ne: null } }, 400], [{ addressId: 5 }, 400],
    [{ clientRequestId: undefined }, 400], [{ clientRequestId: { $ne: null } }, 400], [{ clientRequestId: 'short' }, 400], [{ clientRequestId: 'x'.repeat(101) }, 400]
  ])('bad input %j -> %i, nothing reserved', async (extra, status) => {
    const r = await call(startOnlineOrder, { body: { addressId, clientRequestId: rid(), ...extra } });
    expect(r.status).toBe(status);
    expect(fake.store.orders).toHaveLength(0);
    expect(stock(p1)).toBe(5);
  });

  test('an address that is not the caller\'s -> 404', async () => {
    const other = fake.seedUser();
    expect((await start({ addressId: other.addressId })).error).toMatchObject({ statusCode: 404 });
    expect(fake.store.orders).toHaveLength(0);
  });

  test('empty cart -> 400', async () => {
    fake.setCart(user._id, []);
    expect((await start()).error).toMatchObject({ statusCode: 400, message: 'Your cart is empty' });
  });

  test('a fractional quantity in the cart -> 400, nothing reserved', async () => {
    fake.setCart(user._id, [{ product: p1, quantity: 1.5 }]);
    expect((await start()).error).toMatchObject({ statusCode: 400 });
    expect(stock(p1)).toBe(5);
  });

  test('the route is behind login and the payment rate limit', () => {
    const router = require('../../routes/orderRoutes');
    expect(router.stack[0].handle.name).toBe('protect');
    const layer = router.stack.find(l => l.route && l.route.path === '/online' && l.route.methods.post);
    expect(layer.route.stack).toHaveLength(2); // the payment rate limiter, then the handler
  });
});

describe('stock safety', () => {
  test('not enough stock for ONE item: refused, and what was already reserved for other items is put back', async () => {
    fake.setCart(user._id, [{ product: p1, quantity: 2 }, { product: p2, quantity: 9 }]);
    const r = await start();
    expect(r.error).toMatchObject({ statusCode: 400 });
    expect([stock(p1), stock(p2)]).toEqual([5, 4]);
    expect(fake.store.orders).toHaveLength(0);
  });

  test('if saving the order fails, the reserved stock is put back', async () => {
    fake.hooks.failOrderCreate = new Error('db down');
    const r = await start();
    expect(r.error).toMatchObject({ message: 'db down' });
    expect([stock(p1), stock(p2)]).toEqual([5, 4]);
    expect(fake.store.orders).toHaveLength(0);
  });

  test('a changed total (price edit) stops it before anything is reserved', async () => {
    const r = await start({ expectedTotal: 999 });
    expect(r.status).toBe(409);
    expect(fake.store.orders).toHaveLength(0);
    expect(stock(p1)).toBe(5);
  });

  test('a matching expectedTotal goes through', async () => {
    expect((await start({ expectedTotal: 1300 })).status).toBe(201);
  });
});

describe('retries and one-at-a-time', () => {
  test('the same clientRequestId returns the SAME order: no second reservation', async () => {
    const id = rid();
    const first = await start({ clientRequestId: id });
    const second = await start({ clientRequestId: id });
    expect(second.status).toBe(200);
    expect(second.body.order._id).toBe(first.body.order._id);
    expect(fake.store.orders).toHaveLength(1);
    expect([stock(p1), stock(p2)]).toEqual([3, 3]);
  });

  test('a second request (new id) while one is still waiting -> 409 naming the pending order, nothing reserved', async () => {
    const first = await start();
    const r = await start();
    expect(r.status).toBe(409);
    expect(r.body.pendingOrder).toMatchObject({ _id: first.body.order._id, orderNumber: first.body.order.orderNumber, total: 1300 });
    expect(fake.store.orders).toHaveLength(1);
    expect([stock(p1), stock(p2)]).toEqual([3, 3]);
  });

  test('another customer is not blocked by it', async () => {
    await start();
    const { user: u2, addressId: a2 } = fake.seedUser();
    fake.setCart(u2._id, [{ product: p1, quantity: 1 }]);
    const r = await call(startOnlineOrder, { body: { addressId: a2, clientRequestId: rid() }, asUser: u2 });
    expect(r.status).toBe(201);
  });

  test('two requests racing past the check: the unique index lets one win, the loser gets 409 and its stock back', async () => {
    const open = jest.spyOn(fake.Order, 'findOne').mockImplementation(async () => null); // both saw "nothing open"
    await start();
    const r = await start();
    open.mockRestore();
    expect(r.error).toMatchObject({ statusCode: 409 });
    expect(fake.store.orders).toHaveLength(1);
    expect([stock(p1), stock(p2)]).toEqual([3, 3]); // only the winner's reservation remains
  });

  test('an order past its deadline is expired (stock back) and a new reservation then succeeds', async () => {
    const first = await start();
    fake.store.orders[0].paymentExpiresAt = new Date(Date.now() - 1000);
    const r = await start();
    expect(r.status).toBe(201);
    expect(fake.store.orders.find(o => o._id === first.body.order._id)).toMatchObject({ orderStatus: 'Expired', paymentStatus: 'Expired', stockReleased: true });
    expect([stock(p1), stock(p2)]).toEqual([3, 3]); // old stock returned, new reserved
  });
});

describe('expireAwaitingOrder', () => {
  async function awaiting(minutesFromNow) {
    await start();
    const order = fake.store.orders[0];
    order.paymentExpiresAt = new Date(Date.now() + minutesFromNow * 60000);
    return order;
  }

  test('expires an overdue order and returns its stock exactly once, however often it runs', async () => {
    const order = await awaiting(-1);
    expect(await expireAwaitingOrder(order)).toBe(true);
    expect(await expireAwaitingOrder(order)).toBe(false);
    expect(await expireAwaitingOrder(order)).toBe(false);
    expect([stock(p1), stock(p2)]).toEqual([5, 4]);
  });

  test('leaves an order alone while its window is still open', async () => {
    const order = await awaiting(10);
    expect(await expireAwaitingOrder(order)).toBe(false);
    expect(order.orderStatus).toBe('Awaiting Payment');
    expect([stock(p1), stock(p2)]).toEqual([3, 3]);
  });

  test('never expires an order that was paid in the meantime', async () => {
    const order = await awaiting(-1);
    order.paymentStatus = 'Paid';
    order.orderStatus = 'Placed';
    expect(await expireAwaitingOrder(order)).toBe(false);
    expect(order.orderStatus).toBe('Placed');
    expect([stock(p1), stock(p2)]).toEqual([3, 3]);
  });

  test('even if only the payment side says Paid (status not yet moved), it is never expired', async () => {
    const order = await awaiting(-1);
    order.paymentStatus = 'Paid';
    expect(await expireAwaitingOrder(order)).toBe(false);
    expect(order).toMatchObject({ orderStatus: 'Awaiting Payment', paymentStatus: 'Paid' });
    expect([stock(p1), stock(p2)]).toEqual([3, 3]);
  });

  test('if returning the stock fails part-way, the next run finishes it without double-restocking', async () => {
    const order = await awaiting(-1);
    const real = fake.Product.updateOne;
    let calls = 0;
    jest.spyOn(fake.Product, 'updateOne').mockImplementation(async (...a) => { if (++calls === 2) throw new Error('db blip'); return real(...a); });
    await expect(expireAwaitingOrder(order)).rejects.toThrow('db blip');
    expect([stock(p1), stock(p2)]).toEqual([3, 3]); // the part that was returned got taken back
    jest.restoreAllMocks();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const { releaseOrderStock } = require('../../utils/orderCancellation');
    expect(await releaseOrderStock(fake.store.orders[0])).toBe(true);
    expect([stock(p1), stock(p2)]).toEqual([5, 4]);
    expect(await releaseOrderStock(fake.store.orders[0])).toBe(false);
  });
});

describe('an Awaiting Payment order cannot be treated like a finished one', () => {
  test('the customer CAN cancel it: stock comes back, no refund is claimed, and a new reservation is then possible', async () => {
    const r = await start();
    const cancelled = await call(cancelMyOrder, { params: { id: r.body.order._id } });
    expect(cancelled.error).toBeUndefined();
    expect(fake.store.orders[0]).toMatchObject({ orderStatus: 'Cancelled', paymentStatus: 'Pending', stockReleased: true });
    expect([stock(p1), stock(p2)]).toEqual([5, 4]);
    expect((await start()).status).toBe(201);
    expect([stock(p1), stock(p2)]).toEqual([3, 3]);
  });

  test('an admin cannot ship / deliver it', async () => {
    const r = await start();
    const admin = fake.seedUser({ role: 'admin' }).user;
    for (const status of ['Confirmed', 'Shipped', 'Delivered']) {
      const res = await call(adminUpdateOrderStatus, { params: { id: r.body.order._id }, body: { orderStatus: status }, asUser: admin });
      expect(res.error).toMatchObject({ statusCode: 400 });
    }
    expect(fake.store.orders[0].orderStatus).toBe('Awaiting Payment');
  });

  test('Cash on Delivery checkout still works exactly as before (and may follow an open online order)', async () => {
    await start();
    const r = await call(createOrder, { body: { addressId, paymentMethod: 'Cash on Delivery', clientRequestId: rid() } });
    expect(r.status).toBe(201);
    expect(r.body.order.orderStatus).toBe('Placed');
  });
});

describe('the database rule', () => {
  test('Order carries a partial unique index: one Awaiting Payment order per customer', () => {
    jest.isolateModules(() => {
      jest.unmock('../../models/Order');
      const RealOrder = require('../../models/Order');
      const idx = RealOrder.schema.indexes().find(([, opts]) => opts.name === 'one_awaiting_order_per_user');
      expect(idx[0]).toEqual({ user: 1 });
      expect(idx[1]).toMatchObject({ unique: true, partialFilterExpression: { orderStatus: 'Awaiting Payment' } });
    });
  });
});
