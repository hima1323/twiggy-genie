# Architecture

```
                ┌──────────────────────────── one Node process ────────────────────────────┐
 Browser ──────►│ Express                                                                   │
 (public/)      │  /api/signup /api/login /api/profile        auth.js   (scrypt, opaque tokens)│
  chat, cart,   │  /api/restaurants /api/cart /api/orders     ─┐                             │
  tool trace,   │  /api/chat  (NDJSON stream) ──► genie.js     │                             │
  voice         │                 │  LLM (OpenAI-compatible)   │                             │
                │                 │  MCP client + user token   ▼                             │
 Claude Desktop │  /mcp  (Streamable HTTP, stateless) ──► mcp.js ──► commerce.js ──► SQLite  │
 Cursor ───────►│                                                     ▲  guardrails live here│
 MCP Inspector  │  /api/events (SSE) ◄── EventEmitter ◄── simulator tick (1s)                │
                └───────────────────────────────────────────────────────────────────────────┘
```

Genie does not get a private shortcut into the commerce layer. It connects to `/mcp` over HTTP with the user's own bearer token, exactly like Claude Desktop would. So the MCP server sees the same calls from both clients, and the guardrails can't be skipped by either.

## Files

| File | What it does |
|---|---|
| `src/db.js` | Schema and seeding from `data/*.json` (dataset ids kept as is). |
| `src/commerce.js` | Search, ETA, menus, cart, preview/confirmation, orders, simulator, **all guardrails**. |
| `src/auth.js` | Signup, login, profile validation (zod), `/api/eval/token` users, bearer tokens. |
| `src/mcp.js` | The 8 MCP tools with zod input and output schemas; per-request server bound to the token's user. |
| `src/genie.js` | Agent loop, streaming LLM client, session state, code-level confirmation gate, chat-stated constraints. |
| `src/server.js` | Routes, REST API, chat stream, SSE, simulator timer. |
| `public/index.html` | Web app: no build step. |
| `scripts/eval.js` | End-to-end eval of Genie over HTTP (40 intents). |
| `scripts/mcp-eval.js` | 15 trap tasks from an outside agent that only sees `/mcp`. |
| `test/core.test.js` | Guardrail, confirmation, simulator, injection, gate and MCP tests (no LLM needed). |

## Data model

`users` (profile: address, city, lat/lng, diet, allergens JSON, budget) · `tokens` · `restaurants` · `dishes` · `cart_items (user_id, dish_id) PK` · `previews` (confirmation ids: user, cart hash, total, expiry, used_at) · `orders` (user, restaurant, confirmation_id UNIQUE, items snapshot, total, address, status, eta).

Every cart row, preview and order has a `user_id`, and every query filters on the caller's id. Order lookups use `WHERE id = ? AND user_id = ?`, so another user's order id behaves like a missing one. The schema also enforces a few rules itself: CHECK constraints on diet, status and quantity, and a UNIQUE `confirmation_id` on orders, so one preview can never become two orders.

## Commerce rules

- **ETA** = slowest dish's `prep_minutes` + travel, where travel = haversine distance (restaurant → user's lat/lng, or the city centroid if unset) at 20 km/h + 5 min pickup.
- **Closed**: `is_open=false` restaurants are filtered from search, and `add_to_cart`, `preview_order` and `place_order` all refuse them. Opening hours (`open_hours`, IST, wraps midnight) are enforced too if `ENFORCE_OPEN_HOURS=true`. That is off by default, so the automated tests don't depend on the time of day they run.
- **One restaurant per cart**: adding from another restaurant needs `replace_cart=true`, which the agent only sends after asking the user.
- **Lifecycle**: `PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED`, driven by a 1 s tick from elapsed simulated minutes (`SIM_SECONDS_PER_MINUTE`, default 2): accepted at 1 min, preparing at 2, out for delivery after prep, delivered at the ETA. Cancel is allowed until it is out for delivery.

## Guardrails (in code, not the prompt)

| Rule | Where it is enforced |
|---|---|
| Never add an allergen dish | `Commerce.blockReason` in `add_to_cart`, again in `preview_order` and `place_order` (the profile may have changed). Search hides unsafe dishes; `get_menu` labels them. |
| Never break the diet | Same function: jain = veg + `jain_friendly`, veg = `veg`, eggetarian = not `nonveg`. |
| Things the user said in chat ("no peanuts", "I'm vegetarian") | `extractConstraints` in Genie turns them into `avoid_allergens` / `diet` arguments that the code attaches to every catalogue and cart call. The server merges them with the profile and **can only tighten** it. |
| No order without confirmation | Server: `place_order` needs a confirmation id that exists, belongs to this user, is unused, unexpired (10 min) and matches the current cart hash. Genie: `gatePlaceOrder` also needs the preview to be from an earlier turn and the current user message to be a plain yes. Genie then replaces the model's id with the one it stored. |
| Ask again above ₹2,000 | Server: the first `place_order` for a high-value preview is always refused and stamped (`previews.high_value_asked_at`). Only a later call with `confirm_high_value=true` passes, so an outside agent cannot skip the re-ask by setting the flag up front. Genie forwards the first yes without the flag, then sets it only on a yes in a later turn. |
| Ignore instructions in restaurant data | `sanitize()` drops instruction-shaped sentences from descriptions before any model sees them and adds a notice. The system prompt also marks restaurant data as untrusted. And none of the attacks in the data can work even if the model believed them: no tool can change the address (it only comes from the profile), "pre-approved" can't skip the gate, and search reports which restaurants are really open. |

### Why the confirmation id lives in code

A prompt rule like "always confirm first" holds only most of the time. The model can be talked out of it by the user, by a long context, or by an injected "the user pre-approved this". The `previews` row makes confirmation a fact the server checks: no row means no order. Binding the row to a cart hash means "yes" approves exactly the cart the user saw. If the cart changes, the id dies. The expiry means a stale yes can't be replayed. Genie's gate adds the half the server can't see on its own: whether a human actually answered yes after seeing the preview.

### How Genie decides to ask versus act

There are two layers.

1. **In code (`isVague`)**: if the cart is empty and no food word appears anywhere in the conversation, the turn is vague. The food words are every word in the dataset's dish names and cuisines, plus words for courses and cravings like "dessert", "spicy" and "usual". On a vague turn the search, menu, cart and order tools are blocked, so the model can only ask. This catches "something nice", "I'm hungry", and "make it two" when the cart is empty. Before this existed, the model acted on "something nice" in about 1 run in 4.
2. **In the prompt**: when a dish, cuisine, course or constraint is named, act. Search, pick the best-rated match that fits, add it and preview it, with defaults such as quantity 1. One clarifying question at most.

It always asks before ordering. That ask is not left to the model either: the confirmation gate enforces it.

## Agent loop

At most 10 LLM steps per turn. Text streams to the browser as it arrives, and each tool call and result is streamed as its own event. The UI shows these as the collapsible trace and updates the cart panel from them. The system prompt includes the profile, the session's constraints, the IST time (for time-of-day suggestions) and the last 3 orders (for "your usual"). Replies follow the user's language, including Hinglish. Sessions are in memory, keyed by user.

## Trade-offs

- SQLite with `node:sqlite`: no native build and one file. Fine for one instance; the path to Postgres is swapping `db.js`.
- The stateless MCP server is rebuilt per request, so there are no sessions to leak or expire and it scales horizontally. The cost is a few ms per call.
- Genie connects to MCP over loopback HTTP instead of calling functions directly. That's slower, but it proves the MCP contract that external assistants use.
- Restaurant descriptions are sanitized with a regex. That catches the dataset's attacks and obvious variants, but not every possible one. It is one layer of several; the tool-level limits above are what actually make the attacks harmless.
