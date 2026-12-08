// CLIENT_URL is the frontend's address. It is used for CORS and for the link in password-reset emails.
// If it is missing in production both silently fall back to http://localhost:5173, so browsers on the
// real site are blocked by CORS and reset emails would link to the sender's own machine.

function clientUrlWarning(env = process.env) {
  if (env.NODE_ENV !== 'production') return null;
  const url = (env.CLIENT_URL || '').trim();
  if (!url) {
    return '[config] CLIENT_URL is not set. Set it to your deployed frontend address (e.g. https://shop.example.com): it controls CORS and the password-reset link.';
  }
  if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(url.replace(/\/+$/, ''))) {
    return `[config] CLIENT_URL points at ${url}, which is a local address. Set it to your deployed frontend address.`;
  }
  return null;
}

module.exports = { clientUrlWarning };
