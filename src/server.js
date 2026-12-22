import express from 'express';
import { EventEmitter } from 'node:events';
import { ZodError } from 'zod';
import { openDb } from './db.js';
import { Commerce, GuardrailError } from './commerce.js';
import { Auth } from './auth.js';
import { mcpHandler } from './mcp.js';
import { Genie } from './genie.js';

const STATUS = { NOT_FOUND: 404, BAD_CONFIRMATION: 409, USED_CONFIRMATION: 409, EXPIRED_CONFIRMATION: 409, CART_CHANGED: 409, OTHER_RESTAURANT: 409 };

export function createApp({ dbPath, port = 3000, commerceOptions } = {}) {
  const db = openDb(dbPath);
  const commerce = new Commerce(db, {
    simSecondsPerMinute: Number(process.env.SIM_SECONDS_PER_MINUTE || 2),
    enforceOpenHours: process.env.ENFORCE_OPEN_HOURS === 'true',
    ...commerceOptions,
  });
  const auth = new Auth(db);
  const genie = new Genie({ commerce, mcpUrl: process.env.MCP_SELF_URL || `http://127.0.0.1:${port}/mcp` });
  const events = new EventEmitter().setMaxListeners(0);

  const app = express();
  app.use(express.json({ limit: '100kb' }));
  app.use(express.static(new URL('../public', import.meta.url).pathname));

  // Wrap a handler: JSON result, typed errors.
  const h = (fn) => async (req, res) => {
    try { res.json(await fn(req, res)); } catch (e) {
      if (e instanceof GuardrailError) return res.status(STATUS[e.code] || 400).json({ error: e.code, message: e.message });
      if (e instanceof ZodError) return res.status(400).json({ error: 'INVALID_INPUT', message: e.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') });
      if (/already registered|invalid email|password must/.test(e.message)) return res.status(400).json({ error: 'AUTH', message: e.message });
      console.error(e);
      res.status(500).json({ error: 'INTERNAL', message: 'Something went wrong' });
    }
  };
  const tokenOf = (req) => (req.headers.authorization || '').replace(/^Bearer\s+/i, '') || req.query.token;
  const authed = (req, res, next) => {
    req.user = auth.byToken(tokenOf(req));
    if (!req.user) return res.status(401).json({ error: 'UNAUTHORIZED', message: 'Missing or invalid bearer token' });
    req.token = tokenOf(req);
    next();
  };

  app.get('/health', (req, res) => res.json({ ok: true }));
  app.post('/api/signup', h((req) => auth.signup(req.body)));
  app.post('/api/login', h((req) => auth.login(req.body)));
  app.post('/api/eval/token', h((req) => ({ token: auth.evalUser(req.body || {}).token })));

  app.get('/api/profile', authed, h((req) => req.user));
  app.put('/api/profile', authed, h((req) => { genie.reset(req.user); return auth.updateProfile(req.user, req.body); }));

  // Commerce REST API (same service layer as the MCP tools).
  const num = (v) => (v === undefined || v === '' ? undefined : Number(v));
  app.get('/api/restaurants', authed, h((req) => {
    const q = req.query;
    return commerce.searchRestaurants(req.user, {
      query: q.query, cuisine: q.cuisine, city: q.city, max_price: num(q.max_price), min_rating: num(q.min_rating),
      max_eta_minutes: num(q.max_eta_minutes), veg_only: q.veg_only === 'true', min_spice: num(q.min_spice), max_spice: num(q.max_spice),
      open_only: q.open_only !== 'false', limit: num(q.limit),
    });
  }));
  app.get('/api/restaurants/:id/menu', authed, h((req) => commerce.getMenu(req.user, req.params.id)));
  app.get('/api/cart', authed, h((req) => commerce.viewCart(req.user)));
  app.post('/api/cart/items', authed, h((req) => commerce.addToCart(req.user, { dish_id: req.body.dish_id, quantity: req.body.quantity ?? 1, mode: req.body.mode, replace_cart: req.body.replace_cart })));
  app.post('/api/orders/preview', authed, h((req) => commerce.previewOrder(req.user)));
  app.post('/api/orders', authed, h((req) => commerce.placeOrder(req.user, req.body)));
  app.get('/api/orders', authed, h((req) => commerce.listOrders(req.user)));
  app.get('/api/orders/:id', authed, h((req) => commerce.trackOrder(req.user, req.params.id)));
  app.post('/api/orders/:id/cancel', authed, h((req) => commerce.cancelOrder(req.user, req.params.id)));

  // Genie chat: newline-delimited JSON events (text deltas, tool calls, tool results, cart, done).
  app.post('/api/chat', authed, async (req, res) => {
    const message = String(req.body?.message || '').slice(0, 2000).trim();
    if (!message) return res.status(400).json({ error: 'INVALID_INPUT', message: 'message is required' });
    res.setHeader('Content-Type', 'application/x-ndjson');
    res.setHeader('Cache-Control', 'no-cache');
    const emit = (e) => res.write(JSON.stringify(e) + '\n');
    try { await genie.chat(req.user, req.token, message, emit); } catch (e) {
      console.error(e);
      emit({ type: 'error', message: e.message });
    }
    res.end();
  });
  app.post('/api/chat/reset', authed, h((req) => { genie.reset(req.user); return { ok: true }; }));

  // Live order status, pushed by the simulator (SSE).
  app.get('/api/events', authed, (req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write(': connected\n\n');
    const send = (e) => { if (e.user_id === req.user.id) res.write(`event: order\ndata: ${JSON.stringify(e.order)}\n\n`); };
    const ping = setInterval(() => res.write(': ping\n\n'), 25000);
    events.on('order', send);
    req.on('close', () => { clearInterval(ping); events.off('order', send); });
  });

  app.all('/mcp', mcpHandler(commerce, auth));

  const sim = setInterval(() => { for (const e of commerce.tick()) events.emit('order', e); }, 1000);
  sim.unref();
  return { app, commerce, auth, genie, db };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.PORT || 3000);
  const { app } = createApp({ port });
  app.listen(port, () => console.log(`Twiggy on http://localhost:${port}  (MCP: /mcp)`));
}
