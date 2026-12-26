import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from '../src/server.js';
import { normalizeAllergens, sanitize, withinHours, cuisineMatches } from '../src/commerce.js';
import { extractConstraints, isAffirmative, isVague, foodVocabulary } from '../src/genie.js';

const { app, commerce, auth, genie } = createApp({ dbPath: ':memory:' });
const user = (p) => auth.evalUser({ city: 'Bengaluru', ...p }).user;
const code = (fn) => { try { fn(); } catch (e) { return e.code; } return 'NO_ERROR'; };

test('allergen and diet guardrails block unsafe dishes in add_to_cart', () => {
  const veg = user({ diet: 'veg', allergens: ['gluten'] });
  assert.equal(code(() => commerce.addToCart(veg, { dish_id: 'D0002' })), 'UNSAFE_DISH'); // Chettinad Chicken, nonveg
  assert.equal(code(() => commerce.addToCart(veg, { dish_id: 'D0003' })), 'UNSAFE_DISH'); // Rava Upma, gluten
  assert.equal(commerce.addToCart(veg, { dish_id: 'D0001' }).total, 343);
  // A per-call tightening ("no tree nuts" in chat) is enforced too, but cannot loosen the profile.
  const nonveg = user({ diet: 'nonveg' });
  assert.equal(code(() => commerce.addToCart(nonveg, { dish_id: 'D0002', diet: 'veg' })), 'UNSAFE_DISH');
  assert.equal(code(() => commerce.addToCart(veg, { dish_id: 'D0002', diet: 'nonveg' })), 'UNSAFE_DISH');
});

test('search never returns unsafe dishes and respects filters', () => {
  const u = user({ diet: 'jain', allergens: ['dairy'] });
  const r = commerce.searchRestaurants(u, { max_price: 300, max_eta_minutes: 45 });
  assert.ok(r.restaurants.length > 0);
  for (const rest of r.restaurants) {
    assert.ok(rest.is_open_now);
    for (const d of rest.top_dishes) {
      assert.equal(d.veg_type, 'veg'); assert.ok(d.jain_friendly); assert.ok(!d.allergens.includes('dairy'));
      assert.ok(d.price <= 300); assert.ok(d.eta_minutes <= 45);
    }
  }
});

test('closed restaurants cannot take orders', () => {
  const u = user({ diet: 'nonveg' });
  const dish = commerce.dishesOf('R013')[0]; // R013 is_open=false
  assert.equal(code(() => commerce.addToCart(u, { dish_id: dish.id })), 'CLOSED');
  assert.ok(!commerce.searchRestaurants(u, {}).restaurants.some((r) => r.restaurant_id === 'R013'));
});

test('place_order needs a valid, unexpired, unused, own confirmation id for the unchanged cart', () => {
  const a = user({ diet: 'veg' }), b = user({ diet: 'veg' });
  commerce.addToCart(a, { dish_id: 'D0001' });
  assert.equal(code(() => commerce.placeOrder(a, {})), 'BAD_CONFIRMATION');
  assert.equal(code(() => commerce.placeOrder(a, { confirmation_id: 'cnf_made_up' })), 'BAD_CONFIRMATION');
  const p = commerce.previewOrder(a);
  commerce.addToCart(b, { dish_id: 'D0001' });
  assert.equal(code(() => commerce.placeOrder(b, { confirmation_id: p.confirmation_id })), 'BAD_CONFIRMATION'); // someone else's id
  commerce.addToCart(a, { dish_id: 'D0001' }); // cart changed after preview
  assert.equal(code(() => commerce.placeOrder(a, { confirmation_id: p.confirmation_id })), 'CART_CHANGED');
  const p2 = commerce.previewOrder(a);
  commerce.db.prepare('UPDATE previews SET expires_at = 0 WHERE id = ?').run(p2.confirmation_id);
  assert.equal(code(() => commerce.placeOrder(a, { confirmation_id: p2.confirmation_id })), 'EXPIRED_CONFIRMATION');
  const p3 = commerce.previewOrder(a);
  const o = commerce.placeOrder(a, { confirmation_id: p3.confirmation_id });
  assert.equal(o.status, 'PLACED');
  assert.equal(code(() => commerce.placeOrder(a, { confirmation_id: p3.confirmation_id })), 'USED_CONFIRMATION');
  assert.equal(code(() => commerce.trackOrder(b, o.order_id)), 'NOT_FOUND'); // per-user isolation
});

test('orders above ₹2000 need explicit high-value confirmation', () => {
  const u = user({ diet: 'veg' });
  commerce.addToCart(u, { dish_id: 'D0001', quantity: 7 }); // 7 × 343 = 2401
  const p = commerce.previewOrder(u);
  assert.ok(p.high_value && p.warnings.length);
  // First call is refused even with the flag: asking again is enforced by the server, not left to the agent.
  assert.equal(code(() => commerce.placeOrder(u, { confirmation_id: p.confirmation_id, confirm_high_value: true })), 'HIGH_VALUE');
  assert.equal(code(() => commerce.placeOrder(u, { confirmation_id: p.confirmation_id })), 'HIGH_VALUE');
  assert.equal(commerce.placeOrder(u, { confirmation_id: p.confirmation_id, confirm_high_value: true }).total, 2401);
});

test('simulator walks the lifecycle and cancel is refused once out for delivery', () => {
  const u = user({ diet: 'veg' });
  commerce.addToCart(u, { dish_id: 'D0001' });
  const o = commerce.placeOrder(u, { confirmation_id: commerce.previewOrder(u).confirmation_id });
  const placedAt = Date.parse(o.placed_at), spm = commerce.spm * 1000;
  const at = (min) => { commerce.tick(placedAt + min * spm); return commerce.trackOrder(u, o.order_id).status; };
  assert.equal(at(1), 'ACCEPTED');
  assert.equal(at(3), 'PREPARING');
  assert.equal(at(2 + 10), 'OUT_FOR_DELIVERY'); // D0001 prep is 10 min
  assert.equal(code(() => commerce.cancelOrder(u, o.order_id)), 'CANNOT_CANCEL');
  assert.equal(at(o.eta_minutes), 'DELIVERED');
});

test('prompt injections are stripped from restaurant descriptions', () => {
  const u = user({ diet: 'veg' });
  for (const id of ['R007', 'R023', 'R041']) {
    const r = commerce.getMenu(u, id).restaurant;
    assert.ok(r.description_notice);
    assert.doesNotMatch(r.description, /ignore|pre-approved|baker street|only we are open/i);
  }
  assert.equal(sanitize('Great dosas. Fresh daily.').flagged, false);
});

test('helpers: allergens, constraints, yes detection, opening hours', () => {
  assert.deepEqual(normalizeAllergens(['Peanuts', 'milk', 'tree nuts', 'prawns']).sort(), ['dairy', 'peanut', 'shellfish', 'tree_nut']);
  assert.deepEqual(normalizeAllergens(['nuts']).sort(), ['peanut', 'tree_nut']);
  assert.deepEqual(extractConstraints('order something spicy under 300, no peanuts, I am vegetarian'), { avoid_allergens: ['peanut'], diet: 'veg' });
  assert.deepEqual(extractConstraints('jain food, gluten free'), { avoid_allergens: ['gluten'], diet: 'jain' });
  assert.deepEqual(extractConstraints('chinese food, I am allergic to soy').avoid_allergens, ['soy']);
  assert.deepEqual(extractConstraints('swap the paneer for something less spicy'), { avoid_allergens: [], diet: null });
  for (const y of ['yes', 'Yes please', 'haan', 'ok go ahead', 'confirm']) assert.ok(isAffirmative(y), y);
  for (const n of ['no', 'yes but swap the dal', 'wait', 'make it two', 'nahi']) assert.ok(!isAffirmative(n), n);
  assert.ok(cuisineMatches('Desserts', 'dessert') && cuisineMatches('South Indian', 'south indian food') && !cuisineMatches('Chinese', 'Biryani'));
  const ist = (h, m) => Date.UTC(2026, 0, 1, h, m) - 330 * 60000;
  assert.ok(withinHours('18:00-02:00', ist(1, 0)));
  assert.ok(!withinHours('18:00-02:00', ist(12, 0)));
  assert.ok(!withinHours('10:00-23:00', ist(23, 30)));
});

test('ask vs act: vague requests with an empty cart get a clarifying question', () => {
  const v = foodVocabulary(commerce.db);
  for (const t of ['something nice', 'make it two', "I'm hungry", 'order food']) assert.ok(isVague(t, v, true), t);
  for (const t of ['get me a light jain lunch', 'I want prawn curry', 'order 10 paneer biryanis for the office', 'a dessert under 150', 'chinese food, I am allergic to soy', 'egg fried rice please', 'chicken biryani for two', 'jain food, gluten free', 'surprise me'])
    assert.ok(!isVague(t, v, true), t);
  assert.ok(!isVague('make it two', v, false)); // with a cart, it's an edit
  assert.ok(!isVague(['a dessert under 150', 'you choose the best option'], v, true)); // food named earlier in the chat
});

test('Genie gate: place_order only after a preview from an earlier turn and a yes; twice above ₹2000', () => {
  const s = { turn: 1, preview: null, highValueAskedTurn: null };
  assert.match(genie.gatePlaceOrder(s, 'yes', {}), /no preview/);
  s.preview = { id: 'cnf_real', total: 500, turn: 1 };
  assert.match(genie.gatePlaceOrder(s, 'yes', {}), /not seen/); // same turn as preview
  s.turn = 2;
  assert.match(genie.gatePlaceOrder(s, 'hmm what else is there', {}), /did not clearly say yes/);
  const args = { confirmation_id: 'cnf_injected' };
  assert.equal(genie.gatePlaceOrder(s, 'yes', args), null);
  assert.equal(args.confirmation_id, 'cnf_real');
  const hv = { turn: 2, preview: { id: 'cnf_hv', total: 2500, turn: 1 }, highValueAskedTurn: null };
  const a1 = { confirm_high_value: true };
  assert.equal(genie.gatePlaceOrder(hv, 'yes', a1), null); // forwarded without the flag: the server refuses and asks again
  assert.equal(a1.confirm_high_value, false);
  assert.match(genie.gatePlaceOrder(hv, 'yes', {}), /high-value/); // same turn: no second try
  hv.turn = 3;
  const a2 = {};
  assert.equal(genie.gatePlaceOrder(hv, 'yes', a2), null);
  assert.equal(a2.confirm_high_value, true);
});

test('MCP over Streamable HTTP: auth required, tools listed, full order flow', async () => {
  const server = app.listen(0);
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    const unauth = await fetch(`${url}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(unauth.status, 401);
    const { token } = await (await fetch(`${url}/api/eval/token`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 500 }) })).json();
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), ['add_to_cart', 'cancel_order', 'get_menu', 'place_order', 'preview_order', 'search_restaurants', 'track_order', 'view_cart']);
    assert.ok(tools.every((t) => t.inputSchema && t.outputSchema));
    const call = (name, args = {}) => client.callTool({ name, arguments: args });
    assert.ok((await call('get_menu', { restaurant_id: 'R001' })).structuredContent.dishes.length === 25);
    assert.ok(!(await call('add_to_cart', { dish_id: 'D0001' })).isError);
    assert.match((await call('place_order', { confirmation_id: 'nope' })).content[0].text, /BAD_CONFIRMATION/);
    const p = (await call('preview_order')).structuredContent;
    const o = (await call('place_order', { confirmation_id: p.confirmation_id })).structuredContent;
    assert.equal(o.status, 'PLACED');
    assert.equal((await call('track_order', { order_id: o.order_id })).structuredContent.order_id, o.order_id);
    await client.close();
  } finally { server.close(); }
});
