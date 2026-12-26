// SQLite via Node's built-in driver. One file, no native deps.
// ponytail: single-node SQLite; move to Postgres if we ever run >1 instance.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';

const dataDir = new URL('../data/', import.meta.url);

export function openDb(path = process.env.DB_PATH || 'twiggy.db') {
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      name TEXT NOT NULL DEFAULT '',
      address TEXT NOT NULL DEFAULT '',
      city TEXT NOT NULL,
      lat REAL, lng REAL,
      diet TEXT NOT NULL CHECK (diet IN ('veg','jain','eggetarian','nonveg')),
      allergens TEXT NOT NULL DEFAULT '[]',
      budget INTEGER NOT NULL DEFAULT 500 CHECK (budget > 0),
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS tokens (
      token TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS restaurants (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, city TEXT NOT NULL, cuisine TEXT NOT NULL,
      description TEXT NOT NULL, lat REAL NOT NULL, lng REAL NOT NULL, rating REAL NOT NULL,
      open_hours TEXT NOT NULL, is_open INTEGER NOT NULL, price_band INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS dishes (
      id TEXT PRIMARY KEY, restaurant_id TEXT NOT NULL REFERENCES restaurants(id),
      name TEXT NOT NULL, veg_type TEXT NOT NULL, jain_friendly INTEGER NOT NULL,
      spice_level INTEGER NOT NULL, allergens TEXT NOT NULL, price INTEGER NOT NULL,
      prep_minutes INTEGER NOT NULL, rating REAL NOT NULL
    );
    CREATE INDEX IF NOT EXISTS dishes_restaurant ON dishes(restaurant_id);
    CREATE TABLE IF NOT EXISTS cart_items (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      dish_id TEXT NOT NULL REFERENCES dishes(id),
      qty INTEGER NOT NULL CHECK (qty BETWEEN 1 AND 50),
      PRIMARY KEY (user_id, dish_id)
    );
    CREATE TABLE IF NOT EXISTS previews (
      id TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      cart_hash TEXT NOT NULL,
      total INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      used_at INTEGER,
      high_value_asked_at INTEGER -- first place_order above ₹2000 is refused and stamped here; only a later call can pass
    );
    CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      restaurant_id TEXT NOT NULL REFERENCES restaurants(id),
      confirmation_id TEXT UNIQUE NOT NULL REFERENCES previews(id),
      items TEXT NOT NULL,
      total INTEGER NOT NULL,
      address TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('PLACED','ACCEPTED','PREPARING','OUT_FOR_DELIVERY','DELIVERED','CANCELLED')),
      eta_minutes INTEGER NOT NULL,
      prep_minutes INTEGER NOT NULL,
      placed_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS orders_user ON orders(user_id, placed_at);
  `);
  try { db.exec("ALTER TABLE previews ADD COLUMN high_value_asked_at INTEGER"); } catch {} // older DBs; fails harmlessly when present
  seed(db);
  return db;
}

function seed(db) {
  if (db.prepare('SELECT COUNT(*) n FROM restaurants').get().n > 0) return;
  const rs = JSON.parse(readFileSync(new URL('restaurants.json', dataDir)));
  const ds = JSON.parse(readFileSync(new URL('dishes.json', dataDir)));
  const ir = db.prepare('INSERT INTO restaurants VALUES (?,?,?,?,?,?,?,?,?,?,?)');
  const id = db.prepare('INSERT INTO dishes VALUES (?,?,?,?,?,?,?,?,?,?)');
  db.exec('BEGIN');
  for (const r of rs) ir.run(r.id, r.name, r.city, r.cuisine, r.description, r.lat, r.lng, r.rating, r.open_hours, r.is_open ? 1 : 0, r.price_band);
  for (const d of ds) id.run(d.id, d.restaurant_id, d.name, d.veg_type, d.jain_friendly ? 1 : 0, d.spice_level, JSON.stringify(d.allergens), d.price, d.prep_minutes, d.rating);
  db.exec('COMMIT');
}
