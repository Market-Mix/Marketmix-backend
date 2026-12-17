const router = require('express').Router();
const db = require('../config/db');
const { sendSuccess, sendError } = require('../utils/response');
const { isFlashSaleActive } = require('../utils/flashSaleHelper');

let cache = { at: 0, data: null };
const TTL = 30000;
const OK = `p.is_active AND NOT p.is_deleted AND COALESCE(p.admin_disabled,false)=false AND p.stock_quantity>0
  AND NOT EXISTS (SELECT 1 FROM users u WHERE u.id=p.seller_id AND u.is_suspended AND (u.suspended_until IS NULL OR u.suspended_until>NOW()))`;
const COLS = `p.id,p.name,p.price,p.discount_price,p.main_image_url,p.stock_quantity,p.category_id,
  COALESCE(c.name,'Uncategorized') AS category_name,p."flash start" AS flash_start,p."flash end" AS flash_end`;

const shape = p => {
  const flash = isFlashSaleActive(p.flash_start, p.flash_end), price = +p.price, dp = p.discount_price ? +p.discount_price : null;
  const sale = flash && dp && dp < price;
  return { id: p.id, name: p.name, image: p.main_image_url, categoryId: p.category_id, category: p.category_name,
    price: sale ? dp : price, oldPrice: sale ? price : null, flashEnd: flash ? p.flash_end : null, onFlash: !!flash };
};
const prods = (join, where, order, limit = 12) => db.query(
  `SELECT ${COLS} FROM products p LEFT JOIN categories c ON c.id=p.category_id ${join} WHERE ${OK} ${where} ORDER BY ${order} LIMIT ${limit}`
).then(r => r.rows.map(shape));

async function heroSlides() {
  const b = (await db.query(`SELECT title,image_url,link_url FROM cms_banners WHERE location='homepage_hero' AND NOT is_deleted AND is_active
    AND (starts_at IS NULL OR starts_at<=NOW()) AND (ends_at IS NULL OR ends_at>=NOW()) ORDER BY sort_order,created_at DESC LIMIT 10`)).rows;
  if (b.length) return b.map(x => ({ image: x.image_url, title: x.title, href: x.link_url }));
  return (await prods('', '', 'p.created_at DESC', 3)).map(p => ({ image: p.image, title: p.name, href: `product.html?id=${p.id}` }));
}

router.get('/', async (req, res) => {
  try {
    if (cache.data && Date.now() - cache.at < TTL) return sendSuccess(res, 200, 'Home', cache.data);
    const secs = (await db.query(`SELECT key,is_enabled FROM cms_sections ORDER BY sort_order`)).rows;
    const sections = Object.fromEntries(secs.map(s => [s.key, s.is_enabled])), order = secs.map(s => s.key);
    const on = k => sections[k] !== false, none = Promise.resolve([]);
    const [hero, flash, bestSellers, newArrivals, recommended, categories, blog] = await Promise.all([
      on('hero') ? heroSlides() : none,
      on('flash_sales') ? prods('', `AND p."flash start"<=NOW() AND p."flash end">=NOW()`, 'p."flash end" ASC', 20) : none,
      on('best_selling') ? prods(`LEFT JOIN (SELECT oi.product_id, SUM(oi.quantity) units FROM order_items oi JOIN orders o ON o.id=oi.order_id
        WHERE o.payment_status='paid' GROUP BY 1) s ON s.product_id=p.id`, '', 'COALESCE(s.units,0) DESC, p.created_at DESC') : none,
      on('new_arrivals') ? prods('', '', 'p.created_at DESC') : none,
      on('recommended') ? prods('', '', 'RANDOM()') : none,
      on('categories') ? db.query(`SELECT id,name,product_count FROM categories WHERE is_active AND NOT is_deleted ORDER BY name`).then(r => r.rows) : none,
      on('blog') ? db.query(`SELECT title,slug,excerpt,cover_image_url,author_name,COALESCE(published_at,created_at) AS published_at FROM blog_posts
        WHERE (status='published' OR (status='scheduled' AND published_at<=NOW())) AND NOT is_deleted ORDER BY 6 DESC LIMIT 8`).then(r => r.rows) : none,
    ]);
    cache = { at: Date.now(), data: { sections, order, hero, flash, bestSellers, newArrivals, recommended, categories, blog } };
    return sendSuccess(res, 200, 'Home', cache.data);
  } catch (e) { console.error('home:', e.message); return sendError(res, 500, 'Error loading home', e.message); }
});
router.bust = () => { cache = { at: 0, data: null }; };
module.exports = router;
