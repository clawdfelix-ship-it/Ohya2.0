/* ==========================================================================
   admin/order-new.js — 後台「新增訂單」（人手入單）
   功能：搜現有會員自動填入 / 純手動輸入客戶資料、加商品（單價完全自訂）、
        運費折扣、付款方式、即時計總額，提交後刷新列表。
   對接端點：
     GET  /api/admin/order-edit/search-members?q=
     GET  /api/admin/order-edit/search-products?q=
     GET  /api/admin/payment-methods
     POST /api/admin/orders
   ========================================================================== */
(function () {
  const { $, el, adminApiRequest, showSuccess } = window.AdminCommon;

  const els = {
    open: $('#orders-new'),
    modal: $('#new-order-modal'),
    close: $('#new-order-close'),
    error: $('#new-order-error'),
    body: $('#new-order-body'),
    reset: $('#new-order-reset'),
    submit: $('#new-order-submit'),
  };

  // 呢個頁面唔係訂單列表就唔做嘢
  if (!els.open || !els.modal || !els.body) return;

  const round2 = (n) => Math.round(Number(n) * 100) / 100;
  const money = (n) => 'HK$ ' + round2(n).toFixed(2);

  const state = {
    items: [],          // { product_id, sku_id, name, sku_label, unit_price, quantity }
    payments: [],
    paymentsLoaded: false,
  };
  let rowsVersion = 0;

  /* ---------------- 彈窗開關 ---------------- */
  function openModal() {
    els.modal.classList.remove('hidden');
    els.modal.classList.add('flex');
    if (!state.paymentsLoaded) loadPayments().catch(() => {});
  }
  function closeModal() {
    els.modal.classList.add('hidden');
    els.modal.classList.remove('flex');
  }
  function setError(msg) {
    if (!msg) {
      els.error.classList.add('hidden');
      els.error.textContent = '';
      return;
    }
    els.error.classList.remove('hidden');
    els.error.textContent = msg;
  }

  /* ---------------- 小元件 ---------------- */
  function field(labelText, input, hint) {
    return el('label', { class: 'block text-sm' }, [
      el('span', { class: 'mb-1 block font-medium text-gray-700', text: labelText }),
      input,
      hint ? el('span', { class: 'mt-1 block text-xs text-gray-400', text: hint }) : null,
    ]);
  }
  function textInput(placeholder) {
    return el('input', { class: 'admin-input', type: 'text', placeholder: placeholder || '' });
  }
  function sectionTitle(t) {
    return el('div', { class: 'mt-2 border-t border-gray-200 pt-3 text-sm font-bold text-gray-800', text: t });
  }

  /* ---------------- 付款方式 ---------------- */
  async function loadPayments() {
    const data = await adminApiRequest('/api/admin/payment-methods');
    state.payments = (data && data.payment_methods) || [];
    state.paymentsLoaded = true;
    if (!fPay) return;
    fPay.textContent = '';
    if (!state.payments.length) {
      fPay.appendChild(el('option', { value: '', text: '（未設定付款方式）' }));
      return;
    }
    fPay.appendChild(el('option', { value: '', text: '請選擇…' }));
    state.payments
      .filter((p) => p.is_active !== false)
      .forEach((p) => fPay.appendChild(el('option', { value: p.code, text: p.name || p.code })));
  }

  /* ---------------- 表單欄位 ---------------- */
  // 客戶
  const mSearch = textInput('輸入姓名 / 電話 / 電郵搜會員（≥2 字）');
  const mResults = el('div', { class: 'space-y-1 max-h-40 overflow-y-auto' });
  const fName = textInput('收貨人姓名');
  const fPhone = textInput('聯絡電話');
  const fEmail = textInput('電郵（可留空）');
  const fAddress = textInput('收貨地址');
  const fDistrict = textInput('地區（可留空）');
  const fNote = textInput('訂單備註（可留空）');

  // 付款 / 金額
  const fPay = el('select', { class: 'admin-input' }, [el('option', { value: '', text: '請選擇…' })]);
  const fPaid = el('input', { type: 'checkbox', class: 'h-4 w-4' });
  const fShip = el('input', { class: 'admin-input', type: 'number', min: '0', step: '0.1', value: '0' });
  const fDisc = el('input', { class: 'admin-input', type: 'number', min: '0', step: '0.1', value: '0' });

  // 商品
  const pSearch = textInput('搜商品名 / SKU / barcode 加入清單');
  const pResults = el('div', { class: 'space-y-1 max-h-48 overflow-y-auto' });
  const itemsTbody = el('tbody', {});
  const totalBox = el('div', { class: 'text-right text-sm font-semibold' });

  // 匯入 Excel / CSV（SKU / barcode 對應商品）
  const importFileInput = el('input', { type: 'file', accept: '.csv,.xlsx', class: 'hidden' });
  const importPreview = el('div', { class: 'space-y-2' });
  const importBtn = el('button', { class: 'admin-btn-secondary', type: 'button', text: '匯入 Excel/CSV' });

  async function runImport(file) {
    setError('');
    importPreview.textContent = '解析中…';
    try {
      const fd = new FormData();
      fd.append('file', file);
      const data = await adminApiRequest('/api/admin/order-edit/parse-items-file', {
        method: 'POST',
        formData: fd,
      });
      renderImportPreview(data);
    } catch (e) {
      importPreview.textContent = '';
      importPreview.appendChild(el('div', { class: 'admin-error', text: '匯入失敗：' + e.message }));
    } finally {
      importFileInput.value = '';
    }
  }

  function renderImportPreview(data) {
    importPreview.textContent = '';
    const rows = (data && data.rows) || [];
    const summary = (data && data.summary) || { total: rows.length, ok: 0, error: 0 };

    const tbody = el('tbody', {});
    rows.forEach((r) => {
      tbody.appendChild(
        el('tr', {}, [
          el('td', { text: String(r.line) }),
          el('td', { text: r.error ? '—' : r.name || '' }),
          el('td', { text: r.sku || r.barcode || '' }),
          el('td', { text: String(r.quantity != null ? r.quantity : '') }),
          el('td', {
            text: r.error ? '—' : money(r.unit_price) + (r.price_source === 'db' ? '（DB）' : ''),
          }),
          el('td', {
            class: r.error ? 'text-red-600' : 'text-green-600',
            text: r.error ? '✕ ' + r.error : '✓ OK',
          }),
        ])
      );
    });

    importPreview.appendChild(
      el('div', {
        class: 'text-sm',
        text: `共 ${summary.total} 行：成功 ${summary.ok}、錯誤 ${summary.error}`,
      })
    );
    importPreview.appendChild(
      el('table', { class: 'admin-table' }, [
        el('thead', {}, [
          el('tr', {}, [
            el('th', { text: '行' }),
            el('th', { text: '商品' }),
            el('th', { text: 'SKU / 條碼' }),
            el('th', { text: '數量' }),
            el('th', { text: '單價' }),
            el('th', { text: '狀態' }),
          ]),
        ]),
        tbody,
      ])
    );

    const okRows = rows.filter((r) => !r.error);
    const confirmBtn = el('button', {
      class: 'admin-btn',
      type: 'button',
      text: `確認匯入 ${okRows.length} 項`,
    });
    confirmBtn.disabled = okRows.length === 0;
    confirmBtn.onclick = () => {
      okRows.forEach((r) => {
        state.items.push({
          product_id: r.product_id,
          sku_id: r.sku_id,
          name: r.name,
          sku_label: r.sku_label,
          unit_price: round2(r.unit_price),
          quantity: r.quantity,
        });
      });
      importPreview.textContent = '';
      setError('');
      renderItems();
    };
    const cancelBtn = el('button', { class: 'admin-btn-secondary', type: 'button', text: '取消' });
    cancelBtn.onclick = () => {
      importPreview.textContent = '';
    };
    importPreview.appendChild(el('div', { class: 'flex gap-2' }, [confirmBtn, cancelBtn]));
  }

  importBtn.onclick = () => importFileInput.click();
  importFileInput.onchange = () => {
    const f = importFileInput.files && importFileInput.files[0];
    if (f) runImport(f);
  };

  function recalc() {
    const subtotal = round2(state.items.reduce((s, it) => s + round2(it.unit_price * it.quantity), 0));
    const ship = Number(fShip.value) || 0;
    const disc = Number(fDisc.value) || 0;
    const total = Math.max(0, round2(subtotal - disc + ship));
    totalBox.textContent =
      `小計 ${money(subtotal)}` +
      (disc ? ` − 折扣 ${money(disc)}` : '') +
      (ship ? ` ＋ 運費 ${money(ship)}` : '') +
      ` ＝ 合計 ${money(total)}`;
    return { subtotal, total };
  }

  function renderItems() {
    rowsVersion += 1;
    const myVersion = rowsVersion;
    itemsTbody.textContent = '';
    if (!state.items.length) {
      itemsTbody.appendChild(
        el('tr', {}, [el('td', { colspan: '4', class: 'text-center text-sm text-gray-400 py-3', text: '尚未加入商品' })])
      );
      recalc();
      return;
    }
    state.items.forEach((it, idx) => {
      const qtyI = el('input', { class: 'admin-input w-16', type: 'number', min: '1', value: String(it.quantity) });
      const priceI = el('input', { class: 'admin-input w-24', type: 'number', min: '0', step: '0.1', value: String(it.unit_price) });
      qtyI.oninput = () => {
        const q = parseInt(qtyI.value, 10);
        it.quantity = Number.isInteger(q) && q >= 1 ? q : 1;
        if (myVersion === rowsVersion) recalc();
      };
      priceI.oninput = () => {
        const p = Number(priceI.value);
        it.unit_price = Number.isFinite(p) && p >= 0 ? round2(p) : 0;
        if (myVersion === rowsVersion) recalc();
      };
      const delBtn = el('button', { class: 'admin-btn-secondary', type: 'button', text: '刪' });
      delBtn.onclick = () => {
        state.items.splice(idx, 1);
        renderItems();
      };
      itemsTbody.appendChild(
        el('tr', {}, [
          el('td', {}, [
            el('div', { class: 'font-medium', text: it.name }),
            it.sku_label ? el('div', { class: 'text-xs text-gray-500', text: it.sku_label }) : null,
          ]),
          el('td', {}, [qtyI]),
          el('td', {}, [priceI]),
          el('td', {}, [delBtn]),
        ])
      );
    });
    recalc();
  }

  /* ---------------- 會員搜尋 ---------------- */
  let mTimer = null;
  mSearch.addEventListener('input', () => {
    clearTimeout(mTimer);
    mTimer = setTimeout(doMemberSearch, 250);
  });
  async function doMemberSearch() {
    const q = mSearch.value.trim();
    if (q.length < 2) {
      mResults.textContent = '';
      return;
    }
    mResults.textContent = '搜尋中…';
    try {
      const data = await adminApiRequest('/api/admin/order-edit/search-members?q=' + encodeURIComponent(q));
      const members = (data && data.members) || [];
      mResults.textContent = '';
      if (!members.length) {
        mResults.textContent = '搵唔到會員（可直接手動輸入）';
        return;
      }
      members.forEach((m) => {
        const btn = el('button', {
          class: 'block w-full rounded border border-gray-200 px-2 py-1 text-left text-sm hover:bg-gray-50',
          type: 'button',
        }, [
          el('span', { class: 'font-medium', text: m.name || ('#' + m.id) }),
          el('span', { class: 'ml-2 text-xs text-gray-500', text: [m.phone, m.email].filter(Boolean).join(' · ') }),
        ]);
        btn.onclick = () => {
          if (m.name) fName.value = m.name;
          if (m.phone) fPhone.value = m.phone;
          if (m.email) fEmail.value = m.email;
          if (m.address) fAddress.value = m.address;
          if (m.district) fDistrict.value = m.district;
          mResults.textContent = '';
          mSearch.value = '';
        };
        mResults.appendChild(btn);
      });
    } catch (e) {
      mResults.textContent = '搜尋失敗：' + e.message;
    }
  }

  /* ---------------- 商品搜尋 ---------------- */
  let pTimer = null;
  pSearch.addEventListener('input', () => {
    clearTimeout(pTimer);
    pTimer = setTimeout(doProductSearch, 250);
  });
  async function doProductSearch() {
    const q = pSearch.value.trim();
    if (!q) {
      pResults.textContent = '';
      return;
    }
    pResults.textContent = '搜尋中…';
    try {
      const data = await adminApiRequest('/api/admin/order-edit/search-products?q=' + encodeURIComponent(q));
      const products = (data && data.products) || [];
      pResults.textContent = '';
      if (!products.length) {
        pResults.textContent = '搵唔到商品';
        return;
      }
      products.forEach((p) => {
        const skuSel = el('select', { class: 'admin-input' });
        if (p.skus && p.skus.length) {
          p.skus.forEach((s) => {
            let label = s.sku || ('SKU#' + s.id);
            try {
              const a = s.attributes;
              if (a && typeof a === 'object') label += ' (' + Object.values(a).join('/') + ')';
            } catch (e) {}
            skuSel.appendChild(el('option', { value: String(s.id), text: label + ' · ' + money(s.price) }));
          });
        } else {
          skuSel.appendChild(el('option', { value: '', text: '預設 · ' + money(p.price) }));
        }
        const qtyI = el('input', { class: 'admin-input w-16', type: 'number', min: '1', value: '1' });
        const addBtn = el('button', { class: 'admin-btn', type: 'button', text: '加' });
        addBtn.onclick = () => {
          const qty = parseInt(qtyI.value, 10);
          if (!Number.isInteger(qty) || qty < 1) return setError('數量要係正整數');
          let skuId = skuSel.value ? parseInt(skuSel.value, 10) : null;
          let skuLabel = '';
          let price = Number(p.price) || 0;
          if (skuId) {
            const s = (p.skus || []).find((x) => Number(x.id) === skuId);
            if (s) {
              price = Number(s.price) || 0;
              skuLabel = s.sku || ('SKU#' + s.id);
              try {
                const a = s.attributes;
                if (a && typeof a === 'object') skuLabel += ' (' + Object.values(a).join('/') + ')';
              } catch (e) {}
            }
          }
          setError('');
          state.items.push({
            product_id: p.id,
            sku_id: skuId,
            name: p.name,
            sku_label: skuLabel,
            unit_price: round2(price),
            quantity: qty,
          });
          pSearch.value = '';
          pResults.textContent = '';
          renderItems();
        };
        pResults.appendChild(
          el('div', { class: 'flex flex-wrap items-center gap-1 rounded bg-gray-50 p-1' }, [
            el('span', { class: 'flex-1 min-w-32 truncate text-sm', text: p.name, title: p.name }),
            skuSel,
            qtyI,
            addBtn,
          ])
        );
      });
    } catch (e) {
      pResults.textContent = '搜尋失敗：' + e.message;
    }
  }

  /* ---------------- 組裝表單 ---------------- */
  function buildForm() {
    return el('div', { class: 'space-y-3' }, [
      sectionTitle('客戶資料'),
      el('div', { class: 'space-y-1' }, [mSearch, mResults]),
      el('div', { class: 'grid grid-cols-1 gap-3 sm:grid-cols-2' }, [
        field('收貨人姓名 *', fName),
        field('聯絡電話 *', fPhone),
        field('電郵', fEmail),
        field('地區', fDistrict),
      ]),
      field('收貨地址 *', fAddress),
      field('備註', fNote),

      sectionTitle('商品（單價可自由自訂）'),
      el('div', { class: 'flex flex-wrap items-center gap-2' }, [
        importBtn,
        el('a', {
          class: 'text-xs text-blue-600 underline',
          href: '/api/admin/order-edit/items-template.csv',
          text: '下載範本',
        }),
        importFileInput,
      ]),
      importPreview,
      el('div', { class: 'space-y-1' }, [pSearch, pResults]),
      el('table', { class: 'admin-table' }, [
        el('thead', {}, [
          el('tr', {}, [
            el('th', { text: '商品' }),
            el('th', { text: '數量' }),
            el('th', { text: '單價' }),
            el('th', { text: '' }),
          ]),
        ]),
        itemsTbody,
      ]),

      sectionTitle('付款 / 金額'),
      el('div', { class: 'grid grid-cols-1 gap-3 sm:grid-cols-2' }, [
        field('付款方式 *', fPay),
        el('label', { class: 'flex items-center gap-2 text-sm self-end pb-2' }, [fPaid, el('span', { text: '已收款（標記為已付款）' })]),
        field('運費', fShip),
        field('折扣（直接減）', fDisc),
      ]),
      totalBox,
    ]);
  }

  /* ---------------- 重設 / 提交 ---------------- */
  function resetForm() {
    mSearch.value = '';
    mResults.textContent = '';
    fName.value = '';
    fPhone.value = '';
    fEmail.value = '';
    fAddress.value = '';
    fDistrict.value = '';
    fNote.value = '';
    fPay.value = '';
    fPaid.checked = false;
    fShip.value = '0';
    fDisc.value = '0';
    pSearch.value = '';
    pResults.textContent = '';
    importPreview.textContent = '';
    state.items = [];
    setError('');
    renderItems();
  }

  async function submit() {
    setError('');
    const payload = {
      contact_name: fName.value.trim(),
      contact_phone: fPhone.value.trim(),
      contact_email: fEmail.value.trim() || null,
      contact_address: fAddress.value.trim(),
      district: fDistrict.value.trim() || null,
      note: fNote.value.trim() || null,
      payment_method_code: fPay.value,
      payment_status: fPaid.checked ? 'paid' : 'pending',
      shipping_fee: Number(fShip.value) || 0,
      discount_amount: Number(fDisc.value) || 0,
      items: state.items.map((it) => ({
        product_id: it.product_id,
        sku_id: it.sku_id,
        quantity: it.quantity,
        unit_price: it.unit_price,
      })),
    };

    if (!payload.contact_name) return setError('請填收貨人姓名');
    if (!payload.contact_phone) return setError('請填聯絡電話');
    if (!payload.contact_address) return setError('請填收貨地址');
    if (!payload.payment_method_code) return setError('請揀付款方式');
    if (!payload.items.length) return setError('請最少加一項商品');

    els.submit.disabled = true;
    const originalText = els.submit.textContent;
    els.submit.textContent = '建立中…';
    try {
      const r = await adminApiRequest('/api/admin/orders', { method: 'POST', json: payload });
      showSuccess(els.submit, '已建立 ' + (r.order_number || ''), 2600);
      resetForm();
      if (window.AdminOrders && typeof window.AdminOrders.reload === 'function') {
        await window.AdminOrders.reload({ keepBulkResult: true }).catch(() => {});
      }
      closeModal();
    } catch (e) {
      setError(e.message);
    } finally {
      els.submit.disabled = false;
      els.submit.textContent = originalText;
    }
  }

  /* ---------------- 初始化 ---------------- */
  els.body.appendChild(buildForm());
  renderItems();

  els.open.addEventListener('click', openModal);
  els.close.addEventListener('click', closeModal);
  els.reset.addEventListener('click', resetForm);
  els.submit.addEventListener('click', submit);
  els.modal.addEventListener('mousedown', (e) => {
    if (e.target === els.modal) closeModal();
  });
  [fShip, fDisc].forEach((inp) => inp.addEventListener('input', recalc));
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !els.modal.classList.contains('hidden')) closeModal();
  });
})();
