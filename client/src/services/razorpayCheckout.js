// Thin wrapper around Razorpay's Checkout widget (https://checkout.razorpay.com/v1/checkout.js).
// The browser only ever hands the result back to OUR server (POST /payment/razorpay/verify); a
// "success" here is never treated as proof of payment on its own.

const SCRIPT_URL = 'https://checkout.razorpay.com/v1/checkout.js';
let scriptPromise = null;

export function loadCheckoutScript() {
  if (typeof window !== 'undefined' && window.Razorpay) return Promise.resolve();
  if (!scriptPromise) {
    scriptPromise = new Promise((resolve, reject) => {
      const el = document.createElement('script');
      el.src = SCRIPT_URL;
      el.async = true;
      el.onload = () => resolve();
      el.onerror = () => {
        scriptPromise = null; // allow a later retry
        el.remove();
        reject(new Error('Could not load the payment window. Check your connection and try again.'));
      };
      document.body.appendChild(el);
    });
  }
  return scriptPromise;
}

// Opens Checkout and resolves with exactly one of:
//   { status: 'paid',      response }  - Razorpay's { razorpay_payment_id, razorpay_order_id, razorpay_signature }
//   { status: 'failed',    message }   - the customer closed the window after a failed attempt
//   { status: 'dismissed' }            - the customer closed the window without paying
// `order` is the server's answer from POST /payment/razorpay/order (key id, gateway order id, amount).
export async function payWithRazorpay({ order, prefill }) {
  await loadCheckoutScript();
  return new Promise(resolve => {
    let lastFailure = null;
    const rzp = new window.Razorpay({
      key: order.keyId,
      order_id: order.razorpayOrderId,
      amount: order.amount,
      currency: order.currency,
      name: 'ShopNest',
      description: `Order ${order.orderNumber}`,
      prefill,
      handler: response => resolve({ status: 'paid', response }),
      modal: {
        ondismiss: () => resolve(lastFailure ? { status: 'failed', message: lastFailure } : { status: 'dismissed' })
      }
    });
    // A failed attempt does not close the window - the customer may retry inside it.
    rzp.on('payment.failed', e => {
      lastFailure = e?.error?.description || 'The payment did not go through.';
    });
    rzp.open();
  });
}
