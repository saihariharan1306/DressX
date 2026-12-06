import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { MongoClient } from 'mongodb';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const LOCAL_DATA_DIR = path.join(__dirname, 'data');
const FILE_STORE_PATH = process.env.VERCEL
  ? '/tmp/dressx-store.json'
  : path.join(LOCAL_DATA_DIR, 'dressx-store.json');

// Load local .env file if present without overriding platform environment variables
try {
  const envPath = path.join(ROOT_DIR, '.env');
  if (fs.existsSync(envPath)) {
    for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq === -1) continue;
      const key = trimmed.slice(0, eq).trim();
      let val = trimmed.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (key && !(key in process.env)) {
        process.env[key] = val;
      }
    }
  }
} catch {
  // Ignore .env read errors
}

const DEFAULT_MONGO_URI = process.env.MONGODB_URI || (process.env.VERCEL ? '' : 'mongodb://localhost:27017');
const MONGO_DB_NAME = process.env.MONGODB_DB || 'dressx';

let backendPromise = null;

export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPassword(password, storedHash) {
  const parts = String(storedHash || '').split(':');
  if (parts.length !== 2) return false;
  const [salt, keyHex] = parts;
  const derived = crypto.scryptSync(password, salt, 64);
  const stored = Buffer.from(keyHex, 'hex');
  if (derived.length !== stored.length) return false;
  return crypto.timingSafeEqual(derived, stored);
}

function createEmptyFileState() {
  return {
    counters: { users: 0, products: 0, cart_items: 0, wishlist_items: 0, orders: 0 },
    users: [],
    sessions: [],
    products: [],
    cart_items: [],
    wishlist_items: [],
    orders: [],
  };
}

function readFileState() {
  try {
    if (!fs.existsSync(FILE_STORE_PATH)) return createEmptyFileState();
    const parsed = JSON.parse(fs.readFileSync(FILE_STORE_PATH, 'utf8'));
    return { ...createEmptyFileState(), ...parsed };
  } catch {
    return createEmptyFileState();
  }
}

function writeFileState(state) {
  fs.mkdirSync(path.dirname(FILE_STORE_PATH), { recursive: true });
  fs.writeFileSync(FILE_STORE_PATH, JSON.stringify(state, null, 2), 'utf8');
}

function createFileBackend() {
  const state = readFileState();
  const nextId = (key) => {
    state.counters[key] = Number(state.counters[key] || 0) + 1;
    return state.counters[key];
  };

  return {
    mode: 'file',

    async upsertSeedProducts(products) {
      for (const item of products) {
        const idx = state.products.findIndex((p) => p.slug === item.slug);
        if (idx >= 0) {
          state.products[idx] = {
            ...state.products[idx],
            ...item,
          };
        } else {
          state.products.push({
            id: nextId('products'),
            ...item,
            createdAt: new Date().toISOString(),
          });
        }
      }
      writeFileState(state);
    },

    async ensureSeedUser(user) {
      const email = user.email.toLowerCase();
      if (!state.users.some((u) => u.email === email)) {
        state.users.push({
          id: nextId('users'),
          name: user.name,
          email,
          passwordHash: user.passwordHash,
          createdAt: new Date().toISOString(),
        });
        writeFileState(state);
      }
    },

    async findUserByEmail(email) {
      return state.users.find((u) => u.email === String(email).toLowerCase()) || null;
    },

    async findUserById(id) {
      return state.users.find((u) => u.id === Number(id)) || null;
    },

    async createUser({ name, email, passwordHash }) {
      const normalized = String(email).toLowerCase();
      if (state.users.some((u) => u.email === normalized)) {
        const err = new Error('An account with this email already exists.');
        err.status = 409;
        throw err;
      }
      const user = {
        id: nextId('users'),
        name,
        email: normalized,
        passwordHash,
        createdAt: new Date().toISOString(),
      };
      state.users.push(user);
      writeFileState(state);
      return user;
    },

    async createSession({ token, userId, expiresAt }) {
      state.sessions = state.sessions.filter((s) => s.expiresAt > Date.now());
      state.sessions.push({ token, userId, expiresAt, createdAt: new Date().toISOString() });
      writeFileState(state);
    },

    async findSession(token) {
      const row = state.sessions.find((s) => s.token === token);
      if (!row) return null;
      if (row.expiresAt <= Date.now()) {
        state.sessions = state.sessions.filter((s) => s.token !== token);
        writeFileState(state);
        return null;
      }
      return row;
    },

    async deleteSession(token) {
      state.sessions = state.sessions.filter((s) => s.token !== token);
      writeFileState(state);
    },

    async listProducts({ category, subcategory, featured, q, sort }) {
      let rows = [...state.products];
      if (category && category.toLowerCase() !== 'all') {
        rows = rows.filter((p) => p.category.toLowerCase() === category.toLowerCase());
      }
      if (subcategory && subcategory.toLowerCase() !== 'all') {
        rows = rows.filter((p) => p.subcategory.toLowerCase() === subcategory.toLowerCase());
      }
      if (featured === '1' || featured === 'true') {
        rows = rows.filter((p) => Boolean(p.featured));
      }
      if (q) {
        const term = q.toLowerCase();
        rows = rows.filter(
          (p) =>
            p.name.toLowerCase().includes(term) ||
            p.description.toLowerCase().includes(term) ||
            p.category.toLowerCase().includes(term) ||
            p.subcategory.toLowerCase().includes(term),
        );
      }
      if (sort === 'price_asc') rows.sort((a, b) => a.price - b.price || a.id - b.id);
      else if (sort === 'price_desc') rows.sort((a, b) => b.price - a.price || a.id - b.id);
      else if (sort === 'newest') rows.sort((a, b) => b.id - a.id);
      else rows.sort((a, b) => Number(Boolean(b.featured)) - Number(Boolean(a.featured)) || a.id - b.id);
      return rows;
    },

    async findProduct(idOrSlug) {
      if (/^\d+$/.test(String(idOrSlug))) {
        return state.products.find((p) => p.id === Number(idOrSlug)) || null;
      }
      return state.products.find((p) => p.slug === String(idOrSlug)) || null;
    },

    async findProductByName(name) {
      const target = String(name || '').trim().toLowerCase();
      return state.products.find((p) => p.name.toLowerCase() === target) || null;
    },

    async getCartItems(ownerKey) {
      return state.cart_items.filter((i) => i.ownerKey === ownerKey);
    },

    async upsertCartItem({ ownerKey, productId, name, type, price, image, size, quantity }) {
      const existing = state.cart_items.find(
        (i) => i.ownerKey === ownerKey && i.name === name && i.size === size,
      );
      if (existing) {
        existing.quantity = Math.min(20, existing.quantity + quantity);
        if (!existing.productId && productId) existing.productId = productId;
      } else {
        state.cart_items.push({
          id: nextId('cart_items'),
          ownerKey,
          productId: productId || null,
          name,
          type,
          price,
          image,
          size,
          quantity,
          createdAt: new Date().toISOString(),
        });
      }
      writeFileState(state);
    },

    async updateCartItemQty(ownerKey, itemId, quantity) {
      if (quantity <= 0) {
        state.cart_items = state.cart_items.filter(
          (i) => !(i.ownerKey === ownerKey && i.id === Number(itemId)),
        );
      } else {
        const target = state.cart_items.find(
          (i) => i.ownerKey === ownerKey && i.id === Number(itemId),
        );
        if (target) target.quantity = Math.min(20, quantity);
      }
      writeFileState(state);
    },

    async deleteCartItem(ownerKey, itemId) {
      state.cart_items = state.cart_items.filter(
        (i) => !(i.ownerKey === ownerKey && i.id === Number(itemId)),
      );
      writeFileState(state);
    },

    async clearCart(ownerKey) {
      state.cart_items = state.cart_items.filter((i) => i.ownerKey !== ownerKey);
      writeFileState(state);
    },

    async getWishlistProducts(ownerKey) {
      const ids = state.wishlist_items
        .filter((w) => w.ownerKey === ownerKey)
        .sort((a, b) => b.id - a.id)
        .map((w) => w.productId);
      return ids.map((id) => state.products.find((p) => p.id === id)).filter(Boolean);
    },

    async toggleWishlistItem(ownerKey, productId) {
      const idx = state.wishlist_items.findIndex(
        (w) => w.ownerKey === ownerKey && w.productId === Number(productId),
      );
      let wishlisted = false;
      if (idx >= 0) {
        state.wishlist_items.splice(idx, 1);
      } else {
        state.wishlist_items.push({
          id: nextId('wishlist_items'),
          ownerKey,
          productId: Number(productId),
          createdAt: new Date().toISOString(),
        });
        wishlisted = true;
      }
      writeFileState(state);
      return wishlisted;
    },

    async createOrder(orderData, clearOwnerCart) {
      const order = {
        id: nextId('orders'),
        ...orderData,
        createdAt: new Date().toISOString(),
      };
      for (const item of orderData.items) {
        if (item.productId) {
          const prod = state.products.find((p) => p.id === item.productId);
          if (prod) prod.stock = Math.max(0, prod.stock - item.quantity);
        }
      }
      state.orders.unshift(order);
      if (clearOwnerCart) {
        state.cart_items = state.cart_items.filter((i) => i.ownerKey !== orderData.ownerKey);
      }
      writeFileState(state);
      return order;
    },

    async listOrders(ownerKey, userId) {
      return state.orders
        .filter((o) => o.ownerKey === ownerKey || (userId && o.userId === userId))
        .slice(0, 20);
    },

    async findOrderByNumber(orderNumber, ownerKey, userId) {
      return (
        state.orders.find(
          (o) =>
            o.orderNumber === orderNumber &&
            (o.ownerKey === ownerKey || (userId && o.userId === userId)),
        ) || null
      );
    },
  };
}

async function createMongoBackend(uri) {
  const client = new MongoClient(uri, {
    serverSelectionTimeoutMS: 2500,
    connectTimeoutMS: 2500,
  });
  await client.connect();
  const db = client.db(MONGO_DB_NAME);

  const counters = db.collection('counters');
  const users = db.collection('users');
  const sessions = db.collection('sessions');
  const products = db.collection('products');
  const cartItems = db.collection('cart_items');
  const wishlistItems = db.collection('wishlist_items');
  const orders = db.collection('orders');

  await Promise.all([
    users.createIndex({ email: 1 }, { unique: true }),
    users.createIndex({ id: 1 }, { unique: true }),
    sessions.createIndex({ token: 1 }, { unique: true }),
    products.createIndex({ slug: 1 }, { unique: true }),
    products.createIndex({ id: 1 }, { unique: true }),
    cartItems.createIndex({ ownerKey: 1, name: 1, size: 1 }, { unique: true }),
    wishlistItems.createIndex({ ownerKey: 1, productId: 1 }, { unique: true }),
    orders.createIndex({ orderNumber: 1 }, { unique: true }),
  ]);

  async function nextId(name) {
    const res = await counters.findOneAndUpdate(
      { _id: name },
      { $inc: { seq: 1 } },
      { upsert: true, returnDocument: 'after' },
    );
    return res.seq;
  }

  return {
    mode: 'mongodb',
    client,
    db,

    async upsertSeedProducts(seedList) {
      for (const item of seedList) {
        const existing = await products.findOne({ slug: item.slug });
        if (existing) {
          await products.updateOne(
            { slug: item.slug },
            {
              $set: {
                name: item.name,
                category: item.category,
                subcategory: item.subcategory,
                price: item.price,
                badge: item.badge || null,
                image: item.image,
                alt: item.alt,
                description: item.description,
                sizes: item.sizes,
                featured: Boolean(item.featured),
              },
            },
          );
        } else {
          await products.insertOne({
            id: await nextId('products'),
            ...item,
            featured: Boolean(item.featured),
            createdAt: new Date().toISOString(),
          });
        }
      }
    },

    async ensureSeedUser(user) {
      const email = user.email.toLowerCase();
      const existing = await users.findOne({ email });
      if (!existing) {
        await users.insertOne({
          id: await nextId('users'),
          name: user.name,
          email,
          passwordHash: user.passwordHash,
          createdAt: new Date().toISOString(),
        });
      }
    },

    async findUserByEmail(email) {
      return users.findOne({ email: String(email).toLowerCase() });
    },

    async findUserById(id) {
      return users.findOne({ id: Number(id) });
    },

    async createUser({ name, email, passwordHash }) {
      const normalized = String(email).toLowerCase();
      const doc = {
        id: await nextId('users'),
        name,
        email: normalized,
        passwordHash,
        createdAt: new Date().toISOString(),
      };
      try {
        await users.insertOne(doc);
        return doc;
      } catch (err) {
        if (err.code === 11000) {
          const conflict = new Error('An account with this email already exists.');
          conflict.status = 409;
          throw conflict;
        }
        throw err;
      }
    },

    async createSession({ token, userId, expiresAt }) {
      await sessions.insertOne({
        token,
        userId,
        expiresAt,
        createdAt: new Date().toISOString(),
      });
    },

    async findSession(token) {
      const row = await sessions.findOne({ token });
      if (!row) return null;
      if (row.expiresAt <= Date.now()) {
        await sessions.deleteOne({ token });
        return null;
      }
      return row;
    },

    async deleteSession(token) {
      await sessions.deleteOne({ token });
    },

    async listProducts({ category, subcategory, featured, q, sort }) {
      const filter = {};
      if (category && category.toLowerCase() !== 'all') {
        filter.category = { $regex: new RegExp(`^${category.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') };
      }
      if (subcategory && subcategory.toLowerCase() !== 'all') {
        filter.subcategory = { $regex: new RegExp(`^${subcategory.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') };
      }
      if (featured === '1' || featured === 'true') {
        filter.featured = true;
      }
      if (q) {
        const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const regex = new RegExp(escaped, 'i');
        filter.$or = [{ name: regex }, { description: regex }, { category: regex }, { subcategory: regex }];
      }

      let sortSpec = { featured: -1, id: 1 };
      if (sort === 'price_asc') sortSpec = { price: 1, id: 1 };
      if (sort === 'price_desc') sortSpec = { price: -1, id: 1 };
      if (sort === 'newest') sortSpec = { id: -1 };

      return products.find(filter).sort(sortSpec).toArray();
    },

    async findProduct(idOrSlug) {
      if (/^\d+$/.test(String(idOrSlug))) {
        return products.findOne({ id: Number(idOrSlug) });
      }
      return products.findOne({ slug: String(idOrSlug) });
    },

    async findProductByName(name) {
      const escaped = String(name || '').trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return products.findOne({ name: { $regex: new RegExp(`^${escaped}$`, 'i') } });
    },

    async getCartItems(ownerKey) {
      return cartItems.find({ ownerKey }).sort({ id: 1 }).toArray();
    },

    async upsertCartItem({ ownerKey, productId, name, type, price, image, size, quantity }) {
      const existing = await cartItems.findOne({ ownerKey, name, size });
      if (existing) {
        await cartItems.updateOne(
          { _id: existing._id },
          {
            $set: {
              quantity: Math.min(20, existing.quantity + quantity),
              productId: existing.productId || productId || null,
            },
          },
        );
      } else {
        await cartItems.insertOne({
          id: await nextId('cart_items'),
          ownerKey,
          productId: productId || null,
          name,
          type,
          price,
          image,
          size,
          quantity,
          createdAt: new Date().toISOString(),
        });
      }
    },

    async updateCartItemQty(ownerKey, itemId, quantity) {
      if (quantity <= 0) {
        await cartItems.deleteOne({ ownerKey, id: Number(itemId) });
      } else {
        await cartItems.updateOne(
          { ownerKey, id: Number(itemId) },
          { $set: { quantity: Math.min(20, quantity) } },
        );
      }
    },

    async deleteCartItem(ownerKey, itemId) {
      await cartItems.deleteOne({ ownerKey, id: Number(itemId) });
    },

    async clearCart(ownerKey) {
      await cartItems.deleteMany({ ownerKey });
    },

    async getWishlistProducts(ownerKey) {
      const entries = await wishlistItems.find({ ownerKey }).sort({ id: -1 }).toArray();
      if (!entries.length) return [];
      const ids = entries.map((e) => e.productId);
      const found = await products.find({ id: { $in: ids } }).toArray();
      const map = new Map(found.map((p) => [p.id, p]));
      return ids.map((id) => map.get(id)).filter(Boolean);
    },

    async toggleWishlistItem(ownerKey, productId) {
      const existing = await wishlistItems.findOne({ ownerKey, productId: Number(productId) });
      if (existing) {
        await wishlistItems.deleteOne({ _id: existing._id });
        return false;
      }
      await wishlistItems.insertOne({
        id: await nextId('wishlist_items'),
        ownerKey,
        productId: Number(productId),
        createdAt: new Date().toISOString(),
      });
      return true;
    },

    async createOrder(orderData, clearOwnerCart) {
      const doc = {
        id: await nextId('orders'),
        ...orderData,
        createdAt: new Date().toISOString(),
      };
      await orders.insertOne(doc);
      for (const item of orderData.items) {
        if (item.productId) {
          await products.updateOne(
            { id: item.productId, stock: { $gt: 0 } },
            { $inc: { stock: -Math.min(item.quantity, 100) } },
          );
        }
      }
      if (clearOwnerCart) {
        await cartItems.deleteMany({ ownerKey: orderData.ownerKey });
      }
      return doc;
    },

    async listOrders(ownerKey, userId) {
      const query = userId ? { $or: [{ ownerKey }, { userId }] } : { ownerKey };
      return orders.find(query).sort({ id: -1 }).limit(20).toArray();
    },

    async findOrderByNumber(orderNumber, ownerKey, userId) {
      const ownerFilter = userId ? { $or: [{ ownerKey }, { userId }] } : { ownerKey };
      return orders.findOne({ orderNumber, ...ownerFilter });
    },
  };
}

export async function getStore() {
  if (!backendPromise) {
    backendPromise = (async () => {
      if (DEFAULT_MONGO_URI) {
        try {
          return await createMongoBackend(DEFAULT_MONGO_URI);
        } catch (err) {
          console.warn(
            `[DressX] MongoDB unavailable at ${DEFAULT_MONGO_URI} (${err.message}). Using file fallback store.`,
          );
        }
      }
      return createFileBackend();
    })();
  }
  return backendPromise;
}
