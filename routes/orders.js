import express from 'express';
import db from '../db.js';
import { authenticate, computeTier, optionalAuth, writeAuditLog } from '../auth.js';

const router = express.Router();

// Place order (atomic transaction across stock, coupons, rewards, ledger, tracking)
router.post('/', authenticate, (req, res) => {
  const { items, couponCode, redeemPoints, shippingAddress, paymentMethod } = req.body || {};

  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'Your shopping bag is empty.' });
  }
  if (!shippingAddress || !shippingAddress.fullName || !shippingAddress.line1 || !shippingAddress.city || !shippingAddress.postalCode) {
    return res.status(400).json({ error: 'Complete shipping address (Name, Street, City, Postal Code) is required.' });
  }

  try {
    const tx = db.transaction(() => {
      const resolvedItems = [];
      let subtotal = 0;

      for (const reqItem of items) {
        const qty = Math.max(1, parseInt(reqItem.quantity, 10) || 1);
        const product = db.prepare(`
          SELECT p.*, s.commission_rate, s.name AS store_name, s.owner_id AS store_owner_id, s.status AS store_status
          FROM products p
          JOIN stores s ON s.id = p.store_id
          WHERE p.id = ?
        `).get(parseInt(reqItem.productId, 10));

        if (!product || product.approval_status !== 'approved' || product.store_status !== 'approved') {
          throw new Error('One of the items in your bag is no longer available.');
        }
        if (product.stock < qty) {
          throw new Error(`Insufficient stock for ${product.name}. Only ${product.stock} left.`);
        }

        const unitPrice = Math.round(product.price * (1 - (product.discount_percent || 0) / 100));
        const lineTotal = unitPrice * qty;
        subtotal += lineTotal;
        resolvedItems.push({ product, qty, unitPrice, lineTotal });
      }

      // Validate coupon
      let discountPlatform = 0;
      let discountSeller = 0;
      let appliedCoupon = null;
      let couponStoreId = null;

      if (couponCode && String(couponCode).trim()) {
        const cleanCode = String(couponCode).trim().toUpperCase();
        const coupon = db.prepare('SELECT * FROM coupons WHERE UPPER(code) = ? AND is_active = 1').get(cleanCode);
        if (!coupon || coupon.used_count >= coupon.max_uses) {
          throw new Error('Coupon code is invalid or expired.');
        }
        if (subtotal < coupon.min_order_amount) {
          throw new Error(`Coupon ${coupon.code} requires minimum order of ₹${coupon.min_order_amount.toLocaleString('en-IN')}.`);
        }

        let eligibleAmount = subtotal;
        if (coupon.store_id) {
          eligibleAmount = resolvedItems.filter((i) => i.product.store_id === coupon.store_id).reduce((s, i) => s + i.lineTotal, 0);
          if (eligibleAmount <= 0) {
            throw new Error(`Coupon ${coupon.code} applies only to items from that specific storefront.`);
          }
          couponStoreId = coupon.store_id;
        }

        const rawDiscount = coupon.discount_type === 'percent'
          ? Math.round(eligibleAmount * (coupon.discount_value / 100))
          : Math.min(eligibleAmount, coupon.discount_value);

        if (coupon.funded_by === 'platform') discountPlatform = rawDiscount;
        else discountSeller = rawDiscount;

        appliedCoupon = coupon.code;
        db.prepare('UPDATE coupons SET used_count = used_count + 1 WHERE id = ?').run(coupon.id);
      }

      // Validate points redemption
      const cfg = db.prepare('SELECT * FROM rewards_config WHERE id = 1').get();
      const freshUser = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
      let pointsRedeemed = 0;
      let pointsDiscountAmount = 0;

      const requestedPoints = Math.max(0, parseInt(redeemPoints, 10) || 0);
      if (requestedPoints > 0) {
        if (requestedPoints < cfg.min_redemption_points) {
          throw new Error(`Minimum points redemption is ${cfg.min_redemption_points} points.`);
        }
        if (requestedPoints > freshUser.loyalty_points) {
          throw new Error('Insufficient loyalty points balance.');
        }
        const afterCoupon = Math.max(0, subtotal - discountPlatform - discountSeller);
        const maxDiscountAllowed = Math.floor(afterCoupon * (cfg.max_redemption_percent / 100));
        const maxPointsAllowed = Math.floor(maxDiscountAllowed / cfg.point_value_inr);
        pointsRedeemed = Math.min(requestedPoints, maxPointsAllowed);
        pointsDiscountAmount = Math.round(pointsRedeemed * cfg.point_value_inr);
      }

      const totalPaid = Math.max(0, subtotal - discountPlatform - discountSeller - pointsDiscountAmount);
      const orderNumber = `BGL-${new Date().getFullYear()}-${Math.floor(1000 + Math.random() * 9000)}-${Date.now().toString().slice(-3)}`;

      const orderRes = db.prepare(`
        INSERT INTO orders (
          order_number, customer_id, status, subtotal_amount, discount_platform, discount_seller,
          points_redeemed, points_discount_amount, total_paid, coupon_code, shipping_address_json, payment_method
        ) VALUES (?, ?, 'Order placed', ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        orderNumber,
        req.user.id,
        subtotal,
        discountPlatform,
        discountSeller,
        pointsRedeemed,
        pointsDiscountAmount,
        totalPaid,
        appliedCoupon,
        JSON.stringify(shippingAddress),
        String(paymentMethod || 'BGLPay Secure')
      );

      const orderId = orderRes.lastInsertRowid;

      // Record customer payment & order gross
      db.prepare(`
        INSERT INTO financial_ledger (order_id, entry_type, amount, direction, description)
        VALUES (?, 'customer_payment', ?, 'credit', ?)
      `).run(orderId, totalPaid, `Customer payment for ${orderNumber}`);

      db.prepare(`
        INSERT INTO financial_ledger (order_id, entry_type, amount, direction, description)
        VALUES (?, 'order_amount', ?, 'credit', ?)
      `).run(orderId, subtotal, `Order gross subtotal for ${orderNumber}`);

      if (discountPlatform + pointsDiscountAmount > 0) {
        db.prepare(`
          INSERT INTO financial_ledger (order_id, entry_type, amount, direction, description)
          VALUES (?, 'platform_discount', ?, 'debit', ?)
        `).run(orderId, discountPlatform + pointsDiscountAmount, `Platform coupon & loyalty discount on ${orderNumber}`);
      }

      const estDate = new Date(Date.now() + 4 * 86400000).toISOString().slice(0, 10);

      for (const item of resolvedItems) {
        // Decrement stock & increment sales_count
        db.prepare('UPDATE products SET stock = stock - ?, sales_count = sales_count + ? WHERE id = ?').run(item.qty, item.qty, item.product.id);

        const trackingId = `BGLEX-${Math.floor(1000000 + Math.random() * 8999999)}`;
        const oiRes = db.prepare(`
          INSERT INTO order_items (
            order_id, product_id, store_id, product_name, quantity, unit_price, line_total,
            status, tracking_id, delivery_partner, estimated_delivery
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'Order placed', ?, 'BGL Express Logistics', ?)
        `).run(orderId, item.product.id, item.product.store_id, item.product.name, item.qty, item.unitPrice, item.lineTotal, trackingId, estDate);

        const itemId = oiRes.lastInsertRowid;

        db.prepare(`
          INSERT INTO order_tracking_history (order_item_id, status, note, updated_by)
          VALUES (?, 'Order placed', ?, 'BGLCart Checkout')
        `).run(itemId, `Order confirmed and routed to ${item.product.store_name}.`);

        // Seller financial breakdown
        const itemSellerDiscount = (couponStoreId && couponStoreId === item.product.store_id) ? discountSeller : 0;
        const commission = Math.round(item.lineTotal * item.product.commission_rate * 100) / 100;
        const sellerNet = Math.round((item.lineTotal - commission - itemSellerDiscount) * 100) / 100;

        db.prepare(`
          INSERT INTO financial_ledger (order_id, order_item_id, store_id, entry_type, amount, direction, description)
          VALUES (?, ?, ?, 'seller_gross', ?, 'credit', ?)
        `).run(orderId, itemId, item.product.store_id, item.lineTotal, `Gross sales for ${item.product.name} (x${item.qty})`);

        db.prepare(`
          INSERT INTO financial_ledger (order_id, order_item_id, store_id, entry_type, amount, direction, description)
          VALUES (?, ?, ?, 'platform_commission', ?, 'credit', ?)
        `).run(orderId, itemId, item.product.store_id, commission, `Platform fee ${(item.product.commission_rate * 100).toFixed(1)}%`);

        if (itemSellerDiscount > 0) {
          db.prepare(`
            INSERT INTO financial_ledger (order_id, order_item_id, store_id, entry_type, amount, direction, description)
            VALUES (?, ?, ?, 'seller_discount', ?, 'debit', ?)
          `).run(orderId, itemId, item.product.store_id, itemSellerDiscount, `Seller-funded coupon ${appliedCoupon}`);
        }

        db.prepare(`
          INSERT INTO financial_ledger (order_id, order_item_id, store_id, entry_type, amount, direction, description)
          VALUES (?, ?, ?, 'seller_net', ?, 'credit', ?)
        `).run(orderId, itemId, item.product.store_id, sellerNet, `Net payable earnings for ${orderNumber}`);

        // Notify seller
        db.prepare(`
          INSERT INTO notifications (user_id, title, message, type, link_view)
          VALUES (?, ?, ?, 'order', 'seller')
        `).run(item.product.store_owner_id, `New Order ${orderNumber}`, `${item.qty}x ${item.product.name} placed. Ready to accept & process.`);
      }

      // Deduct redeemed points
      if (pointsRedeemed > 0) {
        db.prepare('UPDATE users SET loyalty_points = loyalty_points - ? WHERE id = ?').run(pointsRedeemed, req.user.id);
        db.prepare(`
          INSERT INTO rewards_ledger (user_id, points_delta, type, reference_id, description)
          VALUES (?, ?, 'redemption', ?, ?)
        `).run(req.user.id, -pointsRedeemed, orderNumber, `Redeemed points on order ${orderNumber}`);
      }

      // Earn new loyalty points based on tier multiplier
      const tier = computeTier(freshUser.lifetime_points || 0);
      const earnedPoints = Math.floor((totalPaid / 100) * cfg.points_per_100 * tier.multiplier);
      if (earnedPoints > 0) {
        const expIso = new Date(Date.now() + cfg.points_expiry_days * 86400000).toISOString();
        db.prepare('UPDATE users SET loyalty_points = loyalty_points + ?, lifetime_points = lifetime_points + ? WHERE id = ?').run(earnedPoints, earnedPoints, req.user.id);
        db.prepare(`
          INSERT INTO rewards_ledger (user_id, points_delta, type, reference_id, description, expires_at)
          VALUES (?, ?, 'purchase_earn', ?, ?, ?)
        `).run(req.user.id, earnedPoints, orderNumber, `Earned ${earnedPoints} pts (${tier.tier} ${tier.multiplier}x) on ${orderNumber}`, expIso);
      }

      // Notify customer
      db.prepare(`
        INSERT INTO notifications (user_id, title, message, type, link_view)
        VALUES (?, ?, ?, 'order', 'track')
      `).run(req.user.id, `Order Confirmed · ${orderNumber}`, `Your order of ₹${totalPaid.toLocaleString('en-IN')} has been placed and is ready to track.`);

      return { orderId, orderNumber, totalPaid, earnedPoints };
    });

    const result = tx();
    writeAuditLog(req.user, 'ORDER_PLACED', 'order', result.orderId, result);
    res.status(201).json(result);
  } catch (err) {
    res.status(400).json({ error: err.message || 'Could not place order.' });
  }
});

// List customer's orders
router.get('/my', authenticate, (req, res) => {
  const orders = db.prepare('SELECT * FROM orders WHERE customer_id = ? ORDER BY created_at DESC').all(req.user.id);
  const enriched = orders.map((o) => {
    const items = db.prepare(`
      SELECT oi.*, s.name AS store_name, s.slug AS store_slug
      FROM order_items oi
      JOIN stores s ON s.id = oi.store_id
      WHERE oi.order_id = ?
    `).all(o.id).map((item) => ({
      ...item,
      history: db.prepare('SELECT * FROM order_tracking_history WHERE order_item_id = ? ORDER BY created_at ASC, id ASC').all(item.id),
    }));
    return {
      ...o,
      shippingAddress: (() => { try { return JSON.parse(o.shipping_address_json || '{}'); } catch { return {}; } })(),
      items,
    };
  });
  res.json({ orders: enriched });
});

// Track any order by order number (public tracking lookup with masked shipping city)
router.get('/track/:orderNumber', optionalAuth, (req, res) => {
  const order = db.prepare('SELECT * FROM orders WHERE UPPER(order_number) = ?').get(String(req.params.orderNumber).trim().toUpperCase());
  if (!order) return res.status(404).json({ error: 'Order number not found. Check your confirmation receipt.' });

  const items = db.prepare(`
    SELECT oi.*, s.name AS store_name, s.slug AS store_slug, s.contact_email AS store_email
    FROM order_items oi
    JOIN stores s ON s.id = oi.store_id
    WHERE oi.order_id = ?
  `).all(order.id).map((item) => ({
    ...item,
    history: db.prepare('SELECT * FROM order_tracking_history WHERE order_item_id = ? ORDER BY created_at ASC, id ASC').all(item.id),
  }));

  let addr = {};
  try { addr = JSON.parse(order.shipping_address_json || '{}'); } catch { addr = {}; }

  res.json({
    order: {
      id: order.id,
      order_number: order.order_number,
      status: order.status,
      subtotal_amount: order.subtotal_amount,
      discount_platform: order.discount_platform,
      discount_seller: order.discount_seller,
      points_discount_amount: order.points_discount_amount,
      total_paid: order.total_paid,
      payment_status: order.payment_status,
      created_at: order.created_at,
      destinationCity: addr.city || 'India',
      isOwner: Boolean(req.user && req.user.id === order.customer_id),
      items,
    },
  });
});

// Customer: cancel order item before shipping
router.post('/items/:id/cancel', authenticate, (req, res) => {
  const itemId = parseInt(req.params.id, 10);
  const { reason } = req.body || {};

  const item = db.prepare(`
    SELECT oi.*, o.customer_id, o.order_number
    FROM order_items oi
    JOIN orders o ON o.id = oi.order_id
    WHERE oi.id = ?
  `).get(itemId);

  if (!item || item.customer_id !== req.user.id) {
    return res.status(404).json({ error: 'Order item not found.' });
  }
  if (['Shipped', 'Out for delivery', 'Delivered', 'Cancelled'].includes(item.status)) {
    return res.status(400).json({ error: `Item cannot be cancelled once it is "${item.status}". Request a return after delivery.` });
  }

  const tx = db.transaction(() => {
    db.prepare(`
      UPDATE order_items SET status = 'Cancelled', cancel_reason = ?, updated_at = datetime('now') WHERE id = ?
    `).run(String(reason || 'Customer requested cancellation'), itemId);

    db.prepare('UPDATE products SET stock = stock + ?, sales_count = MAX(0, sales_count - ?) WHERE id = ?').run(item.quantity, item.quantity, item.product_id);

    db.prepare(`
      INSERT INTO order_tracking_history (order_item_id, status, note, updated_by)
      VALUES (?, 'Cancelled', ?, ?)
    `).run(itemId, String(reason || 'Cancelled by customer before dispatch.'), req.user.name);

    db.prepare(`
      INSERT INTO financial_ledger (order_id, order_item_id, store_id, entry_type, amount, direction, description)
      VALUES (?, ?, ?, 'refund', ?, 'debit', ?)
    `).run(item.order_id, itemId, item.store_id, item.line_total, `Refund issued for cancelled item ${item.product_name} (${item.order_number})`);

    db.prepare(`
      INSERT INTO notifications (user_id, title, message, type, link_view)
      VALUES (?, ?, ?, 'order', 'track')
    `).run(req.user.id, `Cancelled · ${item.order_number}`, `${item.product_name} was cancelled and ₹${item.line_total.toLocaleString('en-IN')} has been marked for refund.`);
  });

  tx();
  writeAuditLog(req.user, 'ORDER_ITEM_CANCELLED', 'order_item', itemId, { reason });
  res.json({ cancelled: true });
});

// Customer: request return or replacement after delivery
router.post('/items/:id/return', authenticate, (req, res) => {
  const itemId = parseInt(req.params.id, 10);
  const { returnType, reason } = req.body || {};

  const item = db.prepare(`
    SELECT oi.*, o.customer_id, o.order_number
    FROM order_items oi
    JOIN orders o ON o.id = oi.order_id
    WHERE oi.id = ?
  `).get(itemId);

  if (!item || item.customer_id !== req.user.id) {
    return res.status(404).json({ error: 'Order item not found.' });
  }
  if (item.status !== 'Delivered') {
    return res.status(400).json({ error: 'Returns and replacements can only be requested after delivery.' });
  }

  const cleanType = returnType === 'Replacement' ? 'Replacement' : 'Return';
  db.prepare(`
    UPDATE order_items SET return_type = ?, return_reason = ?, return_status = 'Requested', updated_at = datetime('now') WHERE id = ?
  `).run(cleanType, String(reason || 'Requested via BGLCart Order Tracking'), itemId);

  db.prepare(`
    INSERT INTO order_tracking_history (order_item_id, status, note, updated_by)
    VALUES (?, ?, ?, ?)
  `).run(itemId, `${cleanType} requested`, String(reason || `Customer initiated ${cleanType.toLowerCase()} request.`), req.user.name);

  db.prepare(`
    INSERT INTO notifications (user_id, title, message, type, link_view)
    VALUES (?, ?, ?, 'order', 'track')
  `).run(req.user.id, `${cleanType} Requested · ${item.order_number}`, `Your ${cleanType.toLowerCase()} request for ${item.product_name} has been logged.`);

  res.json({ requested: true, returnType: cleanType });
});

export default router;
