// Production API address: the client's resolveApiBase (a browser ES module, loaded here by stripping
// its `export` keyword) and the server's CLIENT_URL startup warning.

const fs = require('fs');
const path = require('path');
const { clientUrlWarning } = require('../../utils/clientUrl');

const source = fs.readFileSync(path.join(__dirname, '../../../client/src/services/apiBase.js'), 'utf8');
const resolveApiBase = new Function(`${source.replace(/export function/g, 'function')}\nreturn resolveApiBase;`)();

describe('resolveApiBase', () => {
  test.each([[undefined], [null], [''], ['   ']])('unset (%p) keeps the same-site default', raw => {
    expect(resolveApiBase(raw)).toBe('/api');
  });

  test.each([
    ['https://api.example.com', 'https://api.example.com/api'],
    ['https://api.example.com/', 'https://api.example.com/api'],
    ['  https://api.example.com///  ', 'https://api.example.com/api'],
    ['https://api.example.com/api', 'https://api.example.com/api'],
    ['https://example.com/shop-backend', 'https://example.com/shop-backend/api'],
    ['https://api.example.com:8443', 'https://api.example.com:8443/api'],
    ['http://localhost:5000', 'http://localhost:5000/api'],
    ['http://127.0.0.1:5000/', 'http://127.0.0.1:5000/api']
  ])('%p -> %p', (raw, expected) => expect(resolveApiBase(raw)).toBe(expected));

  test.each([
    ['api.example.com'], ['//api.example.com'], ['/api'], ['ftp://api.example.com'], ['https://'],
    ['https://api.example.com?x=1'], ['https://api.example.com/#frag'], ['https://user:pw@api.example.com'],
    ['https://api example.com'], ['javascript:alert(1)']
  ])('malformed %p stops with a clear message', raw => {
    expect(() => resolveApiBase(raw)).toThrow(/VITE_API_URL must be a full address/);
  });

  test('plain http to a real host is refused (browsers block it from an https site)', () => {
    expect(() => resolveApiBase('http://api.example.com')).toThrow(/must use https/);
    expect(() => resolveApiBase('http://localhost.evil.com')).toThrow(/must use https/);
  });

  test('api.js uses it', () => {
    const apiSource = fs.readFileSync(path.join(__dirname, '../../../client/src/services/api.js'), 'utf8');
    expect(apiSource).toContain('resolveApiBase(import.meta.env.VITE_API_URL)');
    expect(apiSource).not.toMatch(/baseURL:\s*'\/api'/);
  });
});

describe('clientUrlWarning', () => {
  test('production without CLIENT_URL warns', () => {
    expect(clientUrlWarning({ NODE_ENV: 'production' })).toMatch(/CLIENT_URL is not set/);
    expect(clientUrlWarning({ NODE_ENV: 'production', CLIENT_URL: '  ' })).toMatch(/CLIENT_URL is not set/);
  });

  test.each([['http://localhost:5173'], ['http://127.0.0.1:3000/'], ['http://localhost']])('production with local %p warns', url => {
    expect(clientUrlWarning({ NODE_ENV: 'production', CLIENT_URL: url })).toMatch(/local address/);
  });

  test('production with a real address is quiet', () => {
    expect(clientUrlWarning({ NODE_ENV: 'production', CLIENT_URL: 'https://shop.example.com' })).toBeNull();
    expect(clientUrlWarning({ NODE_ENV: 'production', CLIENT_URL: 'https://localhost.example.com' })).toBeNull();
  });

  test('development and test are never nagged', () => {
    expect(clientUrlWarning({ NODE_ENV: 'development' })).toBeNull();
    expect(clientUrlWarning({})).toBeNull();
    expect(clientUrlWarning({ NODE_ENV: 'test' })).toBeNull();
  });
});
