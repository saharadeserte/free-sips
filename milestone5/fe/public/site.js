(() => {
  const THEME_KEY = 'fs_theme';
  const savedTheme = localStorage.getItem(THEME_KEY) || 'default';
  if (savedTheme !== 'default') {
    document.documentElement.setAttribute('data-theme', savedTheme);
  }

  window.escapeHtml = function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  };

  window.safeHttpsUrl = function safeHttpsUrl(raw) {
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > 255) return null;
    try {
      const u = new URL(trimmed);
      return u.protocol === 'https:' ? u.href : null;
    } catch {
      return null;
    }
  };

  window.safeDrinkHref = function safeDrinkHref(id) {
    const n = Number.parseInt(id, 10);
    return Number.isInteger(n) && n > 0 ? `/drink/${n}` : '/index';
  };

  window.applyTheme = (theme) => {
    if (!theme || theme === 'default') {
      document.documentElement.removeAttribute('data-theme');
      localStorage.setItem(THEME_KEY, 'default');
    } else {
      document.documentElement.setAttribute('data-theme', theme);
      localStorage.setItem(THEME_KEY, theme);
    }
  };
  window.getSavedTheme = () => localStorage.getItem(THEME_KEY) || 'default';

  function el(tag, props = {}, text = '') {
    const node = document.createElement(tag);
    Object.assign(node, props);
    if (text) node.textContent = text;
    return node;
  }

  window.attachAutocomplete = function attachAutocomplete(inputEl, endpoint, onSelect) {
    const wrap = inputEl.parentElement;
    if (getComputedStyle(wrap).position === 'static') {
      wrap.style.position = 'relative';
    }
    const box = el('ul', { className: 'suggest-box', hidden: true });
    wrap.append(box);

    const cache = new Map();
    let timer = null;
    let controller = null;

    function hide() {
      box.hidden = true;
      box.replaceChildren();
    }

    function renderItems(items) {
      box.replaceChildren();
      if (!items || !items.length) {
        hide();
        return;
      }
      items.forEach((item) => {
        const label = typeof item === 'string' ? item : item.name;
        const li = el('li', {}, label);
        li.addEventListener('mousedown', (e) => {
          e.preventDefault();
          hide();
          onSelect(item);
        });
        box.append(li);
      });
      box.hidden = false;
    }

    inputEl.addEventListener('input', () => {
      const q = inputEl.value.trim();
      clearTimeout(timer);
      if (q.length < 2) {
        if (controller) controller.abort();
        hide();
        return;
      }
      const key = q.toLowerCase();
      if (cache.has(key)) {
        renderItems(cache.get(key));
        return;
      }
      timer = setTimeout(async () => {
        if (controller) controller.abort();
        controller = new AbortController();
        try {
          const res = await fetch(`${endpoint}?q=${encodeURIComponent(q)}`, {
            credentials: 'same-origin',
            signal: controller.signal
          });
          if (!res.ok) return hide();
          const data = await res.json();
          const list = data.suggestions || [];
          cache.set(key, list);
          renderItems(list);
        } catch (err) {
          if (err.name !== 'AbortError') hide();
        }
      }, 250);
    });

    inputEl.addEventListener('blur', () => setTimeout(hide, 150));
    inputEl.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') hide();
    });
  };

  window.openDeleteUserModal = function openDeleteUserModal(targetUsername, { isSelf = false, onConfirm } = {}) {
    const prev = document.activeElement;
    const overlay = el('div', { className: 'fs-modal-overlay' });
    const box = el('div', { className: 'fs-modal', role: 'dialog' });
    box.setAttribute('aria-modal', 'true');
    box.setAttribute('aria-labelledby', 'fsModalTitle');

    const head = el('div', { className: 'fs-modal-head' });
    const close = el('button', { type: 'button', className: 'fs-modal-x', ariaLabel: 'Close' }, '✕');
    head.append(el('h2', { id: 'fsModalTitle' }, 'User Deletion Confirmation'), close);

    const label = el(
      'label',
      { htmlFor: 'fsModalInput' },
      `If you wish to delete ${isSelf ? 'your' : 'this'} account, type ${isSelf ? 'your' : 'their'} username here:`
    );
    const input = el('input', { id: 'fsModalInput', type: 'text', autocomplete: 'off', maxLength: 50 });
    const err = el('p', { className: 'form-message err', hidden: true });
    const ok = el('button', { type: 'button', className: 'btn-primary', disabled: true }, 'Confirm');
    box.append(head, label, input, err, ok);
    overlay.append(box);
    document.body.append(overlay);
    input.focus();

    let busy = false;
    const dismiss = () => {
      if (busy) return;
      document.removeEventListener('keydown', onKey);
      overlay.remove();
      if (prev && prev.focus) prev.focus();
    };
    const onKey = (e) => { if (e.key === 'Escape') dismiss(); };
    document.addEventListener('keydown', onKey);
    close.addEventListener('click', dismiss);
    overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) dismiss(); });
    input.addEventListener('input', () => { ok.disabled = busy || input.value.trim() !== targetUsername; });

    ok.addEventListener('click', async () => {
      if (busy || input.value.trim() !== targetUsername) return;
      busy = true;
      ok.disabled = true;
      err.hidden = true;
      let r;
      try {
        r = await onConfirm();
      } catch {
        r = { success: false, error: 'Server error. Please try again.' };
      }
      busy = false;
      if (r && r.success) {
        dismiss();
        return;
      }
      err.textContent = (r && r.error) || 'Could not delete account.';
      err.hidden = false;
      ok.disabled = input.value.trim() !== targetUsername;
    });
  };

  function buildHelper() {
    if (document.getElementById('fsHelper')) return;
    const wrap = el('div', { id: 'fsHelper', className: 'fs-helper' });
    const panel = el('div', { id: 'fsHelperPanel', className: 'fs-helper-panel', hidden: true });
    const top = el('div', { className: 'fs-helper-top' });
    const x = el('button', { type: 'button', ariaLabel: 'Close help' }, '✕');
    top.append(el('strong', {}, 'Quick Navigation'), x);
    const ul = el('ul');
    [
      ['🧺 Pantry', '/landing'],
      ['📑 Browse', '/index'],
      ['🍹 Share', '/share'],
      ['📋 Dashboard', '/dashboard']
    ].forEach(([t, h]) => {
      const li = el('li');
      li.append(el('a', { href: h }, t));
      ul.append(li);
    });
    panel.append(
      top,
      ul,
      el('p', {}, 'How It Works: add ingredients to your pantry jar, drag onto 🗑️ to remove, or click "What can I make?" to match!')
    );
    const btn = el('button', { type: 'button', className: 'fs-helper-btn', ariaLabel: 'Help and quick navigation' }, '?');
    btn.setAttribute('aria-expanded', 'false');
    btn.setAttribute('aria-controls', 'fsHelperPanel');
    const set = (open) => {
      panel.hidden = !open;
      btn.setAttribute('aria-expanded', String(open));
    };
    btn.addEventListener('click', () => set(panel.hidden));
    x.addEventListener('click', () => set(false));
    document.addEventListener('click', (e) => { if (!wrap.contains(e.target)) set(false); });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') set(false); });
    wrap.append(panel, btn);
    document.body.append(wrap);
  }

  // Build shared navbar across all pages
  function initNavbar() {
    const header = document.querySelector('header.topbar');
    if (!header) return;
    header.replaceChildren();

    const path = window.location.pathname;
    const brand = el('a', { className: 'brand', href: '/' }, '🍵 FreeSpirit Sips');

    const navLinks = el('nav', { className: 'nav-links', ariaLabel: 'Primary' });

    const browseLink = el('a', {
      className: 'dash-btn',
      href: '/index',
      title: 'Browse Drinks',
      ariaLabel: 'Browse Drinks'
    }, '📑');
    if (path === '/index') browseLink.setAttribute('aria-current', 'page');

    const shareLink = el('a', {
      className: 'dash-btn',
      href: '/share',
      title: 'Post a custom drink!'
    }, 'Share a drink');
    if (path === '/share') shareLink.setAttribute('aria-current', 'page');

    const dashLink = el('a', {
      className: 'dash-btn',
      href: '/dashboard',
      title: 'Manage your recipes'
    }, 'Dashboard');
    if (path === '/dashboard') dashLink.setAttribute('aria-current', 'page');

    navLinks.append(browseLink, shareLink, dashLink);

    const searchWrap = el('div', { className: 'search-wrap' });
    const searchForm = el('form', { className: 'search', role: 'search', autocomplete: 'off' });
    const searchInput = el('input', {
      type: 'search',
      name: 'q',
      maxLength: 60,
      placeholder: 'Search drinks...',
      ariaLabel: 'Search drinks',
      value: new URLSearchParams(window.location.search).get('q') || ''
    });
    const searchBtn = el('button', {
      type: 'submit',
      title: 'Search',
      ariaLabel: 'Search'
    }, '🔍');
    searchForm.append(searchInput, searchBtn);
    searchWrap.append(searchForm);

    searchForm.addEventListener('submit', (e) => {
      e.preventDefault();
      const q = searchInput.value.trim();
      window.location.href = q ? `/search?q=${encodeURIComponent(q)}` : '/index';
    });

    window.attachAutocomplete(searchInput, '/api/suggest/drinks', (item) => {
      if (item && item.drink_id) {
        window.location.href = window.safeDrinkHref(item.drink_id);
      } else if (typeof item === 'string') {
        window.location.href = `/search?q=${encodeURIComponent(item)}`;
      }
    });

    const authArea = el('div', { className: 'auth-area', id: 'authArea' });
    header.append(brand, navLinks, searchWrap, authArea);

    let border = document.querySelector('.sip-border');
    if (!border) {
      border = el('div', { className: 'sip-border' });
      document.body.append(border);
    }
    border.replaceChildren();
    const sipRow = el('div', { className: 'sip-row', ariaHidden: 'true' });
    ['🍵', '🫖', '🥥', '🥤', '🧋', '🧃', '🍋', '🍹', '🧊', '🍵', '🥥', '🥤'].forEach((em) => {
      sipRow.append(el('span', {}, em));
    });
    border.append(sipRow);

    buildHelper();
  }

  async function loadSharedSession() {
    initNavbar();
    let user = null;
    try {
      const res = await fetch('/api/me', { credentials: 'same-origin' });
      if (res.ok) {
        const data = await res.json();
        user = data.user || null;
      }
    } catch { }

    window.currentUser = user;
    renderSharedAuth(user);
    window.dispatchEvent(new CustomEvent('fs:auth', { detail: { user } }));
  }

  function renderSharedAuth(user) {
    const area = document.getElementById('authArea');
    if (!area) return;
    area.replaceChildren();
    const path = window.location.pathname;

    if (user) {
      const greeting = el('span', { className: 'user' }, `Hi, ${user.username}`);
      const settingsLink = el('a', {
        className: 'dash-btn gear-btn',
        href: '/settings',
        title: 'Account & Theme Settings',
        ariaLabel: 'Settings'
      }, '⚙️');
      if (path === '/settings') settingsLink.setAttribute('aria-current', 'page');

      const logoutBtn = el('button', { className: 'dash-btn', type: 'button' }, 'Log out');
      logoutBtn.addEventListener('click', async () => {
        await fetch('/api/logout', { method: 'POST', credentials: 'same-origin' });
        window.currentUser = null;
        renderSharedAuth(null);
        window.dispatchEvent(new CustomEvent('fs:auth', { detail: { user: null } }));
        if (window.location.pathname === '/settings' || window.location.pathname === '/dashboard') {
          window.location.href = '/landing';
        }
      });
      area.append(greeting, settingsLink, logoutBtn);
    } else {
      const loginBtn = el('a', { className: 'dash-btn', href: '/login' }, 'Log in');
      if (path === '/login') loginBtn.setAttribute('aria-current', 'page');
      area.append(loginBtn);
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', loadSharedSession);
  } else {
    loadSharedSession();
  }
})();