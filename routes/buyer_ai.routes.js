const router = require('express').Router();
const { protect } = require('../middlewares/auth.middleware');
const { isBuyer } = require('../middlewares/role.middleware');
const { buyerAiQuota } = require('../middlewares/buyerAiQuota.middleware');
const { assistant, safety, reviewSummary } = require('../controllers/buyer_ai.controller');

router.use(protect, isBuyer);
router.post('/assistant', buyerAiQuota, assistant);
router.post('/safety', buyerAiQuota, safety);
router.post('/review-summary', buyerAiQuota, reviewSummary);

module.exports = router;
