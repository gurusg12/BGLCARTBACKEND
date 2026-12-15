import db, { initDatabase } from './db.js';
import { hashPassword } from './auth.js';

export function seedDatabase() {
  initDatabase();

  const existingConfig = db.prepare('SELECT id FROM rewards_config WHERE id = 1').get();
  if (!existingConfig) {
    db.prepare(`
      INSERT INTO rewards_config (
        id, points_per_100, point_value_inr, review_bonus_points, referral_bonus_points,
        min_redemption_points, max_redemption_percent, points_expiry_days, ai_enabled, ai_system_note
      ) VALUES (1, 2, 1.0, 50, 250, 100, 25, 365, 1, ?)
    `).run('Recommend verified BGLCart products strictly matching live catalog inventory, pricing, and specs.');
  }

  const userCount = db.prepare('SELECT COUNT(*) AS cnt FROM users').get().cnt;
  if (userCount > 0) return;

  const insertUser = db.prepare(`
    INSERT INTO users (name, email, password_hash, role, loyalty_points, lifetime_points, referral_code)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);

  const demoPass = hashPassword('BglCart@2026');
  const customer1 = insertUser.run('Aria Deshmukh', 'aria@bglcart.shop', demoPass, 'customer', 1420, 2350, 'ARIA-BGL26').lastInsertRowid;
  const customer2 = insertUser.run('Rohan Kulkarni', 'rohan@bglcart.shop', demoPass, 'customer', 460, 620, 'ROHAN-BGL26').lastInsertRowid;
  const seller1 = insertUser.run('Vikram Mehta', 'founder@aetherquantum.in', demoPass, 'seller', 0, 0, 'VIKRAM-SLR').lastInsertRowid;
  const seller2 = insertUser.run('Naina Kapoor', 'studio@vanguardoptics.in', demoPass, 'seller', 0, 0, 'NAINA-SLR').lastInsertRowid;
  const seller3 = insertUser.run('Kabir Nair', 'hello@kinetixprecision.in', demoPass, 'seller', 0, 0, 'KABIR-SLR').lastInsertRowid;
  const seller4 = insertUser.run('Meera Sen', 'care@solisatelier.in', demoPass, 'seller', 0, 0, 'MEERA-SLR').lastInsertRowid;

  const insertStore = db.prepare(`
    INSERT INTO stores (
      owner_id, slug, name, description, logo_url, banner_theme, contact_email, contact_phone,
      location, is_verified, status, commission_rate, featured_product_ids, rating_avg, review_count
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const store1 = insertStore.run(
    seller1,
    'aether-quantum',
    'Aether Quantum Labs',
    'Precision-engineered flagship smartphones, ultra-slim titanium workstations, and spatial computing hardware built for reliability.',
    null,
    'emerald-obsidian',
    'founder@aetherquantum.in',
    '+91 80 4192 8800',
    'Bengaluru, India',
    1,
    'approved',
    0.08,
    '[1,2,3]',
    4.9,
    42
  ).lastInsertRowid;

  const store2 = insertStore.run(
    seller2,
    'vanguard-optics',
    'Vanguard Optics & Audio',
    'Studio-grade acoustic headphones, mirrorless optical cameras, and reference desktop monitors curated for creators.',
    null,
    'metallic-slate',
    'studio@vanguardoptics.in',
    '+91 22 6640 3190',
    'Mumbai, India',
    1,
    'approved',
    0.09,
    '[4,5,6]',
    4.8,
    31
  ).lastInsertRowid;

  const store3 = insertStore.run(
    seller3,
    'kinetix-precision',
    'Kinetix Precision Works',
    'Titanium wearables, smart ambient home systems, and modular workstation accessories crafted with anodized alloys.',
    null,
    'deep-forest',
    'hello@kinetixprecision.in',
    '+91 40 2318 7420',
    'Hyderabad, India',
    1,
    'approved',
    0.075,
    '[7,8,9]',
    4.7,
    24
  ).lastInsertRowid;

  // Pending store for Super Admin approval demo
  insertStore.run(
    seller4,
    'solis-atelier',
    'Solis Atelier Tech',
    'Minimalist architectural desk lighting and acoustic panels awaiting BGLCart storefront verification.',
    null,
    'emerald-obsidian',
    'care@solisatelier.in',
    '+91 11 4902 1100',
    'New Delhi, India',
    0,
    'pending',
    0.10,
    '[]',
    4.6,
    0
  );

  const flashEnd = new Date(Date.now() + 1000 * 60 * 60 * 36).toISOString();

  const insertProduct = db.prepare(`
    INSERT INTO products (
      store_id, slug, name, brand, category, description, price, discount_percent, stock,
      warranty, delivery_info, specs_json, image_url, visual_variant, is_trending, is_flash_sale,
      flash_sale_ends_at, rating_avg, review_count, sales_count, approval_status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const productsSeed = [
    [
      store1, 'aether-x9-emerald-5g', 'Aether X9 Titanium 5G', 'Aether', 'Smartphones',
      'Flagship 6.7-inch LTPO AMOLED smartphone forged in brushed titanium with an emerald matte glass back and triple 50MP OIS optics.',
      64999, 12, 18,
      '2 Years Comprehensive Manufacturer Warranty',
      'Free Priority 2-Day Insured Delivery',
      JSON.stringify({ Display: '6.7" 120Hz LTPO OLED', Processor: 'Octa-Core 4nm NPU', Camera: '50MP OIS + 48MP Ultrawide + 12MP Tele', Battery: '5200mAh · 80W Wired', Storage: '256GB UFS 4.0', Weight: '188g Titanium' }),
      '/src/assets/images/product_phone_quantum_1797311280582.jpg', 'smartphone', 1, 1, flashEnd, 4.9, 18, 64, 'approved'
    ],
    [
      store1, 'aether-nova-lite-5g', 'Aether Nova Lite 5G', 'Aether', 'Smartphones',
      'Featherweight everyday 5G smartphone featuring a Sony IMX890 50MP night-vision sensor, 120Hz OLED display, and all-day battery.',
      18999, 8, 34,
      '1 Year Official Brand Warranty',
      'Express 2-3 Day Delivery',
      JSON.stringify({ Display: '6.55" 120Hz AMOLED', Processor: 'Snap-6 Gen3 4nm', Camera: '50MP Sony OIS + 16MP Selfie', Battery: '5000mAh · 67W Fast Charge', Storage: '128GB / 8GB RAM', Weight: '174g' }),
      null, 'smartphone', 1, 0, null, 4.7, 14, 92, 'approved'
    ],
    [
      store1, 'aether-blade-workstation-15', 'Aether Blade Pro 15 Workstation', 'Aether', 'Laptops',
      'CNC-machined anodized dark emerald-slate aluminum workstation with 16-core neural silicon, 32GB unified memory, and 16-hour endurance.',
      128999, 10, 9,
      '3 Years Onsite Pro Support',
      'White-Glove 2-Day Courier',
      JSON.stringify({ Display: '15.3" 3.2K 120Hz Anti-Glare', Processor: '16-Core Neural Pro', Memory: '32GB LPDDR5X', Storage: '1TB PCIe Gen4 NVMe', Ports: '3x Thunderbolt 4 · HDMI 2.1 · SD Express', Weight: '1.48kg' }),
      '/src/assets/images/product_laptop_pro_1797311281160.jpg', 'laptop', 1, 1, flashEnd, 4.9, 11, 29, 'approved'
    ],
    [
      store2, 'vanguard-anc-studio-pro', 'Vanguard Studio ANC Wireless', 'Vanguard', 'Audio',
      'Reference closed-back wireless headphones with -48dB adaptive noise cancellation, 40mm beryllium drivers, and forest leather cushions.',
      24999, 15, 22,
      '2 Years Studio Replacement Warranty',
      'Free Next-Day Metro Shipping',
      JSON.stringify({ Drivers: '40mm Beryllium Dynamic', ANC: 'Hybrid -48dB Adaptive', Battery: '45 Hours ANC On', Codec: 'LDAC · aptX Lossless · USB-C DAC', Weight: '258g', Materials: 'Anodized Aluminum & Lambskin' }),
      null, 'audio', 1, 1, flashEnd, 4.8, 19, 58, 'approved'
    ],
    [
      store2, 'vanguard-fx3-mirrorless', 'Vanguard FX-3 Mirrorless Camera', 'Vanguard', 'Cameras',
      '26MP APS-C magnesium-alloy mirrorless body paired with an 18mm f/1.8 Emerald Optics prime lens for crisp low-light cinema and stills.',
      89999, 7, 6,
      '2 Years Optics & Sensor Warranty',
      'Insured Vault Express Delivery',
      JSON.stringify({ Sensor: '26.1MP BSI CMOS', Lens: '18mm f/1.8 Prime Included', Video: '4K 60fps 10-bit 4:2:2', Stabilization: '5-Axis IBIS (6.5 Stops)', Autofocus: '425-Point Phase Hybrid', Body: 'Weather-Sealed Magnesium' }),
      '/src/assets/images/product_camera_optics_1797311281406.jpg', 'camera', 1, 0, null, 4.9, 9, 21, 'approved'
    ],
    [
      store2, 'vanguard-pulse-earbuds', 'Vanguard Pulse Open-Ear Studio', 'Vanguard', 'Audio',
      'Pocket-sized LDAC wireless earbuds tuned for neutral vocal clarity with multipoint Bluetooth 5.4 and aluminum charging vault.',
      9499, 5, 42,
      '1 Year Official Warranty',
      'Standard 2-4 Day Shipping',
      JSON.stringify({ Drivers: '11mm Planar Hybrid', ANC: 'Dual-Mic AI Clear Call', Battery: '36 Hours Total', Codec: 'LDAC · AAC · SBC', WaterResistance: 'IP55', Weight: '4.6g per bud' }),
      null, 'audio', 0, 0, null, 4.6, 12, 47, 'approved'
    ],
    [
      store3, 'kinetix-chronos-ti', 'Kinetix Chronos Ti Smartwatch', 'Kinetix', 'Wearables',
      'Grade-5 titanium wearable with sapphire crystal dome, dual-frequency GPS, ECG + HRV recovery telemetry, and 14-day battery.',
      28499, 10, 14,
      '2 Years Titanium Care Warranty',
      'Free 2-Day Insured Delivery',
      JSON.stringify({ Case: '45mm Grade-5 Titanium', Glass: 'Sapphire Crystal', Battery: '14 Days Typical', Sensors: 'ECG · SpO2 · Dual-Band GNSS', WaterRating: '10 ATM Dive Rated', Strap: 'Deep Emerald Fluoroelastomer' }),
      '/src/assets/images/product_watch_chronograph_1797311281507.jpg', 'watch', 1, 0, null, 4.8, 16, 44, 'approved'
    ],
    [
      store3, 'kinetix-halo-dock-240w', 'Kinetix Halo 240W GaN Station', 'Kinetix', 'Accessories',
      'Machined slate desktop power station delivering 240W across 4 USB-C PD 3.1 ports with real-time wattage balancing.',
      6499, 0, 4,
      '18 Months Swap Warranty',
      '2-3 Day Delivery',
      JSON.stringify({ Output: '240W Total GaN III', Ports: '4x USB-C PD 3.1 + 1x USB-A', Thermal: 'CNC Aluminum Fin Array', Cable: '2m Braided 240W USB-C Included', Dimensions: '98 x 72 x 32mm' }),
      null, 'accessory', 0, 0, null, 4.7, 8, 36, 'approved'
    ],
    [
      store3, 'kinetix-air-purifier-arc', 'Kinetix Arc HEPA H13 Purifier', 'Kinetix', 'Smart Home',
      'Whisper-quiet architectural room air purifier with medical-grade H13 dual filtration, PM2.5 laser sensor, and Matter smart home support.',
      16999, 14, 3,
      '2 Years Motor & Sensor Warranty',
      '3-5 Day Scheduled Delivery',
      JSON.stringify({ CADR: '420 m3/h Coverage up to 550 sq ft', Filter: '360 True HEPA H13 + Carbon', Noise: '21 dB Sleep Mode', Connectivity: 'Wi-Fi · Matter · Thread', Dimensions: '240 x 240 x 510mm' }),
      null, 'smarthome', 0, 1, flashEnd, 4.8, 7, 19, 'approved'
    ],
    [
      store1, 'aether-slate-tablet-12', 'Aether Slate 12 OLED Tablet', 'Aether', 'Laptops',
      '6.1mm thin OLED canvas tablet with magnetic stylus support, quad-speaker array, and desktop class multitasking.',
      46999, 5, 11,
      '1 Year Official Warranty',
      '2-3 Day Insured Courier',
      JSON.stringify({ Display: '12.1" 120Hz Tandem OLED', Chipset: '8-Core Pro Silicon', Memory: '12GB RAM · 256GB', Battery: '10,000mAh · 45W', Weight: '495g' }),
      null, 'laptop', 0, 0, null, 4.7, 6, 15, 'approved'
    ],
    [
      store2, 'vanguard-desk-mic-usb', 'Vanguard Carbon Broadcast Mic', 'Vanguard', 'Audio',
      'Cardioid dynamic studio microphone with built-in 24-bit/96kHz DSP preamp and anodized emerald desk shockmount.',
      11999, 0, 2,
      '2 Years Studio Warranty',
      '2-4 Day Standard Courier',
      JSON.stringify({ Capsule: 'Dynamic Cardioid XLR + USB-C', BitDepth: '24-bit / 96kHz', Gain: '+60dB Clean Preamp', Monitoring: 'Zero-Latency 3.5mm', Mount: 'Integrated Shockmount' }),
      null, 'audio', 0, 0, null, 4.5, 4, 8, 'approved'
    ],
    [
      store3, 'kinetix-mech-keyboard-75', 'Kinetix Alloy 75% Mechanical Keyboard', 'Kinetix', 'Accessories',
      'Gasket-mounted CNC aluminum 75% wireless keyboard with hot-swappable tactile switches and subtle emerald underglow.',
      13499, 10, 16,
      '1 Year Switch & PCB Warranty',
      '2-3 Day Insured Courier',
      JSON.stringify({ Layout: '75% Compact (82 Keys)', Chassis: 'CNC 6063 Anodized Aluminum', Connectivity: 'Tri-Mode 2.4GHz / BT 5.3 / USB-C', Battery: '4000mAh', Switches: 'Pre-lubed Linear Emerald' }),
      null, 'accessory', 1, 0, null, 4.9, 10, 31, 'approved'
    ]
  ];

  const insertedProductIds = [];
  for (const p of productsSeed) {
    const id = insertProduct.run(...p).lastInsertRowid;
    insertedProductIds.push(id);
  }

  // Coupons
  db.prepare(`
    INSERT INTO coupons (code, description, discount_type, discount_value, min_order_amount, funded_by, store_id, max_uses, used_count, is_active, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run('BGL10', '10% platform-funded welcome offer on orders above ₹5,000', 'percent', 10, 5000, 'platform', null, 500, 14, 1, '2027-12-31T23:59:59Z');

  db.prepare(`
    INSERT INTO coupons (code, description, discount_type, discount_value, min_order_amount, funded_by, store_id, max_uses, used_count, is_active, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run('AETHER1500', '₹1,500 seller-funded instant savings on Aether Quantum Labs', 'flat', 1500, 15000, 'seller', store1, 200, 6, 1, '2027-12-31T23:59:59Z');

  // Promotional banners
  db.prepare(`
    INSERT INTO banners (title, subtitle, cta_text, target_view, is_active, priority)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(
    'Precision Flagship Hardware, Direct from Verified Makers',
    'Earn 2x Emerald Loyalty Points on flagship devices and compare studio-grade electronics side by side.',
    'Explore Flagships',
    'marketplace',
    1,
    1
  );

  // Seed realistic historical orders, tracking stages, financial ledger, and rewards ledger
  const seedOrders = [
    {
      orderNumber: 'BGL-2026-8412',
      customerId: customer1,
      daysAgo: 12,
      productId: insertedProductIds[0], // Aether X9
      storeId: store1,
      productName: 'Aether X9 Titanium 5G',
      qty: 1,
      unitPrice: 57199,
      platformDiscount: 0,
      sellerDiscount: 0,
      pointsDiscount: 0,
      commissionRate: 0.08,
      status: 'Delivered',
      trackingId: 'BGLEX-8841201',
      stages: ['Order placed', 'Seller accepted', 'Processing', 'Packed', 'Shipped', 'Out for delivery', 'Delivered'],
    },
    {
      orderNumber: 'BGL-2026-8635',
      customerId: customer1,
      daysAgo: 3,
      productId: insertedProductIds[3], // Vanguard ANC
      storeId: store2,
      productName: 'Vanguard Studio ANC Wireless',
      qty: 1,
      unitPrice: 21249,
      platformDiscount: 1000,
      sellerDiscount: 0,
      pointsDiscount: 0,
      commissionRate: 0.09,
      status: 'Out for delivery',
      trackingId: 'BGLEX-8863504',
      stages: ['Order placed', 'Seller accepted', 'Processing', 'Packed', 'Shipped', 'Out for delivery'],
    },
    {
      orderNumber: 'BGL-2026-8701',
      customerId: customer2,
      daysAgo: 1,
      productId: insertedProductIds[2], // Aether Blade Pro
      storeId: store1,
      productName: 'Aether Blade Pro 15 Workstation',
      qty: 1,
      unitPrice: 116099,
      platformDiscount: 0,
      sellerDiscount: 1500,
      pointsDiscount: 0,
      commissionRate: 0.08,
      status: 'Packed',
      trackingId: 'BGLEX-8870109',
      stages: ['Order placed', 'Seller accepted', 'Processing', 'Packed'],
    },
    {
      orderNumber: 'BGL-2026-8510',
      customerId: customer2,
      daysAgo: 7,
      productId: insertedProductIds[6], // Kinetix Chronos Ti
      storeId: store3,
      productName: 'Kinetix Chronos Ti Smartwatch',
      qty: 1,
      unitPrice: 25649,
      platformDiscount: 0,
      sellerDiscount: 0,
      pointsDiscount: 200,
      commissionRate: 0.075,
      status: 'Delivered',
      trackingId: 'BGLEX-8851002',
      stages: ['Order placed', 'Seller accepted', 'Processing', 'Packed', 'Shipped', 'Out for delivery', 'Delivered'],
    },
  ];

  for (const o of seedOrders) {
    const createdAt = new Date(Date.now() - o.daysAgo * 86400000).toISOString();
    const estDelivery = new Date(Date.now() + (5 - o.daysAgo) * 86400000).toISOString().slice(0, 10);
    const gross = o.unitPrice * o.qty;
    const totalPaid = Math.max(0, gross - o.platformDiscount - o.sellerDiscount - o.pointsDiscount);
    const commission = Math.round(gross * o.commissionRate * 100) / 100;
    const sellerNet = Math.round((gross - commission - o.sellerDiscount) * 100) / 100;

    const orderId = db.prepare(`
      INSERT INTO orders (
        order_number, customer_id, status, subtotal_amount, discount_platform, discount_seller,
        points_redeemed, points_discount_amount, total_paid, coupon_code, shipping_address_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      o.orderNumber, o.customerId, o.status, gross, o.platformDiscount, o.sellerDiscount,
      o.pointsDiscount, o.pointsDiscount, totalPaid,
      o.sellerDiscount > 0 ? 'AETHER1500' : (o.platformDiscount > 0 ? 'BGL10' : null),
      JSON.stringify({ fullName: 'Aria Deshmukh', phone: '+91 98450 22190', line1: '42 Indiranagar 100ft Rd', city: 'Bengaluru', postalCode: '560038' }),
      createdAt
    ).lastInsertRowid;

    const itemId = db.prepare(`
      INSERT INTO order_items (
        order_id, product_id, store_id, product_name, quantity, unit_price, line_total,
        status, tracking_id, delivery_partner, estimated_delivery, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      orderId, o.productId, o.storeId, o.productName, o.qty, o.unitPrice, gross,
      o.status, o.trackingId, 'BGL Express Logistics', estDelivery, createdAt
    ).lastInsertRowid;

    o.stages.forEach((stage, idx) => {
      const stageTime = new Date(Date.parse(createdAt) + idx * 3600000 * 6).toISOString();
      db.prepare(`
        INSERT INTO order_tracking_history (order_item_id, status, note, updated_by, created_at)
        VALUES (?, ?, ?, ?, ?)
      `).run(itemId, stage, `Shipment status updated to ${stage}.`, idx === 0 ? 'System' : 'Seller Fulfillment', stageTime);
    });

    // Financial ledger entries
    const insertLedger = db.prepare(`
      INSERT INTO financial_ledger (order_id, order_item_id, store_id, entry_type, amount, direction, description, reconciliation_status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    insertLedger.run(orderId, itemId, null, 'customer_payment', totalPaid, 'credit', `Customer payment for ${o.orderNumber}`, 'reconciled', createdAt);
    insertLedger.run(orderId, itemId, null, 'order_amount', gross, 'credit', `Order gross value ${o.orderNumber}`, 'reconciled', createdAt);
    insertLedger.run(orderId, itemId, o.storeId, 'seller_gross', gross, 'credit', `Seller gross sales for ${o.productName}`, 'reconciled', createdAt);
    insertLedger.run(orderId, itemId, o.storeId, 'platform_commission', commission, 'credit', `Platform commission (${(o.commissionRate * 100).toFixed(1)}%)`, 'reconciled', createdAt);
    if (o.platformDiscount > 0) {
      insertLedger.run(orderId, itemId, null, 'platform_discount', o.platformDiscount, 'debit', 'Platform-funded coupon discount', 'reconciled', createdAt);
    }
    if (o.sellerDiscount > 0) {
      insertLedger.run(orderId, itemId, o.storeId, 'seller_discount', o.sellerDiscount, 'debit', 'Seller-funded coupon discount', 'reconciled', createdAt);
    }
    insertLedger.run(orderId, itemId, o.storeId, 'seller_net', sellerNet, 'credit', `Net payable earnings for ${o.orderNumber}`, 'reconciled', createdAt);
  }

  // Seed one payout record for Store 1 (demonstrating payout != gross revenue)
  db.prepare(`
    INSERT INTO seller_payouts (store_id, amount, status, reference_code, note, created_at, processed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(store1, 35000, 'paid', 'PAY-BGL-90412', 'Bi-weekly verified settlement batch', new Date(Date.now() - 5 * 86400000).toISOString(), new Date(Date.now() - 4 * 86400000).toISOString());

  db.prepare(`
    INSERT INTO financial_ledger (store_id, entry_type, amount, direction, description, reconciliation_status)
    VALUES (?, 'payout', ?, 'debit', ?, 'reconciled')
  `).run(store1, 35000, 'Seller payout settled · Ref PAY-BGL-90412');

  // Seed verified reviews & Q&A
  db.prepare(`
    INSERT INTO reviews (user_id, product_id, store_id, rating, title, comment, is_verified_purchase, reward_claimed)
    VALUES (?, ?, ?, ?, ?, ?, 1, 1)
  `).run(customer1, insertedProductIds[0], store1, 5, 'Refined titanium chassis and crisp low-light camera', 'The emerald matte glass back looks understated in person and battery easily lasts a day and a half.');

  db.prepare(`
    INSERT INTO reviews (user_id, product_id, store_id, rating, title, comment, is_verified_purchase, reward_claimed)
    VALUES (?, ?, ?, ?, ?, ?, 1, 1)
  `).run(customer2, insertedProductIds[6], store3, 5, 'Sapphire glass stays spotless', 'Dual-band GPS locks within seconds outdoors and the 14-day battery claim holds up in real use.');

  db.prepare(`
    INSERT INTO product_qa (product_id, user_id, question, answer, answered_by)
    VALUES (?, ?, ?, ?, ?)
  `).run(
    insertedProductIds[0],
    customer2,
    'Does the Aether X9 Titanium 5G include the 80W GaN charger inside the retail box?',
    'Yes, every Aether X9 unit ships with the 80W braided USB-C GaN adapter and a protective matte bumper.',
    'Aether Quantum Labs (Verified Seller)'
  );

  // Rewards ledger entries for Aria
  db.prepare(`
    INSERT INTO rewards_ledger (user_id, points_delta, type, reference_id, description)
    VALUES (?, ?, ?, ?, ?)
  `).run(customer1, 1140, 'purchase_earn', 'BGL-2026-8412', 'Earned points on Aether X9 Titanium 5G');
  db.prepare(`
    INSERT INTO rewards_ledger (user_id, points_delta, type, reference_id, description)
    VALUES (?, ?, ?, ?, ?)
  `).run(customer1, 50, 'review_bonus', 'REV-1', 'Verified purchase review bonus');
  db.prepare(`
    INSERT INTO rewards_ledger (user_id, points_delta, type, reference_id, description)
    VALUES (?, ?, ?, ?, ?)
  `).run(customer1, 230, 'purchase_earn', 'BGL-2026-8635', 'Earned points on Vanguard Studio ANC Wireless');

  // Notifications for Aria
  db.prepare(`
    INSERT INTO notifications (user_id, title, message, type, link_view)
    VALUES (?, ?, ?, ?, ?)
  `).run(
    customer1,
    'Out for delivery · BGL-2026-8635',
    'Your Vanguard Studio ANC Wireless is out for delivery with BGL Express Logistics (Tracking: BGLEX-8863504).',
    'order',
    'track'
  );

  // Seed one support ticket
  db.prepare(`
    INSERT INTO support_tickets (user_id, order_id, subject, category, message, status, admin_reply)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    customer1,
    1,
    'GST Invoice copy request',
    'Billing & Invoice',
    'Could you enable downloadable tax invoice details for order BGL-2026-8412?',
    'resolved',
    'Your BGLCart GST invoice summary has been attached to your order tracking receipt.'
  );
}
