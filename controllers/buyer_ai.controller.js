const db = require('../config/db');
const { sendSuccess, sendError } = require('../utils/response');
const { generateJSON } = require('../services/ai.service');
const { BUYER_INTENT_SYSTEM, BUYER_RECOMMEND_SYSTEM } = require('../ai/prompts');
const { getCategories, searchProducts, referenceBand, needsOptions } = require('../services/buyerAiTools');

const clip = (value, length) => String(value || '').trim().slice(0, length);
const lastCall = new Map();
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
    if (Date.now() - (lastCall.get(uid) || 0) < 2500) return sendError(res, 429, 'Slow down a little');
    lastCall.set(uid, Date.now());

    const categories = await getCategories();
    const previousFilters =
      req.body.prev_filters && typeof req.body.prev_filters === 'object'
        ? req.body.prev_filters
        : null;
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
    return sendSuccess(res, 200, 'ok', {
      summary: clip(recommendation.json?.summary, 250),
      products: picks,
      filters,
      quota: { used: req.aiQuota.used + 1, limit: req.aiQuota.limit }
    });
  } catch (error) {
    await logUsage(uid, 'buyer_assistant', 0, 'error');
    console.error('buyer assistant error:', error.message);
    return sendError(
      res,
      error.status === 429 ? 429 : 502,
      error.status === 429 ? 'AI is busy, try again in a minute' : 'Could not search right now',
      error.status === 429 ? null : error.message
    );
  }
};

module.exports = { assistant };
