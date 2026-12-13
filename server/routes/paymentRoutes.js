const express = require('express');
const { simulatePayment, getPaymentConfig, createRazorpayOrder, verifyRazorpayPayment } = require('../controllers/paymentController');
const { protect } = require('../middleware/auth');
const { paymentLimiter } = require('../middleware/rateLimiters');
const router = express.Router();

router.get('/config', getPaymentConfig);
router.post('/demo', protect, paymentLimiter, simulatePayment);

router.post('/razorpay/order', protect, paymentLimiter, createRazorpayOrder);
router.post('/razorpay/verify', protect, paymentLimiter, verifyRazorpayPayment);

module.exports = router;
