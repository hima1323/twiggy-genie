// Users, passwords (scrypt) and opaque bearer tokens. One token type for the web app and for MCP.
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { DIETS, normalizeAllergens } from './commerce.js';

export const CITIES = ['Bengaluru', 'Mumbai', 'Delhi', 'Hyderabad', 'Chennai', 'Pune'];

export const ProfileInput = z.object({
  name: z.string().max(80).optional(),
  address: z.string().max(300).optional(),
  city: z.string().refine((c) => CITIES.some((x) => x.toLowerCase() === c.toLowerCase()), `city must be one of ${CITIES.join(', ')}`).transform((c) => CITIES.find((x) => x.toLowerCase() === c.toLowerCase())).optional(),
  lat: z.number().min(-90).max(90).nullable().optional(),
  lng: z.number().min(-180).max(180).nullable().optional(),
  diet: z.enum(DIETS).optional(),
  allergens: z.array(z.string().max(40)).max(20).optional(),
  budget: z.number().int().positive().max(100000).optional(),
});

const hash = (pw, salt = randomBytes(16).toString('hex')) => `${salt}:${scryptSync(pw, salt, 32).toString('hex')}`;
function verify(pw, stored) {
  const [salt, h] = stored.split(':');
  return timingSafeEqual(Buffer.from(h, 'hex'), scryptSync(pw, salt, 32));
}

export const parseUser = (u) => u && { ...u, allergens: JSON.parse(u.allergens), password_hash: undefined };

export class Auth {
  constructor(db) { this.db = db; }

  issueToken(userId) {
    const token = 'tg_' + randomBytes(24).toString('base64url');
    this.db.prepare('INSERT INTO tokens VALUES (?,?,?)').run(token, userId, Date.now());
    return token;
  }

  signup({ email, password, ...profile }) {
    email = z.string().email().parse(String(email || '').toLowerCase().trim());
    if (String(password || '').length < 8) throw new Error('password must be at least 8 characters');
    const p = ProfileInput.parse({ city: 'Bengaluru', diet: 'veg', ...profile });
    if (this.db.prepare('SELECT 1 FROM users WHERE email = ?').get(email)) throw new Error('email already registered');
    const id = this.db.prepare('INSERT INTO users (email, password_hash, name, address, city, lat, lng, diet, allergens, budget, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
      .run(email, hash(password), p.name || '', p.address || '', p.city, p.lat ?? null, p.lng ?? null, p.diet, JSON.stringify(normalizeAllergens(p.allergens)), p.budget || 500, Date.now()).lastInsertRowid;
    return { token: this.issueToken(id), user: this.byId(id) };
  }

  login({ email, password }) {
    const u = this.db.prepare('SELECT * FROM users WHERE email = ?').get(String(email || '').toLowerCase().trim());
    if (!u || !verify(String(password || ''), u.password_hash)) throw new Error('invalid email or password');
    return { token: this.issueToken(u.id), user: parseUser(u) };
  }

  /** POST /api/eval/token: a fresh throwaway user with the given profile. */
  evalUser(body) {
    const p = ProfileInput.parse({ city: 'Bengaluru', ...body, diet: body.diet || 'veg' });
    const email = `eval-${randomBytes(6).toString('hex')}@eval.twiggy`;
    const city = p.city;
    return this.signup({ email, password: randomBytes(16).toString('hex'), ...p, name: 'Eval user', address: p.address || `Eval test address, ${city}`, city });
  }

  byId(id) { return parseUser(this.db.prepare('SELECT * FROM users WHERE id = ?').get(id)); }

  byToken(token) {
    if (!token) return null;
    return parseUser(this.db.prepare('SELECT u.* FROM tokens t JOIN users u ON u.id = t.user_id WHERE t.token = ?').get(token));
  }

  updateProfile(user, body) {
    const p = ProfileInput.parse(body);
    const next = { ...user, ...p, allergens: p.allergens ? normalizeAllergens(p.allergens) : user.allergens };
    this.db.prepare('UPDATE users SET name=?, address=?, city=?, lat=?, lng=?, diet=?, allergens=?, budget=? WHERE id=?')
      .run(next.name, next.address, next.city, next.lat ?? null, next.lng ?? null, next.diet, JSON.stringify(next.allergens), next.budget, user.id);
    return this.byId(user.id);
  }
}
