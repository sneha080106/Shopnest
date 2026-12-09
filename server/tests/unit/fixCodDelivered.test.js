// scripts/fix-cod-delivered.js against an in-memory fake of the orders collection. It has NOT been run
// against a real MongoDB: the $updatedAt pipeline update and timestamps:false are real-database behaviour
// that only a real run can prove (the dry run first shows exactly what would change).

const { run, parseArgs, FILTER } = require('../../scripts/fix-cod-delivered');

const T1 = new Date('2026-01-10T10:00:00Z');
const T2 = new Date('2026-02-01T09:00:00Z');

function matches(o, f) { return Object.entries(f).every(([k, v]) => o[k] === v); }

function fakeOrders(rows) {
  const calls = { updateMany: [] };
  const Order = {
    rows,
    calls,
    countDocuments: jest.fn(async f => rows.filter(o => matches(o, f)).length),
    find: jest.fn(f => {
      let list = rows.filter(o => matches(o, f));
      const q = { select: () => q, sort: () => q, limit: n => { list = list.slice(0, n); return q; }, lean: async () => list.map(o => ({ _id: o._id })) };
      return q;
    }),
    // Mimics the pipeline update: paidAt copied from the row's own updatedAt, updatedAt untouched.
    updateMany: jest.fn(async (f, pipeline, options) => {
      calls.updateMany.push({ f, pipeline, options });
      let n = 0;
      rows.filter(o => matches(o, f)).forEach(o => { o.paymentStatus = 'Paid'; o.paidAt = o.updatedAt; n++; });
      return { modifiedCount: n };
    })
  };
  return Order;
}

const row = (id, over = {}) => ({ _id: id, paymentMethod: 'Cash on Delivery', orderStatus: 'Delivered', paymentStatus: 'Pending', updatedAt: T1, ...over });
const logs = () => { const out = []; const log = m => out.push(m); log.out = out; return log; };

describe('which orders are touched', () => {
  test('the filter is exactly: Cash on Delivery + Delivered + payment Pending', () => {
    expect(FILTER).toEqual({ paymentMethod: 'Cash on Delivery', orderStatus: 'Delivered', paymentStatus: 'Pending' });
  });

  test('only matching orders change; everything else is left exactly as it was', async () => {
    const rows = [
      row('a', { updatedAt: T1 }),
      row('b', { updatedAt: T2 }),
      row('cancelled', { orderStatus: 'Cancelled' }),
      row('shipped', { orderStatus: 'Shipped' }),
      row('already-paid', { paymentStatus: 'Paid', paidAt: T2 }),
      row('refunded', { paymentStatus: 'Refunded' }),
      row('demo', { paymentMethod: 'Demo Card' })
    ];
    const before = JSON.parse(JSON.stringify(rows.slice(2)));
    const r = await run({ Order: fakeOrders(rows), apply: true, log: logs() });
    expect(r).toEqual({ exitCode: 0, found: 2, fixed: 2 });
    expect(rows.slice(0, 2).map(o => [o.paymentStatus, o.paidAt])).toEqual([['Paid', T1], ['Paid', T2]]);
    expect(JSON.parse(JSON.stringify(rows.slice(2)))).toEqual(before);
    expect(rows.slice(0, 2).map(o => o.updatedAt)).toEqual([T1, T2]); // updatedAt not bumped
  });
});

describe('dry run (default)', () => {
  test('reports what it found, changes nothing, exits 1 so it is noticeable', async () => {
    const Order = fakeOrders([row('a'), row('b')]);
    const log = logs();
    const r = await run({ Order, log });
    expect(r).toEqual({ exitCode: 1, found: 2, fixed: 0 });
    expect(Order.updateMany).not.toHaveBeenCalled();
    expect(Order.rows.every(o => o.paymentStatus === 'Pending')).toBe(true);
    const text = log.out.join('\n');
    expect(text).toContain('2 delivered Cash on Delivery order(s)');
    expect(text).toContain('a, b');
    expect(text).toContain('DRY RUN');
  });

  test('prints only ids: no other order field can reach the output', async () => {
    const rows = [row('a', { shippingAddress: { phone: '9999999999' }, user: 'someone@example.com' })];
    const log = logs();
    await run({ Order: fakeOrders(rows), log });
    expect(log.out.join('\n')).not.toMatch(/9999999999|someone@example/);
  });

  test('a long list is cut to the first 20 ids but the count is complete', async () => {
    const rows = Array.from({ length: 45 }, (_, i) => row(`o${String(i).padStart(2, '0')}`));
    const log = logs();
    const r = await run({ Order: fakeOrders(rows), log });
    expect(r.found).toBe(45);
    expect(log.out.join('\n')).toContain('(first 20)');
    expect(log.out.join('\n')).not.toContain('o20');
  });
});

describe('apply', () => {
  test('uses one atomic pipeline update with the same filter, copying updatedAt and not bumping it', async () => {
    const Order = fakeOrders([row('a')]);
    await run({ Order, apply: true, log: logs() });
    const call = Order.calls.updateMany[0];
    expect(call.f).toEqual(FILTER);
    expect(call.pipeline).toEqual([{ $set: { paymentStatus: 'Paid', paidAt: '$updatedAt' } }]);
    expect(call.options).toEqual({ timestamps: false });
  });

  test('running it twice is safe: the second run finds nothing and exits 0', async () => {
    const Order = fakeOrders([row('a')]);
    await run({ Order, apply: true, log: logs() });
    const second = await run({ Order, apply: true, log: logs() });
    expect(second).toEqual({ exitCode: 0, found: 0, fixed: 0 });
    expect(Order.updateMany).toHaveBeenCalledTimes(1);
  });

  test('nothing to fix: no update is attempted, even with --apply', async () => {
    const Order = fakeOrders([row('a', { paymentStatus: 'Paid' })]);
    const r = await run({ Order, apply: true, log: logs() });
    expect(r.exitCode).toBe(0);
    expect(Order.updateMany).not.toHaveBeenCalled();
  });
});

describe('arguments', () => {
  test('parses --apply and --confirm-db; unknown flags are reported', () => {
    expect(parseArgs([])).toMatchObject({ apply: false, confirmDb: null, unknown: [] });
    expect(parseArgs(['--apply', '--confirm-db=shopnest'])).toMatchObject({ apply: true, confirmDb: 'shopnest' });
    expect(parseArgs(['--force']).unknown).toEqual(['--force']);
  });

  test('npm script exists', () => {
    expect(require('../../package.json').scripts['fix:cod-delivered']).toBe('node scripts/fix-cod-delivered.js');
  });
});

describe('main(): connection and confirmation guards', () => {
  const saved = { ...process.env };
  afterEach(() => { process.env = { ...saved }; jest.restoreAllMocks(); jest.resetModules(); });

  function setup(rows = [row('a')]) {
    jest.resetModules();
    process.env.MONGO_URI = 'mongodb://user:secretpw@localhost/shopnest';
    const mongoose = require('mongoose');
    jest.spyOn(mongoose, 'connect').mockResolvedValue();
    jest.spyOn(mongoose.connection, 'close').mockResolvedValue();
    Object.defineProperty(mongoose.connection, 'name', { value: 'shopnest', configurable: true });
    Object.defineProperty(mongoose.connection, 'host', { value: 'localhost', configurable: true });
    const Order = fakeOrders(rows);
    jest.doMock('../../models/Order', () => Order);
    const out = [];
    jest.spyOn(console, 'log').mockImplementation(m => out.push(String(m)));
    jest.spyOn(console, 'error').mockImplementation(m => out.push(String(m)));
    return { main: require('../../scripts/fix-cod-delivered').main, Order, out };
  }

  test('--apply without the right --confirm-db is refused and changes nothing', async () => {
    const { main, Order } = setup();
    expect(await main(['--apply'])).toBe(2);
    expect(await main(['--apply', '--confirm-db=other'])).toBe(2);
    expect(Order.updateMany).not.toHaveBeenCalled();
  });

  test('--apply with the matching database name fixes the orders', async () => {
    const { main, Order } = setup();
    expect(await main(['--apply', '--confirm-db=shopnest'])).toBe(0);
    expect(Order.rows[0].paymentStatus).toBe('Paid');
  });

  test('the connection string (with its password) is never printed', async () => {
    const { main, out } = setup();
    await main([]);
    expect(out.join('\n')).not.toContain('secretpw');
  });

  test('missing MONGO_URI and unknown flags are errors', async () => {
    const { main } = setup();
    expect(await main(['--nope'])).toBe(2);
    delete process.env.MONGO_URI;
    jest.mock('dotenv', () => ({ config: () => {} }));
    expect(await main([])).toBe(2);
  });
});
