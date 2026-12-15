import crypto from 'crypto';
import db from './db.js';

const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');

export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPassword(password, storedHash) {
  if (!storedHash || !storedHash.includes(':')) return false;
  const [salt, keyHex] = storedHash.split(':');
  const keyBuf = Buffer.from(keyHex, 'hex');
  const derivedBuf = crypto.scryptSync(String(password), salt, 64);
  if (keyBuf.length !== derivedBuf.length) return false;
  return crypto.timingSafeEqual(keyBuf, derivedBuf);
}

export function signToken(user) {
  const payload = {
    sub: user.id,
    email: user.email,
    role: user.role,
    exp: Date.now() + 1000 * 60 * 60 * 24 * 7,
  };
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(encoded).digest('base64url');
  return `${encoded}.${sig}`;
}

export function verifyToken(token) {
  if (!token || typeof token !== 'string' || !token.includes('.')) return null;
  const [encoded, sig] = token.split('.');
  const expectedSig = crypto.createHmac('sha256', SESSION_SECRET).update(encoded).digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }
  try {
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    if (!payload.sub || !payload.exp || Date.now() > payload.exp) return null;
    const dbUser = db.prepare('SELECT id, name, email, role, loyalty_points, lifetime_points, referral_code, is_flagged FROM users WHERE id = ?').get(payload.sub);
    return dbUser || null;
  } catch {
    return null;
  }
}

export function authenticate(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : null;
  const user = verifyToken(token);
  if (!user) {
    return res.status(401).json({ error: 'Authentication required. Please sign in.' });
  }
  req.user = user;
  next();
}

export function optionalAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : null;
  req.user = verifyToken(token);
  next();
}

export function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ error: 'Authentication required.' });
    }
    if (!roles.includes(req.user.role)) {
      return res.status(403).json({ error: 'You do not have permission to perform this action.' });
    }
    next();
  };
}

export function writeAuditLog(actor, action, targetType, targetId = null, details = {}) {
  try {
    db.prepare(`
      INSERT INTO audit_logs (actor_id, actor_email, actor_role, action, target_type, target_id, details_json)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      actor?.id || null,
      actor?.email || 'system',
      actor?.role || 'system',
      action,
      targetType,
      targetId ? String(targetId) : null,
      JSON.stringify(details)
    );
  } catch {
    // Do not block business operation if audit write fails
  }
}

export function computeTier(lifetimePoints) {
  if (lifetimePoints >= 5000) return { tier: 'Emerald', nextTier: null, nextThreshold: null, multiplier: 1.5 };
  if (lifetimePoints >= 2000) return { tier: 'Gold', nextTier: 'Emerald', nextThreshold: 5000, multiplier: 1.25 };
  if (lifetimePoints >= 500) return { tier: 'Silver', nextTier: 'Gold', nextThreshold: 2000, multiplier: 1.1 };
  return { tier: 'Bronze', nextTier: 'Silver', nextThreshold: 500, multiplier: 1.0 };
}
