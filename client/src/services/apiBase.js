// Where the browser sends API calls.
//
//   VITE_API_URL not set  -> "/api" on the same site. Works with `npm run dev` (Vite proxies it to
//                            the server) and when one host serves both the site and the API.
//   VITE_API_URL=https://api.example.com  -> "https://api.example.com/api", for a frontend and a
//                            backend on different hosts. Set it when BUILDING the client, because Vite
//                            bakes it into the files. (The backend must also set CLIENT_URL to the
//                            frontend's address.)
//
// A wrong value throws immediately, so a bad build fails loudly instead of quietly calling the wrong place.
export function resolveApiBase(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return '/api';

  const value = String(raw).trim().replace(/\/+$/, '');
  const match = /^(https?):\/\/([^\s/?#@]+)(\/[^\s?#]*)?$/i.exec(value);
  if (!match) {
    throw new Error('VITE_API_URL must be a full address such as https://api.example.com (no spaces, query or login details)');
  }
  const [, scheme, host] = match;
  const isLocal = /^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(host);
  if (scheme.toLowerCase() === 'http' && !isLocal) {
    // An https site cannot call an http API: browsers block it ("mixed content").
    throw new Error('VITE_API_URL must use https:// (plain http is only allowed for localhost)');
  }
  return /\/api$/i.test(value) ? value : `${value}/api`;
}
