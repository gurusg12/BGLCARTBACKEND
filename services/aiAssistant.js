import { GoogleGenAI, Type } from '@google/genai';
import db from '../db.js';

function queryCatalogFromSqlite({ query = '', category = '', maxPrice = null, minPrice = null, onlyDeals = false } = {}) {
  const conditions = ["p.approval_status = 'approved'", "s.status = 'approved'", 'p.stock > 0'];
  const params = [];

  if (query && String(query).trim()) {
    const tokens = String(query).trim().split(/\s+/).filter((t) => t.length > 1).slice(0, 5);
    if (tokens.length > 0) {
      const orClauses = tokens.map(() => '(p.name LIKE ? OR p.brand LIKE ? OR p.category LIKE ? OR p.description LIKE ? OR p.specs_json LIKE ?)');
      conditions.push(`(${orClauses.join(' OR ')})`);
      for (const tok of tokens) {
        const like = `%${tok}%`;
        params.push(like, like, like, like, like);
      }
    }
  }
  if (category && category !== 'All') {
    conditions.push('LOWER(p.category) = LOWER(?)');
    params.push(String(category).trim());
  }
  if (maxPrice !== null && maxPrice !== undefined && Number(maxPrice) > 0) {
    conditions.push('(p.price * (1 - p.discount_percent / 100.0)) <= ?');
    params.push(Number(maxPrice));
  }
  if (minPrice !== null && minPrice !== undefined && Number(minPrice) > 0) {
    conditions.push('(p.price * (1 - p.discount_percent / 100.0)) >= ?');
    params.push(Number(minPrice));
  }
  if (onlyDeals) {
    conditions.push('(p.discount_percent > 0 OR p.is_flash_sale = 1)');
  }

  const rows = db.prepare(`
    SELECT p.id, p.slug, p.name, p.brand, p.category, p.description, p.price, p.discount_percent,
           p.stock, p.warranty, p.delivery_info, p.specs_json, p.image_url, p.visual_variant,
           p.rating_avg, p.is_flash_sale, s.name AS store_name, s.slug AS store_slug, s.is_verified AS store_verified
    FROM products p
    JOIN stores s ON s.id = p.store_id
    WHERE ${conditions.join(' AND ')}
    ORDER BY p.is_trending DESC, p.rating_avg DESC
    LIMIT 8
  `).all(...params);

  return rows.map((r) => {
    let specs = {};
    try { specs = JSON.parse(r.specs_json || '{}'); } catch { specs = {}; }
    return {
      id: r.id,
      slug: r.slug,
      name: r.name,
      brand: r.brand,
      category: r.category,
      price: r.price,
      discount_percent: r.discount_percent,
      effective_price: Math.round(r.price * (1 - (r.discount_percent || 0) / 100)),
      stock: r.stock,
      warranty: r.warranty,
      delivery_info: r.delivery_info,
      rating_avg: r.rating_avg,
      is_flash_sale: Boolean(r.is_flash_sale),
      store_name: r.store_name,
      store_slug: r.store_slug,
      store_verified: Boolean(r.store_verified),
      image_url: r.image_url,
      visual_variant: r.visual_variant,
      specs,
    };
  });
}

function deterministicFallbackSearch(message) {
  const lower = String(message || '').toLowerCase();
  let maxPrice = null;
  const priceMatch = lower.match(/(?:under|below|less than|budget|upto|up to)\s*[₹rs.\s]*([0-9,]+)/i);
  if (priceMatch && priceMatch[1]) {
    maxPrice = parseInt(priceMatch[1].replace(/,/g, ''), 10);
  }

  let category = '';
  if (/phone|smartphone|mobile|5g/.test(lower)) category = 'Smartphones';
  else if (/laptop|workstation|tablet|computer/.test(lower)) category = 'Laptops';
  else if (/headphone|audio|earbud|mic|sound/.test(lower)) category = 'Audio';
  else if (/watch|wearable|smartwatch/.test(lower)) category = 'Wearables';
  else if (/camera|lens|optic/.test(lower)) category = 'Cameras';
  else if (/purifier|smart home|home/.test(lower)) category = 'Smart Home';
  else if (/keyboard|charger|dock|accessory|accessories/.test(lower)) category = 'Accessories';

  const onlyDeals = /discount|deal|flash|sale|offer/.test(lower);
  const cleanedQuery = lower
    .replace(/under\s*[₹rs.\s]*[0-9,]+/gi, '')
    .replace(/find me|show me|recommend|best|with|good|under|below|a|an|the|for/gi, ' ')
    .trim();

  let results = queryCatalogFromSqlite({ query: cleanedQuery, category, maxPrice, onlyDeals });
  if (results.length === 0 && category) {
    results = queryCatalogFromSqlite({ category, maxPrice, onlyDeals });
  }
  if (results.length === 0 && maxPrice) {
    results = queryCatalogFromSqlite({ maxPrice });
  }
  return { results, extractedFilters: { category: category || 'All', maxPrice, onlyDeals } };
}

export async function runShoppingAssistant({ message, history = [] }) {
  const cfg = db.prepare('SELECT ai_enabled, ai_system_note FROM rewards_config WHERE id = 1').get();
  const apiKey = process.env.GEMINI_API_KEY;

  if (!cfg?.ai_enabled) {
    const { results, extractedFilters } = deterministicFallbackSearch(message);
    return {
      mode: 'catalog_filter',
      aiConfigured: Boolean(apiKey),
      aiEnabled: false,
      reply: `AI assistant is currently paused by marketplace administration. Showing ${results.length} matching live catalog product(s) using direct SQLite filtering.`,
      products: results,
      filters: extractedFilters,
    };
  }

  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    const { results, extractedFilters } = deterministicFallbackSearch(message);
    return {
      mode: 'catalog_filter',
      aiConfigured: false,
      aiEnabled: true,
      reply: results.length > 0
        ? `Live catalog search found ${results.length} verified product(s) matching your query. (Configure GEMINI_API_KEY on the server to enable conversational AI specification analysis.)`
        : 'No live products matched those exact constraints. Try broadening your budget or category.',
      products: results,
      filters: extractedFilters,
    };
  }

  const ai = new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });

  const searchCatalogTool = {
    name: 'searchBGLCartCatalog',
    description: 'Search live approved BGLCart marketplace products by keyword, category, budget maxPrice in INR, or active deals.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        query: { type: Type.STRING, description: 'Product keywords like camera, 5G, OLED, ANC, keyboard' },
        category: { type: Type.STRING, description: 'Category: Smartphones, Laptops, Audio, Wearables, Cameras, Smart Home, or Accessories' },
        maxPrice: { type: Type.NUMBER, description: 'Maximum effective price in INR' },
        onlyDeals: { type: Type.BOOLEAN, description: 'Set true to filter only discounted or flash sale items' },
      },
    },
  };

  const getAllCategoriesTool = {
    name: 'getMarketplaceSummary',
    description: 'Get available categories, active coupons, and verified seller count on BGLCart.',
    parameters: {
      type: Type.OBJECT,
      properties: {},
    },
  };

  const systemInstruction = [
    'You are the BGLCart Shopping Assistant on a futuristic multi-vendor marketplace.',
    'STRICT GROUNDING RULES:',
    '1. Always call searchBGLCartCatalog or getMarketplaceSummary before recommending any product.',
    '2. NEVER invent product names, prices, discounts, stock counts, warranties, or seller names.',
    '3. Only quote exact numbers returned by the tool calls in INR (₹).',
    '4. Compare specifications clearly and concisely when multiple products match.',
    cfg?.ai_system_note ? `Admin guidance: ${cfg.ai_system_note}` : '',
  ].filter(Boolean).join('\n');

  const contents = [
    ...history.slice(-6).map((h) => ({
      role: h.role === 'model' ? 'model' : 'user',
      parts: [{ text: String(h.text || '') }],
    })),
    { role: 'user', parts: [{ text: String(message || '') }] },
  ];

  const collectedProducts = new Map();

  const firstResponse = await ai.models.generateContent({
    model: 'gemini-4-hydrogen',
    contents,
    config: {
      systemInstruction,
      tools: [{ functionDeclarations: [searchCatalogTool, getAllCategoriesTool] }],
    },
  });

  const functionCalls = firstResponse.functionCalls || [];
  if (functionCalls.length > 0) {
    const previousContent = firstResponse.candidates?.[0]?.content;
    const toolResponseParts = [];

    for (const fc of functionCalls) {
      if (fc.name === 'searchBGLCartCatalog') {
        const items = queryCatalogFromSqlite(fc.args || {});
        for (const it of items) collectedProducts.set(it.id, it);
        toolResponseParts.push({
          functionResponse: {
            id: fc.id,
            name: fc.name,
            response: { products: items },
          },
        });
      } else if (fc.name === 'getMarketplaceSummary') {
        const cats = db.prepare("SELECT category, COUNT(*) AS count FROM products WHERE approval_status = 'approved' GROUP BY category").all();
        const coupons = db.prepare('SELECT code, description FROM coupons WHERE is_active = 1').all();
        toolResponseParts.push({
          functionResponse: {
            id: fc.id,
            name: fc.name,
            response: { categories: cats, coupons },
          },
        });
      }
    }

    const followUpContents = [
      ...contents,
      ...(previousContent ? [previousContent] : []),
      { role: 'user', parts: toolResponseParts },
    ];

    const finalResponse = await ai.models.generateContent({
      model: 'gemini-4-hydrogen',
      contents: followUpContents,
      config: { systemInstruction },
    });

    return {
      mode: 'gemini_ai',
      aiConfigured: true,
      aiEnabled: true,
      reply: finalResponse.text || 'Here are the verified BGLCart products matching your request.',
      products: Array.from(collectedProducts.values()),
    };
  }

  return {
    mode: 'gemini_ai',
    aiConfigured: true,
    aiEnabled: true,
    reply: firstResponse.text || 'How can I help you compare or discover products on BGLCart today?',
    products: Array.from(collectedProducts.values()),
  };
}
