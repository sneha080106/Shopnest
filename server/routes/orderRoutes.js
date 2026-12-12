const express = require('express');
const { createOrder, startOnlineOrder, getMyOrders, getOrderById, cancelMyOrder } = require('../controllers/orderController');
const { protect } = require('../middleware/auth');
const { paymentLimiter } = require('../middleware/rateLimiters');
const router = express.Router();

router.use(protect);
router.post('/', createOrder);
router.post('/online', paymentLimiter, startOnlineOrder);
router.get('/', getMyOrders);
router.get('/:id', getOrderById);
router.put('/:id/cancel', cancelMyOrder);

module.exports = router;
