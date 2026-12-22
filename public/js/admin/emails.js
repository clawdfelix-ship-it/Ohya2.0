(async function () {
  // 後端合約（routes/admin-emails.js，email_outbox 表，requireSuperAdmin）：
  //   GET  /api/admin/emails?page=&page_size=&status=sent|failed
  //        → { emails:[{ id, to_address, subject, status, attempts, last_error,
  //                      sent_at, created_at, related_type, related_id }],
  //            pagination:{ page, page_size, total } }
  //   POST /api/admin/emails/:id/resend → { success:true, messageId }
  const { $, el, adminApiRequest, showSuccess } = window.AdminCommon;

  const PAGE_SIZE = 50;

  const els = {
    status: $('#em-status'),
    search: $('#em-search'),
    refresh: $('#em-refresh'),
    error: $('#em-error'),
    flash: $('#em-flash'),
    tbody: $('#em-tbody'),
    pagination: $('#em-pagination'),
  };

  let currentPage = 1;
  let statusFilter = '';

  function setError(msg) {
    if (!els.error) return;
    if (!msg) {
      els.error.classList.add('hidden');
      els.error.textContent = '';
      return;
    }
    els.error.classList.remove('hidden');
    els.error.textContent = msg;
  }

  function formatTime(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso);
    const pad = (n) => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) +
      ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }

  function statusBadge(status) {
    const sent = status === 'sent';
    return el('span', {
      class: 'text-xs font-medium ' + (sent ? 'text-[#008060]' : 'text-red-600'),
      text: sent ? '成功' : '失敗',
    });
  }

  function resendButton(row) {
    const btn = el('button', {
      class: 'admin-btn-secondary !min-h-0 !py-1 text-xs',
      type: 'button',
      text: '補寄',
      onclick: async () => {
        const ok = window.confirm('確定補寄呢封電郵到 ' + (row.to_address || '(無收件人)') + '？');
        if (!ok) return;
        btn.disabled = true;
        btn.textContent = '寄送中…';
        try {
          await adminApiRequest('/api/admin/emails/' + encodeURIComponent(String(row.id)) + '/resend', { method: 'POST' });
          if (els.flash) showSuccess(els.flash, '已補寄成功');
          await loadEmails();
        } catch (e) {
          setError(e && e.message ? e.message : String(e));
          btn.disabled = false;
          btn.textContent = '補寄';
        }
      },
    });
    return btn;
  }

  async function loadEmails() {
    setError('');
    let path = '/api/admin/emails?page=' + encodeURIComponent(String(currentPage)) +
      '&page_size=' + encodeURIComponent(String(PAGE_SIZE));
    if (statusFilter) path += '&status=' + encodeURIComponent(statusFilter);

    const data = await adminApiRequest(path);
    const rows = data.emails || [];
    const pg = data.pagination || {};

    if (els.tbody) {
      els.tbody.textContent = '';
      for (const r of rows) {
        els.tbody.appendChild(el('tr', { valign: 'top' }, [
          el('td', { class: 'whitespace-nowrap', text: formatTime(r.created_at) }),
          el('td', { text: r.to_address || '—' }),
          el('td', { text: r.subject || '—' }),
          el('td', {}, [statusBadge(r.status)]),
          el('td', { text: r.attempts != null ? String(r.attempts) : '0' }),
          el('td', { class: 'text-xs text-red-600', text: r.last_error || '—' }),
          el('td', {}, [resendButton(r)]),
        ]));
      }
      if (!rows.length) {
        els.tbody.appendChild(el('tr', {}, [
          el('td', { colspan: '7', text: '冇記錄' }),
        ]));
      }
    }

    if (els.pagination) {
      els.pagination.textContent = '';
      const total = pg.total != null ? pg.total : rows.length;
      const pageSize = pg.page_size || PAGE_SIZE;
      const totalPages = Math.max(1, Math.ceil(total / pageSize));

      if (currentPage > 1) {
        els.pagination.appendChild(el('button', {
          class: 'admin-link-btn', type: 'button', text: '上一頁',
          onclick: () => { currentPage -= 1; loadEmails().catch((e) => setError(e.message)); },
        }));
      }
      els.pagination.appendChild(el('span', {
        text: ' 第 ' + currentPage + ' / ' + totalPages + ' 頁（共 ' + total + ' 條） ',
      }));
      if (currentPage < totalPages) {
        els.pagination.appendChild(el('button', {
          class: 'admin-link-btn', type: 'button', text: '下一頁',
          onclick: () => { currentPage += 1; loadEmails().catch((e) => setError(e.message)); },
        }));
      }
    }
  }

  function applyFilter() {
    statusFilter = els.status ? String(els.status.value || '') : '';
    currentPage = 1;
    loadEmails().catch((e) => setError(e && e.message ? e.message : String(e)));
  }

  if (els.search) els.search.addEventListener('click', applyFilter);
  if (els.status) els.status.addEventListener('change', applyFilter);
  if (els.refresh) els.refresh.addEventListener('click', () => {
    loadEmails().catch((e) => setError(e && e.message ? e.message : String(e)));
  });

  try {
    await loadEmails();
  } catch (e) {
    setError(e && e.message ? e.message : String(e));
  }
})();
