import express from 'express';
import db from '../db.js';
import { authenticate, requireRole, writeAuditLog } from '../auth.js';

const router = express.Router();

const ORDER_STAGES = [
  'Order placed',
  'Seller accepted',
  'Processing',
  'Packed',
  'Shipped',
  'Out for delivery',
  'Delivered',
];

function getSellerStore(userId) {
  return db.prepare('SELECT * FROM stores WHERE owner_id = ?').get(userId);
}

// Public store directory & performance ranking
router.get('/', (req, res) => {
  const stores = db.prepare(`
    SELECT
      s.id, s.slug, s.name, s.description, s.logo_url, s.banner_theme,
      s.is_verified, s.status, s.rating_avg, s.review_count, s.location,
      COUNT(DISTINCT p.id) AS total_products,
      COALESCE(SUM(p.sales_count), 0) AS total_units_sold
    FROM stores s
    LEFT JOIN products p ON p.store_id = s.id AND p.approval_status = 'approved'
    WHERE s.status = 'approved'
    GROUP BY s.id
    ORDER BY s.is_verified DESC, s.rating_avg DESC, total_units_sold DESC
  `).all();
  res.json({ stores });
});

// Public individual storefront (/store/:slug)
router.get('/slug/:slug', (req, res) => {
  const store = db.prepare('SELECT * FROM stores WHERE slug = ?').get(req.params.slug);
  if (!store) return res.status(404).json({ error: 'Storefront not found.' });
  if (store.status === 'suspended') {
    return res.status(403).json({ error: 'This storefront is currently suspended by BGLCart administration.' });
  }

  const products = db.prepare(`
    SELECT p.*, s.slug AS store_slug, s.name AS store_name, s.is_verified AS store_verified, s.rating_avg AS store_rating
    FROM products p
    JOIN stores s ON s.id = p.store_id
    WHERE p.store_id = ? AND p.approval_status = 'approved'
    ORDER BY p.sales_count DESC, p.created_at DESC
  `).all(store.id).map((row) => ({
    ...row,
    specs: (() => { try { return JSON.parse(row.specs_json || '{}'); } catch { return {}; } })(),
    effective_price: Math.round(row.price * (1 - (row.discount_percent || 0) / 100)),
  }));

  const categories = [...new Set(products.map((p) => p.category))];
  const offers = db.prepare('SELECT code, description, discount_type, discount_value, min_order_amount FROM coupons WHERE store_id = ? AND is_active = 1').all(store.id);
  const reviews = db.prepare(`
    SELECT r.*, u.name AS author_name, p.name AS product_name
    FROM reviews r
    JOIN users u ON u.id = r.user_id
    JOIN products p ON p.id = r.product_id
    WHERE r.store_id = ?
    ORDER BY r.created_at DESC
    LIMIT 20
  `).all(store.id);

  let featuredIds = [];
  try { featuredIds = JSON.parse(store.featured_product_ids || '[]'); } catch { featuredIds = []; }

  res.json({
    store: {
      ...store,
      featured_product_ids: featuredIds,
      is_verified: Boolean(store.is_verified),
    },
    products,
    categories,
    offers,
    reviews,
  });
});

// Seller: get own storefront, products, orders, Q&A, analytics & ledger
router.get('/seller/workspace', authenticate, requireRole('seller', 'admin'), (req, res) => {
  const store = getSellerStore(req.user.id);
  if (!store) {
    return res.status(404).json({ error: 'No storefront associated with this account.' });
  }

  const days = Math.min(Math.max(parseInt(req.query.days, 10) || 30, 7), 365);
  const sinceIso = new Date(Date.now() - days * 86400000).toISOString();

  const products = db.prepare('SELECT * FROM products WHERE store_id = ? ORDER BY created_at DESC').all(store.id).map((p) => ({
    ...p,
    specs: (() => { try { return JSON.parse(p.specs_json || '{}'); } catch { return {}; } })(),
    effective_price: Math.round(p.price * (1 - (p.discount_percent || 0) / 100)),
  }));

  const orderItems = db.prepare(`
    SELECT oi.*, o.order_number, o.created_at AS order_date, o.shipping_address_json, u.name AS customer_name, u.email AS customer_email
    FROM order_items oi
    JOIN orders o ON o.id = oi.order_id
    JOIN users u ON u.id = o.customer_id
    WHERE oi.store_id = ?
    ORDER BY o.created_at DESC
  `).all(store.id);

  // Real SQL aggregations from financial_ledger & order_items
  const ledgerSummary = db.prepare(`
    SELECT
      COALESCE(SUM(CASE WHEN entry_type = 'seller_gross' THEN amount ELSE 0 END), 0) AS gross_sales,
      COALESCE(SUM(CASE WHEN entry_type = 'platform_commission' THEN amount ELSE 0 END), 0) AS platform_commission,
      COALESCE(SUM(CASE WHEN entry_type = 'seller_net' THEN amount ELSE 0 END), 0) AS net_earnings,
      COALESCE(SUM(CASE WHEN entry_type = 'seller_discount' THEN amount ELSE 0 END), 0) AS seller_discounts,
      COALESCE(SUM(CASE WHEN entry_type = 'refund' THEN amount ELSE 0 END), 0) AS refunds,
      COALESCE(SUM(CASE WHEN entry_type = 'payout' THEN amount ELSE 0 END), 0) AS total_paid_out
    FROM financial_ledger
    WHERE store_id = ? AND created_at >= ?
  `).get(store.id, sinceIso);

  const lifetimeBalance = db.prepare(`
    SELECT
      COALESCE(SUM(CASE WHEN entry_type = 'seller_net' THEN amount ELSE 0 END), 0) -
      COALESCE(SUM(CASE WHEN entry_type = 'refund' THEN amount ELSE 0 END), 0) -
      COALESCE(SUM(CASE WHEN entry_type = 'payout' THEN amount ELSE 0 END), 0) AS available_balance
    FROM financial_ledger
    WHERE store_id = ?
  `).get(store.id);

  const orderMetrics = db.prepare(`
    SELECT
      COUNT(DISTINCT order_id) AS total_orders,
      SUM(CASE WHEN status = 'Cancelled' THEN 1 ELSE 0 END) AS cancelled_items,
      COUNT(*) AS total_items,
      COALESCE(AVG(line_total), 0) AS avg_order_value
    FROM order_items
    WHERE store_id = ? AND updated_at >= ?
  `).get(store.id, sinceIso);

  const dailySales = db.prepare(`
    SELECT
      substr(created_at, 1, 10) AS day,
      COALESCE(SUM(CASE WHEN entry_type = 'seller_gross' THEN amount ELSE 0 END), 0) AS gross,
      COALESCE(SUM(CASE WHEN entry_type = 'seller_net' THEN amount ELSE 0 END), 0) AS net
    FROM financial_ledger
    WHERE store_id = ? AND created_at >= ?
    GROUP BY substr(created_at, 1, 10)
    ORDER BY day ASC
  `).all(store.id, sinceIso);

  const bestSelling = [...products].sort((a, b) => b.sales_count - a.sales_count).slice(0, 5);
  const worstPerforming = [...products].sort((a, b) => a.sales_count - b.sales_count).slice(0, 5);
  const lowStock = products.filter((p) => p.stock <= 5);

  const reviews = db.prepare(`
    SELECT r.*, u.name AS author_name, p.name AS product_name
    FROM reviews r
    JOIN users u ON u.id = r.user_id
    JOIN products p ON p.id = r.product_id
    WHERE r.store_id = ?
    ORDER BY r.created_at DESC
  `).all(store.id);

  const pendingQa = db.prepare(`
    SELECT q.*, p.name AS product_name, u.name AS asker_name
    FROM product_qa q
    JOIN products p ON p.id = q.product_id
    JOIN users u ON u.id = q.user_id
    WHERE p.store_id = ?
    ORDER BY q.answer IS NULL DESC, q.created_at DESC
  `).all(store.id);

  const payouts = db.prepare('SELECT * FROM seller_payouts WHERE store_id = ? ORDER BY created_at DESC').all(store.id);
  const ledgerRows = db.prepare('SELECT * FROM financial_ledger WHERE store_id = ? ORDER BY created_at DESC LIMIT 40').all(store.id);

  const cancellationRate = orderMetrics.total_items > 0
    ? Math.round((orderMetrics.cancelled_items / orderMetrics.total_items) * 1000) / 10
    : 0;

  res.json({
    store: {
      ...store,
      is_verified: Boolean(store.is_verified),
      featured_product_ids: (() => { try { return JSON.parse(store.featured_product_ids || '[]'); } catch { return []; } })(),
    },
    analytics: {
      days,
      grossSales: ledgerSummary.gross_sales,
      netEarnings: ledgerSummary.net_earnings,
      platformCommission: ledgerSummary.platform_commission,
      sellerDiscounts: ledgerSummary.seller_discounts,
      refunds: ledgerSummary.refunds,
      totalPaidOut: ledgerSummary.total_paid_out,
      availablePayoutBalance: Math.max(0, Math.round((lifetimeBalance.available_balance || 0) * 100) / 100),
      totalOrders: orderMetrics.total_orders || 0,
      avgOrderValue: Math.round(orderMetrics.avg_order_value || 0),
      cancellationRate,
      dailySales,
      bestSelling,
      worstPerforming,
      lowStock,
    },
    products,
    orderItems,
    reviews,
    pendingQa,
    payouts,
    ledger: ledgerRows,
    stages: ORDER_STAGES,
  });
});

// Seller: customize storefront
router.put('/seller/storefront', authenticate, requireRole('seller', 'admin'), (req, res) => {
  const store = getSellerStore(req.user.id);
  if (!store) return res.status(404).json({ error: 'Storefront not found.' });

  const { name, description, bannerTheme, contactEmail, contactPhone, location, featuredProductIds } = req.body || {};
  db.prepare(`
    UPDATE stores
    SET name = ?, description = ?, banner_theme = ?, contact_email = ?, contact_phone = ?, location = ?, featured_product_ids = ?
    WHERE id = ?
  `).run(
    String(name || store.name).trim(),
    String(description || store.description).trim(),
    String(bannerTheme || store.banner_theme),
    String(contactEmail || store.contact_email || ''),
    String(contactPhone || store.contact_phone || ''),
    String(location || store.location || ''),
    JSON.stringify(Array.isArray(featuredProductIds) ? featuredProductIds : []),
    store.id
  );
  writeAuditLog(req.user, 'STOREFRONT_UPDATED', 'store', store.id);
  res.json({ updated: true });
});

// Seller: create or update product
router.post('/seller/products', authenticate, requireRole('seller', 'admin'), (req, res) => {
  const store = getSellerStore(req.user.id);
  if (!store) return res.status(404).json({ error: 'Storefront not found.' });
  if (store.status === 'suspended') return res.status(403).json({ error: 'Storefront is suspended.' });

  const { name, brand, category, description, price, discountPercent, stock, warranty, deliveryInfo, specs, visualVariant } = req.body || {};
  if (!name || !brand || !category || !price) {
    return res.status(400).json({ error: 'Product name, brand, category, and price are required.' });
  }

  const cleanSlug = `${String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${Date.now().toString(36)}`;
  const approvalStatus = store.is_verified ? 'approved' : 'pending';

  const info = db.prepare(`
    INSERT INTO products (
      store_id, slug, name, brand, category, description, price, discount_percent, stock,
      warranty, delivery_info, specs_json, visual_variant, approval_status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    store.id,
    cleanSlug,
    String(name).trim(),
    String(brand).trim(),
    String(category).trim(),
    String(description || '').trim(),
    Math.max(1, Number(price)),
    Math.min(90, Math.max(0, Number(discountPercent || 0))),
    Math.max(0, parseInt(stock, 10) || 10),
    String(warranty || '1 Year Official Manufacturer Warranty'),
    String(deliveryInfo || 'Express 2-4 Business Days'),
    JSON.stringify(specs || {}),
    String(visualVariant || 'hardware'),
    approvalStatus
  );

  writeAuditLog(req.user, 'PRODUCT_CREATED', 'product', info.lastInsertRowid, { approvalStatus });
  res.status(201).json({ id: info.lastInsertRowid, approvalStatus });
});

router.put('/seller/products/:id', authenticate, requireRole('seller', 'admin'), (req, res) => {
  const store = getSellerStore(req.user.id);
  const productId = parseInt(req.params.id, 10);
  const product = db.prepare('SELECT * FROM products WHERE id = ? AND store_id = ?').get(productId, store?.id);
  if (!product) return res.status(404).json({ error: 'Product not found in your store.' });

  const { price, discountPercent, stock } = req.body || {};
  const newPrice = price !== undefined ? Math.max(1, Number(price)) : product.price;
  const newDiscount = discountPercent !== undefined ? Math.min(90, Math.max(0, Number(discountPercent))) : product.discount_percent;
  const newStock = stock !== undefined ? Math.max(0, parseInt(stock, 10)) : product.stock;

  const oldEffective = Math.round(product.price * (1 - (product.discount_percent || 0) / 100));
  const newEffective = Math.round(newPrice * (1 - newDiscount / 100));

  const tx = db.transaction(() => {
    db.prepare('UPDATE products SET price = ?, discount_percent = ?, stock = ? WHERE id = ?').run(newPrice, newDiscount, newStock, productId);

    // Price-drop notifications
    if (newEffective < oldEffective) {
      const subs = db.prepare("SELECT id, user_id FROM alerts_subscriptions WHERE product_id = ? AND alert_type = 'price_drop' AND notified = 0").all(productId);
      for (const s of subs) {
        db.prepare(`
          INSERT INTO notifications (user_id, title, message, type, link_view)
          VALUES (?, ?, ?, 'alert', 'marketplace')
        `).run(s.user_id, `Price Drop: ${product.name}`, `${product.name} dropped from ₹${oldEffective.toLocaleString('en-IN')} to ₹${newEffective.toLocaleString('en-IN')}.`);
        db.prepare('UPDATE alerts_subscriptions SET notified = 1 WHERE id = ?').run(s.id);
      }
    }

    // Back-in-stock notifications
    if (product.stock === 0 && newStock > 0) {
      const subs = db.prepare("SELECT id, user_id FROM alerts_subscriptions WHERE product_id = ? AND alert_type = 'back_in_stock' AND notified = 0").all(productId);
      for (const s of subs) {
        db.prepare(`
          INSERT INTO notifications (user_id, title, message, type, link_view)
          VALUES (?, ?, ?, 'alert', 'marketplace')
        `).run(s.user_id, `Back in Stock: ${product.name}`, `${product.name} is back in stock (${newStock} units ready to ship).`);
        db.prepare('UPDATE alerts_subscriptions SET notified = 1 WHERE id = ?').run(s.id);
      }
    }
  });

  tx();
  res.json({ updated: true });
});

// Seller: advance order tracking stage
router.post('/seller/order-items/:id/advance', authenticate, requireRole('seller', 'admin'), (req, res) => {
  const store = getSellerStore(req.user.id);
  const itemId = parseInt(req.params.id, 10);
  const { status, note, deliveryPartner, estimatedDelivery } = req.body || {};

  if (!ORDER_STAGES.includes(status)) {
    return res.status(400).json({ error: 'Invalid order tracking stage.' });
  }

  const item = db.prepare(`
    SELECT oi.*, o.customer_id, o.order_number
    FROM order_items oi
    JOIN orders o ON o.id = oi.order_id
    WHERE oi.id = ? AND oi.store_id = ?
  `).get(itemId, store?.id);

  if (!item) return res.status(404).json({ error: 'Order item not found for your storefront.' });
  if (item.status === 'Cancelled') return res.status(400).json({ error: 'Cancelled order items cannot be advanced.' });

  const tx = db.transaction(() => {
    db.prepare(`
      UPDATE order_items
      SET status = ?, delivery_partner = ?, estimated_delivery = ?, updated_at = datetime('now')
      WHERE id = ?
    `).run(status, deliveryPartner || item.delivery_partner, estimatedDelivery || item.estimated_delivery, itemId);

    db.prepare(`
      INSERT INTO order_tracking_history (order_item_id, status, note, updated_by)
      VALUES (?, ?, ?, ?)
    `).run(itemId, status, String(note || `Order moved to ${status} by ${store.name}.`), store.name);

    db.prepare('UPDATE orders SET status = ? WHERE id = ?').run(status, item.order_id);

    // Notify customer on key stage transitions
    db.prepare(`
      INSERT INTO notifications (user_id, title, message, type, link_view)
      VALUES (?, ?, ?, 'order', 'track')
    `).run(
      item.customer_id,
      `Order ${item.order_number}: ${status}`,
      `${item.product_name} is now "${status}" via ${deliveryPartner || item.delivery_partner} (Tracking ${item.tracking_id}).`
    );
  });

  tx();
  writeAuditLog(req.user, 'ORDER_STAGE_UPDATED', 'order_item', itemId, { status });
  res.json({ updated: true, status });
});

// Seller: answer product Q&A
router.post('/seller/qa/:id/answer', authenticate, requireRole('seller', 'admin'), (req, res) => {
  const store = getSellerStore(req.user.id);
  const qaId = parseInt(req.params.id, 10);
  const { answer } = req.body || {};
  if (!answer || String(answer).trim().length < 2) {
    return res.status(400).json({ error: 'Answer text is required.' });
  }
  const qa = db.prepare(`
    SELECT q.id, p.store_id FROM product_qa q JOIN products p ON p.id = q.product_id WHERE q.id = ?
  `).get(qaId);
  if (!qa || qa.store_id !== store?.id) return res.status(404).json({ error: 'Question not found for your store.' });

  db.prepare('UPDATE product_qa SET answer = ?, answered_by = ? WHERE id = ?').run(String(answer).trim(), `${store.name} (Verified Seller)`, qaId);
  res.json({ answered: true });
});

// Seller: request payout
router.post('/seller/payouts', authenticate, requireRole('seller', 'admin'), (req, res) => {
  const store = getSellerStore(req.user.id);
  if (!store) return res.status(404).json({ error: 'Storefront not found.' });

  const requestedAmount = Number(req.body?.amount || 0);
  if (!requestedAmount || requestedAmount < 500) {
    return res.status(400).json({ error: 'Minimum payout request is ₹500.' });
  }

  const bal = db.prepare(`
    SELECT
      COALESCE(SUM(CASE WHEN entry_type = 'seller_net' THEN amount ELSE 0 END), 0) -
      COALESCE(SUM(CASE WHEN entry_type = 'refund' THEN amount ELSE 0 END), 0) -
      COALESCE(SUM(CASE WHEN entry_type = 'payout' THEN amount ELSE 0 END), 0) AS available
    FROM financial_ledger
    WHERE store_id = ?
  `).get(store.id).available || 0;

  const pendingPayouts = db.prepare("SELECT COALESCE(SUM(amount), 0) AS pending FROM seller_payouts WHERE store_id = ? AND status IN ('requested', 'approved')").get(store.id).pending || 0;
  const withdrawable = Math.max(0, bal - pendingPayouts);

  if (requestedAmount > withdrawable) {
    return res.status(400).json({ error: `Requested amount exceeds withdrawable net balance (₹${withdrawable.toLocaleString('en-IN')}).` });
  }

  const ref = `PAY-BGL-${Date.now().toString().slice(-6)}`;
  const info = db.prepare(`
    INSERT INTO seller_payouts (store_id, amount, status, reference_code, note)
    VALUES (?, ?, 'requested', ?, ?)
  `).run(store.id, requestedAmount, ref, String(req.body?.note || 'Seller payout request'));

  writeAuditLog(req.user, 'PAYOUT_REQUESTED', 'seller_payout', info.lastInsertRowid, { amount: requestedAmount });
  res.status(201).json({ id: info.lastInsertRowid, referenceCode: ref });
});

export default router;
