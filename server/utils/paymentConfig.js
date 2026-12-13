// Payment configuration, read from environment variables and validated in ONE place.
//
//   ENABLE_DEMO_PAYMENTS  true | false   The simulated "Demo UPI / Demo Card" payments (no real money).
//                         default: ON in development/test, OFF in production.
//   RAZORPAY_ENABLED      true | false   Real payments through Razorpay (default off). When on, these
//                         must also be set: RAZORPAY_KEY_ID (rzp_test_... or rzp_live_...),
//                         RAZORPAY_KEY_SECRET, RAZORPAY_WEBHOOK_SECRET.
//
// Rules that stop expensive mistakes:
//   * Demo payments cannot be ON in production by accident. They are off by default there; turning
//     them on is allowed (a public portfolio demo may want it) but the server logs a loud warning.
//   * Demo payments and Razorpay can NEVER both be on in production: a fake "payment" next to real
//     ones would let anyone get goods for free.
//   * A LIVE Razorpay key is refused outside production, so a laptop can never charge real cards.
//   * Anything malformed stops the server at startup instead of failing at the first checkout.
//
// This file only reads and checks settings. It does not call Razorpay.

const KEY_ID_PATTERN = /^rzp_(test|live)_[A-Za-z0-9]{6,}$/;
const MIN_SECRET_LENGTH = 12;

function readBoolean(env, name, defaultValue) {
  const raw = env[name];
  if (raw === undefined || String(raw).trim() === '') return defaultValue;
  const value = String(raw).trim().toLowerCase();
  if (value === 'true') return true;
  if (value === 'false') return false;
  throw new Error(`${name} must be "true" or "false"`);
}

// Returns a frozen config object, or throws an Error whose message says exactly what to fix.
// Warnings (not errors) are returned in `warnings` for the server to print once at startup.
function loadPaymentConfig(env = process.env) {
  const isProduction = env.NODE_ENV === 'production';
  const warnings = [];

  const demoPaymentsEnabled = readBoolean(env, 'ENABLE_DEMO_PAYMENTS', !isProduction);
  const razorpayEnabled = readBoolean(env, 'RAZORPAY_ENABLED', false);

  if (isProduction && demoPaymentsEnabled && razorpayEnabled) {
    throw new Error('ENABLE_DEMO_PAYMENTS=true cannot be combined with RAZORPAY_ENABLED=true in production: simulated payments next to real ones would let anyone get goods for free. Set ENABLE_DEMO_PAYMENTS=false.');
  }
  if (isProduction && demoPaymentsEnabled) {
    warnings.push('[payments] Demo payments are ON in production: customers can "pay" without any money being collected. Fine for a public demo; set ENABLE_DEMO_PAYMENTS=false for a real shop.');
  }

  let razorpay = { enabled: false };
  if (razorpayEnabled) {
    const keyId = (env.RAZORPAY_KEY_ID || '').trim();
    const keySecret = (env.RAZORPAY_KEY_SECRET || '').trim();
    const webhookSecret = (env.RAZORPAY_WEBHOOK_SECRET || '').trim();

    const missing = [];
    if (!keyId) missing.push('RAZORPAY_KEY_ID');
    if (!keySecret) missing.push('RAZORPAY_KEY_SECRET');
    if (!webhookSecret) missing.push('RAZORPAY_WEBHOOK_SECRET');
    if (missing.length > 0) {
      throw new Error(`RAZORPAY_ENABLED=true needs these settings too: ${missing.join(', ')}`);
    }

    const match = KEY_ID_PATTERN.exec(keyId);
    if (!match) throw new Error('RAZORPAY_KEY_ID must look like rzp_test_xxxxxxxx or rzp_live_xxxxxxxx');
    const mode = match[1];

    if (keySecret.length < MIN_SECRET_LENGTH) throw new Error(`RAZORPAY_KEY_SECRET looks too short (at least ${MIN_SECRET_LENGTH} characters)`);
    if (webhookSecret.length < MIN_SECRET_LENGTH) throw new Error(`RAZORPAY_WEBHOOK_SECRET must be at least ${MIN_SECRET_LENGTH} characters`);
    if (webhookSecret === keySecret) throw new Error('RAZORPAY_WEBHOOK_SECRET must be different from RAZORPAY_KEY_SECRET');

    if (mode === 'live' && !isProduction) {
      throw new Error('A live Razorpay key (rzp_live_...) is only allowed when NODE_ENV=production. Use a rzp_test_ key for development.');
    }
    if (mode === 'test' && isProduction) {
      warnings.push('[payments] Razorpay is using a TEST key in production: payments will work but no real money moves.');
    }

    razorpay = { enabled: true, mode, keyId, keySecret, webhookSecret };
  }

  return Object.freeze({ demoPaymentsEnabled, razorpay: Object.freeze(razorpay), warnings: Object.freeze(warnings) });
}

// What the browser may know. The key id is public by design; the secrets never leave the server.
function publicPaymentConfig(config) {
  return { demoPaymentsEnabled: config.demoPaymentsEnabled, razorpayEnabled: config.razorpay.enabled };
}

module.exports = { loadPaymentConfig, publicPaymentConfig, KEY_ID_PATTERN, MIN_SECRET_LENGTH };
