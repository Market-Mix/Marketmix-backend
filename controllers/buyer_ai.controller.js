const db = require('../config/db');
const { sendSuccess, sendError } = require('../utils/response');
const { generateJSON } = require('../services/ai.service');
const {
  BUYER_INTENT_SYSTEM,
  BUYER_RECOMMEND_SYSTEM,
  BUYER_SAFETY_SYSTEM,
  REVIEW_SUMMARY_SYSTEM
} = require('../ai/prompts');
const { getCategories, searchProducts, referenceBand, needsOptions } = require('../services/buyerAiTools');
const policy = require('../ai/buyerPolicy');
const { redact } = require('../utils/redact');

const clip = (value, length) => String(value || '').trim().slice(0, length);
const lastCall = new Map();
const cache = new Map();
const SORTS = ['relevance', 'price_asc', 'price_desc', 'rating'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PAGES = ['buyers%20return%20report.html', 'buyers%20order%20%26%20tracking.html', 'help%20center.html'];
const cleanPrev = filters => (filters && typeof filters === 'object') ? {
  keywords: (Array.isArray(filters.keywords) ? filters.keywords : []).slice(0, 6).map(keyword => clip(keyword, 30)),
  category: clip(filters.category, 40) || null,
  min_price: +filters.min_price || null,
  max_price: +filters.max_price || null,
  condition: clip(filters.condition, 20) || null,
  location: clip(filters.location, 40) || null,
  sort: SORTS.includes(filters.sort) ? filters.sort : 'relevance',
  reference_product: clip(filters.reference_product, 60) || null
} : null;

setInterval(() => {
  const now = Date.now();
  for (const [key, timestamp] of lastCall) {
    if (now - timestamp > 6e4) lastCall.delete(key);
  }
  for (const [key, entry] of cache) {
    if (now - entry.at > 3e5) cache.delete(key);
  }
}, 6e4).unref();

const logUsage = (id, task, tokens, status) =>
  db.query(
    'INSERT INTO ai_usage (seller_id, task, tokens, status) VALUES ($1,$2,$3,$4)',
    [id, task, tokens, status]
  ).catch(error => console.warn('ai_usage log failed:', error.message));

const assistant = async (req, res) => {
  const uid = req.user.id;
  try {
    const message = clip(req.body.message, 400);
    if (message.length < 3) return sendError(res, 400, 'Tell me what you are looking for');
    const previousFilters = cleanPrev(req.body.prev_filters);
    if (Date.now() - (lastCall.get(uid) || 0) < 2500) return sendError(res, 429, 'Slow down a little');
    lastCall.set(uid, Date.now());

    const ck = `${message.toLowerCase()}|${JSON.stringify(previousFilters)}`;
    const hit = cache.get(ck);
    if (hit) {
      return sendSuccess(res, 200, 'ok', {
        ...hit.data,
        quota: { used: req.aiQuota.used, limit: req.aiQuota.limit }
      });
    }

    const categories = await getCategories();
    const intent = await generateJSON({
      system: BUYER_INTENT_SYSTEM,
      prompt: JSON.stringify({
        message,
        categories: categories.map(category => category.name),
        previous_filters: previousFilters
      }),
      maxTokens: 300
    });

    const filters = intent.json || {};
    filters.condition = clip(filters.condition, 20) || null;
    filters.location = clip(filters.location, 40) || null;
    if (!SORTS.includes(filters.sort)) filters.sort = 'relevance';
    let tokens = intent.tokens;
    if (filters.off_topic) {
      await logUsage(uid, 'buyer_assistant', tokens, 'ok');
      return sendSuccess(res, 200, 'ok', {
        summary: 'I can help you find products on MarketMix. Tell me what you need and your budget.',
        products: [],
        filters: previousFilters
      });
    }

    const category = categories.find(item =>
      item.name.toLowerCase() === String(filters.category || '').toLowerCase()
    );
    filters.category_id = category?.id || null;
    filters.keywords = (Array.isArray(filters.keywords) ? filters.keywords : [])
      .map(keyword => clip(keyword, 30).toLowerCase())
      .filter(Boolean)
      .slice(0, 6);

    if (filters.reference_product) {
      const band = await referenceBand(clip(filters.reference_product, 60));
      if (band) {
        filters.category_id = filters.category_id || band.category_id;
        filters.min_price = filters.min_price || band.min_price;
        filters.max_price = filters.max_price || band.max_price;
      }
    }

    let rows = await searchProducts(filters);
    let relaxed = false;
    if (!rows.length && (filters.category_id || filters.max_price)) {
      rows = await searchProducts({ ...filters, keywords: [] });
      relaxed = true;
    }
    if (!rows.length) {
      await logUsage(uid, 'buyer_assistant', tokens, 'ok');
      return sendSuccess(res, 200, 'ok', {
        summary: 'I could not find matching products right now. Try a higher budget or fewer requirements.',
        products: [],
        filters
      });
    }

    const byId = new Map(rows.map(row => [String(row.id), row]));
    const candidates = rows.map(row => ({
      id: row.id,
      name: row.name,
      price: +row.price,
      category: row.category,
      store: row.store,
      verified_store: !!row.is_verified,
      rating: row.rating ? +row.rating : null,
      reviews: row.reviews,
      location: row.vendor_location,
      condition: row.category_meta?.condition || row.dynamic_fields?.condition || null,
      specs: { ...(row.category_meta || {}), ...(row.dynamic_fields || {}) },
      description: row.description
    }));

    const recommendation = await generateJSON({
      system: BUYER_RECOMMEND_SYSTEM,
      prompt: JSON.stringify({
        request: message,
        relaxed_search: relaxed,
        candidates
      }),
      maxTokens: 700
    });
    tokens += recommendation.tokens;

    const picks = (Array.isArray(recommendation.json?.picks) ? recommendation.json.picks : [])
      .filter(pick => byId.has(String(pick.id)))
      .slice(0, 5)
      .map(pick => {
        const row = byId.get(String(pick.id));
        return {
          id: row.id,
          name: row.name,
          price: +row.price,
          image: row.main_image_url,
          stock: row.stock_quantity,
          store: row.store,
          storeId: row.store_id,
          verified: !!row.is_verified,
          rating: row.rating ? +row.rating : null,
          reviews: row.reviews,
          needsOptions: needsOptions(row),
          reason: clip(pick.reason, 200)
        };
      });

    await logUsage(uid, 'buyer_assistant', tokens, 'ok');
    const data = {
      summary: clip(recommendation.json?.summary, 250),
      products: picks,
      filters
    };
    cache.set(ck, { at: Date.now(), data });
    return sendSuccess(res, 200, 'ok', {
      ...data,
      quota: { used: req.aiQuota.used + 1, limit: req.aiQuota.limit }
    });
  } catch (error) {
    await logUsage(uid, 'buyer_assistant', 0, 'error');
    console.error('buyer assistant error:', error.message);
    return sendError(
      res,
      error.status === 429 ? 429 : 502,
      error.status === 429 ? 'AI is busy, try again in a minute' : 'Could not search right now'
    );
  }
};

async function sellerFacts(id) {
  const { rows } = await db.query(
    `SELECT s.business_name AS store, s.is_verified,
       (EXTRACT(YEAR FROM AGE(u.created_at))*12 + EXTRACT(MONTH FROM AGE(u.created_at)))::int AS months_on_platform,
       rv.rating, rv.review_count,
       (SELECT COUNT(*)::int FROM vendor_orders vo
         WHERE vo.store_id = s.id AND vo.status = 'delivered') AS completed_orders
     FROM stores s
     JOIN users u ON u.id = s.user_id
     CROSS JOIN LATERAL (
       SELECT ROUND(AVG(r.rating),1)::float AS rating, COUNT(*)::int AS review_count
       FROM reviews r JOIN products p ON p.id = r.product_id
       WHERE p.store_id = s.id AND r.is_deleted = false AND r.is_approved = true
         AND r.moderation_status = 'published') rv
     WHERE (s.id = $1 OR s.user_id = $1) AND s.is_deleted = false
     ORDER BY (s.id = $1) DESC, s.store_number LIMIT 1`,
    [id]
  );
  return rows[0] || null;
}

async function orderFacts(orderId, buyerId) {
  const { rows } = await db.query(
    `SELECT o.status, o.payment_status, o.delivery_confirmed_at,
       (SELECT json_agg(json_build_object(
          'seller', s.business_name, 'status', vo.status,
          'shipment', vo.shipment_status, 'courier', vo.courier_name, 'tracking', vo.tracking_code
        ))
          FROM vendor_orders vo LEFT JOIN stores s ON s.id = vo.store_id
         WHERE vo.order_id = o.id) AS vendor_orders,
       (SELECT json_agg(e.status) FROM escrow_transactions e WHERE e.order_id = o.id) AS escrow
     FROM orders o WHERE o.id = $1 AND o.buyer_id = $2`,
    [orderId, buyerId]
  );
  const order = rows[0];
  if (!order) return null;
  order.escrow = order.escrow || [];
  order.report_window_open = order.status === 'delivered' && !!order.delivery_confirmed_at &&
    Date.now() - new Date(order.delivery_confirmed_at) < 864e5 && order.escrow.includes('held');
  return order;
}

const safety = async (req, res) => {
  const uid = req.user.id;
  try {
    const { seller_store_id: storeId, order_id: orderId } = req.body;
    if ((storeId && !UUID.test(storeId)) || (orderId && !UUID.test(orderId))) {
      return sendError(res, 400, 'Invalid id');
    }

    const question = clip(req.body.question, 400) ||
      (orderId ? 'I need help with this order' : storeId ? 'Is this seller safe?' : '');
    if (question.length < 3) return sendError(res, 400, 'Ask a question');
    if (Date.now() - (lastCall.get(uid) || 0) < 2500) return sendError(res, 429, 'Slow down a little');
    lastCall.set(uid, Date.now());

    const [seller, order] = await Promise.all([
      storeId ? sellerFacts(storeId) : null,
      orderId ? orderFacts(orderId, uid) : null
    ]);
    if (orderId && !order) return sendError(res, 404, 'Order not found');

    const draftRequested = /\b(draft|complaint|write|compose)\b/i.test(question);
    const { json, tokens } = await generateJSON({
      system: BUYER_SAFETY_SYSTEM,
      prompt: JSON.stringify({
        question: redact(question),
        draft_requested: draftRequested,
        policy,
        facts: { seller, order },
        allowed_pages: PAGES
      }),
      maxTokens: 800
    });

    const answer = clip(json?.answer, 900);
    if (!answer) {
      await logUsage(uid, 'buyer_safety', tokens, 'error');
      return sendError(res, 502, 'Could not answer, try again');
    }
    const action = json.suggested_action;
    const dec = value => {
      try {
        return decodeURIComponent(value);
      } catch {
        return value;
      }
    };
    const raw = dec(String(action?.url || '').replace(/^\/?buyers\//, ''));
    const url = PAGES.find(page => dec(page) === raw);

    await logUsage(uid, 'buyer_safety', tokens, 'ok');
    return sendSuccess(res, 200, 'ok', {
      answer,
      steps: (Array.isArray(json.steps) ? json.steps : [])
        .map(step => clip(step, 250)).filter(Boolean).slice(0, 6),
      suggested_action: url
        ? { label: clip(action.label, 40) || 'Open page', url }
        : null,
      draft_complaint: draftRequested ? clip(json.draft_complaint, 600) || null : null,
      quota: { used: req.aiQuota.used + 1, limit: req.aiQuota.limit }
    });
  } catch (error) {
    await logUsage(uid, 'buyer_safety', 0, 'error');
    console.error('buyer safety error:', error.message);
    const busy = error.status === 429;
    return sendError(res, busy ? 429 : 502, busy ? 'AI is busy, try again in a minute' : 'Could not answer right now');
  }
};

const inflight = new Map();

const tidy = (value, max) => clip(String(value || '').replace(/\p{Extended_Pictographic}|\uFE0F/gu, ''), max);
const points = (value, max) =>
  (Array.isArray(value) ? value : []).map(point => tidy(point, 120)).filter(Boolean).slice(0, max);

async function buildSummary(uid, productId, reviews, count) {
  let tokens = 0;
  try {
    const out = await generateJSON({
      system: REVIEW_SUMMARY_SYSTEM,
      prompt: JSON.stringify({ reviews }),
      maxTokens: 600
    });
    tokens = out.tokens;
    const summary = {
      positives: points(out.json?.positives, 4),
      negatives: points(out.json?.negatives, 4),
      overall: tidy(out.json?.overall, 220),
      consider_before_buying: points(out.json?.consider_before_buying, 3)
    };
    if (!summary.overall) throw new Error('Empty summary');
    await logUsage(uid, 'buyer_review_summary', tokens, 'ok');

    const saved = await db.query(
      `INSERT INTO product_review_summaries (product_id, review_count, summary)
       VALUES ($1,$2,$3)
       ON CONFLICT (product_id) DO UPDATE
         SET review_count = $2, summary = $3, created_at = NOW()
       RETURNING created_at`,
      [productId, count, summary]
    ).catch(error => {
      console.warn('review summary cache failed:', error.message);
      return null;
    });

    return { summary, generated_at: saved?.rows[0]?.created_at || new Date() };
  } catch (error) {
    await logUsage(uid, 'buyer_review_summary', tokens, 'error');
    throw error;
  }
}

const reviewSummary = async (req, res) => {
  const uid = req.user.id;
  try {
    const productId = req.body.product_id;
    if (!UUID.test(productId)) return sendError(res, 400, 'Valid product_id is required');

    const { rows } = await db.query(
      `SELECT r.rating, r.comment,
              COUNT(*) OVER()::int AS total,
              ROUND(AVG(r.rating) OVER(), 1)::float AS avg
       FROM reviews r
       JOIN products p ON p.id = r.product_id
       WHERE r.product_id = $1
         AND r.is_deleted = false AND r.is_approved = true AND r.moderation_status = 'published'
         AND btrim(COALESCE(r.comment,'')) <> ''
         AND p.is_active = true AND p.is_deleted = false AND COALESCE(p.admin_disabled,false) = false
         AND NOT EXISTS (
           SELECT 1 FROM users u WHERE u.id = p.seller_id AND u.is_suspended = true
             AND (u.suspended_until IS NULL OR u.suspended_until > NOW()))
       ORDER BY r.created_at DESC
       LIMIT 60`,
      [productId]
    );

    const count = rows[0]?.total || 0;
    if (count < 5) return sendSuccess(res, 200, 'ok', { enough_data: false, count });

    const meta = { enough_data: true, avg_rating: rows[0].avg, review_count: count, analyzed: rows.length };
    const cached = (await db.query(
      `SELECT summary, created_at FROM product_review_summaries
       WHERE product_id = $1 AND review_count = $2 AND created_at > NOW() - INTERVAL '24 hours'`,
      [productId, count]
    )).rows[0];
    if (cached) {
      return sendSuccess(res, 200, 'ok', {
        ...meta, summary: cached.summary, generated_at: cached.created_at, cached: true
      });
    }

    const key = `${productId}:${count}`;
    let job = inflight.get(key);
    const mine = !job;
    if (mine) {
      if (Date.now() - (lastCall.get(uid) || 0) < 2500) return sendError(res, 429, 'Slow down a little');
      lastCall.set(uid, Date.now());
      const reviews = rows.map(row => ({ rating: row.rating, comment: clip(redact(row.comment), 400) }));
      job = buildSummary(uid, productId, reviews, count).finally(() => inflight.delete(key));
      inflight.set(key, job);
    }

    return sendSuccess(res, 200, 'ok', {
      ...meta,
      ...(await job),
      cached: false,
      quota: { used: req.aiQuota.used + (mine ? 1 : 0), limit: req.aiQuota.limit }
    });
  } catch (error) {
    console.error('review summary error:', error.message);
    const busy = error.status === 429;
    return sendError(res, busy ? 429 : 502, busy ? 'AI is busy, try again in a minute' : 'Could not summarize reviews');
  }
};

module.exports = { assistant, safety, reviewSummary };
