import express from 'express';
import db from '../db.js';
import { authenticate, requireRole, writeAuditLog } from '../auth.js';

const router = express.Router();

router.use(authenticate, requireRole('admin'));

router.get('/overview', (req, res) => {
  const revenue = db.prepare(`
    SELECT
      COALESCE(SUM(CASE WHEN entry_type = 'customer_payment' THEN amount ELSE 0 END), 0) AS customer_payments,
      COALESCE(SUM(CASE WHEN entry_type = 'order_amount' THEN amount ELSE 0 END), 0) AS gross_order_value,
      COALESCE(SUM(CASE WHEN entry_type = 'platform_commission' THEN amount ELSE 0 END), 0) AS platform_commission,
      COALESCE(SUM(CASE WHEN entry_type = 'platform_discount' THEN amount ELSE 0 END), 0) AS platform_discounts,
      COALESCE(SUM(CASE WHEN entry_type = 'seller_discount' THEN amount ELSE 0 END), 0) AS seller_discounts,
      COALESCE(SUM(CASE WHEN entry_type = 'seller_net' THEN amount ELSE 0 END), 0) AS seller_net_accrued,
      COALESCE(SUM(CASE WHEN entry_type = 'refund' THEN amount ELSE 0 END), 0) AS refunds,
      COALESCE(SUM(CASE WHEN entry_type = 'payout' THEN amount ELSE 0 END), 0) AS payouts_settled
    FROM financial_ledger
  `).get();

  const stores = db.prepare(`
    SELECT s.*, u.name AS owner_name, u.email AS owner_email,
      (SELECT COUNT(*) FROM products p WHERE p.store_id = s.id) AS product_count,
      (SELECT COALESCE(SUM(amount), 0) FROM financial_ledger fl WHERE fl.store_id = s.id AND fl.entry_type = 'seller_gross') AS gross_sales,
      (SELECT COALESCE(SUM(amount), 0) FROM financial_ledger fl WHERE fl.store_id = s.id AND fl.entry_type = 'seller_net') AS net_earnings
    FROM stores s
    JOIN users u ON u.id = s.owner_id
    ORDER BY s.created_at DESC
  `).all();

  const products = db.prepare(`
    SELECT p.*, s.name AS store_name
    FROM products p
    JOIN stores s ON s.id = p.store_id
    ORDER BY CASE WHEN p.approval_status = 'pending' THEN 0 ELSE 1 END, p.created_at DESC
  `).all();

  const payouts = db.prepare(`
    SELECT sp.*, s.name AS store_name
    FROM seller_payouts sp
    JOIN stores s ON s.id = sp.store_id
    ORDER BY sp.created_at DESC
  `).all();

  const coupons = db.prepare('SELECT * FROM coupons ORDER BY id DESC').all();
  const banners = db.prepare('SELECT * FROM banners ORDER BY priority ASC').all();
  const rewardsConfig = db.prepare('SELECT * FROM rewards_config WHERE id = 1').get();
  const users = db.prepare(`
    SELECT id, name, email, role, loyalty_points, lifetime_points, referral_code, is_flagged, flag_reason, created_at
    FROM users ORDER BY created_at DESC
  `).all();
  const tickets = db.prepare(`
    SELECT t.*, u.name AS user_name, u.email AS user_email
    FROM support_tickets t
    JOIN users u ON u.id = t.user_id
    ORDER BY CASE WHEN t.status = 'open' THEN 0 ELSE 1 END, t.created_at DESC
  `).all();
  const ledger = db.prepare(`
    SELECT fl.*, s.name AS store_name
    FROM financial_ledger fl
    LEFT JOIN stores s ON s.id = fl.store_id
    ORDER BY fl.created_at DESC, fl.id DESC
    LIMIT 60
  `).all();
  const auditLogs = db.prepare('SELECT * FROM audit_logs ORDER BY created_at DESC, id DESC LIMIT 60').all();

  res.json({
    revenue,
    stores,
    products,
    payouts,
    coupons,
    banners,
    rewardsConfig,
    users,
    tickets,
    ledger,
    auditLogs,
  });
});

// Store approval, verification, suspension, commission update
router.put('/stores/:id', (req, res) => {
  const storeId = parseInt(req.params.id, 10);
  const { status, isVerified, commissionRate } = req.body || {};
  const store = db.prepare('SELECT * FROM stores WHERE id = ?').get(storeId);
  if (!store) return res.status(404).json({ error: 'Store not found.' });

  const nextStatus = ['pending', 'approved', 'suspended'].includes(status) ? status : store.status;
  const nextVerified = isVerified !== undefined ? (isVerified ? 1 : 0) : store.is_verified;
  const nextCommission = commissionRate !== undefined ? Math.min(0.4, Math.max(0.01, Number(commissionRate))) : store.commission_rate;

  db.prepare('UPDATE stores SET status = ?, is_verified = ?, commission_rate = ? WHERE id = ?').run(nextStatus, nextVerified, nextCommission, storeId);
  writeAuditLog(req.user, 'ADMIN_STORE_UPDATED', 'store', storeId, { nextStatus, nextVerified, nextCommission });
  res.json({ updated: true });
});

// Product approval & flash sale management
router.put('/products/:id', (req, res) => {
  const productId = parseInt(req.params.id, 10);
  const { approvalStatus, isFlashSale, isTrending, discountPercent } = req.body || {};
  const product = db.prepare('SELECT * FROM products WHERE id = ?').get(productId);
  if (!product) return res.status(404).json({ error: 'Product not found.' });

  const nextApproval = ['pending', 'approved', 'rejected'].includes(approvalStatus) ? approvalStatus : product.approval_status;
  const nextFlash = isFlashSale !== undefined ? (isFlashSale ? 1 : 0) : product.is_flash_sale;
  const nextTrending = isTrending !== undefined ? (isTrending ? 1 : 0) : product.is_trending;
  const nextDiscount = discountPercent !== undefined ? Math.min(90, Math.max(0, Number(discountPercent))) : product.discount_percent;
  const flashEnd = nextFlash ? new Date(Date.now() + 36 * 3600000).toISOString() : null;

  db.prepare(`
    UPDATE products SET approval_status = ?, is_flash_sale = ?, is_trending = ?, discount_percent = ?, flash_sale_ends_at = ?
    WHERE id = ?
  `).run(nextApproval, nextFlash, nextTrending, nextDiscount, flashEnd, productId);

  writeAuditLog(req.user, 'ADMIN_PRODUCT_UPDATED', 'product', productId, { nextApproval, nextFlash, nextDiscount });
  res.json({ updated: true });
});

// Process seller payout
router.put('/payouts/:id', (req, res) => {
  const payoutId = parseInt(req.params.id, 10);
  const { status } = req.body || {};
  const payout = db.prepare('SELECT * FROM seller_payouts WHERE id = ?').get(payoutId);
  if (!payout) return res.status(404).json({ error: 'Payout not found.' });
  if (!['approved', 'paid', 'rejected'].includes(status)) {
    return res.status(400).json({ error: 'Invalid payout status.' });
  }

  const tx = db.transaction(() => {
    db.prepare("UPDATE seller_payouts SET status = ?, processed_at = datetime('now') WHERE id = ?").run(status, payoutId);
    if (status === 'paid' && payout.status !== 'paid') {
      db.prepare(`
        INSERT INTO financial_ledger (store_id, entry_type, amount, direction, description, reconciliation_status)
        VALUES (?, 'payout', ?, 'debit', ?, 'reconciled')
      `).run(payout.store_id, payout.amount, `Seller payout settled · ${payout.reference_code}`);
    }
  });
  tx();
  writeAuditLog(req.user, 'ADMIN_PAYOUT_PROCESSED', 'seller_payout', payoutId, { status });
  res.json({ updated: true });
});

// Update rewards, referral & AI configuration
router.put('/config', (req, res) => {
  const c = req.body || {};
  db.prepare(`
    UPDATE rewards_config SET
      points_per_100 = ?,
      point_value_inr = ?,
      review_bonus_points = ?,
      referral_bonus_points = ?,
      min_redemption_points = ?,
      max_redemption_percent = ?,
      points_expiry_days = ?,
      ai_enabled = ?,
      ai_system_note = ?
    WHERE id = 1
  `).run(
    Math.max(1, parseInt(c.points_per_100, 10) || 2),
    Math.max(0.1, Number(c.point_value_inr) || 1),
    Math.max(0, parseInt(c.review_bonus_points, 10) || 50),
    Math.max(0, parseInt(c.referral_bonus_points, 10) || 250),
    Math.max(10, parseInt(c.min_redemption_points, 10) || 100),
    Math.min(80, Math.max(5, Number(c.max_redemption_percent) || 25)),
    Math.max(30, parseInt(c.points_expiry_days, 10) || 365),
    c.ai_enabled ? 1 : 0,
    String(c.ai_system_note || '').trim()
  );
  writeAuditLog(req.user, 'ADMIN_CONFIG_UPDATED', 'rewards_config', 1);
  res.json({ updated: true });
});

// Create platform coupon
router.post('/coupons', (req, res) => {
  const { code, description, discountType, discountValue, minOrderAmount, fundedBy, maxUses } = req.body || {};
  if (!code || !discountValue) return res.status(400).json({ error: 'Code and discount value required.' });

  db.prepare(`
    INSERT INTO coupons (code, description, discount_type, discount_value, min_order_amount, funded_by, max_uses, is_active, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 1, '2027-12-31T23:59:59Z')
  `).run(
    String(code).trim().toUpperCase(),
    String(description || 'BGLCart Promotional Offer').trim(),
    discountType === 'flat' ? 'flat' : 'percent',
    Number(discountValue),
    Number(minOrderAmount || 0),
    fundedBy === 'seller' ? 'seller' : 'platform',
    parseInt(maxUses, 10) || 250
  );
  writeAuditLog(req.user, 'ADMIN_COUPON_CREATED', 'coupon', code);
  res.status(201).json({ created: true });
});

// Flag / unflag user for fraud monitoring
router.put('/users/:id/flag', (req, res) => {
  const userId = parseInt(req.params.id, 10);
  const { isFlagged, reason } = req.body || {};
  db.prepare('UPDATE users SET is_flagged = ?, flag_reason = ? WHERE id = ?').run(isFlagged ? 1 : 0, String(reason || ''), userId);
  writeAuditLog(req.user, 'ADMIN_USER_FLAG_UPDATED', 'user', userId, { isFlagged, reason });
  res.json({ updated: true });
});

// Reply & resolve support ticket
router.put('/tickets/:id', (req, res) => {
  const ticketId = parseInt(req.params.id, 10);
  const { status, adminReply } = req.body || {};
  const ticket = db.prepare('SELECT * FROM support_tickets WHERE id = ?').get(ticketId);
  if (!ticket) return res.status(404).json({ error: 'Ticket not found.' });

  db.prepare('UPDATE support_tickets SET status = ?, admin_reply = ? WHERE id = ?').run(
    ['open', 'in_progress', 'resolved'].includes(status) ? status : 'resolved',
    String(adminReply || '').trim(),
    ticketId
  );
  db.prepare(`
    INSERT INTO notifications (user_id, title, message, type, link_view)
    VALUES (?, ?, ?, 'support', 'rewards')
  `).run(ticket.user_id, `Support Update: ${ticket.subject}`, String(adminReply || 'Your support ticket has been updated.'));

  writeAuditLog(req.user, 'ADMIN_TICKET_UPDATED', 'support_ticket', ticketId, { status });
  res.json({ updated: true });
});

export default router;
