// Index policy: automatic in development/test, off in production unless explicitly turned on,
// and the index script covers every model so production still gets its indexes.

const fs = require('fs');
const path = require('path');
const { resolveAutoIndex } = require('../../utils/autoIndex');

describe('resolveAutoIndex', () => {
  test.each([
    [{ NODE_ENV: 'development' }, true],
    [{ NODE_ENV: 'test' }, true],
    [{}, true],
    [{ NODE_ENV: 'production' }, false],
    [{ NODE_ENV: 'production', MONGOOSE_AUTO_INDEX: '' }, false],
    [{ NODE_ENV: 'production', MONGOOSE_AUTO_INDEX: 'true' }, true],
    [{ NODE_ENV: 'production', MONGOOSE_AUTO_INDEX: ' TRUE ' }, true],
    [{ NODE_ENV: 'development', MONGOOSE_AUTO_INDEX: 'false' }, false]
  ])('%j -> %p', (env, expected) => expect(resolveAutoIndex(env).autoIndex).toBe(expected));

  test.each([['yes'], ['1'], ['on'], ['production']])('invalid MONGOOSE_AUTO_INDEX=%p stops startup', value => {
    expect(() => resolveAutoIndex({ MONGOOSE_AUTO_INDEX: value })).toThrow(/must be "true" or "false"/);
  });
});

describe('connectDB passes the policy to Mongoose', () => {
  const saved = { ...process.env };
  afterEach(() => { process.env = { ...saved }; jest.restoreAllMocks(); jest.resetModules(); });

  function connectWith(env) {
    process.env = { ...saved, MONGO_URI: 'mongodb://u:pw@localhost/db', ...env };
    delete process.env.MONGOOSE_AUTO_INDEX;
    if (env.MONGOOSE_AUTO_INDEX !== undefined) process.env.MONGOOSE_AUTO_INDEX = env.MONGOOSE_AUTO_INDEX;
    const mongoose = require('mongoose');
    const connect = jest.spyOn(mongoose, 'connect').mockResolvedValue({ connection: { host: 'h', name: 'n' } });
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    return require('../../config/db')().then(() => ({ options: connect.mock.calls[0][1], log }));
  }

  test('production: indexes are not built at startup, and the log says how to create them', async () => {
    const { options, log } = await connectWith({ NODE_ENV: 'production' });
    expect(options).toEqual({ autoIndex: false });
    expect(log.mock.calls.map(c => c[0]).join('\n')).toContain('npm run indexes:check');
  });

  test('development: indexes are built as before', async () => {
    const { options, log } = await connectWith({ NODE_ENV: 'development' });
    expect(options).toEqual({ autoIndex: true });
    expect(log.mock.calls.map(c => c[0]).join('\n')).not.toContain('indexes:check');
  });

  test('production with MONGOOSE_AUTO_INDEX=true switches it back on', async () => {
    expect((await connectWith({ NODE_ENV: 'production', MONGOOSE_AUTO_INDEX: 'true' })).options).toEqual({ autoIndex: true });
  });
});

describe('the index script covers everything production needs', () => {
  const { loadModels, desiredIndexes, sameDefinition } = require('../../scripts/phase1-indexes');

  test('every model file in models/ is checked (so a new model cannot be forgotten)', () => {
    const files = fs.readdirSync(path.join(__dirname, '../../models')).filter(f => f.endsWith('.js')).map(f => f.replace('.js', '')).sort();
    expect(loadModels().map(m => m.name)).toEqual(files);
  });

  test('the indexes that protect data integrity are among them: unique email, product slug, category key, one cart per user, one review per user per product', () => {
    const unique = {};
    loadModels().forEach(({ name, model }) => { unique[name] = desiredIndexes(model).filter(i => i.options.unique).map(i => i.name); });
    expect(unique.User).toContain('email_1');
    expect(unique.Product).toContain('slug_1');
    expect(unique.Category).toContain('key_1');
    expect(unique.Cart).toContain('user_1');
    expect(unique.Review).toContain('product_1_user_1');
  });

  test('a text index is recognised as matching (MongoDB stores it as _fts/_ftsx), and a different field set is a conflict', () => {
    const Product = require('../../models/Product');
    const wanted = desiredIndexes(Product).find(i => Object.values(i.keys).includes('text'));
    const real = weights => ({ name: wanted.name, key: { _fts: 'text', _ftsx: 1 }, weights });
    expect(sameDefinition(real({ name: 1, brand: 1, category: 1 }), wanted)).toBe(true);
    expect(sameDefinition(real({ name: 1 }), wanted)).toBe(false);
    expect(sameDefinition({ name: wanted.name, key: { name: 1 } }, wanted)).toBe(false);
  });
});
