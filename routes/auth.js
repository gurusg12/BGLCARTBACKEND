import express from 'express';
import crypto from 'crypto';
import db from '../db.js';
import {
  authenticate,
  computeTier,
  hashPassword,
  signToken,
  verifyPassword,
  writeAuditLog,
} from '../auth.js';

const router = express.Router();

function makeReferralCode(name) {
  const prefix = String(name || 'BGL').replace(/[^a-zA-Z0-9]/g, '').toUpperCase().slice(0, 5) || 'BGL';
  const rand = crypto.randomBytes(2).toString('hex').toUpperCase();
  return `${prefix}-${rand}`;
}

function sanitizeUser(user) {
  if (!user) return null;
  const store = db.prepare('SELECT id, slug, name, status, is_verified FROM stores WHERE owner_id = ?').get(user.id);
  const tierInfo = computeTier(user.lifetime_points || 0);
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    role: user.role,
    loyalty_points: user.loyalty_points,
    lifetime_points: user.lifetime_points,
    referral_code: user.referral_code,
    is_flagged: Boolean(user.is_flagged),
    tier: tierInfo,
    store: store || null,
  };
}

router.post('/register', (req, res) => {
  try {
    const { name, email, password, role, storeName, storeDescription, referralCode } = req.body || {};
    const cleanEmail = String(email || '').trim().toLowerCase();
    const cleanName = String(name || '').trim();

    if (!cleanName || !cleanEmail || !password || String(password).length < 6) {
      return res.status(400).json({ error: 'Name, valid email, and password (min 6 chars) are required.' });
    }
    const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(cleanEmail);
    if (existing) {
      return res.status(409).json({ error: 'An account with this email already exists.' });
    }

    const assignedRole = role === 'seller' ? 'seller' : 'customer';
    const pwHash = hashPassword(password);
    const userRefCode = makeReferralCode(cleanName);

    const tx = db.transaction(() => {
      let referrer = null;
      if (referralCode && assignedRole === 'customer') {
        const cleanRef = String(referralCode).trim().toUpperCase();
        referrer = db.prepare('SELECT id, email, loyalty_points, is_flagged FROM users WHERE UPPER(referral_code) = ?').get(cleanRef);
        if (referrer && referrer.email === cleanEmail) {
          referrer = null;
        }
      }

      const info = db.prepare(`
        INSERT INTO users (name, email, password_hash, role, loyalty_points, lifetime_points, referral_code, referred_by)
        VALUES (?, ?, ?, ?, 0, 0, ?, ?)
      `).run(cleanName, cleanEmail, pwHash, assignedRole, userRefCode, referrer ? referrer.id : null);

      const newUserId = info.lastInsertRowid;

      if (assignedRole === 'seller') {
        const sName = String(storeName || `${cleanName} Studio`).trim();
        const baseSlug = sName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || `store-${newUserId}`;
        const slugExists = db.prepare('SELECT id FROM stores WHERE slug = ?').get(baseSlug);
        const finalSlug = slugExists ? `${baseSlug}-${newUserId}` : baseSlug;
        db.prepare(`
          INSERT INTO stores (owner_id, slug, name, description, contact_email, status, is_verified)
          VALUES (?, ?, ?, ?, ?, 'pending', 0)
        `).run(
          newUserId,
          finalSlug,
          sName,
          String(storeDescription || 'Verified merchant storefront on BGLCart.').trim(),
          cleanEmail
        );
      }

      if (referrer) {
        const cfg = db.prepare('SELECT referral_bonus_points FROM rewards_config WHERE id = 1').get();
        const bonus = cfg?.referral_bonus_points ?? 250;
        if (referrer.is_flagged) {
          db.prepare(`
            INSERT INTO referrals (referrer_id, referred_user_id, referral_code, status)
            VALUES (?, ?, ?, 'blocked')
          `).run(referrer.id, newUserId, String(referralCode).trim().toUpperCase());
        } else {
          db.prepare(`
            INSERT INTO referrals (referrer_id, referred_user_id, referral_code, status)
            VALUES (?, ?, ?, 'rewarded')
          `).run(referrer.id, newUserId, String(referralCode).trim().toUpperCase());

          db.prepare('UPDATE users SET loyalty_points = loyalty_points + ?, lifetime_points = lifetime_points + ? WHERE id = ?').run(bonus, bonus, referrer.id);
          db.prepare('UPDATE users SET loyalty_points = loyalty_points + ?, lifetime_points = lifetime_points + ? WHERE id = ?').run(Math.round(bonus / 2), Math.round(bonus / 2), newUserId);

          db.prepare(`
            INSERT INTO rewards_ledger (user_id, points_delta, type, reference_id, description)
            VALUES (?, ?, 'referral_bonus', ?, ?)
          `).run(referrer.id, bonus, `REF-${newUserId}`, `Referral bonus for inviting ${cleanName}`);

          db.prepare(`
            INSERT INTO rewards_ledger (user_id, points_delta, type, reference_id, description)
            VALUES (?, ?, 'referral_bonus', ?, ?)
          `).run(newUserId, Math.round(bonus / 2), `REF-WELCOME-${referrer.id}`, `Welcome referral reward via ${referrer.id}`);

          db.prepare(`
            INSERT INTO notifications (user_id, title, message, type, link_view)
            VALUES (?, 'Referral reward credited', ?, 'rewards', 'rewards')
          `).run(referrer.id, `You earned ${bonus} BGLCart Points because ${cleanName} joined using your referral code.`);
        }
      }

      return db.prepare('SELECT * FROM users WHERE id = ?').get(newUserId);
    });

    const user = tx();
    const token = signToken(user);
    writeAuditLog(user, 'USER_REGISTERED', 'user', user.id, { role: user.role });
    res.status(201).json({ token, user: sanitizeUser(user) });
  } catch (err) {
    res.status(500).json({ error: err.message || 'Registration failed' });
  }
});

router.post('/login', (req, res) => {
  const { email, password } = req.body || {};
  const cleanEmail = String(email || '').trim().toLowerCase();
  if (!cleanEmail || !password) {
    return res.status(400).json({ error: 'Email and password are required.' });
  }
  const user = db.prepare('SELECT * FROM users WHERE email = ?').get(cleanEmail);
  if (!user) {
    return res.status(401).json({ error: 'Invalid email or password.' });
  }

  // If admin logs in and ADMIN_PASSCODE env var is configured, verify against it first
  if (user.role === 'admin' && process.env.ADMIN_PASSCODE && String(process.env.ADMIN_PASSCODE).trim().length > 0) {
    const expected = Buffer.from(String(process.env.ADMIN_PASSCODE));
    const provided = Buffer.from(String(password));
    const envMatches = expected.length === provided.length && crypto.timingSafeEqual(expected, provided);
    if (!envMatches && !verifyPassword(password, user.password_hash)) {
      return res.status(401).json({ error: 'Invalid Super Admin credentials.' });
    }
  } else if (!verifyPassword(password, user.password_hash)) {
    return res.status(401).json({ error: 'Invalid email or password.' });
  }

  const token = signToken(user);
  writeAuditLog(user, 'USER_LOGIN', 'user', user.id);
  res.json({ token, user: sanitizeUser(user) });
});

router.get('/me', authenticate, (req, res) => {
  const freshUser = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  res.json({ user: sanitizeUser(freshUser) });
});

// First-run Super Admin bootstrap status & atomic claim
router.get('/admin-status', (req, res) => {
  const adminCount = db.prepare("SELECT COUNT(*) AS cnt FROM users WHERE role = 'admin'").get().cnt;
  const envConfigured = Boolean(process.env.ADMIN_PASSCODE && String(process.env.ADMIN_PASSCODE).trim().length > 0);
  res.json({
    hasAdmin: adminCount > 0,
    envPasscodeConfigured: envConfigured,
  });
});

router.post('/claim-admin', (req, res) => {
  const { name, email, password } = req.body || {};
  const cleanEmail = String(email || '').trim().toLowerCase();
  const cleanName = String(name || 'BGLCart Super Admin').trim();

  if (process.env.ADMIN_PASSCODE && String(process.env.ADMIN_PASSCODE).trim().length > 0) {
    return res.status(403).json({ error: 'Super Admin passcode is managed via environment configuration.' });
  }

  const adminExists = db.prepare("SELECT id FROM users WHERE role = 'admin'").get();
  if (adminExists) {
    return res.status(409).json({ error: 'Super Admin access has already been claimed.' });
  }

  if (!cleanEmail || !password || String(password).length < 8) {
    return res.status(400).json({ error: 'Valid admin email and password (minimum 8 characters) are required.' });
  }

  const emailTaken = db.prepare('SELECT id FROM users WHERE email = ?').get(cleanEmail);
  if (emailTaken) {
    return res.status(409).json({ error: 'That email belongs to an existing account. Please use a dedicated admin email.' });
  }

  const pwHash = hashPassword(password);
  const info = db.prepare(`
    INSERT INTO users (name, email, password_hash, role, loyalty_points, lifetime_points, referral_code)
    VALUES (?, ?, ?, 'admin', 0, 0, ?)
  `).run(cleanName, cleanEmail, pwHash, makeReferralCode('ADMIN'));

  const adminUser = db.prepare('SELECT * FROM users WHERE id = ?').get(info.lastInsertRowid);
  const token = signToken(adminUser);
  writeAuditLog(adminUser, 'ADMIN_CLAIMED', 'user', adminUser.id);
  res.status(201).json({ token, user: sanitizeUser(adminUser) });
});

export default router;
