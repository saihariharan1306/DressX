// Reusable storefront controller for Men.html and Accessories.html
window.initDressXCollectionPage = async function initDressXCollectionPage(config) {
  const { category, fallbackProducts = [] } = config;
  const { escapeHtml, formatINR, redirectToLogin } = window.DressX;

  let products = [...fallbackProducts];
  let activeSubcategory = 'All';
  let activeSort = 'default';
  let wishlistIds = new Set();
  let cartSnapshot = { items: [], count: 0, subtotal: 0, shipping: 0, total: 0 };
  let detailProduct = null;
  let selectedSize = 'M';
  let currentUser = null;
  let pendingBuyNowItem = null;
  let toastTimer = null;

  const gridEl = document.getElementById('product-grid');
  const countEl = document.querySelector('.cart-count');
  const resultsCountEl = document.getElementById('results-count');
  const overlayEl = document.querySelector('.overlay');
  const cartPanelEl = document.querySelector('.cart-panel');
  const detailModalEl = document.querySelector('.detail-modal');
  const searchModalEl = document.querySelector('.search-modal');
  const accountModalEl = document.querySelector('.account-modal');
  const toastEl = document.querySelector('.toast');
  const accountBtn = document.getElementById('account-btn');

  function showToast(message) {
    if (!toastEl) return;
    toastEl.textContent = message;
    toastEl.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove('show'), 2200);
  }

  function closePanels() {
    overlayEl?.classList.remove('show');
    cartPanelEl?.classList.remove('open');
    detailModalEl?.classList.remove('open');
    searchModalEl?.classList.remove('open');
    accountModalEl?.classList.remove('open');
  }

  function openCart(showCheckoutForm = false) {
    closePanels();
    overlayEl?.classList.add('show');
    cartPanelEl?.classList.add('open');
    const checkoutArea = document.querySelector('.checkout-area');
    if (checkoutArea) {
      checkoutArea.style.display = showCheckoutForm ? 'block' : 'none';
    }
    renderCart();
  }

  function renderCart() {
    if (countEl) countEl.textContent = String(cartSnapshot.count || 0);
    const listEl = document.querySelector('.cart-items');
    const subtotalEl = document.querySelector('.subtotal-price');
    const shippingEl = document.querySelector('.shipping-price');
    const totalEl = document.querySelector('.total-price');
    const checkoutItems = pendingBuyNowItem ? [pendingBuyNowItem] : cartSnapshot.items;

    if (listEl) {
      if (!checkoutItems.length) {
        listEl.innerHTML = '<p style="color:var(--muted);text-align:center;margin-top:36px;">Your bag is empty.</p>';
      } else {
        listEl.innerHTML = checkoutItems
          .map(
            (item) => `
            <div class="cart-item">
              <img src="${escapeHtml(item.image)}" alt="${escapeHtml(item.name)}">
              <div>
                <p>${escapeHtml(item.name)}</p>
                <span>${escapeHtml(item.type || category)} · Size ${escapeHtml(item.size || 'M')}</span>
                ${
                  pendingBuyNowItem
                    ? `<span>Qty ${item.quantity} (Direct Buy Now)</span>`
                    : `<div class="qty-row">
                        <button type="button" data-cart-action="dec" data-id="${item.id}" data-qty="${item.quantity}">−</button>
                        <span>${item.quantity}</span>
                        <button type="button" data-cart-action="inc" data-id="${item.id}" data-qty="${item.quantity}">+</button>
                      </div>`
                }
              </div>
              <div class="cart-item-right">
                ${
                  pendingBuyNowItem
                    ? ''
                    : `<button type="button" class="remove-item-btn" data-cart-action="del" data-id="${item.id}" aria-label="Remove item">×</button>`
                }
                <strong>${formatINR(item.price * item.quantity)}</strong>
              </div>
            </div>`,
          )
          .join('');
      }
    }

    const subtotal = pendingBuyNowItem
      ? pendingBuyNowItem.price * pendingBuyNowItem.quantity
      : cartSnapshot.subtotal || 0;
    const shipping = subtotal === 0 || subtotal >= 1999 ? 0 : 99;
    const total = subtotal + shipping;

    if (subtotalEl) subtotalEl.textContent = formatINR(subtotal);
    if (shippingEl) shippingEl.textContent = subtotal === 0 ? formatINR(0) : shipping === 0 ? 'Free' : formatINR(shipping);
    if (totalEl) totalEl.textContent = formatINR(total);
  }

  function getFilteredProducts() {
    let list = products.filter(
      (p) => activeSubcategory === 'All' || p.subcategory.toLowerCase() === activeSubcategory.toLowerCase(),
    );
    if (activeSort === 'price_asc') list = [...list].sort((a, b) => a.price - b.price);
    if (activeSort === 'price_desc') list = [...list].sort((a, b) => b.price - a.price);
    if (activeSort === 'newest') list = [...list].sort((a, b) => (b.id || 0) - (a.id || 0));
    return list;
  }

  function renderProducts() {
    if (!gridEl) return;
    const list = getFilteredProducts();
    if (resultsCountEl) {
      resultsCountEl.textContent = `${list.length} ${list.length === 1 ? 'piece' : 'pieces'}`;
    }

    if (!list.length) {
      gridEl.innerHTML =
        '<div class="empty-state">No products match this filter right now. Try selecting All.</div>';
      return;
    }

    gridEl.innerHTML = list
      .map((product) => {
        const wished = wishlistIds.has(product.id);
        return `
          <article class="card" data-product-id="${product.id}">
            <div class="product-image">
              ${product.badge ? `<span class="badge">${escapeHtml(product.badge)}</span>` : ''}
              <button type="button" class="wish-btn ${wished ? 'active' : ''}" data-wish-id="${product.id}" aria-label="Save ${escapeHtml(product.name)}">${wished ? '♥' : '♡'}</button>
              <img src="${escapeHtml(product.image)}" alt="${escapeHtml(product.alt || product.name)}" data-open-detail="${product.id}">
              <button type="button" class="add" data-quick-add="${product.id}" aria-label="Add ${escapeHtml(product.name)} to cart">+</button>
            </div>
            <div class="product-info">
              <div>
                <p class="product-name" data-open-detail="${product.id}">${escapeHtml(product.name)}</p>
                <span class="product-type">${escapeHtml(product.category)} · ${escapeHtml(product.subcategory)}</span>
              </div>
              <span class="price">${formatINR(product.price)}</span>
            </div>
          </article>
        `;
      })
      .join('');
  }

  function openDetailModal(product) {
    if (!product || !detailModalEl) return;
    detailProduct = product;
    const sizes = Array.isArray(product.sizes) && product.sizes.length ? product.sizes : ['S', 'M', 'L', 'XL'];
    selectedSize = sizes.includes('M') ? 'M' : sizes[0];

    detailModalEl.querySelector('.detail-img').src = product.image;
    detailModalEl.querySelector('.detail-img').alt = product.alt || product.name;
    detailModalEl.querySelector('.detail-name').textContent = product.name;
    detailModalEl.querySelector('.detail-price').textContent = formatINR(product.price);
    detailModalEl.querySelector('.detail-stock').textContent =
      product.stock > 0 ? `In stock (${product.stock})` : 'Out of stock';
    detailModalEl.querySelector('.detail-description').textContent = product.description;

    const sizePicker = detailModalEl.querySelector('.size-picker');
    if (sizePicker) {
      sizePicker.innerHTML = sizes
        .map(
          (sz) =>
            `<button type="button" class="size-pill ${sz === selectedSize ? 'active' : ''}" data-size="${escapeHtml(sz)}">${escapeHtml(sz)}</button>`,
        )
        .join('');
    }

    closePanels();
    overlayEl?.classList.add('show');
    detailModalEl.classList.add('open');
  }

  async function ensureAuthenticatedForAction(actionLabel) {
    if (currentUser) return true;
    const me = await window.DressX.getMe();
    if (me.authenticated && me.user) {
      currentUser = me.user;
      updateAccountUi();
      return true;
    }
    showToast(`Please sign in to ${actionLabel}`);
    setTimeout(() => redirectToLogin(), 650);
    return false;
  }

  async function handleQuickAdd(product, size) {
    if (!(await ensureAuthenticatedForAction('add items to your cart'))) return;
    try {
      pendingBuyNowItem = null;
      const sizes = Array.isArray(product.sizes) && product.sizes.length ? product.sizes : ['M'];
      const chosenSize = size || (sizes.includes('M') ? 'M' : sizes[0]);
      cartSnapshot = await window.DressX.addToCart({
        productId: product.id,
        name: product.name,
        type: `${product.category} · ${product.subcategory}`,
        price: product.price,
        image: product.image,
        size: chosenSize,
        quantity: 1,
      });
      renderCart();
      showToast(`${product.name} added to bag`);
    } catch (err) {
      if (err.status === 401) {
        currentUser = null;
        updateAccountUi();
        showToast('Please sign in to add items to your cart');
        setTimeout(() => redirectToLogin(), 650);
        return;
      }
      showToast(err.message || 'Unable to add item');
    }
  }

  async function openSearchModal() {
    if (!searchModalEl) return;
    closePanels();
    overlayEl?.classList.add('show');
    searchModalEl.classList.add('open');
    const input = searchModalEl.querySelector('.search-input');
    input.value = '';
    input.focus();
    await runSearch('');
  }

  async function runSearch(query) {
    const resultsEl = searchModalEl?.querySelector('.search-results');
    if (!resultsEl) return;
    try {
      const data = await window.DressX.getProducts({ q: query });
      const items = data.products || [];
      if (!items.length) {
        resultsEl.innerHTML = '<p style="color:var(--muted);text-align:center;">No matching products found.</p>';
        return;
      }
      resultsEl.innerHTML = items
        .slice(0, 12)
        .map(
          (item) => `
          <div class="search-row" data-search-id="${item.id}">
            <img src="${escapeHtml(item.image)}" alt="${escapeHtml(item.name)}">
            <div>
              <strong>${escapeHtml(item.name)}</strong>
              <div style="font-size:12px;color:var(--muted);">${escapeHtml(item.category)} · ${escapeHtml(item.subcategory)}</div>
            </div>
            <strong>${formatINR(item.price)}</strong>
          </div>`,
        )
        .join('');
      resultsEl.querySelectorAll('.search-row').forEach((row) => {
        row.addEventListener('click', () => {
          const id = Number(row.dataset.searchId);
          const found = items.find((p) => p.id === id);
          if (found) openDetailModal(found);
        });
      });
    } catch {
      resultsEl.innerHTML = '<p style="color:var(--muted);">Search unavailable offline.</p>';
    }
  }

  async function openAccountModal() {
    if (!currentUser) {
      if (!window.DressX.isGuestMode()) {
        window.location.href = 'login.html';
        return;
      }
      closePanels();
      overlayEl?.classList.add('show');
      accountModalEl?.classList.add('open');
      const bodyEl = accountModalEl?.querySelector('.account-body');
      if (bodyEl) {
        bodyEl.innerHTML = `
          <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;margin-bottom:14px;">
            <div>
              <strong>Hi, Guest</strong>
              <div style="font-size:13px;color:var(--muted);">Guest browsing session</div>
            </div>
            <a class="primary" href="login.html" style="text-decoration:none;">Sign in / Register</a>
          </div>
          <p style="font-size:13px;color:var(--muted);line-height:1.6;margin:0;">
            Sign in with your DressX account to add items to your bag, save wishlist favorites, and place orders.
          </p>
        `;
      }
      return;
    }
    closePanels();
    overlayEl?.classList.add('show');
    accountModalEl?.classList.add('open');
    const bodyEl = accountModalEl?.querySelector('.account-body');
    if (!bodyEl) return;
    bodyEl.innerHTML = `<p>Signed in as <strong>${escapeHtml(currentUser.name)}</strong> (${escapeHtml(currentUser.email)})</p><p style="color:var(--muted);font-size:13px;">Loading your recent orders…</p>`;

    try {
      const { orders } = await window.DressX.getOrders();
      const ordersHtml = orders.length
        ? orders
            .map(
              (o) => `
              <div class="order-card">
                <div class="order-card-head">
                  <span>${escapeHtml(o.orderNumber)}</span>
                  <span>${formatINR(o.total)} · ${escapeHtml(o.paymentMethod)}</span>
                </div>
                <div style="font-size:12px;color:var(--muted);">
                  ${o.items.map((i) => `${escapeHtml(i.name)} × ${i.quantity}`).join(', ')}
                </div>
              </div>`,
            )
            .join('')
        : '<p style="color:var(--muted);font-size:13px;">No orders placed yet.</p>';

      bodyEl.innerHTML = `
        <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;margin-bottom:14px;">
          <div>
            <strong>${escapeHtml(currentUser.name)}</strong>
            <div style="font-size:13px;color:var(--muted);">${escapeHtml(currentUser.email)}</div>
          </div>
          <button type="button" class="filter" id="signout-btn">Sign out</button>
        </div>
        <h3 style="margin:14px 0 6px;font-size:15px;">Order history</h3>
        ${ordersHtml}
      `;
      bodyEl.querySelector('#signout-btn')?.addEventListener('click', async () => {
        await window.DressX.logout();
        currentUser = null;
        cartSnapshot = { items: [], count: 0, subtotal: 0, shipping: 0, total: 0 };
        wishlistIds = new Set();
        updateAccountUi();
        renderProducts();
        renderCart();
        closePanels();
        showToast('Signed out');
        setTimeout(() => {
          window.location.href = 'login.html';
        }, 450);
      });
    } catch {
      bodyEl.innerHTML += '<p style="color:var(--muted);">Unable to load orders.</p>';
    }
  }

  function updateAccountUi() {
    if (!accountBtn) return;
    if (currentUser) {
      const firstName = currentUser.name.split(' ')[0];
      accountBtn.innerHTML = `<span class="account-pill">Hi, ${escapeHtml(firstName)}</span>`;
      accountBtn.title = 'Account & orders';
    } else if (window.DressX.isGuestMode()) {
      accountBtn.innerHTML = '<span class="account-pill">Hi, Guest</span>';
      accountBtn.title = 'Guest account';
    } else {
      accountBtn.innerHTML = '♙';
      accountBtn.title = 'Sign in';
    }
  }

  // Event wiring
  document.querySelectorAll('.filter').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelector('.filter.active')?.classList.remove('active');
      btn.classList.add('active');
      activeSubcategory = btn.dataset.subcategory || btn.textContent.trim();
      renderProducts();
    });
  });

  document.getElementById('sort-select')?.addEventListener('change', (e) => {
    activeSort = e.target.value;
    renderProducts();
  });

  gridEl?.addEventListener('click', async (e) => {
    const addBtn = e.target.closest('[data-quick-add]');
    if (addBtn) {
      const id = Number(addBtn.dataset.quickAdd);
      const product = products.find((p) => p.id === id);
      if (product) await handleQuickAdd(product);
      return;
    }

    const wishBtn = e.target.closest('[data-wish-id]');
    if (wishBtn) {
      if (!(await ensureAuthenticatedForAction('save items to your wishlist'))) return;
      const id = Number(wishBtn.dataset.wishId);
      try {
        const res = await window.DressX.toggleWishlist(id);
        wishlistIds = new Set(res.productIds || []);
        renderProducts();
        showToast(res.wishlisted ? 'Saved to wishlist' : 'Removed from wishlist');
      } catch (err) {
        if (err.status === 401) {
          redirectToLogin();
          return;
        }
        showToast(err.message || 'Unable to update wishlist');
      }
      return;
    }

    const detailTarget = e.target.closest('[data-open-detail]');
    if (detailTarget) {
      const id = Number(detailTarget.dataset.openDetail);
      const product = products.find((p) => p.id === id);
      if (product) openDetailModal(product);
    }
  });

  detailModalEl?.querySelector('.size-picker')?.addEventListener('click', (e) => {
    const pill = e.target.closest('.size-pill');
    if (!pill) return;
    detailModalEl.querySelectorAll('.size-pill').forEach((p) => p.classList.remove('active'));
    pill.classList.add('active');
    selectedSize = pill.dataset.size;
  });

  detailModalEl?.querySelector('.add-detail')?.addEventListener('click', async () => {
    if (!detailProduct) return;
    await handleQuickAdd(detailProduct, selectedSize);
    closePanels();
  });

  detailModalEl?.querySelector('.buy-btn')?.addEventListener('click', async () => {
    if (!detailProduct) return;
    if (!(await ensureAuthenticatedForAction('purchase items'))) return;
    pendingBuyNowItem = {
      productId: detailProduct.id,
      name: detailProduct.name,
      type: `${detailProduct.category} · ${detailProduct.subcategory}`,
      price: detailProduct.price,
      image: detailProduct.image,
      size: selectedSize,
      quantity: 1,
    };
    openCart(true);
  });

  document.querySelector('.cart')?.addEventListener('click', () => {
    pendingBuyNowItem = null;
    openCart(false);
  });

  document.querySelectorAll('[data-close-panels]').forEach((el) => {
    el.addEventListener('click', () => {
      pendingBuyNowItem = null;
      closePanels();
    });
  });

  overlayEl?.addEventListener('click', () => {
    pendingBuyNowItem = null;
    closePanels();
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      pendingBuyNowItem = null;
      closePanels();
    }
  });

  document.querySelector('.cart-items')?.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-cart-action]');
    if (!btn) return;
    const id = Number(btn.dataset.id);
    const action = btn.dataset.cartAction;
    const qty = Number(btn.dataset.qty || 1);
    if (action === 'inc') cartSnapshot = await window.DressX.updateCartItem(id, qty + 1);
    if (action === 'dec') cartSnapshot = await window.DressX.updateCartItem(id, qty - 1);
    if (action === 'del') cartSnapshot = await window.DressX.removeCartItem(id);
    renderCart();
  });

  document.getElementById('open-checkout-btn')?.addEventListener('click', async () => {
    if (!(await ensureAuthenticatedForAction('proceed to checkout'))) return;
    const items = pendingBuyNowItem ? [pendingBuyNowItem] : cartSnapshot.items;
    if (!items.length) {
      showToast('Your bag is empty');
      return;
    }
    const checkoutArea = document.querySelector('.checkout-area');
    if (checkoutArea) {
      checkoutArea.style.display = 'block';
      if (currentUser) {
        const nameInput = document.getElementById('checkout-name');
        const emailInput = document.getElementById('checkout-email');
        if (nameInput && !nameInput.value) nameInput.value = currentUser.name;
        if (emailInput && !emailInput.value) emailInput.value = currentUser.email;
      }
    }
  });

  document.getElementById('checkout-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    const submitBtn = form.querySelector('.place-order');
    const paymentMethod = form.querySelector('input[name="payment"]:checked')?.value || 'UPI';
    const customerName = document.getElementById('checkout-name')?.value.trim() || '';
    const customerEmail = document.getElementById('checkout-email')?.value.trim() || '';
    const shippingAddress = document.getElementById('checkout-address')?.value.trim() || '';

    submitBtn.disabled = true;
    submitBtn.textContent = 'Placing order…';
    try {
      const result = await window.DressX.placeOrder({
        paymentMethod,
        customerName,
        customerEmail,
        shippingAddress,
        ...(pendingBuyNowItem ? { buyNowItem: pendingBuyNowItem } : {}),
      });
      pendingBuyNowItem = null;
      if (result.cart) cartSnapshot = result.cart;
      form.reset();
      document.querySelector('.checkout-area').style.display = 'none';
      renderCart();
      closePanels();
      showToast(`Confirmed! Order ${result.order.orderNumber} via ${paymentMethod}`);
    } catch (err) {
      if (err.status === 401) {
        currentUser = null;
        updateAccountUi();
        showToast('Please sign in to place an order');
        setTimeout(() => redirectToLogin(), 650);
        return;
      }
      showToast(err.message || 'Unable to place order');
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = 'Place order';
    }
  });

  document.getElementById('search-btn')?.addEventListener('click', openSearchModal);
  searchModalEl?.querySelector('.search-input')?.addEventListener('input', (e) => {
    runSearch(e.target.value);
  });

  accountBtn?.addEventListener('click', openAccountModal);

  // Render initial fallback products immediately, then hydrate from backend APIs
  renderProducts();
  renderCart();

  try {
    const [productsRes, cartRes, wishlistRes, meRes] = await Promise.all([
      window.DressX.getProducts({ category }),
      window.DressX.getCart(),
      window.DressX.getWishlist(),
      window.DressX.getMe(),
    ]);
    if (Array.isArray(productsRes.products) && productsRes.products.length) {
      products = productsRes.products;
      renderProducts();
    }
    cartSnapshot = cartRes;
    wishlistIds = new Set(wishlistRes.productIds || []);
    currentUser = meRes.user || null;
    if (currentUser) window.DressX.setGuestMode(false);
    updateAccountUi();
    renderProducts();
    renderCart();
  } catch {
    // Fallback mode already active
  }
};
