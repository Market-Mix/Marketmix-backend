const express = require('express');
const router = express.Router();
const { protect } = require('../middlewares/auth.middleware');
const { isSeller, checkSellerActive } = require('../middlewares/role.middleware');
const { aiQuota } = require('../middlewares/aiQuota.middleware');
const { generateListing, getQuota, reviewReply, refundReply, priceAdvice, insights } = require('../controllers/seller_ai.controller');

router.use(protect, isSeller, checkSellerActive);

router.get('/quota', aiQuota, getQuota);
router.post('/listing', aiQuota, generateListing);
router.post('/review-reply', aiQuota, reviewReply);
router.post('/refund-reply', aiQuota, refundReply);
router.post('/price-advice', aiQuota, priceAdvice);
router.post('/insights', aiQuota, insights);

module.exports = router;
