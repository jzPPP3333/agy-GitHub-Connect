/**
 * agy-connect — 1:1 Composer Bottom-Left GitHub Button & Floating Connect Overlay.
 *
 * Ported & adapted from Moon-shiyue/dsh-github-connect/lib/client.js for Google Antigravity:
 *  - Mounts an always-visible `🐙 <login | GitHub> <green-dot>` trigger button at the bottom-left
 *    of Antigravity's chat composer toolbar (with non-intrusive floating fallback if no composer is mounted).
 *  - Opens a Shadow-DOM isolated GitHub Connect & Repository Picker popover directly above the composer:
 *      1. Re-validates stored token online (`verify`) on open
 *      2. OAuth Device Flow (8-char code + copy + auto-poll) / PAT / 1-click `gh` CLI reuse
 *      3. Repository + Branch quick switcher & recent chips
 *      4. Local Git ahead PR prompt helper & two-step disconnect confirmation
 *  - Completely isolated namespace (`__agyGithubConnectOverlay` / `agy-github-connect-shadow-host`)
 *    so it coexists cleanly alongside `agy-fork-explorer` or any other UI extension.
 */
export function buildComposerOverlaySource({
  version = '2.0.0',
  ownerId = Date.now(),
  platform = process.platform,
  initialState = null,
} = {}) {
  const cfgJson = JSON.stringify({ version, ownerId, platform, initialState });

  return `(() => {
  const CFG = ${cfgJson};
  const prev = globalThis.__agyGithubConnectOverlay;
  if (prev && prev.ownerId > CFG.ownerId) return 'superseded';
  try { prev?.dispose?.(); } catch {}

  const HOST_ID = 'agy-github-connect-shadow-host';
  const STYLE_ID = 'agy-github-connect-trigger-style';
  const TRIGGER_ATTR = 'data-agy-ghc-trigger';
  const OCTOCAT = 'M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8z';

  let disposed = false;
  let host = null;
  let shadow = null;
  let backdropEl = null;
  let panelEl = null;
  let toastEl = null;
  let toastTimer = 0;
  let panelOpen = false;
  let state = CFG.initialState || { connected: false, repos: [], branches: ['main'], recentRepos: [] };
  let authTab = 'device';
  let filterKw = '';
  let deviceFlow = null;
  let pollTimer = 0;
  let busy = false;
  let errorMsg = '';
  let confirmDisconnect = false;
  let reqSeq = 1;
  const pendingCalls = new Map();
  let lastRouteConvId = '';

  function detectConversationId() {
    try {
      const m = location.pathname.match(/\\/c\\/([a-zA-Z0-9_-]{6,128})/);
      if (m && m[1]) return m[1];
      const el = document.querySelector('[data-conversation-id], [data-cascade-id]');
      if (el) {
        const v = el.getAttribute('data-conversation-id') || el.getAttribute('data-cascade-id') || '';
        if (/^[a-zA-Z0-9_-]{6,128}$/.test(v)) return v;
      }
    } catch {}
    return '';
  }

  function isDarkTheme() {
    const root = document.documentElement;
    if (root.classList.contains('dark')) return true;
    const attr = (root.getAttribute('data-theme') || root.getAttribute('data-newux-theme') || '').toLowerCase();
    if (/dark|onyx|warm/.test(attr)) return true;
    if (/light/.test(attr)) return false;
    const bg = getComputedStyle(document.body || root).backgroundColor || '';
    const m = bg.match(/rgba?\\(\\s*(\\d+)\\s*,\\s*(\\d+)\\s*,\\s*(\\d+)/i);
    if (!m) return true;
    return (Number(m[1]) * 299 + Number(m[2]) * 587 + Number(m[3]) * 114) / 1000 < 128;
  }

  function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function octoSvg(cls = 'ghc-icon') {
    return '<svg class="' + cls + '" viewBox="0 0 16 16" aria-hidden="true"><path d="' + OCTOCAT + '" fill="currentColor" fill-rule="evenodd"/></svg>';
  }

  function callHost(action, params = {}) {
    return new Promise((resolve, reject) => {
      if (typeof globalThis.__agyGithubConnectAction !== 'function') {
        reject(new Error('CDP 桥接未就绪'));
        return;
      }
      const reqId = reqSeq++;
      const timer = setTimeout(() => {
        pendingCalls.delete(reqId);
        reject(new Error('请求超时'));
      }, 28000);
      pendingCalls.set(reqId, { resolve, reject, timer });
      try {
        const conversationId = params.conversationId ?? detectConversationId();
        globalThis.__agyGithubConnectAction(JSON.stringify({ reqId, action, conversationId, ...params }));
      } catch (err) {
        clearTimeout(timer);
        pendingCalls.delete(reqId);
        reject(err);
      }
    });
  }

  function insertIntoComposer(text) {
    const composer =
      document.querySelector('[aria-label="Message input"]') ||
      document.querySelector('[contenteditable="true"][role="textbox"]') ||
      document.querySelector('textarea[placeholder]') ||
      document.querySelector('[contenteditable="true"]');
    if (!composer) return false;
    composer.focus();
    if (composer.tagName === 'TEXTAREA' || composer.tagName === 'INPUT') {
      const start = composer.selectionStart ?? composer.value.length;
      composer.value = composer.value.slice(0, start) + text + composer.value.slice(composer.selectionEnd ?? start);
      composer.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    }
    try {
      document.execCommand('insertText', false, text);
      return true;
    } catch {
      return false;
    }
  }

  function copyText(text) {
    return navigator.clipboard.writeText(text).then(() => true).catch(() => {
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0;';
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        ta.remove();
        return ok;
      } catch {
        return false;
      }
    });
  }

  function showToast(msg, isError = false) {
    if (disposed || !msg) return;
    ensureShadowHost();
    toastEl.dataset.theme = isDarkTheme() ? 'dark' : 'light';
    toastEl.dataset.error = isError ? 'true' : 'false';
    toastEl.textContent = String(msg);
    toastEl.dataset.visible = 'true';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      if (toastEl) toastEl.dataset.visible = 'false';
    }, 2400);
  }

  function ensureTriggerStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const st = document.createElement('style');
    st.id = STYLE_ID;
    st.textContent = \`
      [\${TRIGGER_ATTR}="1"] {
        display: inline-flex !important; align-items: center !important; justify-content: center !important; gap: 5px !important;
        height: 26px !important; padding: 0 9px 0 7px !important; border-radius: 999px !important;
        border: 1px solid rgba(127, 127, 127, 0.28) !important;
        background: rgba(127, 127, 127, 0.08) !important;
        color: var(--muted-foreground, #8b949e) !important;
        cursor: pointer !important; font-family: inherit !important; font-size: 11.5px !important;
        font-weight: 500 !important; line-height: 1 !important; white-space: nowrap !important;
        transition: background 120ms ease, color 120ms ease, border-color 120ms ease !important;
        margin: 0 2px !important; flex-shrink: 0 !important; position: relative !important;
      }
      /* Compact icon-only mode when this session has NO bound repo (no fake repo capsule!) */
      [\${TRIGGER_ATTR}="1"][data-mode="icon"] {
        width: 26px !important; height: 26px !important; padding: 0 !important; gap: 0 !important;
        border-color: transparent !important; background: transparent !important; border-radius: 7px !important;
      }
      [\${TRIGGER_ATTR}="1"]:hover {
        background: rgba(127, 127, 127, 0.16) !important;
        color: var(--foreground, #f0f6fc) !important;
      }
      [\${TRIGGER_ATTR}="1"][data-open="true"] {
        border-color: #4d6bfe !important;
        background: rgba(77, 107, 254, 0.14) !important;
        color: var(--foreground, #f0f6fc) !important;
      }
      [\${TRIGGER_ATTR}="1"] .ghc-icon { width: 14.5px; height: 14.5px; flex: none; }
      [\${TRIGGER_ATTR}="1"] .ghc-label { max-width: 140px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      [\${TRIGGER_ATTR}="1"] .ghc-dot { width: 6px; height: 6px; border-radius: 50%; background: rgba(127,127,127,0.55); flex: none; }
      [\${TRIGGER_ATTR}="1"][data-connected="true"] .ghc-dot { background: #3fb950; box-shadow: 0 0 5px rgba(63,185,80,0.75); }
      [\${TRIGGER_ATTR}="1"][data-mode="icon"] .ghc-dot {
        position: absolute !important; right: 3px !important; bottom: 3px !important;
        width: 5px !important; height: 5px !important;
      }
    \`;
    (document.head || document.documentElement).appendChild(st);
  }

  function findComposerToolbarSlot() {
    const input =
      document.querySelector('[aria-label="Message input"]') ||
      document.querySelector('[contenteditable="true"][role="textbox"]') ||
      document.querySelector('textarea[placeholder]') ||
      document.querySelector('[contenteditable="true"]');
    if (!input) return null;

    let card = input.parentElement;
    for (let depth = 0; card && depth < 8; depth += 1) {
      const r = card.getBoundingClientRect?.();
      if (r && r.width >= 240 && r.height >= 42 && r.height <= 460 && card.querySelectorAll('button').length >= 2) {
        // 1) Best anchor: right after the "+" (Add to context / 添加到上下文) button on the bottom-left toolbar!
        const plusBtn =
          card.querySelector('button[aria-label*="添加到上下文"]') ||
          card.querySelector('button[aria-label*="Add to context"]') ||
          card.querySelector('button[aria-label*="Attach"]');
        if (plusBtn && plusBtn.parentElement) {
          return { container: plusBtn.parentElement, afterNode: plusBtn, mode: 'after' };
        }
        // 2) Fallback: bottom horizontal flex row inside the composer card
        const rows = Array.from(card.querySelectorAll('div, footer'));
        for (const row of rows.reverse()) {
          if (row.contains(input)) continue;
          const style = getComputedStyle(row);
          const isHoriz = (style.display === 'flex' || style.display === 'inline-flex') && !style.flexDirection.startsWith('column');
          if (isHoriz && row.querySelectorAll('button').length >= 1) {
            return { container: row, mode: 'prepend' };
          }
        }
        return { container: card, mode: 'append' };
      }
      card = card.parentElement;
    }
    return null;
  }

  function updateTriggerContent(btn) {
    if (!btn) return;
    const connected = Boolean(state?.connected);
    const repoFull = connected ? (state?.selectedRepo || '') : '';
    const branch = state?.selectedBranch || 'main';
    btn.dataset.connected = connected ? 'true' : 'false';
    btn.dataset.open = panelOpen ? 'true' : 'false';
    btn.dataset.mode = 'pill';

    if (!connected) {
      // State 1: Disconnected -> 1:1 upstream dsh-github-connect ("🐙 GitHub ⚫")
      btn.title = '连接 GitHub 账号（免输 /github，点击打开面板）';
      btn.innerHTML = octoSvg('ghc-icon') + '<span class="ghc-label">GitHub</span><span class="ghc-dot"></span>';
    } else if (!repoFull) {
      // State 2: Connected ONLY, NO repo bound -> 1:1 upstream dsh-github-connect ("🐙 <login> 🟢")
      const loginText = state.login || 'GitHub';
      btn.title = '已连接 GitHub：@' + loginText + '（仅连接账号 · 不限定单一仓库，点击可按需为本会话选仓）';
      btn.innerHTML = octoSvg('ghc-icon') + '<span class="ghc-label">' + esc(loginText) + '</span><span class="ghc-dot"></span>';
    } else {
      // State 3: Connected + Session Repo bound -> "🐙 <login> · <repo> 🟢"
      const repoShort = repoFull.split('/')[1] || repoFull;
      const loginPrefix = state.login ? state.login + ' · ' : '';
      btn.title = '已连接 @' + (state.login || '') + ' · 当前会话限定仓库：' + repoFull + '@' + branch + '（点击可切回“仅连接账号”）';
      btn.innerHTML = octoSvg('ghc-icon') + '<span class="ghc-label">' + esc(loginPrefix + repoShort) + '</span><span class="ghc-dot"></span>';
    }
  }

  function mountComposerTrigger() {
    if (disposed) return;
    ensureTriggerStyle();
    const slot = findComposerToolbarSlot();
    let existing = document.querySelector('[' + TRIGGER_ATTR + '="1"]');

    if (!slot) {
      existing?.remove();
      return;
    }

    if (existing && slot.container.contains(existing)) {
      updateTriggerContent(existing);
      return;
    }
    existing?.remove();

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'no-focus-agent-input';
    btn.setAttribute(TRIGGER_ATTR, '1');
    btn.setAttribute('aria-label', 'GitHub 连接与会话仓库');
    updateTriggerContent(btn);
    btn.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      togglePanel(btn);
    });

    if (slot.mode === 'after' && slot.afterNode && slot.afterNode.parentElement === slot.container) {
      slot.container.insertBefore(btn, slot.afterNode.nextSibling);
    } else if (slot.mode === 'prepend' && slot.container.firstChild) {
      slot.container.insertBefore(btn, slot.container.firstChild);
    } else {
      slot.container.appendChild(btn);
    }
  }

  function ensureShadowHost() {
    if (host && document.body?.contains(host)) return;
    document.getElementById(HOST_ID)?.remove();
    host = document.createElement('div');
    host.id = HOST_ID;
    host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483645;';
    shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = \`
      <style>
        :host { all: initial; }
        * { box-sizing: border-box; font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Microsoft YaHei", sans-serif; }
        .ghc-backdrop {
          position: fixed; inset: 0; background: rgba(0, 0, 0, 0.36);
          display: none; align-items: center; justify-content: center; padding: 20px;
          pointer-events: auto;
        }
        .ghc-backdrop[data-open="true"] { display: flex; }
        .ghc-panel {
          width: 470px; max-width: calc(100vw - 36px); max-height: min(86vh, 720px); overflow-y: auto;
          border-radius: 13px; padding: 15px 17px 16px; font-size: 12.5px; line-height: 1.5;
          box-shadow: 0 18px 46px rgba(0, 0, 0, 0.48);
          display: flex; flex-direction: column; gap: 9px;
          --ghc-accent: #4d6bfe;
        }
        .ghc-panel[data-theme="dark"] {
          background: #181b24; color: #e6edf3; border: 1px solid rgba(255, 255, 255, 0.14);
        }
        .ghc-panel[data-theme="light"] {
          background: #ffffff; color: #1f2328; border: 1px solid rgba(31, 35, 40, 0.15);
        }
        .ghc-head { display: flex; align-items: center; gap: 8px; }
        .ghc-head .ghc-icon { width: 16px; height: 16px; flex: none; }
        .ghc-title { font-weight: 700; font-size: 14px; }
        .ghc-close {
          margin-left: auto; border: 0; background: transparent; color: inherit; opacity: 0.68;
          font-size: 18px; line-height: 1; padding: 2px 7px; border-radius: 6px; cursor: pointer;
        }
        .ghc-close:hover { opacity: 1; background: rgba(127, 127, 127, 0.15); }
        .ghc-hint { font-size: 11.5px; opacity: 0.72; }
        .ghc-ok { color: #3fb950; opacity: 1; font-weight: 600; }
        .ghc-warn { color: #d29922; opacity: 1; }
        .ghc-error {
          color: #f85149; background: rgba(248, 81, 73, 0.12);
          border: 1px solid rgba(248, 81, 73, 0.36); border-radius: 8px; padding: 6px 10px; font-size: 12px;
        }
        .ghc-tabs { display: flex; gap: 4px; background: rgba(127, 127, 127, 0.12); border-radius: 9px; padding: 3px; }
        .ghc-tab {
          flex: 1; border: 0; background: transparent; color: inherit; opacity: 0.72;
          font-size: 12px; font-weight: 600; padding: 5px 8px; border-radius: 7px; cursor: pointer;
        }
        .ghc-tab.active { background: #4d6bfe; color: #fff; opacity: 1; }
        .ghc-field { display: flex; flex-direction: column; gap: 4px; }
        .ghc-label { font-size: 11.5px; opacity: 0.78; }
        .ghc-input, .ghc-select {
          width: 100%; background: rgba(127, 127, 127, 0.10); border: 1px solid rgba(127, 127, 127, 0.28);
          border-radius: 8px; color: inherit; font-size: 12.5px; padding: 6.5px 9px; outline: none;
        }
        .ghc-input:focus, .ghc-select:focus { border-color: #4d6bfe; }
        .ghc-btn {
          border: 1px solid rgba(127, 127, 127, 0.34); background: rgba(127, 127, 127, 0.12);
          color: inherit; font-size: 12px; font-weight: 600; padding: 6px 12px; border-radius: 8px; cursor: pointer;
          white-space: nowrap;
        }
        .ghc-btn:hover:not(:disabled) { border-color: #4d6bfe; }
        .ghc-btn:disabled { opacity: 0.55; cursor: default; }
        .ghc-btn.primary { background: #4d6bfe; border-color: #4d6bfe; color: #fff; }
        .ghc-btn.gh-fast {
          width: 100%; background: rgba(63, 185, 80, 0.16); border-color: rgba(63, 185, 80, 0.48); color: #3fb950;
        }
        .ghc-btn.danger { background: transparent; border-color: rgba(248, 81, 73, 0.48); color: #f85149; }
        .ghc-btn.danger.confirm { background: #f85149; border-color: #f85149; color: #fff; }
        .ghc-link { color: #4d6bfe; font-size: 11.5px; background: none; border: 0; padding: 0; cursor: pointer; text-align: left; text-decoration: underline; }
        .ghc-user-line { display: flex; align-items: center; gap: 10px; }
        .ghc-avatar { width: 38px; height: 38px; border-radius: 50%; border: 1px solid rgba(127,127,127,0.28); }
        .ghc-chips { display: flex; flex-wrap: wrap; gap: 5px; }
        .ghc-chip {
          font-size: 11px; border-radius: 999px; padding: 2px 8px;
          border: 1px solid rgba(127,127,127,0.28); background: rgba(127,127,127,0.08);
          color: inherit; cursor: pointer;
        }
        .ghc-chip.active { background: rgba(77, 107, 254, 0.22); border-color: #4d6bfe; font-weight: 600; }
        .ghc-code {
          font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
          font-size: 21px; font-weight: 700; letter-spacing: 5px; text-align: center;
          padding: 8px 14px; border-radius: 10px; border: 1px dashed #4d6bfe; background: rgba(77, 107, 254, 0.08);
        }
        .ghc-actions { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; margin-top: 2px; }
        .ghc-pr-bar {
          display: flex; align-items: center; justify-content: space-between; gap: 8px;
          padding: 6px 10px; border-radius: 8px; background: rgba(63, 185, 80, 0.12);
          border: 1px solid rgba(63, 185, 80, 0.38); font-size: 11.5px;
        }
        .ghc-toast {
          position: fixed; left: 50%; bottom: 22px; transform: translateX(-50%) translateY(8px);
          padding: 7px 14px; border-radius: 999px; font-size: 12px; opacity: 0; pointer-events: none;
          transition: opacity 140ms ease, transform 140ms ease; box-shadow: 0 8px 24px rgba(0,0,0,0.34);
          background: #1e2433; color: #f8fafc; border: 1px solid rgba(255,255,255,0.16);
        }
        .ghc-toast[data-visible="true"] { opacity: 1; transform: translateX(-50%) translateY(0); }
        .ghc-toast[data-error="true"] { background: #991b1b; color: #fef2f2; }
      </style>
      <div class="ghc-backdrop" data-open="false">
        <div class="ghc-panel" role="dialog" aria-label="GitHub 连接"></div>
      </div>
      <div class="ghc-toast" data-visible="false"></div>
    \`;
    backdropEl = shadow.querySelector('.ghc-backdrop');
    panelEl = shadow.querySelector('.ghc-panel');
    toastEl = shadow.querySelector('.ghc-toast');
    backdropEl.addEventListener('click', (e) => {
      if (e.target === backdropEl) closePanel();
    });
    (document.body || document.documentElement).appendChild(host);
  }

  function stopPolling() {
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = 0;
    }
  }

  function closePanel() {
    panelOpen = false;
    confirmDisconnect = false;
    stopPolling();
    if (backdropEl) backdropEl.dataset.open = 'false';
    mountComposerTrigger();
  }

  async function togglePanel() {
    ensureShadowHost();
    if (panelOpen) {
      closePanel();
      return;
    }
    panelOpen = true;
    errorMsg = '';
    confirmDisconnect = false;
    backdropEl.dataset.open = 'true';
    mountComposerTrigger();
    renderPanel();

    // Online verify on open (matching Moon-shiyue/dsh-github-connect!)
    try {
      const fresh = await callHost('getState', { verifyOnline: true });
      if (fresh) {
        state = fresh;
        renderPanel();
        mountComposerTrigger();
      }
    } catch (err) {
      errorMsg = err?.message || '';
      renderPanel();
    }
  }

  function startDevicePolling(clientId, deviceCode, intervalSec) {
    stopPolling();
    const waitMs = Math.max(2000, (intervalSec || 5) * 1000);
    pollTimer = setTimeout(async () => {
      try {
        const res = await callHost('devicePoll', { clientId, deviceCode });
        if (res?.status === 'authorized' && res.card) {
          stopPolling();
          deviceFlow = null;
          state = res.card;
          showToast('✓ 已连接 GitHub：@' + state.login);
          renderPanel();
          mountComposerTrigger();
          return;
        }
        if (res?.status === 'expired' || res?.status === 'denied' || res?.status === 'error') {
          stopPolling();
          deviceFlow = null;
          errorMsg = res.message || '连接未完成，请重试';
          renderPanel();
          return;
        }
        const nextSec = res?.slowDown ? Math.min((intervalSec || 5) + 5, 15) : (intervalSec || 5);
        startDevicePolling(clientId, deviceCode, nextSec);
      } catch {
        startDevicePolling(clientId, deviceCode, intervalSec);
      }
    }, waitMs);
  }

  function renderPanel() {
    if (!panelEl || !panelOpen) return;
    panelEl.dataset.theme = isDarkTheme() ? 'dark' : 'light';
    const netInfo = state.network?.resolvedProxy
      ? '代理 ' + state.network.resolvedProxy
      : (state.network?.systemCaLoaded ? '系统 CA 已加载' : '直连模式');

    if (!state.connected) {
      const ghSection = state.ghCliAvailable
        ? '<button type="button" class="ghc-btn gh-fast" id="ghcBtnCli" ' + (busy ? 'disabled' : '') + '>⚡ 检测到本机 gh CLI (@' + esc(state.ghCliLogin) + ') · 一键免密连接</button>'
        : '';

      let authForm = '';
      if (authTab === 'device') {
        if (deviceFlow) {
          const expMin = Math.max(1, Math.round((deviceFlow.expiresIn || 900) / 60));
          authForm = \`
            <div class="ghc-hint">在打开的 GitHub 授权页面输入以下验证码（验证码 \${expMin} 分钟内有效，正在自动等待授权…）：</div>
            <div class="ghc-code">\${esc(deviceFlow.userCode)}</div>
            <div class="ghc-actions">
              <button type="button" class="ghc-link" data-open-url="\${esc(deviceFlow.verificationUri)}">\${esc(deviceFlow.verificationUri)}</button>
              <div style="display:flex;gap:6px;">
                <button type="button" class="ghc-btn" id="ghcCopyCode">复制验证码</button>
                <button type="button" class="ghc-btn" id="ghcCancelDev">取消</button>
              </div>
            </div>
          \`;
        } else {
          authForm = \`
            <div class="ghc-field">
              <span class="ghc-label">GitHub OAuth App 的 Client ID</span>
              <input class="ghc-input" id="ghcClientId" placeholder="例如 Ov23…、20 位十六进制或 Iv1.xxxx" value="\${esc(state.clientId || '')}" spellcheck="false" autocapitalize="off" />
            </div>
            <button type="button" class="ghc-link" data-open-url="https://github.com/settings/developers">还没有？去创建一个 OAuth App（无需回调地址）</button>
            <div class="ghc-field">
              <span class="ghc-label">授权范围 scopes（空格分隔）</span>
              <input class="ghc-input" id="ghcScopes" value="repo gist read:org workflow" spellcheck="false" autocapitalize="off" />
            </div>
            <div class="ghc-actions">
              <span class="ghc-hint">\${esc(netInfo)}</span>
              <button type="button" class="ghc-btn primary" id="ghcStartDev" \${busy ? 'disabled' : ''}>\${busy ? '请求中…' : '开始连接'}</button>
            </div>
          \`;
        }
      } else {
        authForm = \`
          <div class="ghc-field">
            <span class="ghc-label">Personal Access Token</span>
            <input type="password" class="ghc-input" id="ghcPat" placeholder="ghp_… 或 github_pat_…" autocomplete="new-password" spellcheck="false" autocapitalize="off" />
          </div>
          <div class="ghc-hint">建议使用 Fine-grained PAT。令牌以 0600 权限仅保存在本机插件数据目录，绝不上传任何第三方。</div>
          <div class="ghc-actions">
            <button type="button" class="ghc-link" data-open-url="https://github.com/settings/personal-access-tokens/new">创建 Fine-grained Token</button>
            <button type="button" class="ghc-btn primary" id="ghcSavePat" \${busy ? 'disabled' : ''}>\${busy ? '验证中…' : '保存并验证'}</button>
          </div>
        \`;
      }

      if (state.accountSaved) {
        panelEl.innerHTML = \`
          <div class="ghc-head">
            \${octoSvg('ghc-icon')}
            <span class="ghc-title">在当前会话启用 GitHub</span>
            <button type="button" class="ghc-close" id="ghcClose" aria-label="关闭">×</button>
          </div>
          <div class="ghc-user-line">
            \${state.savedAvatarUrl ? '<img class="ghc-avatar" src="' + esc(state.savedAvatarUrl) + '" alt="" />' : octoSvg('ghc-icon')}
            <div>
              <div style="font-weight:700;font-size:13.5px;">@\${esc(state.savedLogin)} <span style="font-weight:500;font-size:11px;opacity:0.75;">(本机已存凭据 · 当前会话未启用)</span></div>
              <div class="ghc-hint">每个对话独立控制连接状态，开启本会话不会影响其他对话。</div>
            </div>
          </div>
          \${errorMsg ? '<div class="ghc-error">' + esc(errorMsg) + '</div>' : ''}
          <button type="button" class="ghc-btn primary" style="width:100%;padding:8px 12px;" id="ghcEnableAccountOnly" \${busy ? 'disabled' : ''}>
            🟢 在本会话开启连接（仅连接账号 @\${esc(state.savedLogin)} · 不绑仓库）
          </button>
          \${state.suggestedWorkspaceRepo ? '<button type="button" class="ghc-btn gh-fast" id="ghcEnableWsRepo" ' + (busy ? 'disabled' : '') + '>📦 在本会话开启并绑定工作区仓库（' + esc(state.suggestedWorkspaceRepo) + '）</button>' : ''}
          <div class="ghc-actions" style="margin-top:4px;">
            <span class="ghc-hint">\${esc(netInfo)}</span>
            <button type="button" class="ghc-btn danger \${confirmDisconnect ? 'confirm' : ''}" id="ghcDisconnect" \${busy ? 'disabled' : ''}>
              \${confirmDisconnect ? '再点确认注销本机账号' : '注销本机保存的账号'}
            </button>
          </div>
        \`;
        bindPanelEvents();
        return;
      }

      panelEl.innerHTML = \`
        <div class="ghc-head">
          \${octoSvg('ghc-icon')}
          <span class="ghc-title">GitHub 连接</span>
          <button type="button" class="ghc-close" id="ghcClose" aria-label="关闭">×</button>
        </div>
        <div class="ghc-hint">连接后将仅在当前会话启用（其他对话按需一键开启，不会全局全亮）。</div>
        \${state.invalidated ? '<div class="ghc-error">原 GitHub 连接已失效（' + esc(state.message || '401') + '），请重新连接。</div>' : ''}
        \${errorMsg ? '<div class="ghc-error">' + esc(errorMsg) + '</div>' : ''}
        \${ghSection}
        <div class="ghc-tabs">
          <button type="button" class="ghc-tab \${authTab === 'device' ? 'active' : ''}" data-tab="device">设备流登录（推荐）</button>
          <button type="button" class="ghc-tab \${authTab === 'pat' ? 'active' : ''}" data-tab="pat">粘贴 Token</button>
        </div>
        \${authForm}
      \`;
      bindPanelEvents();
      return;
    }

    // Connected Panel
    const kindLabel = state.kind === 'gh-cli'
      ? '本机 gh CLI 钥匙串'
      : (state.kind === 'pat' ? (state.fineGrained ? 'Fine-grained PAT' : 'Personal Access Token') : 'OAuth 设备流');
    const scopesChips = Array.isArray(state.scopes) && state.scopes.length > 0
      ? '<div class="ghc-chips">' + state.scopes.map((s) => '<span class="ghc-chip" style="cursor:default;">' + esc(s) + '</span>').join('') + '</div>'
      : (state.kind === 'pat' ? '<div class="ghc-chips"><span class="ghc-chip" style="cursor:default;">fine-grained / 令牌自定义权限</span></div>' : '');
    const repos = (state.repos || []).filter((r) => {
      if (!filterKw) return true;
      const kw = filterKw.toLowerCase();
      return r.fullName.toLowerCase().includes(kw) || (r.description || '').toLowerCase().includes(kw);
    });
    const unboundOpt = '<option value="" ' + (!state.selectedRepo ? 'selected' : '') + '>🌐 不绑定特定仓库（仅连接账号 · 全局可用）</option>';
    const repoOpts = unboundOpt + repos.map((r) => '<option value="' + esc(r.fullName) + '" ' + (r.fullName === state.selectedRepo ? 'selected' : '') + '>' + (r.private ? '🔒 ' : '') + esc(r.fullName) + '</option>').join('');
    const branchOpts = (state.branches || ['main'])
      .map((b) => '<option value="' + esc(b) + '" ' + (b === state.selectedBranch ? 'selected' : '') + '>' + esc(b) + '</option>')
      .join('');
    const modeBanner = state.selectedRepo
      ? '✓ 已连接并限定本会话默认仓：<b>' + esc(state.selectedRepo) + '@' + esc(state.selectedBranch || 'main') + '</b>'
      : '✓ 已连接（仅连接账号 · 未绑定特定仓库）—— AI 可通过 github_api 访问你授权的全部仓库。';

    panelEl.innerHTML = \`
      <div class="ghc-head">
        \${octoSvg('ghc-icon')}
        <span class="ghc-title">GitHub 连接</span>
        <button type="button" class="ghc-close" id="ghcClose" aria-label="关闭">×</button>
      </div>
      <div class="ghc-user-line">
        \${state.avatarUrl ? '<img class="ghc-avatar" src="' + esc(state.avatarUrl) + '" alt="" />' : octoSvg('ghc-icon')}
        <div>
          <div style="font-weight:700;font-size:13.5px;">@\${esc(state.login)}</div>
          <div class="ghc-hint">\${esc(kindLabel)} · \${esc(netInfo)}</div>
        </div>
      </div>
      <div class="ghc-hint ghc-ok">\${modeBanner}</div>
      \${scopesChips}
      \${state.verified === false && state.message ? '<div class="ghc-hint ghc-warn">（未能在线验证：' + esc(state.message) + ' —— 令牌已保留，网络恢复后自动刷新）</div>' : ''}
      \${errorMsg ? '<div class="ghc-error">' + esc(errorMsg) + '</div>' : ''}

      <div class="ghc-field">
        <span class="ghc-label">可选：为当前会话绑定默认仓库（默认「不绑定」，仅连接账号即可用）</span>
        <input class="ghc-input" id="ghcFilter" placeholder="搜索过滤仓库 (\${(state.repos || []).length})…" value="\${esc(filterKw)}" spellcheck="false" />
        <div style="display:grid;grid-template-columns:\${state.selectedRepo ? '1.35fr 0.65fr' : '1fr'};gap:6px;margin-top:4px;">
          <select class="ghc-select" id="ghcRepoSel">\${repoOpts}</select>
          \${state.selectedRepo ? '<select class="ghc-select" id="ghcBranchSel">' + branchOpts + '</select>' : ''}
        </div>
      </div>

      \${(state.recentRepos || []).length ? '<div class="ghc-chips"><button type="button" class="ghc-chip ' + (!state.selectedRepo ? 'active' : '') + '" data-quick-repo="">🌐 仅连接账号</button>' + state.recentRepos.map((r) => '<button type="button" class="ghc-chip ' + (r === state.selectedRepo ? 'active' : '') + '" data-quick-repo="' + esc(r) + '">' + esc(r.split('/')[1] || r) + '</button>').join('') + '</div>' : ''}

      \${state.selectedRepo && state.gitAhead?.canProposePr ? '<div class="ghc-pr-bar"><span>🌿 本地分支 <b>' + esc(state.gitAhead.branch) + '</b> 领先 ' + state.gitAhead.aheadCount + ' 提交</span><button type="button" class="ghc-btn primary" style="padding:4px 9px;font-size:11px;" id="ghcInsertPr">填入提 PR 指令</button></div>' : ''}

      <div class="ghc-hint">
        \${state.connectedAt ? '连接时间：' + esc(new Date(state.connectedAt).toLocaleString()) + ' · ' : ''}
        \${state.lastVerifiedAt ? '最近验证：' + esc(new Date(state.lastVerifiedAt).toLocaleString()) : ''}
      </div>

      <div class="ghc-actions">
        <div style="display:flex;gap:6px;flex-wrap:wrap;">
          \${state.selectedRepo ? '<button type="button" class="ghc-btn primary" id="ghcInsertCtx">📌 填入仓库上下文</button>' : ''}
          \${state.selectedRepo ? '<button type="button" class="ghc-btn" id="ghcUnlinkRepo">切回仅连接账号</button>' : ''}
        </div>
        <div style="display:flex;gap:6px;">
          <button type="button" class="ghc-btn" id="ghcDisableSession" \${busy ? 'disabled' : ''}>断开本会话</button>
          <button type="button" class="ghc-btn danger \${confirmDisconnect ? 'confirm' : ''}" id="ghcDisconnect" \${busy ? 'disabled' : ''}>
            \${busy ? '处理中…' : (confirmDisconnect ? '确认注销账号' : '注销账号')}
          </button>
        </div>
      </div>
    \`;
    bindPanelEvents();
  }

  function bindPanelEvents() {
    shadow.getElementById('ghcClose')?.addEventListener('click', closePanel);
    shadow.querySelectorAll('[data-tab]').forEach((b) => {
      b.onclick = () => { authTab = b.dataset.tab; errorMsg = ''; renderPanel(); };
    });
    shadow.querySelectorAll('[data-open-url]').forEach((b) => {
      b.onclick = () => {
        const url = b.dataset.openUrl;
        callHost('openExternal', { url }).catch(() => window.open(url, '_blank', 'noopener'));
      };
    });
    shadow.querySelectorAll('[data-quick-repo]').forEach((b) => {
      b.onclick = () => selectRepoAndSync(b.dataset.quickRepo, '');
    });

    shadow.getElementById('ghcEnableAccountOnly')?.addEventListener('click', async () => {
      busy = true; errorMsg = ''; renderPanel();
      try {
        const res = await callHost('enableSession', {});
        if (res?.error) errorMsg = res.error;
        else if (res) { state = res; showToast('✓ 已在本会话开启 @' + state.login + '（仅连接账号）'); mountComposerTrigger(); }
      } catch (err) { errorMsg = err?.message || '开启失败'; }
      busy = false; renderPanel();
    });

    shadow.getElementById('ghcEnableWsRepo')?.addEventListener('click', async () => {
      if (!state.suggestedWorkspaceRepo) return;
      busy = true; errorMsg = ''; renderPanel();
      try {
        const res = await callHost('selectRepo', { repo: state.suggestedWorkspaceRepo, branch: '' });
        if (res?.error) errorMsg = res.error;
        else if (res) { state = res; showToast('✓ 已在本会话连接并绑定 ' + state.selectedRepo); mountComposerTrigger(); }
      } catch (err) { errorMsg = err?.message || '开启失败'; }
      busy = false; renderPanel();
    });

    shadow.getElementById('ghcDisableSession')?.addEventListener('click', async () => {
      busy = true; errorMsg = ''; renderPanel();
      try {
        const res = await callHost('disableSession', {});
        if (res) state = res;
        closePanel();
        mountComposerTrigger();
        showToast('已断开当前会话的 GitHub 连接（其他已开会话与本机凭据不受影响）');
      } catch (err) { errorMsg = err?.message || '操作失败'; renderPanel(); }
      busy = false;
    });

    const cliBtn = shadow.getElementById('ghcBtnCli');
    if (cliBtn) {
      cliBtn.onclick = async () => {
        busy = true; errorMsg = ''; renderPanel();
        try {
          const res = await callHost('connectGhCli', {});
          if (res?.error) errorMsg = res.error;
          else if (res) { state = res; showToast('✓ 已连接 @' + state.login); mountComposerTrigger(); }
        } catch (err) { errorMsg = err?.message || '连接失败'; }
        busy = false; renderPanel();
      };
    }

    const startDev = shadow.getElementById('ghcStartDev');
    if (startDev) {
      startDev.onclick = async () => {
        const clientId = shadow.getElementById('ghcClientId')?.value.trim() || '';
        const scopes = shadow.getElementById('ghcScopes')?.value.trim() || '';
        busy = true; errorMsg = ''; renderPanel();
        try {
          const res = await callHost('deviceStart', { clientId, scopes });
          if (res?.error) {
            errorMsg = res.error;
          } else if (res?.deviceCode) {
            deviceFlow = res;
            callHost('openExternal', { url: res.verificationUri }).catch(() => window.open(res.verificationUri, '_blank', 'noopener'));
            startDevicePolling(clientId, res.deviceCode, res.interval);
          }
        } catch (err) { errorMsg = err?.message || '请求失败'; }
        busy = false; renderPanel();
      };
    }

    shadow.getElementById('ghcCopyCode')?.addEventListener('click', async () => {
      if (await copyText(deviceFlow?.userCode || '')) {
        showToast('✓ 已复制验证码 ' + (deviceFlow?.userCode || ''));
      }
    });

    shadow.getElementById('ghcCancelDev')?.addEventListener('click', () => {
      stopPolling(); deviceFlow = null; renderPanel();
    });

    const savePat = shadow.getElementById('ghcSavePat');
    if (savePat) {
      savePat.onclick = async () => {
        const token = shadow.getElementById('ghcPat')?.value || '';
        busy = true; errorMsg = ''; renderPanel();
        try {
          const res = await callHost('savePat', { token });
          if (res?.error) errorMsg = res.error;
          else if (res) { state = res; showToast('✓ 已验证并连接 @' + state.login); mountComposerTrigger(); }
        } catch (err) { errorMsg = err?.message || '验证失败'; }
        busy = false; renderPanel();
      };
    }

    const discBtn = shadow.getElementById('ghcDisconnect');
    if (discBtn) {
      discBtn.onclick = async () => {
        if (!confirmDisconnect) {
          confirmDisconnect = true;
          renderPanel();
          return;
        }
        busy = true; errorMsg = ''; renderPanel();
        try {
          const res = await callHost('disconnect', {});
          if (res) state = res;
          confirmDisconnect = false;
          showToast('已断开 GitHub 连接');
          mountComposerTrigger();
        } catch (err) { errorMsg = err?.message || '断开失败'; }
        busy = false; renderPanel();
      };
    }

    const filterInp = shadow.getElementById('ghcFilter');
    if (filterInp) {
      filterInp.oninput = (e) => {
        filterKw = e.target.value;
        const pos = e.target.selectionStart;
        renderPanel();
        const nextInp = shadow.getElementById('ghcFilter');
        if (nextInp) { nextInp.focus(); nextInp.setSelectionRange(pos, pos); }
      };
    }

    const repoSel = shadow.getElementById('ghcRepoSel');
    if (repoSel) repoSel.onchange = () => selectRepoAndSync(repoSel.value, '');

    const branchSel = shadow.getElementById('ghcBranchSel');
    if (branchSel) branchSel.onchange = () => selectRepoAndSync(state.selectedRepo, branchSel.value);

    shadow.getElementById('ghcUnlinkRepo')?.addEventListener('click', async () => {
      try {
        const res = await callHost('unselectRepo', {});
        if (res) state = res;
        closePanel();
        mountComposerTrigger();
        showToast('已移除当前会话的仓库胶囊');
      } catch (err) {
        errorMsg = err?.message || '解绑失败';
        renderPanel();
      }
    });

    shadow.getElementById('ghcInsertCtx')?.addEventListener('click', () => {
      const tag = '[GitHub · ' + (state.selectedRepo || '') + '@' + (state.selectedBranch || 'main') + '] ';
      const ok = insertIntoComposer(tag);
      closePanel();
      showToast(ok ? '📌 已将目标仓库插入输入框' : '已锁定默认仓库：' + state.selectedRepo);
    });

    shadow.getElementById('ghcInsertPr')?.addEventListener('click', () => {
      const br = state.gitAhead?.branch || 'HEAD';
      const base = state.gitAhead?.baseBranch || 'main';
      const text = '请基于本地分支 ' + br + ' 对比 ' + base + ' 的提交，在 GitHub 仓库 ' + state.selectedRepo + ' 创建 Pull Request 并附上改动摘要。';
      insertIntoComposer(text);
      closePanel();
      showToast('🌿 已填入创建 PR 指令');
    });
  }

  async function selectRepoAndSync(repo, branch) {
    try {
      if (!repo) {
        const res = await callHost('unselectRepo', {});
        if (res) {
          state = res;
          renderPanel();
          mountComposerTrigger();
          showToast('✓ 已切回「仅连接账号、不绑定仓库」模式');
        }
        return;
      }
      const res = await callHost('selectRepo', { repo, branch });
      if (res && !res.error) {
        state = res;
        renderPanel();
        mountComposerTrigger();
        showToast('✓ 已为本会话绑定仓库：' + state.selectedRepo + ' (' + state.selectedBranch + ')');
      } else if (res?.error) {
        errorMsg = res.error;
        renderPanel();
      }
    } catch (err) {
      errorMsg = err?.message || '切换失败';
      renderPanel();
    }
  }

  let didBootVerify = false;

  const onKeyDown = (e) => {
    if (e.key === 'Escape' && panelOpen) closePanel();
  };
  document.addEventListener('keydown', onKeyDown, true);

  async function refreshActiveSession(forceVerify = false) {
    if (disposed) return;
    const cid = detectConversationId();
    lastRouteConvId = cid;
    const shouldVerify = forceVerify || !didBootVerify;
    didBootVerify = true;
    try {
      const fresh = await callHost('getState', { verifyOnline: shouldVerify, conversationId: cid });
      if (fresh && typeof fresh === 'object') {
        state = fresh;
        mountComposerTrigger();
        if (panelOpen) renderPanel();
      }
    } catch {}
  }

  const onPopState = () => {
    void refreshActiveSession();
  };
  window.addEventListener('popstate', onPopState);

  let scanTimer = 0;
  const domObserver = new MutationObserver(() => {
    if (scanTimer) return;
    scanTimer = setTimeout(() => {
      scanTimer = 0;
      const curCid = detectConversationId();
      if (curCid !== lastRouteConvId) {
        void refreshActiveSession();
      } else {
        mountComposerTrigger();
      }
    }, 260);
  });
  if (document.body) {
    domObserver.observe(document.body, { childList: true, subtree: true });
  }

  lastRouteConvId = detectConversationId();
  ensureShadowHost();
  mountComposerTrigger();
  if (lastRouteConvId) {
    void refreshActiveSession();
  }

  globalThis.__agyGithubConnectOverlay = {
    version: CFG.version,
    ownerId: CFG.ownerId,
    refreshActiveSession,
    resolveCall(reqId, result, error) {
      const item = pendingCalls.get(reqId);
      if (!item) return;
      clearTimeout(item.timer);
      pendingCalls.delete(reqId);
      if (error) item.reject(new Error(error));
      else item.resolve(result);
    },
    pushState(nextState) {
      if (!nextState || typeof nextState !== 'object') return;
      if (nextState.conversationId && lastRouteConvId && nextState.conversationId !== lastRouteConvId) return;
      state = nextState;
      mountComposerTrigger();
      if (panelOpen) renderPanel();
    },
    dispose() {
      disposed = true;
      stopPolling();
      clearTimeout(scanTimer);
      clearTimeout(toastTimer);
      try { domObserver.disconnect(); } catch {}
      window.removeEventListener('popstate', onPopState);
      document.removeEventListener('keydown', onKeyDown, true);
      document.querySelectorAll('[' + TRIGGER_ATTR + '="1"]').forEach((n) => n.remove());
      document.getElementById(STYLE_ID)?.remove();
      host?.remove?.();
      host = null;
    },
  };
  return 'installed';
})();`;
}
