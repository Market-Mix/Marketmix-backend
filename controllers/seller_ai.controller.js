const db = require('../config/db');
const { sendSuccess, sendError } = require('../utils/response');
const { generateJSON } = require('../services/ai.service');
const { LISTING_SYSTEM, REVIEW_REPLY_SYSTEM, REFUND_REPLY_SYSTEM } = require('../ai/prompts');
const { redact } = require('../utils/redact');

const clip = (value, length) => String(value || '').trim().slice(0, length);

const logUsage = (sellerId, task, tokens, status) =>
  db.query(
    'INSERT INTO ai_usage (seller_id, task, tokens, status) VALUES ($1, $2, $3, $4)',
    [sellerId, task, tokens, status]
  ).catch((error) => console.warn('ai_usage log failed:', error.message));

function sanitizeFields(schema, output = {}) {
  const clean = {};
  if (!output || typeof output !== 'object' || Array.isArray(output)) output = {};
  for (const field of schema) {
    if (!field || typeof field.key !== 'string') continue;
    const value = output[field.key];
    if (value === undefined || value === null || value === '') continue;

    const options = Array.isArray(field.options) ? field.options : [];
    if (field.type === 'select') {
      if (options.includes(value)) clean[field.key] = value;
    } else if (field.type === 'multiselect') {
      const values = (Array.isArray(value) ? value : [value]).filter((item) => options.includes(item));
      if (values.length) clean[field.key] = values;
    } else if (field.type === 'tags') {
      const values = (Array.isArray(value) ? value : [value])
        .map((item) => clip(item, 30))
        .filter(Boolean)
        .slice(0, 8);
      if (values.length) clean[field.key] = values;
    } else {
      clean[field.key] = clip(value, 100);
    }
  }
  return clean;
}

// POST /api/seller/ai/listing
const generateListing = async (req, res) => {
  const sellerId = req.user.id;
  try {
    const name = clip(req.body.name, 120);
    if (name.length < 3) return sendError(res, 400, 'Product name is required (min 3 chars)');
    const notes = clip(req.body.notes, 500);
    const { category_id, subcategory_id } = req.body;

    let categoryName = null;
    let schema = [];
    if (category_id) {
      const category = await db.query(
        'SELECT name FROM categories WHERE id = $1 AND is_deleted = false',
        [category_id]
      );
      categoryName = category.rows[0]?.name || null;
    }
    if (subcategory_id) {
      const subcategory = await db.query(
        'SELECT name, fields FROM subcategories WHERE id = $1 AND is_active = true',
        [subcategory_id]
      );
      if (subcategory.rows[0]) {
        categoryName = [categoryName, subcategory.rows[0].name].filter(Boolean).join(' > ');
        const fields = subcategory.rows[0].fields;
        schema = typeof fields === 'string' ? JSON.parse(fields) : (fields || []);
        if (!Array.isArray(schema)) throw new Error('Invalid subcategory fields schema');
      }
    }

    const prompt = JSON.stringify({
      product_name: name,
      category: categoryName,
      seller_notes: notes || null,
      dynamic_fields_schema: schema.map(({ key, label, type, options }) => ({ key, label, type, options }))
    });

    const { json, tokens, provider } = await generateJSON({ system: LISTING_SYSTEM, prompt, maxTokens: 900 });
    await logUsage(sellerId, `listing:${provider}`, tokens, 'ok');

    return sendSuccess(res, 200, 'Listing draft generated', {
      draft: {
        title: clip(json?.title, 80),
        description: clip(json?.description, 1500),
        keywords: (Array.isArray(json?.keywords) ? json.keywords : [])
          .map((keyword) => clip(keyword, 30))
          .filter(Boolean)
          .slice(0, 8),
        dynamic_fields: sanitizeFields(schema, json?.dynamic_fields)
      },
      quota: { used: req.aiQuota.used + 1, limit: req.aiQuota.limit }
    });
  } catch (error) {
    await logUsage(sellerId, 'listing', 0, 'error');
    console.error('generateListing error:', error.message);
    return sendError(
      res,
      error.status || 500,
      error.status === 429 ? 'AI is busy, try again in a minute' : 'Could not generate listing',
      error.message
    );
  }
};

// GET /api/seller/ai/quota
const getQuota = (req, res) =>
  sendSuccess(res, 200, 'Quota', { quota: req.aiQuota });

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LOCKED = ['resolved', 'escalated', 'refund_processing', 'awaiting_refund_release'];

const tidy = (value, max = 500) => {
  const s = String(value || '').replace(/\p{Extended_Pictographic}|\uFE0F/gu, '').trim();
  const chars = Array.from(s);
  if (chars.length <= max) return s;
  const cut = chars.slice(0, max).join('');
  const end = Math.max(cut.lastIndexOf('.'), cut.lastIndexOf('?'), cut.lastIndexOf('!'));
  return end > 0 ? cut.slice(0, end + 1) : cut;
};

const getNames = async (ids) => {
  const r = await db.query('SELECT first_name, last_name FROM users WHERE id = ANY($1::uuid[])', [ids.filter(Boolean)]);
  return r.rows.flatMap(u => [u.first_name, u.last_name]);
};

async function runAI(req, res, task, opts, shape) {
  try {
    const { json, tokens, provider } = await generateJSON(opts);
    const data = shape(json);
    if (!data) {
      await logUsage(req.user.id, task, tokens, 'error');
      return sendError(res, 502, 'AI returned an unusable draft, try again');
    }
    await logUsage(req.user.id, `${task}:${provider}`, tokens, 'ok');
    return sendSuccess(res, 200, 'Draft ready', {
      ...data, quota: { used: req.aiQuota.used + 1, limit: req.aiQuota.limit }
    });
  } catch (error) {
    await logUsage(req.user.id, task, 0, 'error');
    console.error(`${task} error:`, error.message);
    return sendError(res, error.status === 429 ? 429 : 502,
      error.status === 429 ? 'AI is busy, try again in a minute' : 'Could not generate a draft');
  }
}

// POST /api/seller/ai/review-reply
const reviewReply = async (req, res) => {
  try {
    const { review_id } = req.body;
    const storeId = req.headers['x-store-id'];
    if (!UUID.test(review_id) || !UUID.test(storeId)) return sendError(res, 400, 'Valid review_id and store are required');

    const r = await db.query(
      `SELECT r.rating, r.comment, r.user_id, p.name AS product_name
       FROM reviews r
       JOIN products p ON p.id = r.product_id
       JOIN stores s ON s.id = p.store_id AND s.user_id = p.seller_id
       WHERE r.id = $1 AND p.seller_id = $2 AND p.store_id = $3
         AND s.is_active = true AND s.is_deleted = false AND p.is_deleted = false
         AND r.is_approved = true AND r.is_deleted = false AND r.moderation_status = 'published'`,
      [review_id, req.user.id, storeId]
    );
    const review = r.rows[0];
    if (!review) return sendError(res, 404, 'Review not found for this store');

    const names = await getNames([review.user_id, req.user.id]);
    const prompt = JSON.stringify({
      product_name: redact(review.product_name),
      rating: review.rating,
      review: clip(redact(review.comment, names), 1200)
    });

    return runAI(req, res, 'review_reply', { system: REVIEW_REPLY_SYSTEM, prompt, maxTokens: 500 }, json => {
      const options = (Array.isArray(json?.options) ? json.options : [])
        .map(o => ({ tone: clip(o?.tone, 20), text: tidy(o?.text) }))
        .filter(o => o.text).slice(0, 2);
      return options.length ? { options } : null;
    });
  } catch (error) {
    console.error('reviewReply error:', error.message);
    return sendError(res, 500, 'Could not load review');
  }
};

// POST /api/seller/ai/refund-reply
const refundReply = async (req, res) => {
  try {
    const { case_id } = req.body;
    if (!UUID.test(case_id)) return sendError(res, 400, 'Valid case_id is required');

    const c = (await db.query(
      `SELECT buyer_id, product_name, complaint_text, resolution_status,
              COALESCE(seller_chat_paused, false) AS paused
       FROM refund_cases WHERE id = $1 AND seller_id = $2`,
      [case_id, req.user.id]
    )).rows[0];
    if (!c) return sendError(res, 404, 'Refund case not found');
    if (c.paused || LOCKED.includes(c.resolution_status)) return sendError(res, 409, 'Messaging is closed for this case');

    const msgs = (await db.query(
      `SELECT sender_type, message FROM refund_messages
       WHERE refund_case_id = $1 AND message IS NOT NULL
       ORDER BY created_at DESC LIMIT 10`,
      [case_id]
    )).rows.reverse();

    const names = await getNames([c.buyer_id, req.user.id]);
    const safe = text => clip(redact(text, names), 500);
    const prompt = JSON.stringify({
      product_name: redact(c.product_name),
      complaint: safe(c.complaint_text),
      messages: msgs.map(m => ({
        from: ['buyer', 'seller'].includes(m.sender_type) ? m.sender_type : 'marketmix',
        text: safe(m.message)
      }))
    });

    return runAI(req, res, 'refund_reply', { system: REFUND_REPLY_SYSTEM, prompt, maxTokens: 600 }, json => {
      const draft_reply = tidy(json?.draft_reply);
      return draft_reply ? { summary: tidy(json?.summary, 600), draft_reply } : null;
    });
  } catch (error) {
    console.error('refundReply error:', error.message);
    return sendError(res, 500, 'Could not load refund case');
  }
};

module.exports = { generateListing, getQuota, reviewReply, refundReply };
