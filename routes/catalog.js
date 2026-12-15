import express from 'express';
import db from '../db.js';
import { authenticate, optionalAuth, writeAuditLog } from '../auth.js';

const router = express.Router();

function enrichProduct(row) {
  if (!row) return null;
  let specs = {};
  try {
    specs = JSON.parse(row.specs_json || '{}');
  } catch {
    specs = {};
  }
  const discountPercent = Number(row.discount_percent || 0);
  const effectivePrice = Math.round(row.price * (1 - discountPercent / 100));
  return {
    id: row.id,
    store_id: row.store_id,
    store_slug: row.store_slug,
    store_name: row.store_name,
    store_verified: Boolean(row.store_verified),
    store_rating: row.store_rating,
    slug: row.slug,
    name: row.name,
    brand: row.brand,
    category: row.category,
    description: row.description,
    price: row.price,
    discount_percent: discountPercent,
    effective_price: effectivePrice,
    stock: row.stock,
    warranty: row.warranty,
    delivery_info: row.delivery_info,
    specs,
    image_url: row.image_url,
    visual_variant: row.visual_variant,
    is_trending: Boolean(row.is_trending),
    is_flash_sale: Boolean(row.is_flash_sale),
    flash_sale_ends_at: row.flash_sale_ends_at,
    rating_avg: row.rating_avg,
    review_count: row.review_count,
    sales_count: row.sales_count,
    approval_status: row.approval_status,
    created_at: row.created_at,
  };
}

router.get('/products', (req, res) => {
  const { q, category, minPrice, maxPrice, storeSlug, filter, sort } = req.query;
  const conditions = ["p.approval_status = 'approved'", "s.status = 'approved'"];
  const params = [];

  if (q && String(q).trim()) {
    const term = `%${String(q).trim()}%`;
    conditions.push('(p.name LIKE ? OR p.brand LIKE ? OR p.category LIKE ? OR p.description LIKE ? OR s.name LIKE ?)');
    params.push(term, term, term, term, term);
  }
  if (category && category !== 'All') {
    conditions.push('p.category = ?');
    params.push(String(category));
  }
  if (storeSlug) {
    conditions.push('s.slug = ?');
    params.push(String(storeSlug));
  }
  if (minPrice !== undefined && minPrice !== '') {
    conditions.push('(p.price * (1 - p.discount_percent / 100.0)) >= ?');
    params.push(Number(minPrice));
  }
  if (maxPrice !== undefined && maxPrice !== '') {
    conditions.push('(p.price * (1 - p.discount_percent / 100.0)) <= ?');
    params.push(Number(maxPrice));
  }
  if (filter === 'flash') {
    conditions.push('p.is_flash_sale = 1');
  } else if (filter === 'trending') {
    conditions.push('p.is_trending = 1');
  } else if (filter === 'bestsellers') {
    conditions.push('p.sales_count > 0');
  }

  let orderBy = 'p.is_trending DESC, p.sales_count DESC';
  if (sort === 'price_asc') orderBy = '(p.price * (1 - p.discount_percent / 100.0)) ASC';
  else if (sort === 'price_desc') orderBy = '(p.price * (1 - p.discount_percent / 100.0)) DESC';
  else if (sort === 'newest') orderBy = 'p.created_at DESC, p.id DESC';
  else if (sort === 'rating') orderBy = 'p.rating_avg DESC';
  else if (sort === 'bestsellers') orderBy = 'p.sales_count DESC';

  const sql = `
    SELECT p.*, s.slug AS store_slug, s.name AS store_name, s.is_verified AS store_verified, s.rating_avg AS store_rating
    FROM products p
    JOIN stores s ON s.id = p.store_id
    WHERE ${conditions.join(' AND ')}
    ORDER BY ${orderBy}
  `;

  const rows = db.prepare(sql).all(...params);
  const categories = db.prepare("SELECT DISTINCT category FROM products WHERE approval_status = 'approved' ORDER BY category").all().map((r) => r.category);
  const banners = db.prepare('SELECT * FROM banners WHERE is_active = 1 ORDER BY priority ASC').all();
  const activeCoupons = db.prepare("SELECT code, description, discount_type, discount_value, min_order_amount, funded_by, store_id FROM coupons WHERE is_active = 1 AND used_count < max_uses").all();

  res.json({
    products: rows.map(enrichProduct),
    categories,
    banners,
    coupons: activeCoupons,
  });
});

router.get('/products/:slug', optionalAuth, (req, res) => {
  const row = db.prepare(`
    SELECT p.*, s.slug AS store_slug, s.name AS store_name, s.is_verified AS store_verified, s.rating_avg AS store_rating, s.location AS store_location
    FROM products p
    JOIN stores s ON s.id = p.store_id
    WHERE p.slug = ?
  `).get(req.params.slug);

  if (!row) {
    return res.status(404).json({ error: 'Product not found.' });
  }

  const reviews = db.prepare(`
    SELECT r.*, u.name AS author_name
    FROM reviews r
    JOIN users u ON u.id = r.user_id
    WHERE r.product_id = ?
    ORDER BY r.created_at DESC
  `).all(row.id);

  const qa = db.prepare(`
    SELECT q.*, u.name AS asker_name
    FROM product_qa q
    JOIN users u ON u.id = q.user_id
    WHERE q.product_id = ?
    ORDER BY q.created_at DESC
  `).all(row.id);

  const related = db.prepare(`
    SELECT p.*, s.slug AS store_slug, s.name AS store_name, s.is_verified AS store_verified, s.rating_avg AS store_rating
    FROM products p
    JOIN stores s ON s.id = p.store_id
    WHERE p.category = ? AND p.id != ? AND p.approval_status = 'approved' AND s.status = 'approved'
    LIMIT 3
  `).all(row.category, row.id).map(enrichProduct);

  let userAlerts = [];
  if (req.user) {
    userAlerts = db.prepare('SELECT alert_type FROM alerts_subscriptions WHERE user_id = ? AND product_id = ?').all(req.user.id, row.id).map((a) => a.alert_type);
  }

  res.json({
    product: enrichProduct(row),
    reviews,
    qa,
    related,
    userAlerts,
  });
});

router.get('/compare', (req, res) => {
  const idsRaw = String(req.query.ids || '');
  const ids = idsRaw.split(',').map((n) => parseInt(n, 10)).filter((n) => Number.isInteger(n) && n > 0).slice(0, 4);
  if (ids.length === 0) {
    return res.json({ products: [] });
  }
  const placeholders = ids.map(() => '?').join(',');
  const rows = db.prepare(`
    SELECT p.*, s.slug AS store_slug, s.name AS store_name, s.is_verified AS store_verified, s.rating_avg AS store_rating
    FROM products p
    JOIN stores s ON s.id = p.store_id
    WHERE p.id IN (${placeholders}) AND p.approval_status = 'approved'
  `).all(...ids);
  res.json({ products: rows.map(enrichProduct) });
});

router.post('/products/:id/reviews', authenticate, (req, res) => {
  const productId = parseInt(req.params.id, 10);
  const { rating, title, comment } = req.body || {};
  const numericRating = parseInt(rating, 10);

  if (!numericRating || numericRating < 1 || numericRating > 5 || !title || !comment) {
    return res.status(400).json({ error: 'Rating (1-5), title, and review comment are required.' });
  }

  const product = db.prepare('SELECT id, store_id, name FROM products WHERE id = ?').get(productId);
  if (!product) return res.status(404).json({ error: 'Product not found.' });

  const existing = db.prepare('SELECT id FROM reviews WHERE user_id = ? AND product_id = ?').get(req.user.id, productId);
  if (existing) {
    return res.status(409).json({ error: 'You have already reviewed this product. Duplicate reward claims are prevented.' });
  }

  const verifiedPurchase = db.prepare(`
    SELECT oi.id
    FROM order_items oi
    JOIN orders o ON o.id = oi.order_id
    WHERE o.customer_id = ? AND oi.product_id = ? AND oi.status != 'Cancelled'
    LIMIT 1
  `).get(req.user.id, productId);

  const tx = db.transaction(() => {
    const cfg = db.prepare('SELECT review_bonus_points FROM rewards_config WHERE id = 1').get();
    const bonus = verifiedPurchase ? (cfg?.review_bonus_points ?? 50) : 0;

    const rev = db.prepare(`
      INSERT INTO reviews (user_id, product_id, store_id, rating, title, comment, is_verified_purchase, reward_claimed)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(req.user.id, productId, product.store_id, numericRating, String(title).trim(), String(comment).trim(), verifiedPurchase ? 1 : 0, bonus > 0 ? 1 : 0);

    const stats = db.prepare('SELECT AVG(rating) AS avg_r, COUNT(*) AS cnt FROM reviews WHERE product_id = ?').get(productId);
    db.prepare('UPDATE products SET rating_avg = ?, review_count = ? WHERE id = ?').run(Math.round((stats.avg_r || numericRating) * 10) / 10, stats.cnt, productId);

    const storeStats = db.prepare('SELECT AVG(rating) AS avg_r, COUNT(*) AS cnt FROM reviews WHERE store_id = ?').get(product.store_id);
    db.prepare('UPDATE stores SET rating_avg = ?, review_count = ? WHERE id = ?').run(Math.round((storeStats.avg_r || numericRating) * 10) / 10, storeStats.cnt, product.store_id);

    if (bonus > 0) {
      db.prepare('UPDATE users SET loyalty_points = loyalty_points + ?, lifetime_points = lifetime_points + ? WHERE id = ?').run(bonus, bonus, req.user.id);
      db.prepare(`
        INSERT INTO rewards_ledger (user_id, points_delta, type, reference_id, description)
        VALUES (?, ?, 'review_bonus', ?, ?)
      `).run(req.user.id, bonus, `REV-${rev.lastInsertRowid}`, `Verified review bonus for ${product.name}`);
    }

    return { reviewId: rev.lastInsertRowid, pointsAwarded: bonus, verified: Boolean(verifiedPurchase) };
  });

  const result = tx();
  writeAuditLog(req.user, 'REVIEW_CREATED', 'product', productId, result);
  res.status(201).json(result);
});

router.post('/products/:id/qa', authenticate, (req, res) => {
  const productId = parseInt(req.params.id, 10);
  const { question } = req.body || {};
  if (!question || String(question).trim().length < 5) {
    return res.status(400).json({ error: 'Please enter a clear question (at least 5 characters).' });
  }
  const product = db.prepare('SELECT id FROM products WHERE id = ?').get(productId);
  if (!product) return res.status(404).json({ error: 'Product not found.' });

  const info = db.prepare('INSERT INTO product_qa (product_id, user_id, question) VALUES (?, ?, ?)').run(productId, req.user.id, String(question).trim());
  res.status(201).json({ id: info.lastInsertRowid });
});

router.post('/products/:id/alerts', authenticate, (req, res) => {
  const productId = parseInt(req.params.id, 10);
  const { alertType } = req.body || {};
  if (!['price_drop', 'back_in_stock'].includes(alertType)) {
    return res.status(400).json({ error: 'Invalid alert type.' });
  }
  const product = db.prepare('SELECT id, price, discount_percent FROM products WHERE id = ?').get(productId);
  if (!product) return res.status(404).json({ error: 'Product not found.' });

  const currentEffective = Math.round(product.price * (1 - (product.discount_percent || 0) / 100));
  db.prepare(`
    INSERT OR IGNORE INTO alerts_subscriptions (user_id, product_id, alert_type, target_price)
    VALUES (?, ?, ?, ?)
  `).run(req.user.id, productId, alertType, currentEffective);

  res.json({ subscribed: true, alertType });
});

export default router;
