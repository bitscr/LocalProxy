'use strict';

(() => {
  const state = {
    info: { proxyHost: '127.0.0.1', portStart: 12001, portEnd: 12100 },
    proxies: [],
    allowlist: '',
    search: '',
    protocolFilter: 'all',
    statusFilter: 'all',
    loading: false,
    testing: new Set(),
    toggling: new Set(),
    savingName: new Set(),
    editingId: null,
    deleteTarget: null,
    probes: {}, // id -> { ip, latency } | { error }
    batchTesting: false
  };

  const $ = (id) => document.getElementById(id);

  // Theme initialization
  const savedTheme = localStorage.getItem('localproxy_theme');
  if (savedTheme === 'dark' || (!savedTheme && window.matchMedia('(prefers-color-scheme: dark)').matches)) {
    document.documentElement.setAttribute('data-theme', 'dark');
  }

  function escapeHtml(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  async function api(path, options = {}) {
    const headers = { ...(options.headers || {}) };
    if (options.body) headers['Content-Type'] = 'application/json';
    const response = await fetch(`/api${path}`, { ...options, headers });
    if (response.status === 204) return null;
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(payload.error || `请求失败 (${response.status})`);
    }
    return payload;
  }

  function notify(message, type = 'info') {
    const region = $('toast-region');
    const el = document.createElement('div');
    el.className = `toast toast-${type}`;
    el.textContent = message;
    region.appendChild(el);
    window.setTimeout(() => {
      el.style.opacity = '0';
      el.style.transform = 'translateY(6px)';
      el.style.transition = 'opacity 0.2s ease, transform 0.2s ease';
      window.setTimeout(() => el.remove(), 220);
    }, 3200);
  }

  async function copyText(text, successMsg) {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
      } else {
        const area = document.createElement('textarea');
        area.value = text;
        area.style.position = 'fixed';
        area.style.opacity = '0';
        document.body.appendChild(area);
        area.select();
        document.execCommand('copy');
        area.remove();
      }
      if (successMsg) notify(successMsg, 'success');
      return true;
    } catch {
      notify('复制失败，请手动选中复制', 'error');
      return false;
    }
  }

  function endpointFor(proxy) {
    return `http://${state.info.proxyHost}:${proxy.local_port}`;
  }

  function protocolClass(protocol) {
    const p = String(protocol || '').toLowerCase();
    if (p === 'vless') return 'proto-vless';
    if (p === 'socks5' || p === 'socks5h') return 'proto-socks5';
    if (p === 'https') return 'proto-https';
    return 'proto-http';
  }

  function matchesProtocol(proxy, filter) {
    if (filter === 'all') return true;
    const p = String(proxy.protocol || '').toLowerCase();
    if (filter === 'vless') return p === 'vless';
    if (filter === 'socks') return p === 'socks5' || p === 'socks5h';
    if (filter === 'http') return p === 'http' || p === 'https';
    return true;
  }

  function filteredProxies() {
    const q = state.search.trim().toLowerCase();
    return state.proxies.filter((proxy) => {
      if (!matchesProtocol(proxy, state.protocolFilter)) return false;
      if (state.statusFilter === 'running' && !proxy.is_running) return false;
      if (state.statusFilter === 'stopped' && proxy.is_running) return false;
      if (!q) return true;
      const probe = state.probes[proxy.id];
      const hay = [
        proxy.name,
        proxy.protocol,
        String(proxy.local_port),
        endpointFor(proxy),
        probe && probe.ip ? probe.ip : ''
      ].join(' ').toLowerCase();
      return hay.includes(q);
    });
  }

  function renderStats() {
    const total = state.proxies.length;
    const running = state.proxies.filter((p) => p.is_running).length;
    const stopped = total - running;

    $('stat-total').textContent = total;
    $('stat-running').textContent = running;
    $('stat-stopped').textContent = stopped;
    $('kpi-live-card').classList.toggle('has-active', running > 0);

    // Protocol summary
    if (!total) {
      $('stat-protocols').textContent = '支持 HTTP / SOCKS5 / VLESS';
    } else {
      const counts = {};
      for (const p of state.proxies) {
        const key = String(p.protocol || '').toUpperCase();
        counts[key] = (counts[key] || 0) + 1;
      }
      $('stat-protocols').textContent = Object.entries(counts)
        .map(([k, v]) => `${k} ${v}`)
        .join(' · ');
    }

    // Latency average
    const validLatencies = state.proxies
      .map((p) => state.probes[p.id])
      .filter((r) => r && Number.isFinite(r.latency))
      .map((r) => r.latency);

    if (validLatencies.length) {
      const avg = Math.round(validLatencies.reduce((a, b) => a + b, 0) / validLatencies.length);
      $('stat-latency').textContent = `${avg} ms`;
      $('stat-latency-sub').textContent = `已测通 ${validLatencies.length} / ${total} 个节点`;
    } else {
      $('stat-latency').textContent = '—';
      $('stat-latency-sub').textContent = '尚未进行连通性测速';
    }

    // Allowlist dot
    $('allowlist-dot').hidden = !state.allowlist.trim();
  }

  function renderProbeCell(proxy) {
    if (state.testing.has(proxy.id)) {
      return `<span class="spinner"></span><span class="probe-muted">测速中...</span>`;
    }
    const res = state.probes[proxy.id];
    if (!res) {
      return `<span class="probe-muted">尚未测速</span>`;
    }
    if (res.error) {
      return `<span class="probe-error" title="${escapeHtml(res.error)}">${escapeHtml(res.error)}</span>`;
    }
    const cls = res.latency < 250 ? 'latency-fast' : (res.latency < 700 ? 'latency-mid' : 'latency-slow');
    return `
      <button type="button" class="probe-ip" data-action="copy-ip" data-ip="${escapeHtml(res.ip)}" title="点击复制出口 IP">${escapeHtml(res.ip)}</button>
      <span class="latency-tag ${cls}">${res.latency} ms</span>
    `;
  }

  function renderNodes() {
    renderStats();
    const container = $('node-list-container');
    const head = $('workbench-head');
    const list = filteredProxies();

    if (state.loading && !state.proxies.length) {
      head.hidden = true;
      container.innerHTML = `
        <div class="empty-state">
          <span class="spinner" style="width:24px;height:24px;color:var(--accent)"></span>
          <p>正在加载代理节点...</p>
        </div>
      `;
      return;
    }

    if (!state.proxies.length) {
      head.hidden = true;
      container.innerHTML = `
        <div class="empty-state">
          <div class="empty-icon">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
              <circle cx="5" cy="12" r="2.5"></circle>
              <circle cx="19" cy="6" r="2.5"></circle>
              <circle cx="19" cy="18" r="2.5"></circle>
              <path d="M7.5 11.2 16.5 6.8M7.5 12.8 16.5 17.2"></path>
            </svg>
          </div>
          <h3>还没有配置代理节点</h3>
          <p>粘贴 HTTP、HTTPS、SOCKS5 或 VLESS 节点链接，系统会自动分配独立的本地 HTTP 代理端口，开箱即用。</p>
          <div class="empty-actions">
            <button type="button" class="btn btn-primary" data-action="open-add">添加第一个节点</button>
          </div>
        </div>
      `;
      return;
    }

    if (!list.length) {
      head.hidden = true;
      container.innerHTML = `
        <div class="empty-state">
          <h3>没有匹配的节点</h3>
          <p>调整搜索关键词或协议/状态筛选条件后再试。</p>
          <div class="empty-actions">
            <button type="button" class="btn btn-subtle" data-action="reset-filters">重置筛选</button>
          </div>
        </div>
      `;
      return;
    }

    head.hidden = false;
    container.innerHTML = list.map((proxy) => {
      const busy = state.testing.has(proxy.id) || state.toggling.has(proxy.id) || state.savingName.has(proxy.id);
      const endpoint = endpointFor(proxy);
      const isEditing = state.editingId === proxy.id;

      const identityHtml = isEditing
        ? `
          <form class="name-edit-form" data-id="${proxy.id}">
            <input type="text" class="name-edit-input" value="${escapeHtml(proxy.name)}" maxlength="80" required />
            <button type="submit" class="mini-icon-btn save" title="保存" aria-label="保存名称">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"></path></svg>
            </button>
            <button type="button" class="mini-icon-btn" data-action="cancel-edit" title="取消" aria-label="取消编辑">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"></path></svg>
            </button>
          </form>
        `
        : `
          <div class="node-name-group">
            <span class="node-name" title="${escapeHtml(proxy.name)}" data-action="dblclick-edit" data-id="${proxy.id}">${escapeHtml(proxy.name)}</span>
            <button type="button" class="inline-edit-btn" data-action="edit-name" data-id="${proxy.id}" ${busy ? 'disabled' : ''} title="重命名节点" aria-label="重命名节点">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"></path>
                <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"></path>
              </svg>
            </button>
          </div>
        `;

      return `
        <article class="node-row ${proxy.is_running ? 'is-running' : ''}" data-row-id="${proxy.id}">
          <div class="node-id">
            <span class="status-beacon" aria-hidden="true"></span>
            <span class="proto-badge ${protocolClass(proxy.protocol)}">${escapeHtml(proxy.protocol)}</span>
            ${identityHtml}
          </div>

          <div class="endpoint-wrap">
            <button type="button" class="endpoint-pill" data-action="copy-endpoint" data-endpoint="${escapeHtml(endpoint)}" title="点击复制本地 HTTP 代理地址">
              <span>${escapeHtml(endpoint)}</span>
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect>
                <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path>
              </svg>
            </button>
            <button type="button" class="curl-btn" data-action="copy-curl" data-endpoint="${escapeHtml(endpoint)}" title="复制 curl 测试命令">curl</button>
          </div>

          <div class="probe-cell">${renderProbeCell(proxy)}</div>

          <div class="switch-cell">
            <button type="button" class="switch ${proxy.is_running ? 'on' : ''}" role="switch" aria-checked="${proxy.is_running ? 'true' : 'false'}" data-action="toggle" data-id="${proxy.id}" ${busy ? 'disabled' : ''} aria-label="${proxy.is_running ? '停止转发' : '启动转发'}"></button>
            <span class="switch-label">${state.toggling.has(proxy.id) ? '切换中' : (proxy.is_running ? '运行中' : '已停止')}</span>
          </div>

          <div class="row-actions">
            <button type="button" class="btn btn-subtle btn-sm" data-action="test" data-id="${proxy.id}" ${busy ? 'disabled' : ''}>
              ${state.testing.has(proxy.id) ? '<span class="spinner"></span>' : '测速'}
            </button>
            <button type="button" class="btn btn-danger-icon" data-action="delete" data-id="${proxy.id}" ${busy ? 'disabled' : ''} title="删除节点" aria-label="删除节点">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <polyline points="3 6 5 6 21 6"></polyline>
                <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"></path>
                <path d="M10 11v6M14 11v6"></path>
                <path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"></path>
              </svg>
            </button>
          </div>
        </article>
      `;
    }).join('');

    if (state.editingId) {
      const input = container.querySelector('.name-edit-input');
      if (input) {
        input.focus();
        input.select();
      }
    }
  }

  // Data loading -------------------------------------------------------------
  async function loadInfo() {
    try {
      const info = await api('/info');
      state.info = info;
      $('pool-badge').textContent = `${info.proxyHost}:${info.portStart}–${info.portEnd}`;
    } catch {
      // keep defaults
    }
  }

  async function loadProxies({ silent = false } = {}) {
    state.loading = true;
    const refreshIcon = $('btn-refresh').querySelector('svg');
    refreshIcon.classList.add('spinning');
    if (!state.proxies.length) renderNodes();
    try {
      state.proxies = await api('/proxies');
    } catch (error) {
      if (!silent) notify(error.message, 'error');
    } finally {
      state.loading = false;
      refreshIcon.classList.remove('spinning');
      renderNodes();
    }
  }

  async function loadAllowlist() {
    try {
      const payload = await api('/settings/upstream-allowlist');
      state.allowlist = payload.allowlist || '';
      $('allowlist-input').value = state.allowlist;
      renderAllowlistTags();
      renderStats();
    } catch (error) {
      notify(`加载白名单失败：${error.message}`, 'error');
    }
  }

  // Actions ------------------------------------------------------------------
  async function toggleProxy(id) {
    const proxy = state.proxies.find((item) => item.id === id);
    if (!proxy) return;
    state.toggling.add(id);
    renderNodes();
    try {
      const updated = await api('/toggle-port', {
        method: 'POST',
        body: JSON.stringify({ id })
      });
      state.proxies = state.proxies.map((item) => (item.id === id ? updated : item));
      notify(`${updated.name} 已${updated.is_running ? `启动 (${endpointFor(updated)})` : '停止'}`, 'success');
    } catch (error) {
      notify(`${proxy.name}：${error.message}`, 'error');
    } finally {
      state.toggling.delete(id);
      renderNodes();
    }
  }

  async function testProxy(id, { silent = false } = {}) {
    const proxy = state.proxies.find((item) => item.id === id);
    if (!proxy) return;
    state.testing.add(id);
    renderNodes();
    try {
      const result = await api('/test-proxy', {
        method: 'POST',
        body: JSON.stringify({ id })
      });
      state.probes[id] = result;
      if (!silent) notify(`${proxy.name} 测速成功：${result.ip} (${result.latency} ms)`, 'success');
    } catch (error) {
      state.probes[id] = { error: error.message };
      if (!silent) notify(`${proxy.name}：${error.message}`, 'error');
    } finally {
      state.testing.delete(id);
      renderNodes();
    }
  }

  async function saveNodeName(id, newName) {
    const proxy = state.proxies.find((item) => item.id === id);
    const trimmed = newName.trim();
    if (!proxy || !trimmed || trimmed === proxy.name) {
      state.editingId = null;
      renderNodes();
      return;
    }
    state.savingName.add(id);
    renderNodes();
    try {
      const updated = await api(`/proxies/${id}`, {
        method: 'PATCH',
        body: JSON.stringify({ name: trimmed })
      });
      state.proxies = state.proxies.map((item) => (item.id === id ? updated : item));
      state.editingId = null;
      notify('节点名称已更新', 'success');
    } catch (error) {
      notify(error.message, 'error');
    } finally {
      state.savingName.delete(id);
      renderNodes();
    }
  }

  function openDeleteModal(id) {
    const proxy = state.proxies.find((item) => item.id === id);
    if (!proxy) return;
    state.deleteTarget = proxy;
    $('delete-modal-desc').textContent = `即将删除节点“${proxy.name}”（本地端口 ${proxy.local_port}）。若端口正在运行，将自动停止转发并释放端口。`;
    $('delete-modal').hidden = false;
  }

  async function confirmDelete() {
    const target = state.deleteTarget;
    if (!target) return;
    const btn = $('btn-confirm-delete');
    btn.disabled = true;
    btn.innerHTML = '<span class="spinner"></span><span>删除中...</span>';
    try {
      await api(`/proxies/${target.id}`, { method: 'DELETE' });
      state.proxies = state.proxies.filter((item) => item.id !== target.id);
      delete state.probes[target.id];
      state.deleteTarget = null;
      $('delete-modal').hidden = true;
      notify(`已删除节点“${target.name}”`, 'success');
      renderNodes();
    } catch (error) {
      notify(error.message, 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = '确认删除';
    }
  }

  // Add Modal ----------------------------------------------------------------
  function openAddModal(tab = 'single') {
    $('add-modal').hidden = false;
    switchAddTab(tab);
    $('batch-errors').hidden = true;
    $('batch-errors').innerHTML = '';
    if (tab === 'single') {
      $('single-input').focus();
    } else {
      $('batch-input').focus();
    }
  }

  function switchAddTab(tab) {
    document.querySelectorAll('.modal-tab').forEach((btn) => {
      const active = btn.dataset.tab === tab;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    $('single-add-form').hidden = tab !== 'single';
    $('batch-add-form').hidden = tab !== 'batch';
  }

  function updateBatchCount() {
    const lines = $('batch-input').value
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#'));
    const valid = lines.filter((l) => /(?:^|\s)(?:https?|socks|socks5|socks5h|vless):\/\/\S+/i.test(l));
    $('batch-count').textContent = `已识别 ${valid.length} / ${lines.length} 条`;
  }

  async function handleSingleAdd(event) {
    event.preventDefault();
    const btn = $('btn-single-submit');
    btn.disabled = true;
    btn.innerHTML = '<span class="spinner"></span><span>添加中...</span>';
    try {
      const payload = {
        input: $('single-input').value.trim(),
        name: $('single-name').value.trim(),
        autoStart: $('single-autostart').checked
      };
      const created = await api('/proxies', {
        method: 'POST',
        body: JSON.stringify(payload)
      });
      state.proxies.unshift(created);
      $('single-input').value = '';
      $('single-name').value = '';
      $('add-modal').hidden = true;
      renderNodes();
      if (created.startError) {
        notify(`已添加 (${endpointFor(created)})，但启动失败：${created.startError}`, 'error');
      } else if (created.is_running) {
        notify(`已添加并启动：${endpointFor(created)}`, 'success');
      } else {
        notify(`节点已添加，分配端口 ${created.local_port}`, 'success');
      }
    } catch (error) {
      notify(error.message, 'error');
    } finally {
      btn.disabled = false;
      btn.innerHTML = '<span>确认添加</span>';
    }
  }

  async function handleBatchAdd(event) {
    event.preventDefault();
    const btn = $('btn-batch-submit');
    const errBox = $('batch-errors');
    errBox.hidden = true;
    errBox.innerHTML = '';
    btn.disabled = true;
    btn.innerHTML = '<span class="spinner"></span><span>导入中...</span>';

    try {
      const res = await fetch('/api/proxies/batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: $('batch-input').value,
          autoStart: $('batch-autostart').checked
        })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok && !data.created) {
        throw new Error(data.error || '批量导入失败');
      }

      const created = data.created || [];
      const errors = data.errors || [];
      if (created.length) {
        state.proxies = [...created.reverse(), ...state.proxies];
        renderNodes();
      }

      if (errors.length) {
        errBox.hidden = false;
        errBox.innerHTML = errors
          .map((item) => `<div>第 ${item.line} 行：${escapeHtml(item.error)}</div>`)
          .join('');
        notify(`成功导入 ${created.length} 条，${errors.length} 条失败`, created.length ? 'info' : 'error');
      } else {
        $('batch-input').value = '';
        updateBatchCount();
        $('add-modal').hidden = true;
        const startFails = created.filter((c) => c.startError).length;
        if (startFails) {
          notify(`已导入 ${created.length} 个节点，其中 ${startFails} 个启动失败`, 'error');
        } else {
          notify(`成功导入 ${created.length} 个节点`, 'success');
        }
      }
    } catch (error) {
      notify(error.message, 'error');
    } finally {
      btn.disabled = false;
      btn.innerHTML = '<span>批量导入</span>';
    }
  }

  // Allowlist Drawer ---------------------------------------------------------
  function parseAllowlistEntries(raw) {
    return String(raw || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }

  function renderAllowlistTags() {
    const entries = parseAllowlistEntries($('allowlist-input').value);
    const box = $('allowlist-tags');
    if (!entries.length) {
      box.innerHTML = '<span class="probe-muted">当前为空（仅放行公网代理上游）</span>';
      return;
    }
    box.innerHTML = entries
      .map((entry) => `
        <span class="rule-tag">
          <span>${escapeHtml(entry)}</span>
          <button type="button" data-remove-rule="${escapeHtml(entry)}" title="移除" aria-label="移除 ${escapeHtml(entry)}">×</button>
        </span>
      `)
      .join('');
  }

  async function saveAllowlist() {
    const btn = $('btn-save-allowlist');
    btn.disabled = true;
    btn.innerHTML = '<span class="spinner"></span><span>保存中...</span>';
    try {
      const payload = await api('/settings/upstream-allowlist', {
        method: 'PUT',
        body: JSON.stringify({ allowlist: $('allowlist-input').value })
      });
      state.allowlist = payload.allowlist || '';
      $('allowlist-input').value = state.allowlist;
      renderAllowlistTags();
      renderStats();
      notify('上游白名单已保存并立即生效', 'success');
    } catch (error) {
      notify(`保存失败：${error.message}`, 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = '保存并生效';
    }
  }

  // Batch toolbar operations -------------------------------------------------
  async function startAll() {
    const btn = $('btn-start-all');
    btn.disabled = true;
    try {
      const data = await api('/proxies/start-all', { method: 'POST' });
      state.proxies = data.proxies;
      renderNodes();
      const ok = data.results.filter((r) => r.ok).length;
      const fail = data.results.filter((r) => !r.ok);
      if (!data.results.length) {
        notify('所有节点均已在运行中');
      } else if (fail.length) {
        notify(`已启动 ${ok} 个，${fail.length} 个失败（${fail[0].error}）`, 'error');
      } else {
        notify(`已全部启动（${ok} 个节点）`, 'success');
      }
    } catch (error) {
      notify(error.message, 'error');
    } finally {
      btn.disabled = false;
    }
  }

  async function stopAll() {
    const btn = $('btn-stop-all');
    btn.disabled = true;
    try {
      const data = await api('/proxies/stop-all', { method: 'POST' });
      state.proxies = data.proxies;
      renderNodes();
      const ok = data.results.filter((r) => r.ok).length;
      notify(ok ? `已停止 ${ok} 个转发端口` : '当前没有运行中的节点', ok ? 'success' : 'info');
    } catch (error) {
      notify(error.message, 'error');
    } finally {
      btn.disabled = false;
    }
  }

  async function testAllVisible() {
    if (state.batchTesting) return;
    const targets = filteredProxies();
    if (!targets.length) {
      notify('当前列表没有可测速的节点');
      return;
    }
    state.batchTesting = true;
    const btn = $('btn-test-all');
    btn.disabled = true;
    const original = btn.innerHTML;
    btn.innerHTML = `<span class="spinner"></span><span>测速中 (0/${targets.length})</span>`;

    let done = 0;
    let passed = 0;
    const queue = targets.slice();
    const concurrency = Math.min(3, queue.length);

    const worker = async () => {
      while (queue.length) {
        const proxy = queue.shift();
        await testProxy(proxy.id, { silent: true });
        done += 1;
        if (state.probes[proxy.id] && !state.probes[proxy.id].error) passed += 1;
        btn.innerHTML = `<span class="spinner"></span><span>测速中 (${done}/${targets.length})</span>`;
      }
    };

    try {
      await Promise.all(Array.from({ length: concurrency }, worker));
      notify(`批量测速完成：${passed}/${targets.length} 个可用`, passed > 0 ? 'success' : 'error');
    } finally {
      state.batchTesting = false;
      btn.disabled = false;
      btn.innerHTML = original;
    }
  }

  function exportRunningAddresses() {
    const running = state.proxies.filter((p) => p.is_running);
    if (!running.length) {
      notify('当前没有运行中的本地代理端口', 'error');
      return;
    }
    const text = running.map((p) => `${endpointFor(p)}`).join('\n');
    copyText(text, `已复制 ${running.length} 个运行中代理地址`);
  }

  // Event wiring -------------------------------------------------------------
  $('btn-open-add').addEventListener('click', () => openAddModal('single'));
  $('btn-refresh').addEventListener('click', () => loadProxies());
  $('btn-theme').addEventListener('click', () => {
    const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
    const next = isDark ? 'light' : 'dark';
    if (next === 'dark') document.documentElement.setAttribute('data-theme', 'dark');
    else document.documentElement.removeAttribute('data-theme');
    localStorage.setItem('localproxy_theme', next);
  });

  $('btn-allowlist').addEventListener('click', () => {
    $('allowlist-input').value = state.allowlist;
    renderAllowlistTags();
    $('allowlist-drawer').hidden = false;
    $('allowlist-input').focus();
  });
  $('btn-save-allowlist').addEventListener('click', saveAllowlist);
  $('allowlist-input').addEventListener('input', renderAllowlistTags);

  document.querySelectorAll('.preset-chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      const rule = chip.dataset.preset;
      const entries = parseAllowlistEntries($('allowlist-input').value);
      if (!entries.includes(rule)) {
        entries.push(rule);
        $('allowlist-input').value = entries.join(',');
        renderAllowlistTags();
      }
    });
  });

  $('allowlist-tags').addEventListener('click', (event) => {
    const btn = event.target.closest('[data-remove-rule]');
    if (!btn) return;
    const rule = btn.dataset.removeRule;
    const entries = parseAllowlistEntries($('allowlist-input').value).filter((item) => item !== rule);
    $('allowlist-input').value = entries.join(',');
    renderAllowlistTags();
  });

  // Modals close buttons & backdrop click
  document.querySelectorAll('[data-close]').forEach((btn) => {
    btn.addEventListener('click', () => {
      $(btn.dataset.close).hidden = true;
    });
  });

  ['add-modal', 'delete-modal', 'allowlist-drawer'].forEach((id) => {
    $(id).addEventListener('click', (event) => {
      if (event.target === $(id)) $(id).hidden = true;
    });
  });

  document.querySelectorAll('.modal-tab').forEach((btn) => {
    btn.addEventListener('click', () => switchAddTab(btn.dataset.tab));
  });

  $('single-add-form').addEventListener('submit', handleSingleAdd);
  $('batch-add-form').addEventListener('submit', handleBatchAdd);
  $('batch-input').addEventListener('input', updateBatchCount);
  $('btn-confirm-delete').addEventListener('click', confirmDelete);

  // Filters & Search
  $('search-input').addEventListener('input', (event) => {
    state.search = event.target.value;
    renderNodes();
  });

  $('protocol-filters').addEventListener('click', (event) => {
    const btn = event.target.closest('.pill');
    if (!btn) return;
    state.protocolFilter = btn.dataset.protocol;
    $('protocol-filters').querySelectorAll('.pill').forEach((el) => el.classList.toggle('active', el === btn));
    renderNodes();
  });

  $('status-filters').addEventListener('click', (event) => {
    const btn = event.target.closest('.seg-btn');
    if (!btn) return;
    state.statusFilter = btn.dataset.status;
    $('status-filters').querySelectorAll('.seg-btn').forEach((el) => el.classList.toggle('active', el === btn));
    renderNodes();
  });

  $('btn-start-all').addEventListener('click', startAll);
  $('btn-stop-all').addEventListener('click', stopAll);
  $('btn-test-all').addEventListener('click', testAllVisible);
  $('btn-copy-running').addEventListener('click', exportRunningAddresses);

  // Node list delegated interactions
  $('node-list-container').addEventListener('click', async (event) => {
    const actionEl = event.target.closest('[data-action]');
    if (!actionEl) return;
    const action = actionEl.dataset.action;
    const id = Number(actionEl.dataset.id);

    if (action === 'open-add') {
      openAddModal('single');
    } else if (action === 'reset-filters') {
      state.search = '';
      state.protocolFilter = 'all';
      state.statusFilter = 'all';
      $('search-input').value = '';
      $('protocol-filters').querySelectorAll('.pill').forEach((el) => el.classList.toggle('active', el.dataset.protocol === 'all'));
      $('status-filters').querySelectorAll('.seg-btn').forEach((el) => el.classList.toggle('active', el.dataset.status === 'all'));
      renderNodes();
    } else if (action === 'copy-endpoint') {
      const ok = await copyText(actionEl.dataset.endpoint, `已复制 ${actionEl.dataset.endpoint}`);
      if (ok) {
        actionEl.classList.add('copied');
        window.setTimeout(() => actionEl.classList.remove('copied'), 1200);
      }
    } else if (action === 'copy-curl') {
      const cmd = `curl -x ${actionEl.dataset.endpoint} https://api.ipify.org?format=json`;
      copyText(cmd, '已复制 curl 代理测试命令');
    } else if (action === 'copy-ip') {
      copyText(actionEl.dataset.ip, `已复制出口 IP：${actionEl.dataset.ip}`);
    } else if (action === 'toggle') {
      toggleProxy(id);
    } else if (action === 'test') {
      testProxy(id);
    } else if (action === 'delete') {
      openDeleteModal(id);
    } else if (action === 'edit-name') {
      state.editingId = id;
      renderNodes();
    } else if (action === 'cancel-edit') {
      state.editingId = null;
      renderNodes();
    }
  });

  $('node-list-container').addEventListener('dblclick', (event) => {
    const nameEl = event.target.closest('[data-action="dblclick-edit"]');
    if (!nameEl) return;
    const id = Number(nameEl.dataset.id);
    if (state.testing.has(id) || state.toggling.has(id)) return;
    state.editingId = id;
    renderNodes();
  });

  $('node-list-container').addEventListener('submit', (event) => {
    const form = event.target.closest('.name-edit-form');
    if (!form) return;
    event.preventDefault();
    const id = Number(form.dataset.id);
    const input = form.querySelector('.name-edit-input');
    saveNodeName(id, input.value);
  });

  $('node-list-container').addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && event.target.classList.contains('name-edit-input')) {
      state.editingId = null;
      renderNodes();
    }
  });

  // Global keyboard shortcuts
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      $('add-modal').hidden = true;
      $('delete-modal').hidden = true;
      $('allowlist-drawer').hidden = true;
      return;
    }
    const tag = (document.activeElement?.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea') return;
    if (event.key === '/') {
      event.preventDefault();
      $('search-input').focus();
    } else if (event.key === 'n' && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault();
      openAddModal('single');
    }
  });

  // Boot
  Promise.all([loadInfo(), loadProxies(), loadAllowlist()]);
})();
