/**
 * Storefront「匿名 shell」瀏覽器端 hydration。
 *
 * 背景：首頁／商品列表／產品詳情頁為咗畀 Vercel CDN 邊緣快取而變成統一匿名 shell
 * （server 端唔會再輸出登入狀態、CSRF token、批發價）。呢支腳本負責喺瀏覽器補返呢啲
 * 與登入身份有關嘅部分，令畫面同操作（加車／寫評價）保持正常。
 *
 * - GET /api/session：一次過拎登入用戶 + CSRF token（匿名請求零 DB，no-store）。
 * - 登入狀態 → 更新 body[data-logged-in]、header／tabbar 會員連結、評價表單顯示。
 * - B2B／管理員 → 產品頁補返批發價（GET /api/products/:id/wholesale）。
 */
(function () {
  'use strict';

  function ready(fn) {
    if (document.readyState !== 'loading') fn();
    else document.addEventListener('DOMContentLoaded', fn);
  }

  function fmtHkd(v) {
    return 'HK$' + Number(v).toFixed(1);
  }

  function renderWholesale(box, pid) {
    fetch('/api/products/' + encodeURIComponent(pid) + '/wholesale', { credentials: 'same-origin' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) {
        if (!d || d.min_w == null) return;
        var range = Number(d.min_w) !== Number(d.max_w)
          ? fmtHkd(d.min_w) + '–' + Number(d.max_w).toFixed(1)
          : fmtHkd(d.min_w);
        var jpy = '';
        if (d.min_jpy != null) {
          var jr = Number(d.min_jpy) !== Number(d.max_jpy)
            ? Number(d.min_jpy).toFixed(0) + '–' + Number(d.max_jpy).toFixed(0)
            : Number(d.min_jpy).toFixed(0);
          jpy = '<div class="mt-1 text-xs text-amber-600/80">日本入貨價：¥' + jr + '</div>';
        }
        box.innerHTML =
          '<div class="rounded-xl border border-amber-300/40 bg-amber-50 px-4 py-3">' +
            '<div class="flex items-center gap-2">' +
              '<span class="rounded-full bg-amber-500/20 px-2 py-0.5 text-xs font-bold text-amber-700">批發價</span>' +
              '<span class="text-xl font-black text-amber-700 tabular-nums">' + range + '</span>' +
            '</div>' + jpy +
          '</div>';
        box.hidden = false;
      })
      .catch(function () {});
  }

  function applyUser(user) {
    var loggedIn = !!(user && user.id);
    document.body.dataset.loggedIn = loggedIn ? '1' : '0';

    // Header（桌面）會員／登入連結
    var navLinks = document.querySelectorAll('[data-nav-auth]');
    for (var i = 0; i < navLinks.length; i++) {
      navLinks[i].setAttribute('href', loggedIn ? '/account' : '/login');
      var label = navLinks[i].querySelector('[data-nav-auth-label]');
      if (label) label.textContent = loggedIn ? '會員中心' : '登入';
      else navLinks[i].textContent = loggedIn ? '會員中心' : '登入';
    }

    // Header（手機抽屜）會員捷徑：只有登入先顯示
    var drawerLinks = document.querySelectorAll('[data-nav-auth-drawer]');
    for (var j = 0; j < drawerLinks.length; j++) {
      drawerLinks[j].style.display = loggedIn ? '' : 'none';
    }

    // 底部 tabbar：會員 / 登入
    var tabLinks = document.querySelectorAll('[data-tabbar-auth]');
    for (var k = 0; k < tabLinks.length; k++) {
      tabLinks[k].setAttribute('href', loggedIn ? '/account' : '/login');
      var tabLabel = tabLinks[k].querySelector('[data-tabbar-auth-label]');
      if (tabLabel) tabLabel.textContent = loggedIn ? '會員' : '登入';
    }

    // 產品頁：評價表單（登入先可以寫）
    var guestBox = document.querySelector('[data-review-guest]');
    var memberBox = document.querySelector('[data-review-member]');
    if (guestBox && memberBox) {
      guestBox.style.display = loggedIn ? 'none' : '';
      memberBox.style.display = loggedIn ? '' : 'none';
    }

    // 產品頁：批發價（只 B2B／管理員）
    var wsBox = document.getElementById('mz-wholesale');
    if (wsBox && loggedIn && (user.isB2b || user.isAdmin)) {
      var pid = document.body.getAttribute('data-analytics-product-id');
      if (pid) renderWholesale(wsBox, pid);
    }
  }

  ready(function () {
    fetch('/api/session', { credentials: 'same-origin' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) {
        if (!d) return;
        var meta = document.querySelector('meta[name="csrf-token"]');
        if (meta && d.csrfToken) meta.setAttribute('content', d.csrfToken);
        applyUser(d.user);
      })
      .catch(function () {});
  });
})();
