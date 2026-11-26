(() => {
const OCTO = 'M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8z';
const REPO_INPUT_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

let state = null;
let authTab = 'device';
let ovTab = 'pulls';
let filterKw = '';
let deviceFlow = null;
let pollTimer = null;
let busy = false;
let errorMsg = '';
let confirmDisconnect = false;
let showSettings = false;
const initParams = new URLSearchParams(window.location.search);
let activeWorkspaceRoot = initParams.get('workspaceRoot') || '';
let activeConversationId = String(window.sidecar?.conversationId || initParams.get('conversationId') || '').trim();

async function api(path, payload) {
  const fetcher = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
  const init = payload === undefined
    ? { method: 'GET', cache: 'no-store' }
    : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) };
  const targetUrl = path.startsWith('/') ? path : `/${path}`;
  const res = await fetcher(targetUrl, init);
  const data = await res.json().catch(() => null);
  if (!data) throw new Error(`请求失败 (HTTP ${res.status})`);
  if (res.status >= 400 && data.error) throw new Error(data.error);
  return data;
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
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
  }
}

function withWs(body = {}) {
  const out = { ...body };
  if (activeWorkspaceRoot) out.workspaceRoot = activeWorkspaceRoot;
  if (activeConversationId) out.conversationId = activeConversationId;
  return out;
}

function buildStateQuery(verify = 0) {
  const sp = new URLSearchParams();
  sp.set('verify', verify ? '1' : '0');
  if (activeWorkspaceRoot) sp.set('workspaceRoot', activeWorkspaceRoot);
  if (activeConversationId) sp.set('conversationId', activeConversationId);
  return `?${sp.toString()}`;
}

function toast(msg) {
  const el = document.getElementById('toast');
  if (!el) return;
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(el._t);
  el._t = setTimeout(() => el.classList.remove('show'), 2200);
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function octoSvg(size = 15) {
  return `<svg width="${size}" height="${size}" viewBox="0 0 16 16" fill="currentColor" style="flex-shrink:0"><path d="${OCTO}"/></svg>`;
}

function openExternal(url) {
  api('/api/open-url', { url }).catch(() => window.open(url, '_blank', 'noopener'));
}

function stopPoll() {
  if (pollTimer) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
}

function schedulePoll(clientId, deviceCode, intervalSec) {
  stopPoll();
  const waitMs = Math.max(2000, (intervalSec || 5) * 1000);
  pollTimer = setTimeout(async () => {
    try {
      const res = await api('/api/device/poll', withWs({ clientId, deviceCode }));
      if (res.status === 'authorized' && res.card) {
        stopPoll();
        deviceFlow = null;
        state = res.card;
        toast(`✓ 已连接 @${state.login}`);
        render();
        return;
      }
      if (res.status === 'expired' || res.status === 'denied' || res.status === 'error') {
        stopPoll();
        deviceFlow = null;
        errorMsg = res.message || '设备流授权失败';
        render();
        return;
      }
      const next = res.slowDown ? Math.min((intervalSec || 5) + 5, 15) : (intervalSec || 5);
      schedulePoll(clientId, deviceCode, next);
    } catch {
      schedulePoll(clientId, deviceCode, intervalSec);
    }
  }, waitMs);
}

function renderCdpBanner() {
  if (!state || state.settings?.cdpEnabled === false || state.cdp?.state === 'connected') return '';
  const launcher = state.cdp?.launcher || {};
  const launcherBtn = launcher.installed
    ? `<button class="wb-btn" id="btnRevealLauncher">📂 定位专属启动器 (${esc(launcher.label || 'Antigravity CDP')})</button>`
    : `<button class="wb-btn" id="btnInstallLauncher">🚀 生成 Dock 专属启动器（日常 0 重启）</button>`;
  return `
    <div class="wb-cdp-banner">
      <div class="wb-cdp-banner-title">⚠ 本次启动未挂载左下角 🐙 GitHub 按钮（如刚完成客户端更新或从原版图标启动）</div>
      <div class="wb-sub">无需打开终端敲命令，点击下方即可 2 秒优雅重启恢复；生成专属启动器放进程序坞后日常点开直接生效。</div>
      <div class="wb-cdp-actions">
        <button class="wb-btn primary" id="btnCdpRelaunch">⚡ 一键重启挂载左下角按钮</button>
        ${launcherBtn}
      </div>
    </div>
  `;
}

function renderSettingsCard() {
  if (!showSettings || !state) return '';
  const cdp = state.cdp || {};
  const launcher = cdp.launcher || {};
  const cdpLabel = cdp.state === 'connected'
    ? `🟢 左下角按钮已挂载 (${cdp.attachedPages} 窗口 · 端口 ${cdp.port})`
    : `⚪ 左下角按钮待机（当前窗口未开启 :9222 调试端口；可点下方一键重启挂载）`;

  return `
    <div class="wb-card">
      <div class="wb-row">
        <span class="wb-title">⚙ 网络代理与双模增强设置</span>
        <button class="wb-link" id="btnCloseSettings">收起</button>
      </div>
      <div class="wb-sub">代理解析：填 <code>auto</code>（默认自动识别环境变量/系统代理）、<code>direct</code>（强制直连）或 <code>http://127.0.0.1:7890</code></div>
      <div style="display:flex;gap:6px;">
        <input class="wb-input" id="inpProxy" value="${esc(state.settings?.proxy || 'auto')}" placeholder="auto | direct | http://127.0.0.1:7890" />
        <button class="wb-btn primary" id="btnSaveProxy">保存代理</button>
      </div>
      <div class="wb-row">
        <label style="display:flex;align-items:center;gap:6px;cursor:pointer;font-size:12px;">
          <input type="checkbox" id="chkCdp" ${state.settings?.cdpEnabled !== false ? 'checked' : ''} />
          启用输入框左下角常驻 GitHub 按钮（CDP 双模增强）
        </label>
      </div>
      <div class="wb-row">
        <label style="display:flex;align-items:center;gap:6px;cursor:pointer;font-size:12px;">
          <input type="checkbox" id="chkCdpAutoPrompt" ${state.settings?.cdpAutoPrompt !== false ? 'checked' : ''} />
          版本更新 / 未带端口启动时自动弹窗询问一键恢复（单次运行仅提示 1 次）
        </label>
      </div>
      <div class="wb-sub">${esc(cdpLabel)}</div>
      <div class="wb-cdp-actions">
        ${cdp.state !== 'connected' ? `<button class="wb-btn primary" id="btnCdpRelaunchSettings">⚡ 一键重启挂载 (:9222)</button>` : ''}
        <button class="wb-btn" id="btnInstallLauncherSettings">${launcher.installed ? '↻ 重新生成专属启动器' : '🚀 生成 Dock 专属启动器'}</button>
        ${launcher.installed ? `<button class="wb-btn" id="btnRevealLauncherSettings">📂 定位启动器</button>` : ''}
        ${cdp.state !== 'connected' && cdp.launchHint ? `<button class="wb-btn" id="btnCopyCdpCmd">复制命令行</button>` : ''}
      </div>
      ${launcher.hint ? `<div class="wb-sub">启动器路径：<code>${esc(launcher.label || '')}</code> — ${esc(launcher.hint)}</div>` : ''}
    </div>
  `;
}

function render() {
  const app = document.getElementById('app');
  if (!state) {
    app.innerHTML = `<div class="wb-loading">正在在线校验 GitHub 连接状态…</div>`;
    return;
  }

  const netBadge = state.network?.resolvedProxy
    ? `代理 ${state.network.resolvedProxy}`
    : (state.network?.systemCaLoaded ? '系统 CA 就绪' : '直连模式');
  const cdpBadge = state.cdp?.state === 'connected'
    ? `<span class="wb-badge blue" title="输入框左下角常驻按钮已挂载">左下角按钮 ● 在线</span>`
    : '';

  if (!state.connected) {
    let formHtml = '';
    if (authTab === 'device') {
      if (deviceFlow) {
        formHtml = `
          <div class="wb-sub">请在打开的 GitHub 授权页面输入以下验证码（自动轮询授权状态…）：</div>
          <div class="wb-code">${esc(deviceFlow.userCode)}</div>
          <div class="wb-row">
            <button class="wb-link" data-url="${esc(deviceFlow.verificationUri)}">${esc(deviceFlow.verificationUri)}</button>
            <div style="display:flex;gap:6px;">
              <button class="wb-btn" id="btnCopyCode">复制验证码</button>
              <button class="wb-btn" id="btnCancelDev">取消</button>
            </div>
          </div>
        `;
      } else {
        formHtml = `
          <div style="display:flex;flex-direction:column;gap:6px;">
            <label class="wb-sub">GitHub OAuth App Client ID（兼容新版 Ov23…、20 位 hex 与 Iv1.xxx）</label>
            <input class="wb-input" id="inpClientId" placeholder="例如 Ov23liAbCdEfGhIjKlMn" value="${esc(state.clientId || '')}" />
            <button class="wb-link" style="align-self:flex-start;" data-url="https://github.com/settings/developers">去创建一个自己的 OAuth App（无需填写回调地址）</button>
            <label class="wb-sub">授权范围 scopes（空格分隔）</label>
            <input class="wb-input" id="inpScopes" value="repo gist read:org workflow" />
            <button class="wb-btn primary" id="btnStartDev" ${busy ? 'disabled' : ''}>${busy ? '请求中…' : '开始设备流连接'}</button>
          </div>
        `;
      }
    } else {
      formHtml = `
        <div style="display:flex;flex-direction:column;gap:6px;">
          <label class="wb-sub">Personal Access Token（推荐最小权限 Fine-grained PAT）</label>
          <input class="wb-input" type="password" id="inpPat" placeholder="github_pat_… 或 ghp_…" autocomplete="new-password" />
          <div class="wb-row">
            <button class="wb-link" data-url="https://github.com/settings/personal-access-tokens/new">创建 Fine-grained Token</button>
            <button class="wb-btn primary" id="btnSavePat" ${busy ? 'disabled' : ''}>${busy ? '验证中…' : '保存并在线验证'}</button>
          </div>
        </div>
      `;
    }

    if (state.accountSaved) {
      app.innerHTML = `
        <div class="wb-card">
          <div class="wb-row">
            <span class="wb-title">${octoSvg(16)} agyConnect · GitHub 工作台</span>
            <div style="display:flex;gap:5px;align-items:center;">
              ${cdpBadge}
              <span class="wb-badge">${esc(netBadge)}</span>
              <button class="wb-btn" style="padding:3px 8px;font-size:11px;" id="btnToggleSettings">⚙</button>
            </div>
          </div>
          <div class="wb-row">
            <div style="display:flex;align-items:center;gap:9px;">
              ${state.savedAvatarUrl ? `<img class="wb-avatar" src="${esc(state.savedAvatarUrl)}" alt="" />` : octoSvg(20)}
              <div>
                <div class="wb-title">@${esc(state.savedLogin)} <span class="wb-badge">本机已存凭据 · 当前会话未启用</span></div>
                <div class="wb-sub">连接状态按会话独立开启，开启本会话不会让其他会话变已连接</div>
              </div>
            </div>
          </div>
          ${errorMsg ? `<div class="wb-error">${esc(errorMsg)}</div>` : ''}
          <button class="wb-btn primary" id="btnEnableSession" ${busy ? 'disabled' : ''}>🟢 在当前会话开启连接（仅连接账号 @${esc(state.savedLogin)}）</button>
          ${state.suggestedWorkspaceRepo ? `<button class="wb-btn gh-fast" id="btnEnableWsRepo" ${busy ? 'disabled' : ''}>📦 在当前会话开启并绑定工作区仓库（${esc(state.suggestedWorkspaceRepo)}）</button>` : ''}
          <div class="wb-row" style="justify-content:flex-end;">
            <button class="wb-btn danger ${confirmDisconnect ? 'confirm' : ''}" style="padding:4px 9px;font-size:11px;" id="btnDisconnect">${confirmDisconnect ? '确认注销账号' : '注销本机保存的账号'}</button>
          </div>
        </div>
        ${renderCdpBanner()}
        ${renderSettingsCard()}
      `;
      bindEvents();
      return;
    }

    app.innerHTML = `
      <div class="wb-card">
        <div class="wb-row">
          <span class="wb-title">${octoSvg(16)} agyConnect · GitHub 工作台</span>
          <div style="display:flex;gap:5px;align-items:center;">
            ${cdpBadge}
            <span class="wb-badge">${esc(netBadge)}</span>
            <button class="wb-btn" style="padding:3px 8px;font-size:11px;" id="btnToggleSettings">⚙</button>
          </div>
        </div>
        <div class="wb-row">
          <span class="wb-pill off"><span class="wb-dot"></span>尚未连接 GitHub</span>
        </div>
        ${state.invalidated ? `<div class="wb-error">原连接已失效（${esc(state.message || '401')}），请重新授权。</div>` : ''}
        ${errorMsg ? `<div class="wb-error">${esc(errorMsg)}</div>` : ''}
        ${state.ghCliAvailable ? `<button class="wb-btn gh-fast" id="btnGhCli" ${busy ? 'disabled' : ''}>⚡ 检测到本机已登录 gh CLI (@${esc(state.ghCliLogin)}) · 一键免密连接</button>` : ''}
        <div class="wb-tabs">
          <button class="wb-tab ${authTab === 'device' ? 'active' : ''}" data-tab="device">OAuth 设备流（推荐）</button>
          <button class="wb-tab ${authTab === 'pat' ? 'active' : ''}" data-tab="pat">粘贴 PAT 令牌</button>
        </div>
        ${formHtml}
      </div>
      ${renderCdpBanner()}
      ${renderSettingsCard()}
    `;
    bindEvents();
    return;
  }

  // Connected Workbench
  const kindLabel = state.kind === 'gh-cli'
    ? 'gh CLI 钥匙串'
    : (state.kind === 'pat' ? (state.fineGrained ? 'Fine-grained PAT' : 'PAT 令牌') : 'OAuth 设备流');
  const scopesHtml = Array.isArray(state.scopes) && state.scopes.length > 0
    ? `<div class="wb-chips">${state.scopes.map((s) => `<span class="wb-chip" style="cursor:default;">${esc(s)}</span>`).join('')}</div>`
    : (state.kind === 'pat' ? `<div class="wb-chips"><span class="wb-chip" style="cursor:default;">fine-grained / 令牌自定义权限</span></div>` : '');
  const repos = (state.repos || []).filter((r) => {
    if (!filterKw) return true;
    const kw = filterKw.toLowerCase();
    return r.fullName.toLowerCase().includes(kw) || (r.description || '').toLowerCase().includes(kw);
  });
  const directRepoCandidate = filterKw.trim();
  const canDirectLock = REPO_INPUT_RE.test(directRepoCandidate) && !repos.some((r) => r.fullName.toLowerCase() === directRepoCandidate.toLowerCase());
  const unboundOpt = `<option value="" ${!state.selectedRepo ? 'selected' : ''}>🌐 不绑定特定仓库（仅连接账号 · 全局可用）</option>`;
  const repoOpts = unboundOpt + repos.map((r) => `<option value="${esc(r.fullName)}" ${r.fullName === state.selectedRepo ? 'selected' : ''}>${r.private ? '🔒 ' : ''}${esc(r.fullName)}</option>`).join('');
  const branchOpts = (state.branches || ['main'])
    .map((b) => `<option value="${esc(b)}" ${b === state.selectedBranch ? 'selected' : ''}>${esc(b)}</option>`)
    .join('');

  const pulls = state.overview?.pulls || [];
  const issues = state.overview?.issues || [];
  const runs = state.overview?.runs || [];

  let listHtml = '';
  if (ovTab === 'pulls') {
    listHtml = pulls.length
      ? pulls.map((pr) => `
          <div class="wb-item">
            <div class="wb-item-main">
              <div class="wb-item-title">🟢 #${pr.number} ${esc(pr.title)}</div>
              <div class="wb-item-meta">${esc(pr.head)} → ${esc(pr.base)} · @${esc(pr.author)}</div>
            </div>
            <div style="display:flex;gap:5px;">
              ${pr.url ? `<button class="wb-btn" style="padding:3px 7px;font-size:11px;" data-url="${esc(pr.url)}">网页</button>` : ''}
              <button class="wb-btn primary" style="padding:3px 8px;font-size:11px;" data-task="请使用 github_api 审查仓库 ${esc(state.selectedRepo)} 的 PR #${pr.number}（${esc(pr.title)}），检查潜在缺陷并给出评审结论">AI 审查</button>
            </div>
          </div>`).join('')
      : `<div class="wb-sub">当前仓库暂无未关闭的 Pull Request</div>`;
  } else if (ovTab === 'issues') {
    listHtml = issues.length
      ? issues.map((it) => `
          <div class="wb-item">
            <div class="wb-item-main">
              <div class="wb-item-title">🟣 #${it.number} ${esc(it.title)}</div>
              <div class="wb-item-meta">@${esc(it.author)} · 💬 ${it.comments}</div>
            </div>
            <div style="display:flex;gap:5px;">
              ${it.url ? `<button class="wb-btn" style="padding:3px 7px;font-size:11px;" data-url="${esc(it.url)}">网页</button>` : ''}
              <button class="wb-btn primary" style="padding:3px 8px;font-size:11px;" data-task="请通过 github_api 读取仓库 ${esc(state.selectedRepo)} 的 Issue #${it.number}（${esc(it.title)}），定位原因并给出修复方案">AI 处理</button>
            </div>
          </div>`).join('')
      : `<div class="wb-sub">当前仓库暂无未关闭的 Issue</div>`;
  } else {
    listHtml = runs.length
      ? runs.map((r) => {
          const icon = r.conclusion === 'success' ? '✅' : (r.conclusion === 'failure' ? '❌' : '⏳');
          return `
            <div class="wb-item">
              <div class="wb-item-main">
                <div class="wb-item-title">${icon} ${esc(r.name)}</div>
                <div class="wb-item-meta">${esc(r.branch)} · ${esc(r.conclusion || r.status)}</div>
              </div>
              ${r.url ? `<button class="wb-btn" style="padding:3px 7px;font-size:11px;" data-url="${esc(r.url)}">日志</button>` : ''}
            </div>`;
        }).join('')
      : `<div class="wb-sub">暂无最近的 GitHub Actions 运行记录</div>`;
  }

  app.innerHTML = `
    <div class="wb-card">
      <div class="wb-row">
        <div style="display:flex;align-items:center;gap:9px;">
          ${state.avatarUrl ? `<img class="wb-avatar" src="${esc(state.avatarUrl)}" alt="" />` : octoSvg(22)}
          <div>
            <div class="wb-title">@${esc(state.login)} <span class="wb-badge ${state.verified === false ? 'warn' : 'ok'}">${state.verified === false ? '⚠ 离线保留' : '✓ 在线校验'}</span></div>
            <div class="wb-sub">${esc(kindLabel)} · ${esc(netBadge)}</div>
          </div>
        </div>
        <div style="display:flex;gap:5px;align-items:center;">
          ${cdpBadge}
          <button class="wb-btn" style="padding:4px 8px;font-size:11px;" id="btnVerifyNow" title="立即向 GitHub 重新校验令牌">↻ 校验</button>
          <button class="wb-btn" style="padding:4px 8px;font-size:11px;" id="btnToggleSettings" title="代理与双模设置">⚙</button>
          <button class="wb-btn" style="padding:4px 8px;font-size:11px;" id="btnDisableSession" title="仅关闭当前会话连接，保留本机账号">断开本会话</button>
          <button class="wb-btn danger ${confirmDisconnect ? 'confirm' : ''}" style="padding:4px 9px;font-size:11px;" id="btnDisconnect">${confirmDisconnect ? '确认注销' : '注销'}</button>
        </div>
      </div>
      ${errorMsg ? `<div class="wb-error">${esc(errorMsg)}</div>` : ''}
      <div class="wb-sub" style="color:var(--green);font-weight:600;">
        ${state.selectedRepo ? `✓ 已连接并绑定本会话默认仓：${esc(state.selectedRepo)}@${esc(state.selectedBranch || 'main')}` : '✓ 已连接（仅连接账号 · 未限定单一仓库）—— AI 可通过 github_api 访问你账号下任意仓库'}
      </div>
      ${scopesHtml}
      <div class="wb-sub">
        ${state.connectedAt ? `连接时间：${esc(new Date(state.connectedAt).toLocaleString())} · ` : ''}
        ${state.lastVerifiedAt ? `最近在线验证：${esc(new Date(state.lastVerifiedAt).toLocaleString())}` : ''}
      </div>
    </div>

    ${renderCdpBanner()}
    ${renderSettingsCard()}

    <div class="wb-card">
      <div class="wb-row">
        <span class="wb-title">📦 可选：为当前会话绑定默认仓库 <span class="wb-badge ${state.selectedRepo ? 'blue' : ''}">${state.selectedRepo ? '本会话已绑仓' : '仅连接账号'}</span></span>
        <div style="display:flex;gap:8px;align-items:center;">
          ${state.selectedRepo ? `<button class="wb-link" id="btnUnselectRepo">切回仅连接账号</button>` : ''}
          ${state.selectedRepo ? `<button class="wb-link" data-url="https://github.com/${esc(state.selectedRepo)}">在 GitHub 打开 ↗</button>` : ''}
        </div>
      </div>
      <div style="display:flex;gap:6px;">
        <input class="wb-input" id="inpFilter" placeholder="搜索过滤仓库或输入 owner/repo (${(state.repos || []).length})…" value="${esc(filterKw)}" spellcheck="false" />
        ${canDirectLock ? `<button class="wb-btn primary" id="btnLockCustomRepo">锁定</button>` : ''}
      </div>
      <div style="display:grid;grid-template-columns:${state.selectedRepo ? '1.35fr 0.65fr' : '1fr'};gap:6px;">
        <select class="wb-select" id="selRepo">${repoOpts}</select>
        ${state.selectedRepo ? `<select class="wb-select" id="selBranch">${branchOpts}</select>` : ''}
      </div>
      ${(state.recentRepos || []).length ? `<div class="wb-chips"><button class="wb-chip ${!state.selectedRepo ? 'active' : ''}" data-quick-repo="">🌐 仅连接账号</button>${state.recentRepos.map((r) => `<button class="wb-chip ${r === state.selectedRepo ? 'active' : ''}" data-quick-repo="${esc(r)}">${esc(r.split('/')[1] || r)}</button>`).join('')}</div>` : ''}
      ${state.selectedRepo && state.gitAhead?.canProposePr ? `
        <div class="wb-pr-banner">
          <span>🌿 本地分支 <b>${esc(state.gitAhead.branch)}</b> 领先 ${state.gitAhead.aheadCount} 个提交</span>
          <button class="wb-btn primary" style="padding:4px 9px;font-size:11px;" id="btnProposePr">一键新开对话提 PR</button>
        </div>` : ''}
    </div>

    ${state.selectedRepo ? `
    <div class="wb-card">
      <div class="wb-row">
        <span class="wb-title">🔭 仓库实时动态速览 (${esc(state.selectedRepo)})</span>
        <button class="wb-link" id="btnRefreshOv">刷新列表</button>
      </div>
      <div class="wb-tabs">
        <button class="wb-tab ${ovTab === 'pulls' ? 'active' : ''}" data-ov="pulls">Open PRs (${pulls.length})</button>
        <button class="wb-tab ${ovTab === 'issues' ? 'active' : ''}" data-ov="issues">Open Issues (${issues.length})</button>
        <button class="wb-tab ${ovTab === 'runs' ? 'active' : ''}" data-ov="runs">Actions (${runs.length})</button>
      </div>
      <div class="wb-list">${listHtml}</div>
    </div>` : ''}
  `;

  bindEvents();
}

function bindEvents() {
  document.querySelectorAll('[data-tab]').forEach((b) => {
    b.onclick = () => { authTab = b.dataset.tab; errorMsg = ''; render(); };
  });
  document.querySelectorAll('[data-ov]').forEach((b) => {
    b.onclick = () => { ovTab = b.dataset.ov; render(); };
  });
  document.querySelectorAll('[data-url]').forEach((b) => {
    b.onclick = () => openExternal(b.dataset.url);
  });
  document.querySelectorAll('[data-quick-repo]').forEach((b) => {
    b.onclick = () => switchRepo(b.dataset.quickRepo, '');
  });
  document.querySelectorAll('[data-task]').forEach((b) => {
    b.onclick = () => launchTask(b.dataset.task);
  });

  document.getElementById('btnToggleSettings')?.addEventListener('click', () => {
    showSettings = !showSettings;
    render();
  });
  document.getElementById('btnCloseSettings')?.addEventListener('click', () => {
    showSettings = false;
    render();
  });

  document.getElementById('btnSaveProxy')?.addEventListener('click', async () => {
    const proxy = document.getElementById('inpProxy')?.value.trim() || 'auto';
    try {
      state = await api('/api/settings', withWs({ proxy }));
      errorMsg = '';
      toast(`✓ 已保存代理设置 (${proxy})`);
    } catch (e) {
      errorMsg = e.message || '保存代理设置失败';
      toast(errorMsg);
    }
    render();
  });

  document.getElementById('chkCdp')?.addEventListener('change', async (e) => {
    try {
      state = await api('/api/settings', withWs({ cdpEnabled: e.target.checked }));
      errorMsg = '';
      toast(e.target.checked ? '已开启左下角常驻按钮探测' : '已关闭左下角常驻按钮');
    } catch (err) {
      errorMsg = err.message || '更新设置失败';
      toast(errorMsg);
    }
    render();
  });

  document.getElementById('chkCdpAutoPrompt')?.addEventListener('change', async (e) => {
    try {
      state = await api('/api/settings', withWs({ cdpAutoPrompt: e.target.checked }));
      errorMsg = '';
      toast(e.target.checked ? '已开启更新后未带端口自动询问恢复' : '已关闭启动自动询问');
    } catch (err) {
      errorMsg = err.message || '更新设置失败';
      toast(errorMsg);
    }
    render();
  });

  const handleCdpRelaunch = async () => {
    toast('⚡ 正在优雅重启并挂载左下角按钮 (约 2 秒)…');
    try {
      const res = await api('/api/cdp/relaunch', {});
      if (!res.ok) throw new Error(res.error || '触发重启失败');
    } catch (err) {
      errorMsg = err.message || '触发重启失败';
      toast(errorMsg);
      render();
    }
  };
  document.getElementById('btnCdpRelaunch')?.addEventListener('click', handleCdpRelaunch);
  document.getElementById('btnCdpRelaunchSettings')?.addEventListener('click', handleCdpRelaunch);

  const handleInstallLauncher = async () => {
    toast('正在生成专属 CDP 启动器…');
    try {
      const res = await api('/api/cdp/install-launcher', {});
      if (!res.ok) throw new Error(res.error || '生成启动器失败');
      if (state.cdp) state.cdp.launcher = res.launcher;
      toast(`✓ 已生成 ${res.launcher?.label || '专属启动器'}`);
    } catch (err) {
      errorMsg = err.message || '生成启动器失败';
      toast(errorMsg);
    }
    render();
  };
  document.getElementById('btnInstallLauncher')?.addEventListener('click', handleInstallLauncher);
  document.getElementById('btnInstallLauncherSettings')?.addEventListener('click', handleInstallLauncher);

  const handleRevealLauncher = async () => {
    try {
      const res = await api('/api/cdp/reveal-launcher', {});
      if (!res.ok) throw new Error(res.error || '定位启动器失败');
      toast('📂 已在系统文件管理器定位专属启动器，可拖入程序坞/桌面');
    } catch (err) {
      toast(err.message || '定位启动器失败');
    }
  };
  document.getElementById('btnRevealLauncher')?.addEventListener('click', handleRevealLauncher);
  document.getElementById('btnRevealLauncherSettings')?.addEventListener('click', handleRevealLauncher);

  document.getElementById('btnCopyCdpCmd')?.addEventListener('click', async () => {
    if (await copyText(state.cdp?.launchHint || '')) {
      toast('✓ 已复制启动命令');
    }
  });

  document.getElementById('btnVerifyNow')?.addEventListener('click', async () => {
    toast('正在向 GitHub 在线校验…');
    try {
      state = await api('/api/verify', withWs({}));
      errorMsg = '';
      toast(state.connected ? `✓ 令牌有效 (@${state.login})` : '令牌已失效');
    } catch (e) {
      errorMsg = e.message || '在线校验失败';
      toast(errorMsg);
    }
    render();
  });

  document.getElementById('btnGhCli')?.addEventListener('click', async () => {
    busy = true; errorMsg = ''; render();
    try {
      const res = await api('/api/gh-cli', withWs({}));
      if (res.error) errorMsg = res.error;
      else { state = res; toast(`✓ 已连接 @${state.login}`); }
    } catch (e) { errorMsg = e.message; }
    busy = false; render();
  });

  document.getElementById('btnStartDev')?.addEventListener('click', async () => {
    const clientId = document.getElementById('inpClientId')?.value.trim() || '';
    const scopes = document.getElementById('inpScopes')?.value.trim() || '';
    busy = true; errorMsg = ''; render();
    try {
      const res = await api('/api/device/start', { clientId, scopes });
      if (res.error) errorMsg = res.error;
      else {
        deviceFlow = res;
        openExternal(res.verificationUri);
        schedulePoll(clientId, res.deviceCode, res.interval);
      }
    } catch (e) { errorMsg = e.message; }
    busy = false; render();
  });

  document.getElementById('btnCopyCode')?.addEventListener('click', async () => {
    if (await copyText(deviceFlow?.userCode || '')) {
      toast(`✓ 已复制验证码 ${deviceFlow?.userCode || ''}`);
    }
  });

  document.getElementById('btnCancelDev')?.addEventListener('click', () => {
    stopPoll(); deviceFlow = null; render();
  });

  document.getElementById('btnSavePat')?.addEventListener('click', async () => {
    const token = document.getElementById('inpPat')?.value || '';
    busy = true; errorMsg = ''; render();
    try {
      const res = await api('/api/pat', withWs({ token }));
      if (res.error) errorMsg = res.error;
      else { state = res; toast(`✓ 已验证并保存 @${state.login}`); }
    } catch (e) { errorMsg = e.message; }
    busy = false; render();
  });

  document.getElementById('btnEnableSession')?.addEventListener('click', async () => {
    busy = true; errorMsg = ''; render();
    try {
      const res = await api('/api/session/enable', withWs({}));
      if (res.error) errorMsg = res.error;
      else { state = res; toast(`✓ 已在当前会话启用 @${state.login}`); }
    } catch (e) { errorMsg = e.message; }
    busy = false; render();
  });

  document.getElementById('btnEnableWsRepo')?.addEventListener('click', async () => {
    if (!state.suggestedWorkspaceRepo) return;
    busy = true; errorMsg = ''; render();
    try {
      const res = await api('/api/select-repo', withWs({ repo: state.suggestedWorkspaceRepo, branch: '' }));
      if (res.error) errorMsg = res.error;
      else { state = res; toast(`✓ 已在当前会话连接并绑定 ${state.selectedRepo}`); }
    } catch (e) { errorMsg = e.message; }
    busy = false; render();
  });

  document.getElementById('btnDisableSession')?.addEventListener('click', async () => {
    try {
      state = await api('/api/session/disable', withWs({}));
      errorMsg = '';
      toast('已断开当前会话的 GitHub 连接');
    } catch (e) {
      errorMsg = e.message || '操作失败';
    }
    render();
  });

  document.getElementById('btnDisconnect')?.addEventListener('click', async () => {
    if (!confirmDisconnect) {
      confirmDisconnect = true;
      render();
      return;
    }
    confirmDisconnect = false;
    try {
      state = await api('/api/disconnect', withWs({}));
      errorMsg = '';
      toast('已注销本机 GitHub 账号');
    } catch (e) {
      errorMsg = e.message || '断开连接失败';
      toast(errorMsg);
    }
    render();
  });

  const filterInp = document.getElementById('inpFilter');
  if (filterInp) {
    filterInp.oninput = (e) => {
      filterKw = e.target.value;
      const pos = e.target.selectionStart;
      render();
      const nextInp = document.getElementById('inpFilter');
      if (nextInp) { nextInp.focus(); nextInp.setSelectionRange(pos, pos); }
    };
  }

  document.getElementById('btnLockCustomRepo')?.addEventListener('click', () => {
    const target = filterKw.trim();
    if (REPO_INPUT_RE.test(target)) void switchRepo(target, '');
  });

  document.getElementById('btnUnselectRepo')?.addEventListener('click', async () => {
    try {
      state = await api('/api/unselect-repo', withWs({}));
      errorMsg = '';
      toast('已取消当前会话的仓库绑定（胶囊已隐藏）');
    } catch (e) {
      errorMsg = e.message || '取消绑定失败';
    }
    render();
  });

  document.getElementById('selRepo')?.addEventListener('change', (e) => switchRepo(e.target.value, ''));
  document.getElementById('selBranch')?.addEventListener('change', (e) => switchRepo(state.selectedRepo, e.target.value));

  document.getElementById('btnRefreshOv')?.addEventListener('click', async () => {
    toast('正在刷新仓库 PR / Issue / Actions…');
    try {
      const cidQs = activeConversationId ? `&conversationId=${encodeURIComponent(activeConversationId)}` : '';
      const ov = await api(`/api/overview?repo=${encodeURIComponent(state.selectedRepo || '')}${cidQs}`);
      state.overview = ov;
      errorMsg = '';
    } catch (e) {
      errorMsg = e.message || '刷新仓库动态失败';
      toast(errorMsg);
    }
    render();
  });

  document.getElementById('btnProposePr')?.addEventListener('click', () => {
    const br = state.gitAhead?.branch || 'HEAD';
    const base = state.gitAhead?.baseBranch || 'main';
    launchTask(`请基于本地分支 ${br} 对比 ${base} 的改动，推送分支并通过 github_api 在仓库 ${state.selectedRepo} 创建 Pull Request。`);
  });
}

async function switchRepo(repo, branch) {
  try {
    if (!repo) {
      state = await api('/api/unselect-repo', withWs({}));
      errorMsg = '';
      toast('✓ 已切回「仅连接账号、不绑定仓库」模式');
      render();
      return;
    }
    toast(`正在切换至 ${repo}…`);
    const res = await api('/api/select-repo', withWs({ repo, branch }));
    if (res.error) {
      errorMsg = res.error;
    } else {
      state = res;
      errorMsg = '';
      toast(`✓ 已为本会话绑定 ${state.selectedRepo}@${state.selectedBranch}`);
    }
  } catch (e) {
    errorMsg = e.message || '切换仓库失败';
    toast(errorMsg);
  }
  render();
}

async function launchTask(prompt) {
  try {
    const res = await api('/api/start-task', { prompt });
    if (res.launched) {
      if (res.conversationId) {
        window.sidecar?.ui?.toggleConversation?.(res.conversationId);
      }
      toast('🚀 已在 Antigravity 发起协同对话');
      return;
    }
  } catch {
    /* fallback to sidecar frontend bridge or clipboard */
  }
  if (window.sidecar?.agent?.startConversation) {
    try {
      const launched = await window.sidecar.agent.startConversation(prompt, 'GitHub 协同任务');
      const cid = launched?.conversationId || launched?.conversation_id || '';
      if (cid) window.sidecar?.ui?.toggleConversation?.(cid);
      toast('🚀 已在 Antigravity 发起协同对话');
      return;
    } catch {
      /* fallback to clipboard */
    }
  }
  const copied = await copyText(prompt);
  toast(copied ? '📋 已复制任务提示词，粘贴到对话框即可执行' : '请复制任务指令在对话框发送');
}

async function loadInitialState() {
  if (window.sidecar?.conversationId && !activeConversationId) {
    activeConversationId = String(window.sidecar.conversationId).trim();
  }
  if (window.sidecar?.getWorkspaceUris && !activeWorkspaceRoot) {
    try {
      const uris = await Promise.race([
        window.sidecar.getWorkspaceUris(),
        new Promise((resolve) => setTimeout(() => resolve([]), 350)),
      ]);
      if (Array.isArray(uris) && uris[0]) activeWorkspaceRoot = uris[0];
    } catch {}
  }
  // Fast initial render (<50ms) without blocking on remote GitHub network roundtrip
  state = await api(`/api/state${buildStateQuery(0)}`);
  render();
  // Then silently verify online in background if connected
  if (state?.connected) {
    api('/api/verify', withWs({}))
      .then((fresh) => {
        if (fresh) {
          state = fresh;
          render();
        }
      })
      .catch(() => {});
  }
}

if (window.sidecar?.onWorkspaceChange) {
  window.sidecar.onWorkspaceChange(async (uris) => {
    const nextWs = Array.isArray(uris) && uris[0] ? uris[0] : '';
    if (nextWs && nextWs !== activeWorkspaceRoot) {
      activeWorkspaceRoot = nextWs;
      try {
        state = await api(`/api/state${buildStateQuery(0)}`);
        render();
      } catch {}
    }
  });
}

(async () => {
  try {
    await loadInitialState();
  } catch (e) {
    document.getElementById('app').innerHTML = `<div class="wb-error">加载工作台失败：${esc(e.message)}</div>`;
  }
})();
})();
