const db = require('../config/db');

let catCache = { at: 0, rows: [] };

async function getCategories() {
  if (Date.now() - catCache.at < 30 * 60e3) return catCache.rows;
  const r = await db.query(
    `SELECT id, name FROM categories
     WHERE is_active = true AND is_deleted = false
     ORDER BY name`
  );
  catCache = { at: Date.now(), rows: r.rows };
  return r.rows;
}

const num = value => (Number.isFinite(+value) && +value > 0 ? +value : null);
const like = value => `%${String(value).replace(/[\\%_]/g, '\\$&')}%`;

async function searchProducts(filters, limit = 12) {
  const params = [];
  const add = value => {
    params.push(value);
    return `$${params.length}`;
  };
  const where = [
    'p.is_active = true',
    'p.is_deleted = false',
    'COALESCE(p.admin_disabled, false) = false',
    'p.stock_quantity > 0',
    '(s.id IS NULL OR (s.is_active = true AND s.is_deleted = false))',
    `NOT EXISTS (
      SELECT 1 FROM users u
      WHERE u.id=p.seller_id AND u.is_suspended = true
        AND (u.suspended_until IS NULL OR u.suspended_until > NOW())
    )`
  ];

  if (filters.category_id) where.push(`p.category_id = ${add(filters.category_id)}`);
  if (num(filters.min_price)) where.push(`p.price >= ${add(num(filters.min_price))}`);
  if (num(filters.max_price)) where.push(`p.price <= ${add(num(filters.max_price))}`);
  if (filters.condition) {
    where.push(
      `COALESCE(p.category_meta->>'condition', p.dynamic_fields->>'condition') ILIKE ${add(like(filters.condition))}`
    );
  }
  if (filters.location) {
    const location = add(like(filters.location));
    where.push(`(p.vendor_location ILIKE ${location} OR s.business_address ILIKE ${location})`);
  }

  const keywords = (filters.keywords || []).slice(0, 6);
  const scoreParts = keywords.map(keyword => {
    const pattern = add(like(keyword));
    return `(CASE WHEN p.name ILIKE ${pattern} THEN 3 ELSE 0 END
      + CASE WHEN p.description ILIKE ${pattern}
              OR c.name ILIKE ${pattern}
              OR sc.name ILIKE ${pattern} THEN 1 ELSE 0 END)`;
  });
  const score = scoreParts.length ? scoreParts.join(' + ') : '0';
  if (scoreParts.length) where.push(`(${score}) > 0`);

  const order = {
    price_asc: 'p.price ASC',
    price_desc: 'p.price DESC',
    rating: 'rating DESC NULLS LAST, reviews DESC'
  }[filters.sort] || 'score DESC, rating DESC NULLS LAST';

  const { rows } = await db.query(
    `SELECT p.id, p.name, p.price, p.stock_quantity, p.main_image_url, p.seller_id, p.store_id,
            p.vendor_location, p.color, p.size, p.variants, p.category_meta, p.dynamic_fields,
            LEFT(COALESCE(p.description,''), 200) AS description,
            COALESCE(c.name,'') AS category, s.business_name AS store, s.is_verified,
            (${score}) AS score,
            (SELECT ROUND(AVG(r.rating),1) FROM reviews r
             WHERE r.product_id=p.id AND r.is_deleted=false
               AND r.is_approved=true AND r.moderation_status='published') AS rating,
            (SELECT COUNT(*) FROM reviews r
             WHERE r.product_id=p.id AND r.is_deleted=false
               AND r.is_approved=true AND r.moderation_status='published')::int AS reviews
     FROM products p
     LEFT JOIN categories c ON c.id=p.category_id
     LEFT JOIN subcategories sc ON sc.id=p.subcategory_id
     LEFT JOIN stores s ON s.id=p.store_id
     WHERE ${where.join(' AND ')}
     ORDER BY ${order}
     LIMIT ${limit}`,
    params
  );
  return rows;
}

async function referenceBand(name) {
  const r = await db.query(
    `SELECT price, category_id FROM products
     WHERE is_active=true AND is_deleted=false AND COALESCE(admin_disabled,false)=false
       AND name ILIKE $1
     ORDER BY created_at DESC LIMIT 1`,
    [`%${name}%`]
  );
  if (!r.rows[0]) return null;
  const price = +r.rows[0].price;
  return {
    category_id: r.rows[0].category_id,
    min_price: Math.round(price * 0.9),
    max_price: Math.round(price * 1.6)
  };
}

const needsOptions = product => {
  const count = value => {
    try {
      const parsed = typeof value === 'string' ? JSON.parse(value) : value;
      return Array.isArray(parsed) ? parsed.length : (parsed ? 1 : 0);
    } catch {
      return String(value || '').trim() ? 1 : 0;
    }
  };
  const meta = { ...(product.category_meta || {}), ...(product.dynamic_fields || {}) };
  return count(product.variants) > 0
    || count(product.color) > 0
    || count(product.size) > 0
    || ['size', 'color', 'storage', 'gender'].some(key => count(meta[key]) > 0);
};

module.exports = { getCategories, searchProducts, referenceBand, needsOptions };
