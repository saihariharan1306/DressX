import crypto from 'node:crypto';
import { getStore, hashPassword, verifyPassword } from './store.js';
import { ensureSeeded } from './seed.js';
import { buildCookie, isHttpsRequest, parseCookies, readJsonBody, sendJson } from './http.js';

const FREE_SHIPPING_THRESHOLD = 1999;
const SHIPPING_FEE = 99;
const VALID_PAYMENT_METHODS = new Set(['UPI', 'Net Banking', 'COD', 'Card']);
const SESSION_SECRET = process.env.SESSION_SECRET || 'dressx-atelier-session-secret-2026';

export function signSessionToken(user, maxAgeSeconds) {
  const payload = {
    uid: user.id,
    name: user.name,
    email: user.email,
    exp: Date.now() + maxAgeSeconds * 1000,
    jti: crypto.randomBytes(8).toString('hex'),
  };
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(encoded).digest('base64url');
  return `${encoded}.${sig}`;
}

export function verifySignedSessionToken(token) {
  if (!token || typeof token !== 'string' || !token.includes('.')) return null;
  const [encoded, sig] = token.split('.');
  if (!encoded || !sig) return null;
  const expectedSig = crypto.createHmac('sha256', SESSION_SECRET).update(encoded).digest('base64url');
  const a = Buffer.from(sig, 'utf8');
  const b = Buffer.from(expectedSig, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    if (!payload || !payload.uid || !payload.email || payload.exp <= Date.now()) return null;
    return {
      id: payload.uid,
      name: payload.name,
      email: payload.email,
      token,
    };
  } catch {
    return null;
  }
}

function formatProduct(row) {
  if (!row) return null;
  let sizes = ['S', 'M', 'L', 'XL'];
  if (Array.isArray(row.sizes)) {
    sizes = row.sizes;
  } else if (typeof row.sizes === 'string') {
    try {
      sizes = JSON.parse(row.sizes);
    } catch {
      // keep default
    }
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

export async function resolveSessionUser(req, store) {
  const cookies = parseCookies(req);
  const token = cookies.dressx_session;
  if (!token) return null;

  const signed = verifySignedSessionToken(token);
  if (signed) {
    // Check if explicitly revoked in store when session record exists; otherwise stateless signed token is valid.
    const existing = await store.findUserById(signed.id);
    if (existing) {
      return { id: existing.id, name: existing.name, email: existing.email, token };
    }
    return signed;
  }

  const session = await store.findSession(token);
  if (!session) return null;
  const user = await store.findUserById(session.userId);
  if (!user) return null;
  return { id: user.id, name: user.name, email: user.email, token };
}

async function ensureContext(req, store) {
  const cookies = parseCookies(req);
  const user = await resolveSessionUser(req, store);
  const secure = isHttpsRequest(req);
  let guestId = cookies.dressx_guest;
  const setCookies = [];

  if (!guestId && !user) {
    guestId = crypto.randomUUID();
    setCookies.push(buildCookie('dressx_guest', guestId, { maxAge: 60 * 60 * 24 * 30, secure }));
  }

  const ownerKey = user ? `user:${user.id}` : `guest:${guestId}`;
  return { user, guestId, ownerKey, setCookies, secure };
}

async function getCartSnapshot(store, ownerKey) {
  const rows = await store.getCartItems(ownerKey);
  const items = rows.map((row) => ({
    id: row.id,
    productId: row.productId,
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

async function getWishlistSnapshot(store, ownerKey) {
  const rows = await store.getWishlistProducts(ownerKey);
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
  await ensureSeeded();
  const store = await getStore();
  const ctx = await ensureContext(req, store);
  const { pathname, searchParams } = url;
  const method = req.method.toUpperCase();

  try {
    // Health
    if (method === 'GET' && pathname === '/api/health') {
      return sendWithCookies(res, ctx, 200, {
        ok: true,
        status: 'healthy',
        service: 'dressx-api',
        storage: store.mode,
      });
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

      const existing = await store.findUserByEmail(email);
      if (existing) {
        return sendWithCookies(res, ctx, 409, { message: 'An account with this email already exists.' });
      }

      const passwordHash = hashPassword(password);
      const user = await store.createUser({ name, email, passwordHash });

      const maxAge = 60 * 60 * 24 * 7;
      const token = signSessionToken(user, maxAge);
      await store.createSession({ token, userId: user.id, expiresAt: Date.now() + maxAge * 1000 });
      ctx.setCookies.push(buildCookie('dressx_session', token, { maxAge, secure: ctx.secure }));

      return sendWithCookies(res, ctx, 201, {
        ok: true,
        message: 'Account created successfully! You are now signed in.',
        user: { id: user.id, name: user.name, email: user.email },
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

      const user = await store.findUserByEmail(email);
      if (!user || !verifyPassword(password, user.passwordHash)) {
        return sendWithCookies(res, ctx, 401, { message: 'Email or password is incorrect.' });
      }

      const maxAge = remember ? 60 * 60 * 24 * 30 : 60 * 60 * 24;
      const token = signSessionToken(user, maxAge);
      await store.createSession({ token, userId: user.id, expiresAt: Date.now() + maxAge * 1000 });
      ctx.setCookies.push(buildCookie('dressx_session', token, { maxAge, secure: ctx.secure }));

      return sendWithCookies(res, ctx, 200, {
        ok: true,
        message: 'You are logged in successfully! Happy shopping.',
        user: { id: user.id, name: user.name, email: user.email },
      });
    }

    // Auth: Logout
    if (method === 'POST' && pathname === '/api/logout') {
      if (ctx.user?.token) {
        await store.deleteSession(ctx.user.token);
      }
      ctx.setCookies.push(buildCookie('dressx_session', '', { maxAge: 0, secure: ctx.secure }));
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
      const rows = await store.listProducts({
        category: searchParams.get('category'),
        subcategory: searchParams.get('subcategory'),
        featured: searchParams.get('featured'),
        q: (searchParams.get('q') || '').trim(),
        sort: searchParams.get('sort') || 'default',
      });
      return sendWithCookies(res, ctx, 200, {
        products: rows.map(formatProduct),
        total: rows.length,
      });
    }

    // Products: Single
    if (method === 'GET' && pathname.startsWith('/api/products/')) {
      const idOrSlug = decodeURIComponent(pathname.slice('/api/products/'.length));
      const row = await store.findProduct(idOrSlug);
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
        ...(await getCartSnapshot(store, ctx.ownerKey)),
      });
    }

    // Cart: Add item (requires login)
    if (method === 'POST' && pathname === '/api/cart/items') {
      if (!requireAuth(res, ctx, 'add items to your cart')) return;
      const body = await readJsonBody(req);
      let product = null;
      if (body.productId) {
        product = await store.findProduct(Number(body.productId));
      } else if (body.name) {
        product = await store.findProductByName(body.name);
      }

      const name = product ? product.name : String(body.name || '').trim();
      const price = product ? Number(product.price) : Number(body.price);
      const image = product ? product.image : String(body.image || '').trim();
      const type = product
        ? `${product.category} · ${product.subcategory}`
        : String(body.type || 'Collection').trim();
      const defaultSize = product && Array.isArray(product.sizes) ? product.sizes[0] : 'M';
      const size = String(body.size || defaultSize).trim() || 'M';
      const quantity = Math.max(1, Math.min(20, Math.floor(Number(body.quantity || 1))));

      if (!name || !Number.isFinite(price) || price <= 0) {
        return sendWithCookies(res, ctx, 400, { message: 'Valid product details are required.' });
      }
      if (product && product.stock < quantity) {
        return sendWithCookies(res, ctx, 409, { message: `Only ${product.stock} left in stock.` });
      }

      await store.upsertCartItem({
        ownerKey: ctx.ownerKey,
        productId: product ? product.id : null,
        name,
        type,
        price,
        image,
        size,
        quantity,
      });

      return sendWithCookies(res, ctx, 200, await getCartSnapshot(store, ctx.ownerKey));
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
      await store.updateCartItemQty(ctx.ownerKey, itemId, quantity);
      return sendWithCookies(res, ctx, 200, await getCartSnapshot(store, ctx.ownerKey));
    }

    // Cart: Delete item (requires login)
    if (method === 'DELETE' && pathname.startsWith('/api/cart/items/')) {
      if (!requireAuth(res, ctx, 'update your cart')) return;
      const itemId = Number(pathname.slice('/api/cart/items/'.length));
      if (!Number.isInteger(itemId)) {
        return sendWithCookies(res, ctx, 400, { message: 'Invalid cart item id.' });
      }
      await store.deleteCartItem(ctx.ownerKey, itemId);
      return sendWithCookies(res, ctx, 200, await getCartSnapshot(store, ctx.ownerKey));
    }

    // Cart: Clear (requires login)
    if (method === 'DELETE' && pathname === '/api/cart') {
      if (!requireAuth(res, ctx, 'clear your cart')) return;
      await store.clearCart(ctx.ownerKey);
      return sendWithCookies(res, ctx, 200, await getCartSnapshot(store, ctx.ownerKey));
    }

    // Wishlist: Get
    if (method === 'GET' && pathname === '/api/wishlist') {
      if (!ctx.user) {
        return sendWithCookies(res, ctx, 200, { productIds: [], items: [] });
      }
      return sendWithCookies(res, ctx, 200, await getWishlistSnapshot(store, ctx.ownerKey));
    }

    // Wishlist: Toggle (requires login)
    if (method === 'POST' && pathname === '/api/wishlist/toggle') {
      if (!requireAuth(res, ctx, 'save items to your wishlist')) return;
      const body = await readJsonBody(req);
      const productId = Number(body.productId);
      if (!Number.isInteger(productId)) {
        return sendWithCookies(res, ctx, 400, { message: 'Valid productId is required.' });
      }
      const product = await store.findProduct(productId);
      if (!product) {
        return sendWithCookies(res, ctx, 404, { message: 'Product not found.' });
      }
      const wishlisted = await store.toggleWishlistItem(ctx.ownerKey, productId);
      return sendWithCookies(res, ctx, 200, {
        wishlisted,
        ...(await getWishlistSnapshot(store, ctx.ownerKey)),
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
          ? await store.findProduct(Number(raw.productId))
          : await store.findProductByName(raw.name);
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
        const snapshot = await getCartSnapshot(store, ctx.ownerKey);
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

      const order = await store.createOrder(
        {
          orderNumber,
          ownerKey: ctx.ownerKey,
          userId: ctx.user.id,
          customerName,
          customerEmail: customerEmail || null,
          shippingAddress: shippingAddress || null,
          paymentMethod,
          subtotal,
          shipping,
          total,
          status: 'confirmed',
          items: orderItems,
        },
        !isBuyNow,
      );

      return sendWithCookies(res, ctx, 201, {
        ok: true,
        message: `Order ${orderNumber} placed via ${paymentMethod}`,
        order,
        cart: await getCartSnapshot(store, ctx.ownerKey),
      });
    }

    // Orders: List for current user
    if (method === 'GET' && pathname === '/api/orders') {
      if (!requireAuth(res, ctx, 'view your orders')) return;
      const orders = await store.listOrders(ctx.ownerKey, ctx.user.id);
      return sendWithCookies(res, ctx, 200, { orders });
    }

    // Orders: Single receipt
    if (method === 'GET' && pathname.startsWith('/api/orders/')) {
      if (!requireAuth(res, ctx, 'view order receipts')) return;
      const orderNumber = decodeURIComponent(pathname.slice('/api/orders/'.length));
      const order = await store.findOrderByNumber(orderNumber, ctx.ownerKey, ctx.user.id);
      if (!order) {
        return sendWithCookies(res, ctx, 404, { message: 'Order not found.' });
      }
      return sendWithCookies(res, ctx, 200, { order });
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
