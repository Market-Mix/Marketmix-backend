const db = require('../config/db');
const { sendError } = require('../utils/response');
const LIMIT = parseInt(process.env.BUYER_AI_DAILY_LIMIT || '20', 10);

exports.buyerAiQuota = async (req, res, next) => {
  try {
    const r = await db.query(
      `SELECT COUNT(*) FROM ai_usage
       WHERE seller_id=$1 AND task LIKE 'buyer_%' AND status='ok'
         AND created_at >= (date_trunc('day', NOW() AT TIME ZONE 'Africa/Lagos') AT TIME ZONE 'Africa/Lagos')`,
      [req.user.id]
    );
    const used = parseInt(r.rows[0].count, 10);
    if (used >= LIMIT) {
      return sendError(res, 429, `Daily AI limit reached (${LIMIT}). Resets at midnight.`);
    }
    req.aiQuota = { used, limit: LIMIT };
    return next();
  } catch (error) {
    return sendError(res, 500, 'Quota check failed', error.message);
  }
};
