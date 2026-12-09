#!/usr/bin/env node
/* eslint-disable no-console */
// One-off repair: mark Cash on Delivery orders that were delivered BEFORE "delivering settles the
// payment" existed as Paid.
//
// Before that change an admin could set a COD order to Delivered and leave it "Pending" forever.
// New deliveries now settle automatically; this fixes the old ones.
//
// WHAT IT CHANGES: only orders that are ALL of: Cash on Delivery, Delivered, payment still Pending.
// Those become paymentStatus "Paid", with paidAt set to the order's last-updated time (the closest
// record of when it was delivered, since orders do not store a delivery time). updatedAt itself is
// left untouched. Nothing else is read or changed: not cancelled orders, not paid online orders.
//
// SAFETY: default is a read-only DRY RUN. --apply needs --confirm-db=<database name> matching the
// database it connected to. Safe to run twice (the second run finds nothing). Only order ids are
// printed, never customer details.
//
// USAGE (from server/, MONGO_URI in the environment or .env)
//   node scripts/fix-cod-delivered.js                              # dry run
//   node scripts/fix-cod-delivered.js --apply --confirm-db=shopnest
//
// Exit codes: 0 nothing (left) to fix or fixed, 1 dry run found orders to fix, 2 error.

const { COD_METHOD } = require('../utils/paymentConstants');

const FILTER = { paymentMethod: COD_METHOD, orderStatus: 'Delivered', paymentStatus: 'Pending' };
const SAMPLE_SIZE = 20;

// Order: the Mongoose model (or a test double with countDocuments / find / updateMany).
async function run({ Order, apply = false, log = console.log }) {
  const count = await Order.countDocuments(FILTER);
  if (count === 0) {
    log('No delivered Cash on Delivery orders are waiting to be marked Paid. Nothing to do.');
    return { exitCode: 0, found: 0, fixed: 0 };
  }

  const sample = await Order.find(FILTER).select('_id').sort({ createdAt: 1 }).limit(SAMPLE_SIZE).lean();
  log(`${count} delivered Cash on Delivery order(s) are still Pending payment.`);
  log(`Order ids${count > SAMPLE_SIZE ? ` (first ${SAMPLE_SIZE})` : ''}: ${sample.map(o => String(o._id)).join(', ')}`);

  if (!apply) {
    log('\nDRY RUN: nothing changed. Re-run with --apply --confirm-db=<database name> to mark them Paid.');
    return { exitCode: 1, found: count, fixed: 0 };
  }

  // One atomic update per order. The filter is repeated so an order that changed in the meantime
  // (for example refunded) is skipped, and paidAt is copied from the order's own updatedAt.
  // timestamps:false keeps updatedAt as it was.
  const result = await Order.updateMany(FILTER, [{ $set: { paymentStatus: 'Paid', paidAt: '$updatedAt' } }], { timestamps: false });
  const fixed = result.modifiedCount ?? result.nModified ?? 0;
  log(`\nMarked ${fixed} order(s) as Paid.`);
  return { exitCode: 0, found: count, fixed };
}

function parseArgs(argv) {
  const args = { apply: false, confirmDb: null, unknown: [] };
  for (const a of argv) {
    if (a === '--apply') args.apply = true;
    else if (a.startsWith('--confirm-db=')) args.confirmDb = a.slice('--confirm-db='.length);
    else args.unknown.push(a);
  }
  return args;
}

async function main(argv) {
  const args = parseArgs(argv);
  if (args.unknown.length > 0) {
    console.error(`Unknown argument(s): ${args.unknown.join(' ')}\nUsage: node scripts/fix-cod-delivered.js [--apply --confirm-db=<database>]`);
    return 2;
  }
  require('dotenv').config();
  if (!process.env.MONGO_URI) {
    console.error('MONGO_URI is not set.');
    return 2;
  }

  const mongoose = require('mongoose');
  await mongoose.connect(process.env.MONGO_URI);
  try {
    const dbName = mongoose.connection.name;
    console.log(`Connected to ${mongoose.connection.host}/${dbName}`); // never the connection string
    if (args.apply && args.confirmDb !== dbName) {
      console.error(`Refusing to apply: pass --confirm-db=${dbName} to confirm this is the database you intend to change.`);
      return 2;
    }
    console.log(args.apply ? 'Mode: APPLY\n' : 'Mode: DRY RUN (read-only)\n');
    const { exitCode } = await run({ Order: require('../models/Order'), apply: args.apply });
    return exitCode;
  } finally {
    await mongoose.connection.close();
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).then(code => process.exit(code), err => {
    console.error(`Fix failed: ${err.message}`);
    process.exit(2);
  });
}

module.exports = { main, run, parseArgs, FILTER, SAMPLE_SIZE };
