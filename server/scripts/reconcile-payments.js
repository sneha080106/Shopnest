#!/usr/bin/env node
/* eslint-disable no-console */
// One-off / cron-able run of the payment reconciler (see utils/paymentReconciler.js):
//   npm run reconcile:payments
// Finds paid orders we missed, expires unpaid ones past their window and returns their stock.
// Needs MONGO_URI and the Razorpay settings in the environment. Exit code 0 ok, 1 errors, 2 crashed.

require('dotenv').config();
const mongoose = require('mongoose');
const { loadPaymentConfig } = require('../utils/paymentConfig');
const { createRazorpayClient } = require('../utils/razorpayClient');
const { reconcilePayments } = require('../utils/paymentReconciler');

(async () => {
  try {
    const { razorpay } = loadPaymentConfig(process.env);
    if (!razorpay.enabled) { console.log('RAZORPAY_ENABLED is not true - nothing to reconcile.'); process.exit(0); }
    await mongoose.connect(process.env.MONGO_URI);
    const client = createRazorpayClient({ keyId: razorpay.keyId, keySecret: razorpay.keySecret });
    const report = await reconcilePayments({ client });
    console.log(JSON.stringify(report, null, 2));
    await mongoose.connection.close();
    process.exit(report.errors ? 1 : 0);
  } catch (err) {
    console.error('Reconcile failed:', err.message);
    process.exit(2);
  }
})();
