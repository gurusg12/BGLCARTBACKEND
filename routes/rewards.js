import express from 'express';
import db from '../db.js';
import { authenticate, computeTier } from '../auth.js';

const router = express.Router();

router.get('/summary', authenticate, (req, res) => {
  const user = db.prepare('SELECT id, name, email, loyalty_points, lifetime_points, referral_code FROM users WHERE id = ?').get(req.user.id);
  const config = db.prepare('SELECT * FROM rewards_config WHERE id = 1').get();
  const ledger = db.prepare('SELECT * FROM rewards_ledger WHERE user_id = ? ORDER BY created_at DESC LIMIT 50').all(req.user.id);
  const referrals = db.prepare(`
    SELECT r.*, u.name AS referred_name, u.created_at AS joined_at
    FROM referrals r
    JOIN users u ON u.id = r.referred_user_id
    WHERE r.referrer_id = ?
    ORDER BY r.created_at DESC
  `).all(req.user.id);

  const notifications = db.prepare('SELECT * FROM notifications WHERE user_id = ? ORDER BY created_at DESC LIMIT 30').all(req.user.id);
  const tickets = db.prepare('SELECT * FROM support_tickets WHERE user_id = ? ORDER BY created_at DESC').all(req.user.id);

  res.json({
    loyaltyPoints: user.loyalty_points,
    lifetimePoints: user.lifetime_points,
    referralCode: user.referral_code,
    tier: computeTier(user.lifetime_points),
    config,
    ledger,
    referrals,
    notifications,
    tickets,
  });
});

router.post('/notifications/read', authenticate, (req, res) => {
  const { id } = req.body || {};
  if (id) {
    db.prepare('UPDATE notifications SET is_read = 1 WHERE id = ? AND user_id = ?').run(parseInt(id, 10), req.user.id);
  } else {
    db.prepare('UPDATE notifications SET is_read = 1 WHERE user_id = ?').run(req.user.id);
  }
  res.json({ updated: true });
});

router.post('/tickets', authenticate, (req, res) => {
  const { orderId, subject, category, message } = req.body || {};
  if (!subject || !message) {
    return res.status(400).json({ error: 'Subject and message are required.' });
  }
  const info = db.prepare(`
    INSERT INTO support_tickets (user_id, order_id, subject, category, message)
    VALUES (?, ?, ?, ?, ?)
  `).run(
    req.user.id,
    orderId ? parseInt(orderId, 10) : null,
    String(subject).trim(),
    String(category || 'Order Support').trim(),
    String(message).trim()
  );
  res.status(201).json({ id: info.lastInsertRowid });
});

export default router;
