/**
 * agy-connect — core GitHub authentication, online verification, repo/branch state,
 * local Git ahead PR status detection, quick-overview fetcher, and `github_api` executor.
 *
 * Ported & enhanced from Moon-shiyue/dsh-github-connect/lib/index.js + kaziii/dsh-github-connector.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { diagnoseNetwork, githubRequest } from './net.mjs';

const execFileAsync = promisify(execFile);

const DEVICE_CODE_URL = 'https://github.com/login/device/code';
const ACCESS_TOKEN_URL = 'https://github.com/login/oauth/access_token';
export const API_BASE = 'https://api.github.com';
const USER_AGENT = 'agy-github-connect/2.0.0';
export const DEFAULT_SCOPES = 'repo gist read:org workflow';
export const DEFAULT_MAX_BODY_CHARS = 60000;

// Accept classic 20-hex OAuth App IDs, Ov23... OAuth App IDs, and Iv1.xxx GitHub App IDs.
export const CLIENT_ID_RE = /^[A-Za-z0-9._-]{10,64}$/;
export const SCOPE_RE = /^[a-z0-9:,_\- ]*$/i;
export const REPO_FULL_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const MAX_TRACKED_SESSIONS = 80;
const SESSION_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

export function normalizeConversationId(raw = '') {
  const s = String(raw || '').trim();
  return SESSION_ID_RE.test(s) ? s : '';
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function resolveAppDataDir(overrideDir = '') {
  const candidate =
    overrideDir ||
    process.env.AGY_APP_DATA_DIR ||
    process.env.ANTIGRAVITY_APP_DATA_DIR ||
    path.join(os.homedir(), '.gemini', 'antigravity');
  return path.resolve(candidate);
}

export function resolveDataDir(explicitDir = '') {
  if (explicitDir && explicitDir.trim() !== '') return path.resolve(explicitDir.trim());
  if (process.env.AGY_GITHUB_CONNECT_DATA_DIR?.trim()) {
    return path.resolve(process.env.AGY_GITHUB_CONNECT_DATA_DIR.trim());
  }
  if (process.env.PLUGIN_DATA?.trim()) {
    return path.resolve(process.env.PLUGIN_DATA.trim());
  }
  return path.join(resolveAppDataDir(), 'plugin_data', 'github-connect');
}

export function readJsonSafe(filePath, fallback = null) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '').trim();
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch {
    return fallback;
  }
}

let atomicSeq = 0;

export function writeJsonAtomic(filePath, data, mode = 0o600) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${++atomicSeq}`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode });
  fs.renameSync(tmp, filePath);
}

function enrichedEnv() {
  const extra = process.platform === 'win32' ? '' : '/opt/homebrew/bin:/usr/local/bin:';
  return { ...process.env, PATH: `${extra}${process.env.PATH || ''}` };
}

export async function detectGhCli() {
  try {
    const { stdout, stderr } = await execFileAsync('gh', ['auth', 'status'], {
      timeout: 4000,
      windowsHide: true,
      env: enrichedEnv(),
    });
    const combined = `${stdout}\n${stderr}`;
    const loginMatch =
      /Logged in to github\.com account ([^\s(]+)/i.exec(combined) ||
      /Logged in to github\.com as ([^\s(]+)/i.exec(combined);
    if (loginMatch?.[1]) {
      return { available: true, loggedIn: true, login: loginMatch[1].trim() };
    }
    return { available: true, loggedIn: false, login: null };
  } catch (err) {
    const combined = `${err?.stdout || ''}\n${err?.stderr || ''}`;
    if (combined.includes('gh auth login') || combined.includes('not logged into')) {
      return { available: true, loggedIn: false, login: null };
    }
    return { available: false, loggedIn: false, login: null };
  }
}

export function parseGhHttpResponse(rawOut, hadError = false) {
  let remaining = String(rawOut || '');
  // Strip intermediate proxy CONNECT / 100 Continue header blocks if present.
  for (let i = 0; i < 4; i += 1) {
    const match = /\r\n\r\n|\n\r\n|\n\n/.exec(remaining);
    if (!match) {
      return {
        ok: !hadError,
        status: hadError ? 400 : 200,
        bodyText: remaining,
        headers: {},
      };
    }
    const headBlock = remaining.slice(0, match.index);
    const afterHead = remaining.slice(match.index + match[0].length);
    const firstLine = headBlock.split(/\r?\n/)[0] || '';
    const statusMatch = /^HTTP\/[\d.]+\s+(\d+)/i.exec(firstLine);
    const status = statusMatch ? Number(statusMatch[1]) : hadError ? 400 : 200;

    if ((status === 100 || /connection established/i.test(firstLine)) && /^HTTP\/[\d.]+/i.test(afterHead)) {
      remaining = afterHead;
      continue;
    }

    const headers = {};
    for (const line of headBlock.split(/\r?\n/).slice(1)) {
      const idx = line.indexOf(':');
      if (idx > 0) headers[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
    }
    return {
      ok: status >= 200 && status < 300,
      status,
      bodyText: afterHead,
      headers,
    };
  }
  return { ok: false, status: 502, bodyText: remaining, headers: {} };
}

async function callGhCliApi(apiPathWithQuery, { method = 'GET', body = undefined } = {}) {
  const args = ['api', '-i', '-X', method, apiPathWithQuery];
  let input = undefined;
  if (body !== undefined && method !== 'GET' && method !== 'HEAD') {
    args.push('--input', '-');
    input = JSON.stringify(body);
  }
  return new Promise((resolve) => {
    const child = execFile(
      'gh',
      args,
      { timeout: 30000, windowsHide: true, maxBuffer: 10 * 1024 * 1024, env: enrichedEnv() },
      (err, stdout, stderr) => {
        const out = String(stdout || '');
        if (err && !out.startsWith('HTTP/')) {
          resolve({
            ok: false,
            status: 0,
            bodyText: '',
            headers: {},
            error: `gh CLI 请求失败：${(stderr || err.message || '').trim()}`,
          });
          return;
        }
        resolve(parseGhHttpResponse(out, Boolean(err)));
      },
    );
    if (input !== undefined && child.stdin) {
      child.stdin.write(input);
      child.stdin.end();
    }
  });
}

/**
 * Detect local workspace Git branch & whether it has unpushed / ahead commits ready for a PR.
 */
export async function detectLocalGitAhead(workspaceDir = '') {
  const cleanDir = String(workspaceDir || '').trim();
  if (!cleanDir || !fs.existsSync(cleanDir)) return null;
  const cwd = cleanDir;
  try {
    const { stdout: branchOut } = await execFileAsync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd,
      timeout: 2500,
      windowsHide: true,
    });
    const branch = String(branchOut || '').trim();
    if (!branch || branch === 'HEAD') return null;

    let remoteRepo = '';
    try {
      const { stdout: remoteOut } = await execFileAsync('git', ['remote', 'get-url', 'origin'], {
        cwd,
        timeout: 2500,
        windowsHide: true,
      });
      const m = /github\.com[:/]([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\s*$/i.exec(String(remoteOut || ''));
      if (m?.[1]) remoteRepo = m[1];
    } catch {
      /* no origin remote */
    }

    let baseRef = '';
    let aheadCount = 0;
    for (const candidateBase of ['origin/main', 'origin/master', '@{u}']) {
      try {
        const { stdout: cntOut } = await execFileAsync(
          'git',
          ['rev-list', '--count', `${candidateBase}..HEAD`],
          { cwd, timeout: 2500, windowsHide: true },
        );
        const n = Number(String(cntOut || '').trim());
        if (Number.isFinite(n) && n > 0) {
          aheadCount = n;
          baseRef = candidateBase.replace(/^origin\//, '');
          break;
        }
      } catch {
        /* try next ref */
      }
    }

    return {
      branch,
      remoteRepo: remoteRepo || null,
      aheadCount,
      baseBranch: baseRef || 'main',
      canProposePr: aheadCount > 0 && branch !== 'main' && branch !== 'master',
    };
  } catch {
    return null;
  }
}

export function createGithubManager({ dataDir = '', allowDshFallback = true } = {}) {
  const dir = resolveDataDir(dataDir);
  const authFile = path.join(dir, 'auth.json');
  const stateFile = path.join(dir, 'state.json');
  const dshHome = process.env.DSH_HOME?.trim() || path.join(os.homedir(), '.dsh');
  const dshFallbackFile = path.join(dshHome, '.dsh-github-connect', 'auth.json');

  let reposCache = { at: 0, login: '', items: [] };
  const branchesCache = new Map(); // repo -> { at, items }
  const overviewCache = new Map(); // repo -> { at, data }

  function sanitizeSessions(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out = {};
    for (const [k, v] of Object.entries(raw)) {
      const cid = normalizeConversationId(k);
      if (!cid || !v || typeof v !== 'object') continue;
      out[cid] = {
        enabled: Boolean(v.enabled),
        selectedRepo: typeof v.selectedRepo === 'string' ? v.selectedRepo : '',
        selectedBranch: typeof v.selectedBranch === 'string' ? v.selectedBranch : '',
        unlinked: Boolean(v.unlinked),
        recentRepos: Array.isArray(v.recentRepos) ? v.recentRepos.filter((r) => typeof r === 'string') : [],
        updatedAt: typeof v.updatedAt === 'number' ? v.updatedAt : 0,
      };
    }
    return out;
  }

  function readState() {
    const st = readJsonSafe(stateFile, {}) || {};
    return {
      selectedRepo: typeof st.selectedRepo === 'string' ? st.selectedRepo : '',
      selectedBranch: typeof st.selectedBranch === 'string' ? st.selectedBranch : '',
      recentRepos: Array.isArray(st.recentRepos) ? st.recentRepos.filter((r) => typeof r === 'string') : [],
      sessions: sanitizeSessions(st.sessions),
      proxy: typeof st.proxy === 'string' && st.proxy.trim() !== '' ? st.proxy.trim() : 'auto',
      noProxy: Array.isArray(st.noProxy) ? st.noProxy.filter((x) => typeof x === 'string') : [],
      cdpEnabled: typeof st.cdpEnabled === 'boolean' ? st.cdpEnabled : true,
      cdpAutoPrompt: typeof st.cdpAutoPrompt === 'boolean' ? st.cdpAutoPrompt : true,
    };
  }

  function writeState(patch = {}) {
    const cur = readState();
    const next = { ...cur, ...patch };
    writeJsonAtomic(stateFile, next, 0o600);
    return next;
  }

  function resolveTargetSelection(st, conversationId = '', gitRemoteRepo = '', { strictSession = false } = {}) {
    const cid = normalizeConversationId(conversationId);
    const sess = cid ? st.sessions?.[cid] : null;
    if (cid || strictSession) {
      // Per-session mode: ONLY bind a repo if explicitly chosen in THIS session (default is unbound "account-only"!)
      if (sess?.selectedRepo && !sess.unlinked) {
        const mergedRecent = [...new Set([...(sess.recentRepos || []), ...st.recentRepos])].slice(0, 5);
        return {
          conversationId: cid,
          enabled: Boolean(sess.enabled),
          scope: 'session',
          selectedRepo: sess.selectedRepo,
          selectedBranch: sess.selectedBranch || 'main',
          recentRepos: mergedRecent,
          suggestedWorkspaceRepo: gitRemoteRepo && REPO_FULL_RE.test(gitRemoteRepo) ? gitRemoteRepo : '',
        };
      }
      return {
        conversationId: cid,
        enabled: Boolean(sess?.enabled),
        scope: 'none',
        selectedRepo: '',
        selectedBranch: 'main',
        recentRepos: st.recentRepos,
        suggestedWorkspaceRepo: gitRemoteRepo && REPO_FULL_RE.test(gitRemoteRepo) ? gitRemoteRepo : '',
      };
    }
    return {
      conversationId: '',
      enabled: true,
      scope: st.selectedRepo ? 'global' : 'none',
      selectedRepo: st.selectedRepo || '',
      selectedBranch: st.selectedBranch || 'main',
      recentRepos: st.recentRepos,
      suggestedWorkspaceRepo: gitRemoteRepo && REPO_FULL_RE.test(gitRemoteRepo) ? gitRemoteRepo : '',
    };
  }

  function setSessionEnabledState(conversationId = '', enabled = true, patch = {}) {
    const cur = readState();
    const cid = normalizeConversationId(conversationId);
    if (!cid) return cur;
    const prevSess = cur.sessions[cid] || { selectedRepo: '', selectedBranch: 'main', recentRepos: [] };
    const nextSessions = {
      ...cur.sessions,
      [cid]: {
        ...prevSess,
        enabled: Boolean(enabled),
        ...patch,
        updatedAt: Date.now(),
      },
    };
    const keys = Object.keys(nextSessions);
    if (keys.length > MAX_TRACKED_SESSIONS) {
      keys
        .sort((a, b) => (nextSessions[b].updatedAt || 0) - (nextSessions[a].updatedAt || 0))
        .slice(MAX_TRACKED_SESSIONS)
        .forEach((oldKey) => delete nextSessions[oldKey]);
    }
    return writeState({ sessions: nextSessions });
  }

  function clearRepoSelection(conversationId = '') {
    const cur = readState();
    const cid = normalizeConversationId(conversationId);
    if (cid) {
      return setSessionEnabledState(cid, true, {
        selectedRepo: '',
        selectedBranch: 'main',
        unlinked: true,
      });
    }
    return writeState({ selectedRepo: '', selectedBranch: 'main' });
  }

  function persistRepoSelection(conversationId, canonicalRepo, chosenBranch) {
    const cur = readState();
    const cid = normalizeConversationId(conversationId);
    const globalRecent = [canonicalRepo, ...cur.recentRepos.filter((r) => r !== canonicalRepo)].slice(0, 5);

    if (cid) {
      const prevSess = cur.sessions[cid] || { recentRepos: [] };
      const sessRecent = [canonicalRepo, ...(prevSess.recentRepos || []).filter((r) => r !== canonicalRepo)].slice(0, 5);
      const nextSessions = {
        ...cur.sessions,
        [cid]: {
          enabled: true,
          selectedRepo: canonicalRepo,
          selectedBranch: chosenBranch,
          unlinked: false,
          recentRepos: sessRecent,
          updatedAt: Date.now(),
        },
      };
      const keys = Object.keys(nextSessions);
      if (keys.length > MAX_TRACKED_SESSIONS) {
        keys
          .sort((a, b) => (nextSessions[b].updatedAt || 0) - (nextSessions[a].updatedAt || 0))
          .slice(MAX_TRACKED_SESSIONS)
          .forEach((oldKey) => delete nextSessions[oldKey]);
      }
      return writeState({
        sessions: nextSessions,
        recentRepos: globalRecent,
      });
    }

    return writeState({
      selectedRepo: canonicalRepo,
      selectedBranch: chosenBranch,
      recentRepos: globalRecent,
    });
  }

  function netConfig() {
    const st = readState();
    return { proxy: st.proxy, noProxy: st.noProxy, cacheDir: dir };
  }

  function readAuth() {
    const local = readJsonSafe(authFile, null);
    if (local && (local.kind === 'gh-cli' || (typeof local.token === 'string' && local.token !== ''))) {
      return local;
    }
    if (allowDshFallback && !explicitDisconnection(local)) {
      const dshAuth = readJsonSafe(dshFallbackFile, null);
      if (dshAuth && typeof dshAuth.token === 'string' && dshAuth.token !== '') {
        return { ...dshAuth, inheritedFromDsh: true };
      }
    }
    return local;
  }

  function explicitDisconnection(local) {
    return Boolean(local && local.disconnectedExplicitly === true);
  }

  function writeAuth(record) {
    reposCache = { at: 0, login: '', items: [] };
    if (record === null) {
      writeJsonAtomic(authFile, { disconnectedExplicitly: true }, 0o600);
      return;
    }
    writeJsonAtomic(authFile, record, 0o600);
  }

  function isConnectedAuth(auth) {
    if (!auth) return false;
    if (auth.kind === 'gh-cli') return Boolean(auth.login);
    return typeof auth.token === 'string' && auth.token.length > 0;
  }

  /**
   * Validate a Bearer token against GET https://api.github.com/user with granular diagnostics
   * matching Moon-shiyue/dsh-github-connect/lib/index.js.
   */
  async function apiUser(token) {
    let res;
    try {
      res = await githubRequest(
        `${API_BASE}/user`,
        {
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'application/vnd.github+json',
            'X-GitHub-Api-Version': '2022-11-28',
            'User-Agent': USER_AGENT,
          },
        },
        netConfig(),
      );
    } catch (error) {
      let reason = error instanceof Error ? error.message : String(error);
      const cause = error?.cause;
      if (cause instanceof Error && cause.message !== reason) reason = `${reason}：${cause.message}`;
      return {
        status: 0,
        message: `无法连接 GitHub API：${reason}。请检查网络或代理设置后重试。`,
      };
    }

    const text = await res.text().catch(() => '');
    if (res.ok) {
      try {
        const scopesHdr = res.headers.get('x-oauth-scopes') || '';
        const scopes = scopesHdr
          ? scopesHdr
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean)
          : [];
        return { status: res.status, user: JSON.parse(text), scopes };
      } catch {
        return { status: res.status, message: 'GitHub 响应解析异常，请稍后重试' };
      }
    }

    let detail = '';
    try {
      detail = JSON.parse(text)?.message ?? '';
    } catch {
      detail = text.slice(0, 200);
    }

    if (res.status === 401) {
      return {
        status: 401,
        message: `Token 无效（Bad credentials）：令牌可能已过期、被撤销，或复制时带了多余字符。GitHub：${detail || 'Bad credentials'}`,
      };
    }
    if (res.status === 403) {
      return {
        status: 403,
        message: `GitHub 拒绝了请求（限流或权限不足）：${detail || 'API rate limit exceeded'}。稍等一分钟再试。`,
      };
    }
    if (res.status === 404) {
      return {
        status: 404,
        message: `令牌有效，但无法访问账号信息（Fine-grained PAT 需要 Account → Metadata 读权限）：${detail || 'Not Found'}`,
      };
    }
    return { status: res.status, message: `GitHub API 返回 HTTP ${res.status}：${detail || '(无详情)'}` };
  }

  /**
   * Online re-validation on panel/card open (ported from dsh-github-connect verifyAuth):
   *  - Refreshes `lastVerifiedAt` on 200 OK
   *  - Clears dead token on definitive 401 (preserving remembered `clientId`)
   *  - Preserves token on offline / transient network failure (`verified: false`) so offline hosts never log out!
   */
  async function verifyAuth() {
    const auth = readAuth();
    if (!isConnectedAuth(auth)) {
      return {
        connected: false,
        lastVerifiedAt: null,
        clientId: typeof auth?.clientId === 'string' ? auth.clientId : null,
      };
    }

    if (auth.kind === 'gh-cli') {
      const gh = await detectGhCli();
      if (!gh.available || !gh.loggedIn) {
        const remembered = auth.clientId || null;
        writeAuth(remembered ? { clientId: remembered, disconnectedExplicitly: true } : null);
        return {
          connected: false,
          lastVerifiedAt: null,
          invalidated: true,
          clientId: remembered,
          message: '本机 gh CLI 登录已退出，请重新连接',
        };
      }
      const r = await callGhCliApi('/user');
      if (r.ok && r.bodyText) {
        try {
          const user = JSON.parse(r.bodyText);
          const now = new Date().toISOString();
          writeAuth({
            ...auth,
            login: user.login || gh.login || auth.login,
            avatarUrl: user.avatar_url ?? auth.avatarUrl ?? null,
            displayName: user.name ?? auth.displayName ?? null,
            lastVerifiedAt: now,
          });
          return { ...getPublicAuthStatus(), verified: true };
        } catch {
          /* fall through */
        }
      }
      if (r.status === 401) {
        const remembered = auth.clientId || null;
        writeAuth(remembered ? { clientId: remembered, disconnectedExplicitly: true } : null);
        return {
          connected: false,
          lastVerifiedAt: null,
          invalidated: true,
          clientId: remembered,
          message: '本机 gh CLI 令牌已失效（401），请运行 gh auth login 或切换其他登录方式',
        };
      }
      return {
        ...getPublicAuthStatus(),
        verified: false,
        message: r.error || `暂无法在线校验 gh CLI（HTTP ${r.status || 0}），已保留连接`,
      };
    }

    const result = await apiUser(auth.token);
    if (result.user !== undefined) {
      const now = new Date().toISOString();
      const updated = {
        ...auth,
        login: result.user.login || auth.login,
        avatarUrl: result.user.avatar_url ?? auth.avatarUrl ?? null,
        displayName: result.user.name ?? auth.displayName ?? null,
        scopes: result.scopes?.length ? result.scopes : auth.scopes || [],
        lastVerifiedAt: now,
      };
      delete updated.inheritedFromDsh;
      writeAuth(updated);
      return { ...getPublicAuthStatus(), verified: true };
    }

    if (result.status === 401) {
      const remembered = typeof auth.clientId === 'string' && auth.clientId !== '' ? auth.clientId : null;
      writeAuth(remembered ? { clientId: remembered, disconnectedExplicitly: true } : null);
      return {
        connected: false,
        lastVerifiedAt: null,
        invalidated: true,
        clientId: remembered,
        message: result.message,
      };
    }

    return {
      ...getPublicAuthStatus(),
      verified: false,
      message: result.message,
    };
  }

  function getPublicAuthStatus() {
    const auth = readAuth();
    if (!isConnectedAuth(auth)) {
      return {
        connected: false,
        clientId: typeof auth?.clientId === 'string' ? auth.clientId : '',
      };
    }
    return {
      connected: true,
      login: auth.login ?? null,
      avatarUrl: auth.avatarUrl ?? null,
      name: auth.displayName ?? null,
      kind: auth.kind ?? 'oauth',
      inheritedFromDsh: Boolean(auth.inheritedFromDsh),
      scopes: Array.isArray(auth.scopes) ? auth.scopes : [],
      connectedAt: auth.connectedAt ?? null,
      lastVerifiedAt: typeof auth.lastVerifiedAt === 'string' ? auth.lastVerifiedAt : null,
      clientId: typeof auth.clientId === 'string' ? auth.clientId : '',
    };
  }

  async function rawApiCall(apiPathWithQuery, { method = 'GET', body = undefined, maxBodyChars = DEFAULT_MAX_BODY_CHARS, signal = undefined } = {}) {
    const auth = readAuth();
    if (!isConnectedAuth(auth)) {
      return {
        ok: false,
        status: 401,
        error: 'GitHub 未连接。请点击输入框左下角 GitHub 按钮、打开右侧「GitHub 工作台」或调用 github_connect_card 完成授权，再让我继续。',
      };
    }

    if (auth.kind === 'gh-cli') {
      const r = await callGhCliApi(apiPathWithQuery, { method, body });
      if (r.error) return { ok: false, status: r.status || 0, error: r.error };
      const truncated = r.bodyText.length > maxBodyChars ? `${r.bodyText.slice(0, maxBodyChars)}\n…（已截断）` : r.bodyText;
      return {
        ok: r.ok,
        status: r.status,
        body: truncated,
        rateLimit: `limit=${r.headers['x-ratelimit-limit'] ?? '?'} remaining=${r.headers['x-ratelimit-remaining'] ?? '?'}`,
      };
    }

    const headers = {
      Authorization: `Bearer ${auth.token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': USER_AGENT,
    };
    let payloadStr = undefined;
    if (method !== 'GET' && method !== 'HEAD') {
      if (body !== undefined) {
        headers['Content-Type'] = 'application/json';
        payloadStr = JSON.stringify(body);
      } else {
        headers['Content-Length'] = '0';
      }
    }

    try {
      const res = await githubRequest(
        `${API_BASE}${apiPathWithQuery}`,
        { method, headers, body: payloadStr, signal },
        netConfig(),
      );
      const text = await res.text();
      const truncated = text.length > maxBodyChars ? `${text.slice(0, maxBodyChars)}\n…（已截断）` : text;
      const rateLimit = `limit=${res.headers.get('x-ratelimit-limit') ?? '?'} remaining=${res.headers.get('x-ratelimit-remaining') ?? '?'}`;
      return { ok: res.ok, status: res.status, body: truncated, rateLimit };
    } catch (err) {
      return { ok: false, status: 0, error: `GitHub 请求失败：${err?.message || String(err)}` };
    }
  }

  async function connectGhCli({ conversationId = '', workspaceDir = '' } = {}) {
    const gh = await detectGhCli();
    if (!gh.available || !gh.loggedIn) {
      return { error: '未检测到已登录的本机 gh CLI，请改用 OAuth 设备流或粘贴 Token。' };
    }
    const r = await callGhCliApi('/user');
    if (!r.ok) {
      return { error: r.error || `gh api /user 失败（HTTP ${r.status}）` };
    }
    let user;
    try {
      user = JSON.parse(r.bodyText);
    } catch {
      return { error: '读取 GitHub 用户信息失败' };
    }
    const prev = readAuth() || {};
    const now = new Date().toISOString();
    writeAuth({
      kind: 'gh-cli',
      login: user.login || gh.login,
      avatarUrl: user.avatar_url || null,
      displayName: user.name || null,
      scopes: ['repo', 'gist', 'read:org', 'workflow'],
      connectedAt: now,
      lastVerifiedAt: now,
      ...(prev.clientId ? { clientId: prev.clientId } : {}),
    });
    const cid = normalizeConversationId(conversationId);
    if (cid) setSessionEnabledState(cid, true);
    return buildCardPayload({ includeRepos: true, refreshRepos: true, conversationId: cid, workspaceDir, strictSession: Boolean(cid) });
  }

  async function startDeviceFlow(clientIdRaw, scopesRaw) {
    const clientId = String(clientIdRaw || '').trim();
    if (!CLIENT_ID_RE.test(clientId)) {
      return {
        error: 'Client ID 格式不正确。请填写 GitHub OAuth App 的 Client ID（如新版 Ov23… 或 20 位十六进制），或 GitHub App 的 Iv1.xxx Client ID。',
      };
    }
    const scopes = String(scopesRaw || '').trim() || DEFAULT_SCOPES;
    if (scopes.length > 200 || !SCOPE_RE.test(scopes)) {
      return { error: 'scopes 格式不正确（仅允许字母、数字、冒号、逗号与空格）' };
    }
    const body = new URLSearchParams({ client_id: clientId, scope: scopes }).toString();
    try {
      const res = await githubRequest(
        DEVICE_CODE_URL,
        {
          method: 'POST',
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/x-www-form-urlencoded',
            'User-Agent': USER_AGENT,
          },
          body,
        },
        netConfig(),
      );
      const data = await res.json().catch(() => null);
      if (!res.ok || !data || typeof data.device_code !== 'string') {
        return {
          error: data?.error_description || data?.message || `GitHub 拒绝了该 Client ID（HTTP ${res.status}）`,
        };
      }
      const prev = readAuth() || {};
      writeAuth({ ...prev, clientId });
      return {
        userCode: data.user_code,
        verificationUri: data.verification_uri,
        deviceCode: data.device_code,
        expiresIn: typeof data.expires_in === 'number' ? data.expires_in : 900,
        interval: Math.max(1, typeof data.interval === 'number' ? data.interval : 5),
        clientId,
      };
    } catch (err) {
      return { error: `无法连接 github.com：${err?.message || String(err)}` };
    }
  }

  async function pollDeviceFlow(clientIdRaw, deviceCodeRaw, { conversationId = '', workspaceDir = '' } = {}) {
    const clientId = String(clientIdRaw || '').trim();
    const deviceCode = String(deviceCodeRaw || '').trim();
    if (!clientId || !deviceCode) {
      return { status: 'error', message: '缺少设备流参数，请重新开始连接' };
    }
    const body = new URLSearchParams({
      client_id: clientId,
      device_code: deviceCode,
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    }).toString();
    try {
      const res = await githubRequest(
        ACCESS_TOKEN_URL,
        {
          method: 'POST',
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/x-www-form-urlencoded',
            'User-Agent': USER_AGENT,
          },
          body,
        },
        netConfig(),
      );
      const data = await res.json().catch(() => null);
      if (data && typeof data.access_token === 'string' && data.access_token.length > 0) {
        const uRes = await apiUser(data.access_token);
        if (!uRes.user) {
          return { status: 'error', message: uRes.message || '授权成功，但读取账号信息失败，请重试' };
        }
        const scopes =
          typeof data.scope === 'string'
            ? data.scope
                .split(',')
                .map((s) => s.trim())
                .filter(Boolean)
            : uRes.scopes || [];
        const now = new Date().toISOString();
        writeAuth({
          kind: 'oauth',
          token: data.access_token,
          login: uRes.user.login,
          avatarUrl: uRes.user.avatar_url ?? null,
          displayName: uRes.user.name ?? null,
          scopes,
          connectedAt: now,
          lastVerifiedAt: now,
          clientId,
        });
        const cid = normalizeConversationId(conversationId);
        if (cid) setSessionEnabledState(cid, true);
        const card = await buildCardPayload({ includeRepos: true, refreshRepos: true, conversationId: cid, workspaceDir, strictSession: Boolean(cid) });
        return { status: 'authorized', user: { login: uRes.user.login, avatarUrl: uRes.user.avatar_url ?? null, name: uRes.user.name ?? null, scopes }, card };
      }
      const code = data?.error ?? '';
      if (code === 'authorization_pending') return { status: 'pending' };
      if (code === 'slow_down') return { status: 'pending', slowDown: true };
      if (code === 'expired_token') return { status: 'expired', message: '验证码已过期，请重新开始连接' };
      if (code === 'access_denied') return { status: 'denied', message: '授权已被拒绝或取消' };
      return { status: 'error', message: data?.error_description || code || `GitHub 返回 HTTP ${res.status}` };
    } catch (err) {
      // Match upstream resilience: transient network blips during polling must NOT abort the 15-minute device code!
      return { status: 'pending', transientError: `网络抖动重试中：${err?.message || String(err)}` };
    }
  }

  async function savePat(rawToken, { conversationId = '', workspaceDir = '' } = {}) {
    let token = String(rawToken || '').trim();
    if ((token.startsWith('"') && token.endsWith('"')) || (token.startsWith("'") && token.endsWith("'"))) {
      token = token.slice(1, -1).trim();
    }
    if (token.length < 10 || token.length > 400) {
      return { error: '请填写有效的 Personal Access Token（如 ghp_… 或 github_pat_…）' };
    }

    let last = null;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const result = await apiUser(token);
      if (result.user !== undefined) {
        const now = new Date().toISOString();
        const prev = readAuth() || {};
        writeAuth({
          kind: 'pat',
          fineGrained: token.startsWith('github_pat_'),
          token,
          login: result.user.login,
          avatarUrl: result.user.avatar_url ?? null,
          displayName: result.user.name ?? null,
          scopes: result.scopes || [],
          connectedAt: now,
          lastVerifiedAt: now,
          ...(prev.clientId ? { clientId: prev.clientId } : {}),
        });
        const cid = normalizeConversationId(conversationId);
        if (cid) setSessionEnabledState(cid, true);
        return buildCardPayload({ includeRepos: true, refreshRepos: true, conversationId: cid, workspaceDir, strictSession: Boolean(cid) });
      }
      last = result;
      if (attempt === 1 && (result.status === 0 || result.status >= 500 || result.status === 403)) {
        await sleep(600);
        continue;
      }
      break;
    }
    return { error: last?.message ?? 'Token 无效，请检查后重试' };
  }

  async function enableSession({ conversationId = '', workspaceDir = '', gitOriginRepo = '' } = {}) {
    const auth = readAuth();
    if (!isConnectedAuth(auth)) {
      return { error: '本机尚未保存 GitHub 账号授权，请先完成一次登录。' };
    }
    const cid = normalizeConversationId(conversationId);
    if (cid) {
      setSessionEnabledState(cid, true);
    }
    return buildCardPayload({ includeRepos: true, conversationId: cid, workspaceDir, gitOriginRepo, strictSession: Boolean(cid) });
  }

  async function disableSession({ conversationId = '', workspaceDir = '', gitOriginRepo = '' } = {}) {
    const cid = normalizeConversationId(conversationId);
    if (cid) {
      setSessionEnabledState(cid, false);
    }
    return buildCardPayload({ includeRepos: false, conversationId: cid, workspaceDir, gitOriginRepo, strictSession: Boolean(cid) });
  }

  async function disconnect({ conversationId = '' } = {}) {
    const remembered = readAuth()?.clientId;
    const kept = typeof remembered === 'string' && remembered !== '' ? remembered : null;
    writeAuth(kept ? { clientId: kept, disconnectedExplicitly: true } : null);
    // Also disable all active session flags on full account logout
    const cur = readState();
    const clearedSessions = {};
    for (const [k, v] of Object.entries(cur.sessions || {})) {
      clearedSessions[k] = { ...v, enabled: false };
    }
    writeState({ sessions: clearedSessions });
    const cid = normalizeConversationId(conversationId);
    return buildCardPayload({ includeRepos: false, conversationId: cid, strictSession: Boolean(cid) });
  }

  async function listRepos({ refresh = false, query = '' } = {}) {
    const auth = readAuth();
    if (!isConnectedAuth(auth)) return [];
    const now = Date.now();
    if (!refresh && reposCache.login === auth.login && reposCache.items.length > 0 && now - reposCache.at < 60_000) {
      return filterRepos(reposCache.items, query);
    }
    const r = await rawApiCall(
      '/user/repos?per_page=100&sort=pushed&affiliation=owner,collaborator,organization_member',
      { maxBodyChars: 500_000 },
    );
    if (!r.ok || !r.body) return filterRepos(reposCache.items, query);
    try {
      const arr = JSON.parse(r.body);
      if (!Array.isArray(arr)) return [];
      const mapped = arr.map((repo) => ({
        fullName: repo.full_name,
        name: repo.name,
        owner: repo.owner?.login || '',
        private: Boolean(repo.private),
        defaultBranch: repo.default_branch || 'main',
        description: repo.description || '',
        pushedAt: repo.pushed_at || '',
        htmlUrl: repo.html_url || `https://github.com/${repo.full_name}`,
        openIssuesCount: repo.open_issues_count ?? 0,
      }));
      reposCache = { at: now, login: auth.login || '', items: mapped };
      return filterRepos(mapped, query);
    } catch {
      return [];
    }
  }

  function filterRepos(items, query) {
    const kw = String(query || '').trim().toLowerCase();
    if (!kw) return items;
    return items.filter(
      (i) => i.fullName.toLowerCase().includes(kw) || (i.description && i.description.toLowerCase().includes(kw)),
    );
  }

  async function listBranches(repoFullName, defaultBranch = 'main') {
    if (!REPO_FULL_RE.test(repoFullName)) return [defaultBranch];
    const now = Date.now();
    const cached = branchesCache.get(repoFullName);
    if (cached && now - cached.at < 60_000) return cached.items;
    const r = await rawApiCall(`/repos/${repoFullName}/branches?per_page=100`, { maxBodyChars: 200_000 });
    if (!r.ok || !r.body) return [defaultBranch];
    try {
      const arr = JSON.parse(r.body);
      if (!Array.isArray(arr) || arr.length === 0) return [defaultBranch];
      const names = arr.map((b) => b.name).filter(Boolean);
      const sorted = [
        ...(names.includes(defaultBranch) ? [defaultBranch] : []),
        ...names.filter((n) => n !== defaultBranch),
      ];
      branchesCache.set(repoFullName, { at: now, items: sorted });
      return sorted;
    } catch {
      return [defaultBranch];
    }
  }

  async function selectRepo(repoFullName, branch = '', options = {}) {
    const cleanRepo = String(repoFullName || '').trim();
    if (!REPO_FULL_RE.test(cleanRepo)) {
      return { error: `仓库格式应为 owner/repo，收到：${cleanRepo || '(空)'}` };
    }
    const conversationId = normalizeConversationId(options?.conversationId);
    const workspaceDir = options?.workspaceDir || '';
    const repos = await listRepos();
    const matched = repos.find((r) => r.fullName.toLowerCase() === cleanRepo.toLowerCase());
    const canonicalRepo = matched ? matched.fullName : cleanRepo;
    const defBranch = matched?.defaultBranch || 'main';
    const branches = await listBranches(canonicalRepo, defBranch);
    const chosenBranch = branch && branches.includes(branch) ? branch : branch || branches[0] || defBranch;

    persistRepoSelection(conversationId, canonicalRepo, chosenBranch);

    return buildCardPayload({ includeRepos: true, conversationId, workspaceDir });
  }

  /**
   * Fetch open PRs, open Issues, and recent Actions workflow runs for the workbench & inline overview.
   */
  async function fetchRepoOverview(repoFullName = '', { force = false, conversationId = '' } = {}) {
    const st = readState();
    const resolved = resolveTargetSelection(st, conversationId);
    const targetRepo = (repoFullName || resolved.selectedRepo || '').trim();
    if (!REPO_FULL_RE.test(targetRepo)) {
      return { ok: false, repo: '', pulls: [], issues: [], runs: [] };
    }
    const auth = readAuth();
    if (!isConnectedAuth(auth)) {
      return { ok: false, repo: targetRepo, pulls: [], issues: [], runs: [] };
    }
    const now = Date.now();
    const cached = overviewCache.get(targetRepo);
    if (!force && cached && now - cached.at < 45_000) {
      return cached.data;
    }

    const [pullsRes, issuesRes, runsRes] = await Promise.all([
      rawApiCall(`/repos/${targetRepo}/pulls?state=open&per_page=8&sort=updated`, { maxBodyChars: 120_000 }),
      rawApiCall(`/repos/${targetRepo}/issues?state=open&per_page=12&sort=updated`, { maxBodyChars: 120_000 }),
      rawApiCall(`/repos/${targetRepo}/actions/runs?per_page=5`, { maxBodyChars: 120_000 }),
    ]);

    const parseArr = (res) => {
      if (!res.ok || !res.body) return [];
      try {
        const j = JSON.parse(res.body);
        return Array.isArray(j) ? j : [];
      } catch {
        return [];
      }
    };

    const pulls = parseArr(pullsRes).map((pr) => ({
      number: pr.number,
      title: pr.title || '',
      author: pr.user?.login || '',
      head: pr.head?.ref || '',
      base: pr.base?.ref || '',
      draft: Boolean(pr.draft),
      updatedAt: pr.updated_at || '',
      url: pr.html_url || '',
    }));

    const issues = parseArr(issuesRes)
      .filter((it) => !it.pull_request)
      .slice(0, 8)
      .map((it) => ({
        number: it.number,
        title: it.title || '',
        author: it.user?.login || '',
        comments: it.comments ?? 0,
        labels: Array.isArray(it.labels) ? it.labels.map((l) => l.name).filter(Boolean).slice(0, 3) : [],
        updatedAt: it.updated_at || '',
        url: it.html_url || '',
      }));

    let runs = [];
    if (runsRes.ok && runsRes.body) {
      try {
        const parsedRuns = JSON.parse(runsRes.body)?.workflow_runs;
        if (Array.isArray(parsedRuns)) {
          runs = parsedRuns.slice(0, 5).map((r) => ({
            id: r.id,
            name: r.name || r.display_title || 'Workflow',
            status: r.status || '',
            conclusion: r.conclusion || '',
            branch: r.head_branch || '',
            updatedAt: r.updated_at || '',
            url: r.html_url || '',
          }));
        }
      } catch {
        /* ignore */
      }
    }

    const data = { ok: true, repo: targetRepo, pulls, issues, runs, fetchedAt: new Date().toISOString() };
    overviewCache.set(targetRepo, { at: now, data });
    return data;
  }

  async function unselectRepo({ conversationId = '', workspaceDir = '' } = {}) {
    clearRepoSelection(conversationId);
    return buildCardPayload({ includeRepos: true, conversationId, workspaceDir, strictSession: true });
  }

  async function buildCardPayload({
    includeRepos = true,
    refreshRepos = false,
    verifyOnline = false,
    includeOverview = false,
    workspaceDir = '',
    gitOriginRepo = '',
    conversationId = '',
    strictSession = false,
    preselectRepo = '',
    preselectBranch = '',
  } = {}) {
    let verifyResult = null;
    if (verifyOnline) {
      verifyResult = await verifyAuth();
    }

    const cid = normalizeConversationId(conversationId);
    const auth = readAuth();
    const gh = await detectGhCli();
    const netDiag = await diagnoseNetwork(netConfig(), dir);
    const gitAhead = await detectLocalGitAhead(workspaceDir);
    const detectedRemoteRepo = gitAhead?.remoteRepo || gitOriginRepo || '';
    const hasAccountAuth = isConnectedAuth(auth);
    const st = readState();
    const initialTarget = resolveTargetSelection(st, cid, detectedRemoteRepo, { strictSession });
    // Session-scoped connection: when scoped to a session (or strict UI mode), only report connected=true
    // if THIS session has been enabled! Saved credentials stay ready in `accountSaved` for 1-click activation.
    const connected = (cid || strictSession) ? Boolean(hasAccountAuth && initialTarget.enabled) : hasAccountAuth;

    if (!connected) {
      return {
        connected: false,
        accountSaved: hasAccountAuth,
        savedLogin: hasAccountAuth ? auth.login || '' : '',
        savedAvatarUrl: hasAccountAuth ? auth.avatarUrl || null : null,
        savedKind: hasAccountAuth ? auth.kind || 'oauth' : null,
        suggestedWorkspaceRepo: initialTarget.suggestedWorkspaceRepo || '',
        invalidated: Boolean(verifyResult?.invalidated),
        message: verifyResult?.message || null,
        clientId: auth?.clientId || verifyResult?.clientId || '',
        ghCliAvailable: gh.available && gh.loggedIn,
        ghCliLogin: gh.login || '',
        conversationId: cid,
        repoScope: 'none',
        selectedRepo: '',
        selectedBranch: 'main',
        recentRepos: initialTarget.recentRepos,
        repos: [],
        branches: [],
        network: netDiag,
        gitAhead,
        settings: { proxy: st.proxy, noProxy: st.noProxy, cdpEnabled: st.cdpEnabled, cdpAutoPrompt: st.cdpAutoPrompt },
      };
    }

    const repos = includeRepos ? await listRepos({ refresh: refreshRepos }) : [];
    // Never auto-pick repos[0] into a session that has no workspace remote and no manual selection!
    const selectedRepo = preselectRepo || initialTarget.selectedRepo || '';
    const defaultBranch = repos.find((r) => r.fullName === selectedRepo)?.defaultBranch || 'main';
    const branches = selectedRepo ? await listBranches(selectedRepo, defaultBranch) : [defaultBranch];
    let selectedBranch =
      preselectBranch ||
      (initialTarget.scope === 'workspace' ? branches[0] || defaultBranch : initialTarget.selectedBranch) ||
      branches[0] ||
      defaultBranch;
    if (selectedRepo && branches.length > 0 && !branches.includes(selectedBranch)) {
      selectedBranch = branches[0];
    }

    if (preselectRepo && selectedRepo) {
      persistRepoSelection(cid, selectedRepo, selectedBranch);
    }

    const finalState = readState();
    const finalTarget = resolveTargetSelection(finalState, cid, detectedRemoteRepo, { strictSession });
    const effectiveRepo = finalTarget.selectedRepo || '';
    const effectiveBranch = effectiveRepo
      ? finalTarget.scope === 'workspace'
        ? selectedBranch
        : finalTarget.selectedBranch
      : 'main';
    const quickRepos =
      finalTarget.recentRepos.length > 0 ? finalTarget.recentRepos : repos.slice(0, 4).map((r) => r.fullName);

    const overview = includeOverview && effectiveRepo
      ? await fetchRepoOverview(effectiveRepo, { force: refreshRepos, conversationId: cid })
      : null;

    return {
      connected: true,
      verified: verifyResult ? verifyResult.verified : true,
      message: verifyResult?.message || null,
      login: auth.login || '',
      avatarUrl: auth.avatarUrl || null,
      name: auth.displayName || null,
      kind: auth.kind || 'oauth',
      fineGrained: Boolean(auth.fineGrained),
      inheritedFromDsh: Boolean(auth.inheritedFromDsh),
      scopes: Array.isArray(auth.scopes) ? auth.scopes : [],
      connectedAt: auth.connectedAt || null,
      lastVerifiedAt: auth.lastVerifiedAt || null,
      clientId: auth.clientId || '',
      ghCliAvailable: gh.available && gh.loggedIn,
      ghCliLogin: gh.login || '',
      conversationId: cid,
      accountSaved: true,
      suggestedWorkspaceRepo: finalTarget.suggestedWorkspaceRepo || '',
      repoScope: finalTarget.scope,
      selectedRepo: effectiveRepo,
      selectedBranch: effectiveBranch,
      recentRepos: quickRepos.slice(0, 4),
      repos: repos.slice(0, 80),
      branches,
      overview,
      network: netDiag,
      gitAhead,
      settings: {
        proxy: finalState.proxy,
        noProxy: finalState.noProxy,
        cdpEnabled: finalState.cdpEnabled,
        cdpAutoPrompt: finalState.cdpAutoPrompt,
      },
    };
  }

  /**
   * Model-facing `github_api` execution with strict path + query allowlist & `{repo}` expansion.
   */
  async function executeGithubApi({
    method = 'GET',
    path: reqPath = '',
    body = undefined,
    maxBodyChars = DEFAULT_MAX_BODY_CHARS,
    signal = undefined,
    conversationId = '',
  } = {}) {
    const METHODS = ['GET', 'POST', 'PATCH', 'PUT', 'DELETE'];
    const m = String(method || '').toUpperCase();
    if (!METHODS.includes(m)) {
      return { ok: false, status: 400, error: `不支持的 method：${String(method ?? '')}（可用：${METHODS.join(', ')}）` };
    }

    const st = readState();
    const cid = normalizeConversationId(conversationId);
    const resolved = resolveTargetSelection(st, cid);
    if (cid && isConnectedAuth(readAuth()) && !resolved.enabled) {
      return {
        ok: false,
        status: 401,
        error: '当前会话尚未开启 GitHub 连接。请点击输入框左下角 GitHub 按钮（或右侧 GitHub 工作台）一键为当前会话启用连接，再让我继续。',
      };
    }
    let requestedPath = String(reqPath || '').trim();
    if (requestedPath.includes('{repo}')) {
      if (!resolved.selectedRepo || !REPO_FULL_RE.test(resolved.selectedRepo)) {
        return {
          ok: false,
          status: 400,
          error: '当前会话尚未锁定默认仓库，请先调用 github_connect_card 选择仓库或在 path 中显式指定 owner/repo。',
        };
      }
      requestedPath = requestedPath.replaceAll('{repo}', resolved.selectedRepo);
    }

    const queryAt = requestedPath.indexOf('?');
    const apiPath = queryAt === -1 ? requestedPath : requestedPath.slice(0, queryAt);
    const apiQuery = queryAt === -1 ? '' : requestedPath.slice(queryAt + 1);

    if (!/^\/[A-Za-z0-9\-._~/%]*$/.test(apiPath)) {
      return { ok: false, status: 400, error: `非法 API 路径：${requestedPath === '' ? '(空)' : requestedPath}` };
    }
    if (apiPath.includes('..')) {
      return { ok: false, status: 400, error: `非法 API 路径（不允许 .. 片段）：${requestedPath}` };
    }
    if (apiQuery !== '' && !/^[A-Za-z0-9\-._~%&=+,:;@!$'()*/]*$/.test(apiQuery)) {
      return {
        ok: false,
        status: 400,
        error: `非法的查询参数：${requestedPath}（只允许 URL 安全字符，不能包含空白、尖括号或 #）`,
      };
    }

    let url;
    try {
      url = new URL(`${API_BASE}${apiPath}${apiQuery === '' ? '' : `?${apiQuery}`}`);
    } catch {
      return { ok: false, status: 400, error: `非法 API 地址：${requestedPath}` };
    }
    if (url.origin !== API_BASE) {
      return { ok: false, status: 400, error: `目标地址必须位于 ${API_BASE}：${requestedPath}` };
    }

    const normalized = apiQuery ? `${apiPath}?${apiQuery}` : apiPath;
    return rawApiCall(normalized, { method: m, body, maxBodyChars, signal });
  }

  function updateSettings(patch = {}) {
    const clean = {};
    if (typeof patch.proxy === 'string') clean.proxy = patch.proxy.trim() || 'auto';
    if (Array.isArray(patch.noProxy)) clean.noProxy = patch.noProxy.map(String);
    else if (typeof patch.noProxy === 'string') {
      clean.noProxy = patch.noProxy
        .split(/[,\s]+/)
        .map((s) => s.trim())
        .filter(Boolean);
    }
    if (typeof patch.cdpEnabled === 'boolean') clean.cdpEnabled = patch.cdpEnabled;
    if (typeof patch.cdpAutoPrompt === 'boolean') clean.cdpAutoPrompt = patch.cdpAutoPrompt;
    return writeState(clean);
  }

  function getStatusSummary({ conversationId = '' } = {}) {
    const auth = readAuth();
    const st = readState();
    const cid = normalizeConversationId(conversationId);
    const resolved = resolveTargetSelection(st, cid);
    const hasAccountAuth = isConnectedAuth(auth);
    const connected = cid ? Boolean(hasAccountAuth && resolved.enabled) : hasAccountAuth;
    return {
      connected,
      accountSaved: hasAccountAuth,
      savedLogin: hasAccountAuth ? auth.login : null,
      login: connected ? auth.login : null,
      kind: connected ? auth.kind : null,
      lastVerifiedAt: connected ? auth.lastVerifiedAt || null : null,
      conversationId: resolved.conversationId || null,
      repoScope: resolved.scope,
      selectedRepo: resolved.selectedRepo || null,
      selectedBranch: resolved.selectedRepo ? resolved.selectedBranch || 'main' : null,
      recentRepos: resolved.recentRepos,
      proxy: st.proxy,
      nativeIntegrationHint: resolved.selectedRepo
        ? `REST API 用 github_api (/repos/${resolved.selectedRepo}/...)；本地克隆/推送与受限 CLI 用原生 git 及 gh -R ${resolved.selectedRepo}（遵循 permissioned-github）。`
        : null,
    };
  }

  return {
    dataDir: dir,
    verifyAuth,
    connectGhCli,
    startDeviceFlow,
    pollDeviceFlow,
    savePat,
    enableSession,
    disableSession,
    disconnect,
    listRepos,
    listBranches,
    selectRepo,
    unselectRepo,
    fetchRepoOverview,
    buildCardPayload,
    executeGithubApi,
    updateSettings,
    getStatusSummary,
  };
}
