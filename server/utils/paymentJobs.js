// Runs the payment reconciler on a timer inside the server process (only when Razorpay is enabled).
// The reconciler is idempotent, so running it in several instances at once is harmless.

const { loadPaymentConfig } = require('./paymentConfig');
const { createRazorpayClient } = require('./razorpayClient');
const { reconcilePayments } = require('./paymentReconciler');

const INTERVAL_MS = 60 * 1000;

function startPaymentJobs(env = process.env, { run = reconcilePayments, intervalMs = INTERVAL_MS } = {}) {
  const { razorpay } = loadPaymentConfig(env);
  if (!razorpay.enabled || env.PAYMENT_JOBS === 'false') return null;
  const client = createRazorpayClient({ keyId: razorpay.keyId, keySecret: razorpay.keySecret });
  let running = false;
  const tick = async () => {
    if (running) return; // never overlap with a run that is still going
    running = true;
    try {
      const report = await run({ client });
      if (report.paid || report.recovered || report.expired || report.stockReleased || report.refunded || report.errors) {
        console.log('[reconcile]', JSON.stringify(report));
      }
    } catch (err) {
      console.error('[reconcile] run failed:', err.message);
    } finally {
      running = false;
    }
  };
  const timer = setInterval(tick, intervalMs);
  timer.unref(); // never keeps the process alive on its own
  return { stop: () => clearInterval(timer), tick };
}

module.exports = { startPaymentJobs, INTERVAL_MS };
