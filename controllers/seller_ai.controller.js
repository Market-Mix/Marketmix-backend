const db = require('../config/db');
const { sendSuccess, sendError } = require('../utils/response');
const { generateJSON } = require('../services/ai.service');
const { LISTING_SYSTEM, REVIEW_REPLY_SYSTEM, REFUND_REPLY_SYSTEM, PRICING_SYSTEM, INSIGHTS_SYSTEM } = require('../ai/prompts');
const playbook = require('../ai/playbook');
const { redact } = require('../utils/redact');
const { SELLER_FEE_PERCENT, MIN_SELLER_PRICE, stripFee } = require('../utils/pricing');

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

const ownsStore = async (userId, storeId) =>
  UUID.test(storeId || '') && (await db.query(
    'SELECT 1 FROM stores WHERE id=$1 AND user_id=$2 AND is_deleted=false AND is_active=true',
    [storeId, userId])).rows.length > 0;

// POST /api/seller/ai/price-advice
const priceAdvice = async (req, res) => {
  try {
    const price = Number(req.body.seller_price);
    if (!Number.isFinite(price) || price <= 0) return sendError(res, 400, 'seller_price is required');
    const storeId = req.headers['x-store-id'];
    if (!(await ownsStore(req.user.id, storeId))) return sendError(res, 400, 'Valid active store required');

    const listed = Math.round(price * (1 + SELLER_FEE_PERCENT) * 100) / 100;
    const facts = {
      you_enter: price, buyer_sees: listed,
      platform_fee_percent: SELLER_FEE_PERCENT * 100, fee_amount: +(listed - price).toFixed(2),
      min_allowed: MIN_SELLER_PRICE
    };
    const base = { facts, warning: null, peers: null, market: null, advice: null };

    if (price < MIN_SELLER_PRICE) {
      base.warning = `Minimum price is ₦${MIN_SELLER_PRICE.toLocaleString()}. Enter the amount you want to receive; MarketMix adds a ${facts.platform_fee_percent}% fee on top for buyers.`;
      return sendSuccess(res, 200, 'Price checked', base);
    }

    const { subcategory_id, product_id } = req.body;
    if (!UUID.test(subcategory_id || '')) return sendSuccess(res, 200, 'Price checked', base);

    const peerSql = scope => `
      SELECT COUNT(*)::int n, MIN(x) lo, MAX(x) hi,
             PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY x) med
      FROM (SELECT COALESCE(seller_price, price / $4) x FROM products
            WHERE subcategory_id=$1 AND is_active AND NOT is_deleted
              AND ($2::uuid IS NULL OR id <> $2::uuid)
              ${scope}) t`;
    const pid = UUID.test(product_id || '') ? product_id : null;
    const fee = 1 + SELLER_FEE_PERCENT;
    const [own, market] = await Promise.all([
      db.query(peerSql('AND seller_id=$3'), [subcategory_id, pid, req.user.id, fee]),
      db.query(peerSql('AND seller_id<>$3'), [subcategory_id, pid, req.user.id, fee])
    ]);
    const shape = (r, comparedPrice) => r.n < 2 ? null : ({
      count: r.n, lowest: +r.lo, median: Math.round(r.med), highest: +r.hi,
      pct_vs_median: Math.round(((comparedPrice - r.med) / r.med) * 100)
    });
    const peers = shape(own.rows[0], price);
    const marketPeers = shape(market.rows[0], price);
    base.peers = peers;
    base.market = marketPeers;

    if (!peers && !marketPeers) return sendSuccess(res, 200, 'Price checked', base);

    const { json, tokens, provider } = await generateJSON({
      system: PRICING_SYSTEM,
      prompt: JSON.stringify({ facts, your_products: peers, other_sellers_same_subcategory: marketPeers }),
      maxTokens: 250
    });
    base.advice = tidy(json?.advice, 300) || null;
    await logUsage(req.user.id, `price:${provider}`, tokens, 'ok');
    return sendSuccess(res, 200, 'Price checked', {
      ...base, quota: { used: req.aiQuota.used + 1, limit: req.aiQuota.limit }
    });
  } catch (e) {
    await logUsage(req.user.id, 'price', 0, 'error');
    console.error('priceAdvice error:', e.message);
    return sendError(res, e.status === 429 ? 429 : 502, 'Could not generate price advice');
  }
};

const digestCache = new Map();
const answerCache = new Map();
const lastCall = new Map();
const DIGEST_TTL = 5 * 60e3;
const ANSWER_TTL = DIGEST_TTL;
const MIN_GAP = 3000;

async function buildDigest(sellerId, storeId) {
  const key = `${sellerId}:${storeId}`;
  const hit = digestCache.get(key);
  if (hit && Date.now() - hit.at < DIGEST_TTL) return hit.data;

  const b = (await db.query(
    `SELECT (date_trunc('month', NOW() AT TIME ZONE 'Africa/Lagos') AT TIME ZONE 'Africa/Lagos') AS this_start,
            ((date_trunc('month', NOW() AT TIME ZONE 'Africa/Lagos') - INTERVAL '1 month') AT TIME ZONE 'Africa/Lagos') AS last_start`
  )).rows[0];

  const [prod, ord, stock, rev, ref, fol, vw, pc, st] = await Promise.all([
    db.query(
      `SELECT p.name,
         COALESCE(SUM(oi.quantity) FILTER (WHERE o.paid_at >= $3),0)::int this_units,
         COALESCE(SUM(oi.quantity*oi.price_at_purchase) FILTER (WHERE o.paid_at >= $3),0) this_gross,
         COALESCE(SUM(oi.quantity) FILTER (WHERE o.paid_at < $3),0)::int last_units,
         COALESCE(SUM(oi.quantity*oi.price_at_purchase) FILTER (WHERE o.paid_at < $3),0) last_gross
       FROM order_items oi JOIN orders o ON o.id=oi.order_id JOIN products p ON p.id=oi.product_id
       WHERE oi.seller_id=$1 AND oi.store_id=$2 AND o.payment_status='paid' AND o.paid_at >= $4
       GROUP BY p.id, p.name`, [sellerId, storeId, b.this_start, b.last_start]),
    db.query(
      `SELECT COUNT(DISTINCT o.id) FILTER (WHERE o.paid_at >= $3)::int this_orders,
              COUNT(DISTINCT o.id) FILTER (WHERE o.paid_at < $3)::int last_orders
       FROM order_items oi JOIN orders o ON o.id=oi.order_id
       WHERE oi.seller_id=$1 AND oi.store_id=$2 AND o.payment_status='paid' AND o.paid_at >= $4`,
      [sellerId, storeId, b.this_start, b.last_start]),
    db.query(
      `SELECT name, stock_quantity FROM products
       WHERE seller_id=$1 AND store_id=$2 AND is_active AND NOT is_deleted AND stock_quantity <= 10
       ORDER BY stock_quantity, name LIMIT 10`, [sellerId, storeId]),
    db.query(
      `SELECT COUNT(*)::int n, ROUND(AVG(r.rating),2) avg FROM reviews r JOIN products p ON p.id=r.product_id
       WHERE p.seller_id=$1 AND p.store_id=$2 AND r.is_deleted=false AND r.is_approved=true
         AND r.moderation_status='published' AND r.created_at >= NOW() - INTERVAL '30 days'`, [sellerId, storeId]),
    db.query(
      `SELECT COUNT(DISTINCT rc.id)::int n FROM refund_cases rc
       JOIN order_items oi ON oi.id=rc.order_item_id AND oi.seller_id=rc.seller_id
       WHERE oi.store_id=$1 AND oi.seller_id=$2 AND rc.created_at >= $3`, [storeId, sellerId, b.this_start]),
    db.query(
      'SELECT COUNT(DISTINCT buyer_id)::int n FROM shop_follows WHERE store_id=$1', [storeId]),
    db.query(
      'SELECT COALESCE(views,0)::int v FROM stores WHERE id=$1', [storeId]),
    db.query(
      'SELECT COUNT(*)::int n FROM products WHERE store_id=$1 AND is_active AND NOT is_deleted', [storeId]),
    db.query(
      'SELECT is_verified, rating FROM stores WHERE id=$1', [storeId])
  ]);

  const net = value => Math.round(stripFee(+value));
  const rows = prod.rows.map(r => ({
    product: r.name,
    this_month_units: r.this_units,
    this_month_net: net(r.this_gross),
    last_month_units: r.last_units,
    last_month_net: net(r.last_gross)
  }));
  const top = key => [...rows].sort((a, b2) => b2[key] - a[key]).filter(r => r[key] > 0).slice(0, 5);
  const sum = key => rows.reduce((total, row) => total + row[key], 0);

  const data = {
    this_month: { net_sales: sum('this_month_net'), orders: ord.rows[0].this_orders },
    last_month: { net_sales: sum('last_month_net'), orders: ord.rows[0].last_orders },
    top_products_this_month: top('this_month_net').map(({ product, this_month_units, this_month_net }) => ({
      product, units: this_month_units, net_sales: this_month_net
    })),
    top_products_last_month: top('last_month_net').map(({ product, last_month_units, last_month_net }) => ({
      product, units: last_month_units, net_sales: last_month_net
    })),
    low_or_out_of_stock: stock.rows.map(s => ({ product: s.name, stock: s.stock_quantity })),
    reviews_last_30_days: { count: rev.rows[0].n, average: +rev.rows[0].avg || null },
    refund_reports_this_month: ref.rows[0].n,
    followers: fol.rows[0].n,
    store_views_total: vw.rows[0].v,
    active_products: pc.rows[0].n,
    store_verified: st.rows[0].is_verified,
    store_rating: +st.rows[0].rating || null
  };
  digestCache.set(key, { at: Date.now(), data });
  return data;
}

// POST /api/seller/ai/insights
const insights = async (req, res) => {
  const sellerId = req.user.id;
  try {
    const question = clip(req.body.question, 300);
    if (question.length < 3) return sendError(res, 400, 'Ask a question');
    const storeId = req.headers['x-store-id'];
    if (!(await ownsStore(sellerId, storeId))) return sendError(res, 400, 'Valid active store required');

    const now = Date.now();
    if (now - (lastCall.get(sellerId) || 0) < MIN_GAP) return sendError(res, 429, 'Slow down a little');
    lastCall.set(sellerId, now);

    const cacheKey = `${sellerId}:${storeId}:${question.toLowerCase()}`;
    const cached = answerCache.get(cacheKey);
    if (cached && now - cached.at < ANSWER_TTL) {
      return sendSuccess(res, 200, 'Answer ready', { answer: cached.answer, cached: true, quota: req.aiQuota });
    }

    const data = await buildDigest(sellerId, storeId);
    const { json, tokens, provider } = await generateJSON({
      system: INSIGHTS_SYSTEM,
      prompt: JSON.stringify({ question, data, playbook }),
      maxTokens: 500
    });
    const answer = tidy(json?.answer, 700);
    if (!answer) {
      await logUsage(sellerId, 'insights', tokens, 'error');
      return sendError(res, 502, 'Unusable answer, try again');
    }

    answerCache.set(cacheKey, { at: now, answer });
    await logUsage(sellerId, `insights:${provider}`, tokens, 'ok');
    return sendSuccess(res, 200, 'Answer ready', {
      answer, quota: { used: req.aiQuota.used + 1, limit: req.aiQuota.limit }
    });
  } catch (e) {
    await logUsage(sellerId, 'insights', 0, 'error');
    console.error('insights error:', e.message);
    return sendError(res, e.status === 429 ? 429 : 502,
      e.status === 429 ? 'AI is busy, try again in a minute' : 'Could not answer right now');
  }
};

module.exports = { generateListing, getQuota, reviewReply, refundReply, priceAdvice, insights };
