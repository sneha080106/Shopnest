const express = require('express');
const { razorpayWebhook } = require('../controllers/webhookController');

const router = express.Router();
// Raw bytes (a Buffer), never parsed JSON: the signature is computed over the exact body.
router.post('/', express.raw({ type: () => true, limit: '1mb' }), razorpayWebhook);

module.exports = router;
