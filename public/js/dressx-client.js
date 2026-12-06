// Shared DressX storefront client connecting HTML pages to the Node/SQLite backend.
(function (global) {
  const FALLBACK_CART_KEY = 'cart';
  const GUEST_MODE_KEY = 'dressx_guest_browse';

  function isGuestMode() {
    try {
      return sessionStorage.getItem(GUEST_MODE_KEY) === '1';
    } catch {
      return false;
    }
  }

  function setGuestMode(enabled) {
    try {
      if (enabled) sessionStorage.setItem(GUEST_MODE_KEY, '1');
      else sessionStorage.removeItem(GUEST_MODE_KEY);
    } catch {
      // Ignore storage errors
    }
  }

  async function api(path, options = {}) {
    const config = {
      credentials: 'same-origin',
      headers: {
        Accept: 'application/json',
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
        ...(options.headers || {}),
      },
      ...options,
    };
    if (config.body && typeof config.body !== 'string') {
      config.body = JSON.stringify(config.body);
    }
    const response = await fetch(path, config);
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(data.message || `Request failed (${response.status})`);
      error.status = response.status;
      error.data = data;
      throw error;
    }
    return data;
  }

  function readLocalCart() {
    try {
      const raw = JSON.parse(localStorage.getItem(FALLBACK_CART_KEY));
      return Array.isArray(raw) ? raw : [];
    } catch {
      return [];
    }
  }

  function writeLocalCart(items) {
    try {
      localStorage.setItem(FALLBACK_CART_KEY, JSON.stringify(items));
    } catch {
      // Ignore storage errors when disabled
    }
  }

  function formatINR(amount) {
    return `₹${Number(amount || 0).toLocaleString('en-IN')}`;
  }

  function redirectToLogin() {
    const page = window.location.pathname.split('/').pop() || 'index.html';
    const target = /^[a-zA-Z0-9_-]+\.html$/.test(page) && page.toLowerCase() !== 'login.html'
      ? `?redirect=${encodeURIComponent(page)}`
      : '';
    window.location.href = `login.html${target}`;
  }

  function summarizeLocalCart(items) {
    const count = items.reduce((sum, item) => sum + Number(item.quantity || 1), 0);
    const subtotal = Number(
      items.reduce((sum, item) => sum + Number(item.price) * Number(item.quantity || 1), 0).toFixed(2),
    );
    const shipping = subtotal === 0 || subtotal >= 1999 ? 0 : 99;
    return {
      items,
      count,
      subtotal,
      shipping,
      freeShippingThreshold: 1999,
      total: Number((subtotal + shipping).toFixed(2)),
    };
  }

  async function getCart() {
    try {
      const snapshot = await api('/api/cart');
      if (snapshot.authenticated === false) {
        return { authenticated: false, items: [], count: 0, subtotal: 0, shipping: 0, freeShippingThreshold: 1999, total: 0 };
      }
      writeLocalCart(snapshot.items);
      return snapshot;
    } catch {
      return summarizeLocalCart(readLocalCart());
    }
  }

  async function addToCart(item) {
    try {
      const snapshot = await api('/api/cart/items', {
        method: 'POST',
        body: item,
      });
      writeLocalCart(snapshot.items);
      return snapshot;
    } catch (err) {
      if (err.status && err.status < 500) throw err;
      const items = readLocalCart();
      const size = item.size || 'M';
      const existing = items.find((x) => x.name === item.name && (x.size || 'M') === size);
      if (existing) {
        existing.quantity = Number(existing.quantity || 1) + Number(item.quantity || 1);
      } else {
        items.push({
          id: Date.now(),
          productId: item.productId || null,
          name: item.name,
          type: item.type || 'Collection',
          price: Number(item.price),
          image: item.image,
          size,
          quantity: Number(item.quantity || 1),
        });
      }
      writeLocalCart(items);
      return summarizeLocalCart(items);
    }
  }

  async function updateCartItem(id, quantity) {
    try {
      const snapshot = await api(`/api/cart/items/${id}`, {
        method: 'PATCH',
        body: { quantity },
      });
      writeLocalCart(snapshot.items);
      return snapshot;
    } catch (err) {
      if (err.status && err.status < 500) throw err;
      const items = readLocalCart()
        .map((item) => (item.id === id ? { ...item, quantity } : item))
        .filter((item) => Number(item.quantity) > 0);
      writeLocalCart(items);
      return summarizeLocalCart(items);
    }
  }

  async function removeCartItem(id) {
    try {
      const snapshot = await api(`/api/cart/items/${id}`, { method: 'DELETE' });
      writeLocalCart(snapshot.items);
      return snapshot;
    } catch (err) {
      if (err.status && err.status < 500) throw err;
      const items = readLocalCart().filter((item) => item.id !== id);
      writeLocalCart(items);
      return summarizeLocalCart(items);
    }
  }

  async function clearCart() {
    try {
      const snapshot = await api('/api/cart', { method: 'DELETE' });
      writeLocalCart([]);
      return snapshot;
    } catch (err) {
      if (err.status && err.status < 500) throw err;
      writeLocalCart([]);
      return summarizeLocalCart([]);
    }
  }

  async function getProducts(params = {}) {
    const query = new URLSearchParams();
    if (params.category) query.set('category', params.category);
    if (params.subcategory) query.set('subcategory', params.subcategory);
    if (params.q) query.set('q', params.q);
    if (params.featured) query.set('featured', 'true');
    if (params.sort) query.set('sort', params.sort);
    const qs = query.toString();
    return api(`/api/products${qs ? `?${qs}` : ''}`);
  }

  async function getWishlist() {
    try {
      return await api('/api/wishlist');
    } catch {
      return { productIds: [], items: [] };
    }
  }

  async function toggleWishlist(productId) {
    return api('/api/wishlist/toggle', {
      method: 'POST',
      body: { productId },
    });
  }

  async function placeOrder(payload) {
    const result = await api('/api/orders', {
      method: 'POST',
      body: payload,
    });
    if (result.cart) {
      writeLocalCart(result.cart.items);
    }
    return result;
  }

  async function getOrders() {
    return api('/api/orders');
  }

  async function getMe() {
    try {
      return await api('/api/me');
    } catch {
      return { authenticated: false, user: null };
    }
  }

  async function logout() {
    try {
      return await api('/api/logout', { method: 'POST' });
    } finally {
      setGuestMode(false);
      try {
        localStorage.removeItem(FALLBACK_CART_KEY);
      } catch {
        // Ignore storage errors
      }
    }
  }

  async function enterGuestMode() {
    try {
      await api('/api/logout', { method: 'POST' });
    } catch {
      // Proceed to guest mode even if backend is offline
    }
    try {
      localStorage.removeItem(FALLBACK_CART_KEY);
    } catch {
      // Ignore
    }
    setGuestMode(true);
  }

  function escapeHtml(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  global.DressX = {
    api,
    formatINR,
    redirectToLogin,
    isGuestMode,
    setGuestMode,
    enterGuestMode,
    getCart,
    addToCart,
    updateCartItem,
    removeCartItem,
    clearCart,
    getProducts,
    getWishlist,
    toggleWishlist,
    placeOrder,
    getOrders,
    getMe,
    logout,
    escapeHtml,
  };
})(window);
