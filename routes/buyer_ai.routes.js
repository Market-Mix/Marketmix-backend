const router = require('express').Router();
const { protect } = require('../middlewares/auth.middleware');
const { isBuyer } = require('../middlewares/role.middleware');
const { buyerAiQuota } = require('../middlewares/buyerAiQuota.middleware');
const { assistant } = require('../controllers/buyer_ai.controller');

router.use(protect, isBuyer);
router.post('/assistant', buyerAiQuota, assistant);

module.exports = router;
