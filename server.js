import 'dotenv/config';
import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { seedDatabase } from './seed.js';
import authRoutes from './routes/auth.js';
import catalogRoutes from './routes/catalog.js';
import storesRoutes from './routes/stores.js';
import ordersRoutes from './routes/orders.js';
import rewardsRoutes from './routes/rewards.js';
import adminRoutes from './routes/admin.js';
import { runShoppingAssistant } from './services/aiAssistant.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

seedDatabase();

const app = express();
app.set('trust proxy', true);
app.use(express.json({ limit: '1mb' }));

// CORS middleware for separate frontend deployment (CLIENT_URL env var)
const allowedOrigins = (process.env.CLIENT_URL || '')
  .split(',')
  .map((o) => o.trim().replace(/\/+$/, ''))
  .filter(Boolean);

app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && (allowedOrigins.includes(origin) || origin.startsWith('http://localhost:'))) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  }
  if (req.method === 'OPTIONS') {
    return res.sendStatus(204);
  }
  next();
});

// BGLCart API v1
app.get('/api/v1/health', (req, res) => {
  res.json({
    service: 'BGLCart API',
    version: 'v1',
    status: 'ok',
    aiConfigured: Boolean(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY !== 'MY_GEMINI_API_KEY'),
  });
});

app.use('/api/v1/auth', authRoutes);
app.use('/api/v1/catalog', catalogRoutes);
app.use('/api/v1/stores', storesRoutes);
app.use('/api/v1/orders', ordersRoutes);
app.use('/api/v1/rewards', rewardsRoutes);
app.use('/api/v1/admin', adminRoutes);

app.post('/api/v1/assistant/query', async (req, res) => {
  try {
    const { message, history } = req.body || {};
    if (!message || String(message).trim().length < 2) {
      return res.status(400).json({ error: 'Please enter a shopping question or product requirement.' });
    }
    const result = await runShoppingAssistant({ message: String(message), history: Array.isArray(history) ? history : [] });
    res.json(result);
  } catch (err) {
    const status = err?.status || 500;
    res.status(status).json({
      error: err?.message || 'Unable to query BGLCart AI Assistant right now.',
    });
  }
});

const SERVE_CLIENT = process.env.SERVE_CLIENT === 'true';
const PORT = parseInt(process.env.PORT || (SERVE_CLIENT ? '3000' : '5000'), 10);

async function startServer() {
  if (SERVE_CLIENT) {
    const clientRoot = path.resolve(__dirname, '..', 'client');
    if (process.env.NODE_ENV === 'production') {
      const distDir = path.join(clientRoot, 'dist');
      app.use(express.static(distDir));
      app.get('*', (req, res) => {
        res.sendFile(path.join(distDir, 'index.html'));
      });
    } else {
      const { createServer: createViteServer } = await import('vite');
      const vite = await createViteServer({
        root: clientRoot,
        configFile: path.join(clientRoot, 'vite.config.js'),
        server: { middlewareMode: true },
        appType: 'spa',
      });
      app.use(vite.middlewares);
    }
  } else {
    app.get('/', (req, res) => {
      res.json({
        service: 'BGLCart Backend API',
        version: 'v1',
        docs: '/api/v1/health',
      });
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`BGLCart backend running on http://0.0.0.0:${PORT}`);
  });
}

startServer();
