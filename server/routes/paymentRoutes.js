const express = require('express');
const { simulatePayment, getPaymentConfig } = require('../controllers/paymentController');
const { protect } = require('../middleware/auth');
const { paymentLimiter } = require('../middleware/rateLimiters');
const router = express.Router();

router.get('/config', getPaymentConfig);
router.post('/demo', protect, paymentLimiter, simulatePayment);

module.exports = router;
