import crypto from 'node:crypto';
import { db, hashPassword, verifyPassword } from './db.js';
import { buildCookie, parseCookies, readJsonBody, sendJson } from './http.js';

const FREE_SHIPPING_THRESHOLD = 1999;
const SHIPPING_FEE = 99;
const VALID_PAYMENT_METHODS = new Set(['UPI', 'Net Banking', 'COD', 'Card']);

function formatProduct(row) {
  if (!row) return null;
  let sizes = ['S', 'M', 'L', 'XL'];
  try {
    sizes = JSON.parse(row.sizes);
  } catch {
    // keep default
  }
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    category: row.category,
    subcategory: row.subcategory,
    type: `${row.category} · ${row.subcategory}`,
    price: Number(row.price),
    badge: row.badge || null,
    image: row.image,
    alt: row.alt,
    description: row.description,
    sizes,
    stock: Number(row.stock),
    featured: Boolean(row.featured),
  };
}

function getSessionUser(cookies) {
  const token = cookies.dressx_session;
  if (!token) return null;
  const row = db
    .prepare(
      `SELECT s.token, s.expires_at, u.id, u.name, u.email
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.token = ?`,
    )
    .get(token);
  if (!row) return null;
  if (row.expires_at < Date.now()) {
    db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
    return null;
  }
  return { id: row.id, name: row.name, email: row.email, token: row.token };
}

function ensureContext(req, res) {
  const cookies = parseCookies(req);
  const user = getSessionUser(cookies);
  let guestId = cookies.dressx_guest;
  const setCookies = [];

  if (!guestId && !user) {
    guestId = crypto.randomUUID();
    setCookies.push(buildCookie('dressx_guest', guestId, { maxAge: 60 * 60 * 24 * 30 }));
  }

  const ownerKey = user ? `user:${user.id}` : `guest:${guestId}`;
  return { user, guestId, ownerKey, setCookies };
}

function mergeGuestDataIntoUser(guestId, userId) {
  if (!guestId) return;
  const guestKey = `guest:${guestId}`;
  const userKey = `user:${userId}`;

  const guestCart = db.prepare('SELECT * FROM cart_items WHERE owner_key = ?').all(guestKey);
  const upsertCart = db.prepare(`
    INSERT INTO cart_items (owner_key, product_id, name, type, price, image, size, quantity)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(owner_key, name, size) DO UPDATE SET
      quantity = quantity + excluded.quantity
  `);

  db.exec('BEGIN');
  try {
    for (const item of guestCart) {
      upsertCart.run(
        userKey,
        item.product_id,
        item.name,
        item.type,
        item.price,
        item.image,
        item.size,
        item.quantity,
      );
    }
    db.prepare('DELETE FROM cart_items WHERE owner_key = ?').run(guestKey);

    const guestWishlist = db.prepare('SELECT product_id FROM wishlist_items WHERE owner_key = ?').all(guestKey);
    const insertWishlist = db.prepare(
      'INSERT OR IGNORE INTO wishlist_items (owner_key, product_id) VALUES (?, ?)',
    );
    for (const w of guestWishlist) {
      insertWishlist.run(userKey, w.product_id);
    }
    db.prepare('DELETE FROM wishlist_items WHERE owner_key = ?').run(guestKey);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

function getCartSnapshot(ownerKey) {
  const rows = db
    .prepare(
      `SELECT id, product_id, name, type, price, image, size, quantity
       FROM cart_items
       WHERE owner_key = ?
       ORDER BY id ASC`,
    )
    .all(ownerKey);

  const items = rows.map((row) => ({
    id: row.id,
    productId: row.product_id,
    name: row.name,
    type: row.type,
    price: Number(row.price),
    image: row.image,
    size: row.size,
    quantity: Number(row.quantity),
  }));

  const count = items.reduce((sum, item) => sum + item.quantity, 0);
  const subtotal = Number(items.reduce((sum, item) => sum + item.price * item.quantity, 0).toFixed(2));
  const shipping = subtotal === 0 || subtotal >= FREE_SHIPPING_THRESHOLD ? 0 : SHIPPING_FEE;
  const total = Number((subtotal + shipping).toFixed(2));

  return {
    items,
    count,
    subtotal,
    shipping,
    freeShippingThreshold: FREE_SHIPPING_THRESHOLD,
    total,
  };
}

function getWishlistSnapshot(ownerKey) {
  const rows = db
    .prepare(
      `SELECT p.*
       FROM wishlist_items w
       JOIN products p ON p.id = w.product_id
       WHERE w.owner_key = ?
       ORDER BY w.id DESC`,
    )
    .all(ownerKey);
  const items = rows.map(formatProduct);
  return {
    productIds: items.map((p) => p.id),
    items,
  };
}

function sendWithCookies(res, ctx, status, payload) {
  const headers = ctx.setCookies.length ? { 'Set-Cookie': ctx.setCookies } : {};
  sendJson(res, status, payload, headers);
}

function requireAuth(res, ctx, action = 'continue') {
  if (ctx.user) return true;
  sendWithCookies(res, ctx, 401, {
    code: 'AUTH_REQUIRED',
    message: `Please sign in to ${action}.`,
  });
  return false;
}

export async function handleApiRequest(req, res, url) {
  const ctx = ensureContext(req, res);
  const { pathname, searchParams } = url;
  const method = req.method.toUpperCase();

  try {
    // Health
    if (method === 'GET' && pathname === '/api/health') {
      return sendWithCookies(res, ctx, 200, { ok: true, status: 'healthy', service: 'dressx-api' });
    }

    // Auth: Me
    if (method === 'GET' && pathname === '/api/me') {
      return sendWithCookies(res, ctx, 200, {
        authenticated: Boolean(ctx.user),
        user: ctx.user ? { id: ctx.user.id, name: ctx.user.name, email: ctx.user.email } : null,
      });
    }

    // Auth: Register
    if (method === 'POST' && pathname === '/api/register') {
      const body = await readJsonBody(req);
      const name = String(body.name || '').trim();
      const email = String(body.email || '').trim().toLowerCase();
      const password = String(body.password || '');

      if (!name || name.length < 2) {
        return sendWithCookies(res, ctx, 400, { message: 'Please enter your full name.' });
      }
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return sendWithCookies(res, ctx, 400, { message: 'Please enter a valid email address.' });
      }
      if (password.length < 8) {
        return sendWithCookies(res, ctx, 400, { message: 'Password must be at least 8 characters long.' });
      }

      const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
      if (existing) {
        return sendWithCookies(res, ctx, 409, { message: 'An account with this email already exists.' });
      }

      const passwordHash = hashPassword(password);
      const result = db
        .prepare('INSERT INTO users (name, email, password_hash) VALUES (?, ?, ?)')
        .run(name, email, passwordHash);
      const userId = Number(result.lastInsertRowid);

      mergeGuestDataIntoUser(ctx.guestId, userId);

      const token = crypto.randomBytes(32).toString('hex');
      const maxAge = 60 * 60 * 24 * 7;
      db.prepare('INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)').run(
        token,
        userId,
        Date.now() + maxAge * 1000,
      );
      ctx.setCookies.push(buildCookie('dressx_session', token, { maxAge }));

      return sendWithCookies(res, ctx, 201, {
        ok: true,
        message: 'Account created successfully! You are now signed in.',
        user: { id: userId, name, email },
      });
    }

    // Auth: Login
    if (method === 'POST' && pathname === '/api/login') {
      const body = await readJsonBody(req);
      const email = String(body.email || '').trim().toLowerCase();
      const password = String(body.password || '');
      const remember = Boolean(body.remember);

      if (!email || !password) {
        return sendWithCookies(res, ctx, 400, { message: 'Email and password are required.' });
      }

      const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
      if (!user || !verifyPassword(password, user.password_hash)) {
        return sendWithCookies(res, ctx, 401, { message: 'Email or password is incorrect.' });
      }

      mergeGuestDataIntoUser(ctx.guestId, user.id);

      const token = crypto.randomBytes(32).toString('hex');
      const maxAge = remember ? 60 * 60 * 24 * 30 : 60 * 60 * 24;
      db.prepare('INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)').run(
        token,
        user.id,
        Date.now() + maxAge * 1000,
      );
      ctx.setCookies.push(buildCookie('dressx_session', token, { maxAge }));

      return sendWithCookies(res, ctx, 200, {
        ok: true,
        message: 'You are logged in successfully! Happy shopping.',
        user: { id: user.id, name: user.name, email: user.email },
      });
    }

    // Auth: Logout
    if (method === 'POST' && pathname === '/api/logout') {
      if (ctx.user?.token) {
        db.prepare('DELETE FROM sessions WHERE token = ?').run(ctx.user.token);
      }
      ctx.setCookies.push(buildCookie('dressx_session', '', { maxAge: 0 }));
      return sendWithCookies(res, ctx, 200, { ok: true, message: 'Signed out successfully.' });
    }

    // Auth: Forgot password
    if (method === 'POST' && pathname === '/api/forgot-password') {
      const body = await readJsonBody(req);
      const email = String(body.email || '').trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return sendWithCookies(res, ctx, 400, { message: 'Please enter a valid email address.' });
      }
      return sendWithCookies(res, ctx, 200, {
        ok: true,
        message: 'If an account matches that email, password reset instructions have been sent.',
      });
    }

    // Products: List
    if (method === 'GET' && pathname === '/api/products') {
      const category = searchParams.get('category');
      const subcategory = searchParams.get('subcategory');
      const featured = searchParams.get('featured');
      const q = (searchParams.get('q') || '').trim().toLowerCase();
      const sort = searchParams.get('sort') || 'default';

      const conditions = [];
      const params = [];

      if (category && category.toLowerCase() !== 'all') {
        conditions.push('LOWER(category) = LOWER(?)');
        params.push(category);
      }
      if (subcategory && subcategory.toLowerCase() !== 'all') {
        conditions.push('LOWER(subcategory) = LOWER(?)');
        params.push(subcategory);
      }
      if (featured === '1' || featured === 'true') {
        conditions.push('featured = 1');
      }
      if (q) {
        conditions.push(
          '(LOWER(name) LIKE ? OR LOWER(description) LIKE ? OR LOWER(category) LIKE ? OR LOWER(subcategory) LIKE ?)',
        );
        const like = `%${q}%`;
        params.push(like, like, like, like);
      }

      let orderBy = 'ORDER BY featured DESC, id ASC';
      if (sort === 'price_asc') orderBy = 'ORDER BY price ASC, id ASC';
      if (sort === 'price_desc') orderBy = 'ORDER BY price DESC, id ASC';
      if (sort === 'newest') orderBy = 'ORDER BY id DESC';

      const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
      const rows = db.prepare(`SELECT * FROM products ${where} ${orderBy}`).all(...params);
      return sendWithCookies(res, ctx, 200, {
        products: rows.map(formatProduct),
        total: rows.length,
      });
    }

    // Products: Single
    if (method === 'GET' && pathname.startsWith('/api/products/')) {
      const idOrSlug = decodeURIComponent(pathname.slice('/api/products/'.length));
      const row = /^\d+$/.test(idOrSlug)
        ? db.prepare('SELECT * FROM products WHERE id = ?').get(Number(idOrSlug))
        : db.prepare('SELECT * FROM products WHERE slug = ?').get(idOrSlug);
      if (!row) {
        return sendWithCookies(res, ctx, 404, { message: 'Product not found.' });
      }
      return sendWithCookies(res, ctx, 200, { product: formatProduct(row) });
    }

    // Cart: Get
    if (method === 'GET' && pathname === '/api/cart') {
      if (!ctx.user) {
        return sendWithCookies(res, ctx, 200, {
          authenticated: false,
          items: [],
          count: 0,
          subtotal: 0,
          shipping: 0,
          freeShippingThreshold: FREE_SHIPPING_THRESHOLD,
          total: 0,
        });
      }
      return sendWithCookies(res, ctx, 200, {
        authenticated: true,
        ...getCartSnapshot(ctx.ownerKey),
      });
    }

    // Cart: Add item (requires login)
    if (method === 'POST' && pathname === '/api/cart/items') {
      if (!requireAuth(res, ctx, 'add items to your cart')) return;
      const body = await readJsonBody(req);
      let product = null;
      if (body.productId) {
        product = db.prepare('SELECT * FROM products WHERE id = ?').get(Number(body.productId));
      } else if (body.name) {
        product = db.prepare('SELECT * FROM products WHERE LOWER(name) = LOWER(?)').get(String(body.name).trim());
      }

      const name = product ? product.name : String(body.name || '').trim();
      const price = product ? Number(product.price) : Number(body.price);
      const image = product ? product.image : String(body.image || '').trim();
      const type = product
        ? `${product.category} · ${product.subcategory}`
        : String(body.type || 'Collection').trim();
      const size = String(body.size || (product ? JSON.parse(product.sizes)[0] : 'M')).trim() || 'M';
      const quantity = Math.max(1, Math.min(20, Math.floor(Number(body.quantity || 1))));

      if (!name || !Number.isFinite(price) || price <= 0) {
        return sendWithCookies(res, ctx, 400, { message: 'Valid product details are required.' });
      }

      if (product && product.stock < quantity) {
        return sendWithCookies(res, ctx, 409, { message: `Only ${product.stock} left in stock.` });
      }

      db.prepare(`
        INSERT INTO cart_items (owner_key, product_id, name, type, price, image, size, quantity)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(owner_key, name, size) DO UPDATE SET
          quantity = MIN(20, quantity + excluded.quantity),
          product_id = COALESCE(cart_items.product_id, excluded.product_id)
      `).run(ctx.ownerKey, product ? product.id : null, name, type, price, image, size, quantity);

      return sendWithCookies(res, ctx, 200, getCartSnapshot(ctx.ownerKey));
    }

    // Cart: Update item quantity (requires login)
    if (method === 'PATCH' && pathname.startsWith('/api/cart/items/')) {
      if (!requireAuth(res, ctx, 'update your cart')) return;
      const itemId = Number(pathname.slice('/api/cart/items/'.length));
      if (!Number.isInteger(itemId)) {
        return sendWithCookies(res, ctx, 400, { message: 'Invalid cart item id.' });
      }
      const body = await readJsonBody(req);
      const quantity = Math.floor(Number(body.quantity));
      if (!Number.isFinite(quantity)) {
        return sendWithCookies(res, ctx, 400, { message: 'Quantity must be a number.' });
      }

      if (quantity <= 0) {
        db.prepare('DELETE FROM cart_items WHERE id = ? AND owner_key = ?').run(itemId, ctx.ownerKey);
      } else {
        db.prepare('UPDATE cart_items SET quantity = ? WHERE id = ? AND owner_key = ?').run(
          Math.min(20, quantity),
          itemId,
          ctx.ownerKey,
        );
      }

      return sendWithCookies(res, ctx, 200, getCartSnapshot(ctx.ownerKey));
    }

    // Cart: Delete item (requires login)
    if (method === 'DELETE' && pathname.startsWith('/api/cart/items/')) {
      if (!requireAuth(res, ctx, 'update your cart')) return;
      const itemId = Number(pathname.slice('/api/cart/items/'.length));
      if (!Number.isInteger(itemId)) {
        return sendWithCookies(res, ctx, 400, { message: 'Invalid cart item id.' });
      }
      db.prepare('DELETE FROM cart_items WHERE id = ? AND owner_key = ?').run(itemId, ctx.ownerKey);
      return sendWithCookies(res, ctx, 200, getCartSnapshot(ctx.ownerKey));
    }

    // Cart: Clear (requires login)
    if (method === 'DELETE' && pathname === '/api/cart') {
      if (!requireAuth(res, ctx, 'clear your cart')) return;
      db.prepare('DELETE FROM cart_items WHERE owner_key = ?').run(ctx.ownerKey);
      return sendWithCookies(res, ctx, 200, getCartSnapshot(ctx.ownerKey));
    }

    // Wishlist: Get
    if (method === 'GET' && pathname === '/api/wishlist') {
      if (!ctx.user) {
        return sendWithCookies(res, ctx, 200, { productIds: [], items: [] });
      }
      return sendWithCookies(res, ctx, 200, getWishlistSnapshot(ctx.ownerKey));
    }

    // Wishlist: Toggle (requires login)
    if (method === 'POST' && pathname === '/api/wishlist/toggle') {
      if (!requireAuth(res, ctx, 'save items to your wishlist')) return;
      const body = await readJsonBody(req);
      const productId = Number(body.productId);
      if (!Number.isInteger(productId)) {
        return sendWithCookies(res, ctx, 400, { message: 'Valid productId is required.' });
      }
      const product = db.prepare('SELECT id FROM products WHERE id = ?').get(productId);
      if (!product) {
        return sendWithCookies(res, ctx, 404, { message: 'Product not found.' });
      }

      const existing = db
        .prepare('SELECT id FROM wishlist_items WHERE owner_key = ? AND product_id = ?')
        .get(ctx.ownerKey, productId);
      let wishlisted = false;
      if (existing) {
        db.prepare('DELETE FROM wishlist_items WHERE id = ?').run(existing.id);
      } else {
        db.prepare('INSERT INTO wishlist_items (owner_key, product_id) VALUES (?, ?)').run(
          ctx.ownerKey,
          productId,
        );
        wishlisted = true;
      }

      return sendWithCookies(res, ctx, 200, {
        wishlisted,
        ...getWishlistSnapshot(ctx.ownerKey),
      });
    }

    // Orders: Create (Checkout - requires login)
    if (method === 'POST' && pathname === '/api/orders') {
      if (!requireAuth(res, ctx, 'place an order')) return;
      const body = await readJsonBody(req);
      const paymentMethod = String(body.paymentMethod || 'UPI').trim();
      if (!VALID_PAYMENT_METHODS.has(paymentMethod)) {
        return sendWithCookies(res, ctx, 400, { message: 'Unsupported payment method.' });
      }

      const customerName = String(body.customerName || ctx.user?.name || 'Guest Customer').trim();
      const customerEmail = String(body.customerEmail || ctx.user?.email || '').trim();
      const shippingAddress = String(body.shippingAddress || '').trim();

      let orderItems = [];
      let isBuyNow = false;

      if (body.buyNowItem && typeof body.buyNowItem === 'object') {
        isBuyNow = true;
        const raw = body.buyNowItem;
        const product = raw.productId
          ? db.prepare('SELECT * FROM products WHERE id = ?').get(Number(raw.productId))
          : db.prepare('SELECT * FROM products WHERE LOWER(name) = LOWER(?)').get(String(raw.name || '').trim());
        const name = product ? product.name : String(raw.name || '').trim();
        const price = product ? Number(product.price) : Number(raw.price);
        const image = product ? product.image : String(raw.image || '').trim();
        const size = String(raw.size || 'M').trim();
        const quantity = Math.max(1, Math.min(20, Math.floor(Number(raw.quantity || 1))));
        if (!name || !Number.isFinite(price) || price <= 0) {
          return sendWithCookies(res, ctx, 400, { message: 'Invalid buy-now item.' });
        }
        orderItems = [{ productId: product ? product.id : null, name, price, image, size, quantity }];
      } else {
        const snapshot = getCartSnapshot(ctx.ownerKey);
        orderItems = snapshot.items;
      }

      if (!orderItems.length) {
        return sendWithCookies(res, ctx, 400, { message: 'Your cart is empty.' });
      }

      const subtotal = Number(
        orderItems.reduce((sum, item) => sum + item.price * item.quantity, 0).toFixed(2),
      );
      const shipping = subtotal >= FREE_SHIPPING_THRESHOLD ? 0 : SHIPPING_FEE;
      const total = Number((subtotal + shipping).toFixed(2));
      const orderNumber = `DRX-${Date.now().toString(36).toUpperCase()}-${crypto
        .randomBytes(2)
        .toString('hex')
        .toUpperCase()}`;

      db.exec('BEGIN');
      try {
        const insertOrder = db.prepare(`
          INSERT INTO orders (
            order_number, owner_key, user_id, customer_name, customer_email,
            shipping_address, payment_method, subtotal, shipping, total, status
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'confirmed')
        `);
        const orderRes = insertOrder.run(
          orderNumber,
          ctx.ownerKey,
          ctx.user ? ctx.user.id : null,
          customerName,
          customerEmail || null,
          shippingAddress || null,
          paymentMethod,
          subtotal,
          shipping,
          total,
        );
        const orderId = Number(orderRes.lastInsertRowid);

        const insertItem = db.prepare(`
          INSERT INTO order_items (order_id, product_id, name, price, image, size, quantity)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `);
        const decrementStock = db.prepare(
          'UPDATE products SET stock = MAX(0, stock - ?) WHERE id = ?',
        );

        for (const item of orderItems) {
          insertItem.run(
            orderId,
            item.productId || null,
            item.name,
            item.price,
            item.image,
            item.size || 'M',
            item.quantity,
          );
          if (item.productId) {
            decrementStock.run(item.quantity, item.productId);
          }
        }

        if (!isBuyNow) {
          db.prepare('DELETE FROM cart_items WHERE owner_key = ?').run(ctx.ownerKey);
        }
        db.exec('COMMIT');

        return sendWithCookies(res, ctx, 201, {
          ok: true,
          message: `Order ${orderNumber} placed via ${paymentMethod}`,
          order: {
            id: orderId,
            orderNumber,
            paymentMethod,
            customerName,
            subtotal,
            shipping,
            total,
            status: 'confirmed',
            items: orderItems,
            createdAt: new Date().toISOString(),
          },
          cart: getCartSnapshot(ctx.ownerKey),
        });
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    }

    // Orders: List for current user (requires login)
    if (method === 'GET' && pathname === '/api/orders') {
      if (!requireAuth(res, ctx, 'view your orders')) return;
      const orders = db
        .prepare('SELECT * FROM orders WHERE user_id = ? OR owner_key = ? ORDER BY id DESC LIMIT 20')
        .all(ctx.user.id, ctx.ownerKey);

      const getItems = db.prepare('SELECT * FROM order_items WHERE order_id = ?');
      const enriched = orders.map((o) => ({
        id: o.id,
        orderNumber: o.order_number,
        customerName: o.customer_name,
        customerEmail: o.customer_email,
        shippingAddress: o.shipping_address,
        paymentMethod: o.payment_method,
        subtotal: Number(o.subtotal),
        shipping: Number(o.shipping),
        total: Number(o.total),
        status: o.status,
        createdAt: o.created_at,
        items: getItems.all(o.id),
      }));

      return sendWithCookies(res, ctx, 200, { orders: enriched });
    }

    // Orders: Single receipt (requires login)
    if (method === 'GET' && pathname.startsWith('/api/orders/')) {
      if (!requireAuth(res, ctx, 'view order receipts')) return;
      const orderNumber = decodeURIComponent(pathname.slice('/api/orders/'.length));
      const order = db
        .prepare('SELECT * FROM orders WHERE order_number = ? AND (owner_key = ? OR user_id = ?)')
        .get(orderNumber, ctx.ownerKey, ctx.user ? ctx.user.id : -1);
      if (!order) {
        return sendWithCookies(res, ctx, 404, { message: 'Order not found.' });
      }
      const items = db.prepare('SELECT * FROM order_items WHERE order_id = ?').all(order.id);
      return sendWithCookies(res, ctx, 200, {
        order: {
          id: order.id,
          orderNumber: order.order_number,
          customerName: order.customer_name,
          customerEmail: order.customer_email,
          shippingAddress: order.shipping_address,
          paymentMethod: order.payment_method,
          subtotal: Number(order.subtotal),
          shipping: Number(order.shipping),
          total: Number(order.total),
          status: order.status,
          createdAt: order.created_at,
          items,
        },
      });
    }

    return sendWithCookies(res, ctx, 404, { message: 'API route not found.' });
  } catch (error) {
    const status = error.status || 500;
    const message = status >= 500 ? 'Internal server error.' : error.message;
    if (status >= 500) {
      console.error('[API Error]', error);
    }
    return sendWithCookies(res, ctx, status, { message });
  }
}
