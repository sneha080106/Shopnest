// Token versioning: "log out of all devices" and password reset must kill every older token.
// Real middleware/controllers/token code, fake User model (no MongoDB).

process.env.JWT_SECRET = 'test-secret-for-unit-tests';

const mockUsers = {};
jest.mock('../../models/User', () => ({
  findById: jest.fn(async id => mockUsers[id] || null),
  findOne: jest.fn(),
  findByIdAndUpdate: jest.fn((id, update) => {
    const u = mockUsers[id];
    if (u && update.$inc) u.tokenVersion = (u.tokenVersion || 0) + update.$inc.tokenVersion;
    const result = { select: async () => (u ? { tokenVersion: u.tokenVersion } : null) };
    return result;
  })
}));
jest.mock('../../utils/sendEmail', () => jest.fn());

const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const User = require('../../models/User');
const generateToken = require('../../utils/generateToken');
const { protect } = require('../../middleware/auth');
const { logoutAll, resetPassword, login } = require('../../controllers/authController');

const bearer = token => ({ headers: { authorization: `Bearer ${token}` } });
async function runProtect(token) {
  const req = bearer(token);
  const next = jest.fn();
  await protect(req, {}, next);
  return { req, error: next.mock.calls[0]?.[0] };
}

beforeEach(() => {
  Object.keys(mockUsers).forEach(k => delete mockUsers[k]);
  mockUsers.u1 = { _id: 'u1', role: 'customer', tokenVersion: 0 };
  jest.clearAllMocks();
});

describe('token contents', () => {
  test('carries the user id, the token version, HS256 and an expiry', () => {
    const decoded = jwt.decode(generateToken('u1', 3), { complete: true });
    expect(decoded.payload).toMatchObject({ id: 'u1', tv: 3 });
    expect(decoded.header.alg).toBe('HS256');
    expect(decoded.payload.exp).toBeGreaterThan(decoded.payload.iat);
  });

  test('a missing or invalid version is recorded as 0', () => {
    expect(jwt.decode(generateToken('u1')).tv).toBe(0);
    expect(jwt.decode(generateToken('u1', undefined)).tv).toBe(0);
    expect(jwt.decode(generateToken('u1', null)).tv).toBe(0);
  });
});

describe('protect with versions', () => {
  test('a token with the current version works', async () => {
    mockUsers.u1.tokenVersion = 2;
    const r = await runProtect(generateToken('u1', 2));
    expect(r.error).toBeUndefined();
    expect(r.req.user).toBe(mockUsers.u1);
  });

  test('a token from before the last bump is rejected with 401', async () => {
    const old = generateToken('u1', 0);
    mockUsers.u1.tokenVersion = 1;
    const r = await runProtect(old);
    expect(r.error).toMatchObject({ statusCode: 401 });
    expect(r.req.user).toBeUndefined();
  });

  test('a token from the FUTURE (higher than the user has) is rejected too', async () => {
    expect((await runProtect(generateToken('u1', 5))).error).toMatchObject({ statusCode: 401 });
  });

  test('tokens issued before this feature (no version) still work until the first bump, then die', async () => {
    const legacy = jwt.sign({ id: 'u1' }, process.env.JWT_SECRET);
    expect((await runProtect(legacy)).error).toBeUndefined();
    delete mockUsers.u1.tokenVersion; // user document that predates the field
    expect((await runProtect(legacy)).error).toBeUndefined();
    mockUsers.u1.tokenVersion = 1;
    expect((await runProtect(legacy)).error).toMatchObject({ statusCode: 401 });
  });

  test('the rejection says the same thing as an expired session (no hint about why)', async () => {
    const wrongVersion = (await runProtect(generateToken('u1', 9))).error;
    const badSig = (await runProtect(jwt.sign({ id: 'u1', tv: 0 }, 'wrong'))).error;
    expect(wrongVersion.message).toBe(badSig.message);
  });
});

describe('algorithm pinning', () => {
  test.each([['HS384'], ['HS512']])('a token signed with %s is refused even with the right secret', async alg => {
    const token = jwt.sign({ id: 'u1', tv: 0 }, process.env.JWT_SECRET, { algorithm: alg });
    expect((await runProtect(token)).error).toMatchObject({ statusCode: 401 });
  });

  test('an unsigned ("alg: none") token is refused', async () => {
    const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');
    const token = `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ id: 'u1', tv: 0 })}.`;
    expect((await runProtect(token)).error).toMatchObject({ statusCode: 401 });
  });
});

describe('database trouble is not reported as an expired session', () => {
  test('a failing user lookup is passed on as the original error (a 500), not a 401', async () => {
    const boom = new Error('connection lost');
    User.findById.mockRejectedValueOnce(boom);
    const r = await runProtect(generateToken('u1', 0));
    expect(r.error).toBe(boom);
  });
});

describe('log out of all devices', () => {
  test('bumps the version atomically with $inc and old tokens stop working', async () => {
    const before = generateToken('u1', 0);
    expect((await runProtect(before)).error).toBeUndefined();

    const res = { json: jest.fn() };
    await logoutAll({ user: mockUsers.u1 }, res, jest.fn());

    expect(User.findByIdAndUpdate).toHaveBeenCalledWith('u1', { $inc: { tokenVersion: 1 } }, { new: true });
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
    expect((await runProtect(before)).error).toMatchObject({ statusCode: 401 });
  });

  test('logging in again afterwards gives a token that works', async () => {
    await logoutAll({ user: mockUsers.u1 }, { json: jest.fn() }, jest.fn());
    mockUsers.u1.email = 'a@b.co';
    mockUsers.u1.comparePassword = async () => true;
    mockUsers.u1.toSafeObject = () => ({ _id: 'u1' });
    User.findOne.mockReturnValue({ select: async () => mockUsers.u1 });
    const res = { json: jest.fn() };
    await login({ body: { email: 'a@b.co', password: 'secret1' } }, res, jest.fn());
    const issued = res.json.mock.calls[0][0].token;
    expect(jwt.decode(issued).tv).toBe(1);
    expect((await runProtect(issued)).error).toBeUndefined();
  });

  test('only the account that asked is affected', async () => {
    mockUsers.u2 = { _id: 'u2', tokenVersion: 0 };
    const other = generateToken('u2', 0);
    await logoutAll({ user: mockUsers.u1 }, { json: jest.fn() }, jest.fn());
    expect((await runProtect(other)).error).toBeUndefined();
  });
});

describe('password reset signs out every other session', () => {
  async function reset() {
    const raw = 'a'.repeat(64);
    const user = Object.assign(mockUsers.u1, { save: jest.fn(async () => {}), toSafeObject: () => ({ _id: 'u1' }) });
    User.findOne.mockReturnValue({ select: async () => user });
    const res = { json: jest.fn() };
    const next = jest.fn();
    await resetPassword({ params: { token: raw }, body: { password: 'newsecret1', confirmPassword: 'newsecret1' } }, res, next);
    return { res, next, user, raw };
  }

  test('a token stolen before the reset stops working; the new token for this browser works', async () => {
    const stolen = generateToken('u1', 0);
    const { res, next } = await reset();
    expect(next).not.toHaveBeenCalled();
    expect((await runProtect(stolen)).error).toMatchObject({ statusCode: 401 });
    const fresh = res.json.mock.calls[0][0].token;
    expect(jwt.decode(fresh).tv).toBe(1);
    expect((await runProtect(fresh)).error).toBeUndefined();
  });

  test('looks the reset token up by its hash (unchanged behaviour)', async () => {
    const { raw } = await reset();
    expect(User.findOne.mock.calls[0][0].passwordResetTokenHash).toBe(crypto.createHash('sha256').update(raw).digest('hex'));
  });
});

describe('model and routes', () => {
  test('tokenVersion defaults to 0 and is never sent to the browser', () => {
    jest.isolateModules(() => {
      jest.unmock('../../models/User');
      const RealUser = require('../../models/User');
      const doc = new RealUser({ name: 'N', email: 'n@x.co', password: 'secret1' });
      expect(doc.tokenVersion).toBe(0);
      expect(doc.toSafeObject()).not.toHaveProperty('tokenVersion');
      expect(doc.toSafeObject()).not.toHaveProperty('password');
    });
  });

  test('POST /logout-all exists and is behind protect', () => {
    const router = require('../../routes/authRoutes');
    const layer = router.stack.find(l => l.route && l.route.path === '/logout-all' && l.route.methods.post);
    expect(layer).toBeDefined();
    expect(layer.route.stack[0].name).toBe('protect');
  });
});
