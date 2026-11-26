/**
 * agy-connect — Optional zero-dependency local CDP bridge.
 *
 * Attaches `composer-overlay.js` (1:1 bottom-left GitHub trigger button + floating connect popover)
 * to active Antigravity Desktop windows whenever a local DevTools port is available.
 * Safely idles with 0 errors when CDP is not enabled.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { buildComposerOverlaySource } from './composer-overlay.js';

const BINDING_NAME = '__agyGithubConnectAction';

export function resolveDevToolsPortFile(overridePath = '') {
  if (overridePath) return path.resolve(overridePath);
  if (process.env.AGY_DEVTOOLS_PORT_FILE) return path.resolve(process.env.AGY_DEVTOOLS_PORT_FILE);
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'Antigravity', 'DevToolsActivePort');
  }
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    return path.join(appData, 'Antigravity', 'DevToolsActivePort');
  }
  const xdg = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(xdg, 'Antigravity', 'DevToolsActivePort');
}

export function readDevToolsPort(portFile = '') {
  if (process.env.AGY_CDP_PORT) {
    const p = Number(process.env.AGY_CDP_PORT);
    if (Number.isInteger(p) && p > 0 && p < 65536) {
      return { ok: true, port: p, source: 'env' };
    }
  }
  const file = resolveDevToolsPortFile(portFile);
  try {
    if (!fs.existsSync(file)) return { ok: false, state: 'missing', file };
    const lines = fs.readFileSync(file, 'utf8').trim().split(/\r?\n/);
    const port = Number(lines[0]);
    if (!Number.isInteger(port) || port <= 0) return { ok: false, state: 'invalid', file };
    return { ok: true, port, source: 'portfile', file };
  } catch (err) {
    return { ok: false, state: 'error', file, error: err?.message || String(err) };
  }
}

export function isAntigravityPageTarget(target) {
  if (!target || target.type !== 'page' || !target.webSocketDebuggerUrl) return false;
  try {
    const url = new URL(target.url || '');
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return false;
    if (url.protocol === 'devtools:' || url.protocol === 'chrome-extension:') return false;
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

export function openExternalUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || ''));
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
  const href = parsed.toString();
  if (process.platform === 'darwin') {
    execFile('open', [href], () => {});
  } else if (process.platform === 'win32') {
    execFile('cmd', ['/c', 'start', '', href], { windowsHide: true }, () => {});
  } else {
    execFile('xdg-open', [href], () => {});
  }
  return true;
}

class CdpPageClient {
  constructor(wsUrl, { onBindingCalled, onClose }) {
    this.wsUrl = wsUrl;
    this.onBindingCalled = onBindingCalled;
    this.onClose = onClose;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.closed = false;
  }

  async connect() {
    if (typeof globalThis.WebSocket !== 'function') {
      throw new Error('Node >= 22 WebSocket required for CDP overlay');
    }
    return new Promise((resolve, reject) => {
      const ws = new globalThis.WebSocket(this.wsUrl);
      this.ws = ws;
      const timer = setTimeout(() => {
        try { ws.close(); } catch {}
        reject(new Error('CDP WebSocket timeout'));
      }, 4000);

      ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolve(this);
      });
      ws.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new Error('CDP WebSocket error'));
      });
      ws.addEventListener('close', () => {
        this.closed = true;
        for (const { reject: rej, t } of this.pending.values()) {
          clearTimeout(t);
          rej(new Error('CDP WebSocket closed'));
        }
        this.pending.clear();
        this.onClose?.();
      });
      ws.addEventListener('message', (evt) => {
        let msg;
        try {
          msg = JSON.parse(String(evt.data || ''));
        } catch {
          return;
        }
        if (msg.id && this.pending.has(msg.id)) {
          const { resolve: res, reject: rej, t } = this.pending.get(msg.id);
          clearTimeout(t);
          this.pending.delete(msg.id);
          if (msg.error) rej(new Error(msg.error.message || 'CDP error'));
          else res(msg.result);
        } else if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === BINDING_NAME) {
          this.onBindingCalled?.(msg.params.payload, this);
        }
      });
    });
  }

  send(method, params = {}) {
    if (this.closed || !this.ws || this.ws.readyState !== 1) {
      return Promise.reject(new Error('CDP not ready'));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} timeout`));
      }, 6000);
      this.pending.set(id, { resolve, reject, t });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close() {
    this.closed = true;
    try { this.ws?.close?.(); } catch {}
  }
}

export function createGithubCdpBridge({
  manager,
  getWorkspaceDir = () => '',
  resolveSessionContext = null,
  portFile = '',
  pollMs = 4500,
} = {}) {
  const ownerId = Date.now();
  const attached = new Map();
  let timer = null;
  let stopped = false;
  let enabled = true;
  let state = 'idle'; // idle | inactive | connected | unreachable
  let activePort = 0;
  let lastError = '';

  async function sessionCtx(cid = '') {
    if (typeof resolveSessionContext === 'function') {
      try {
        const ctx = await resolveSessionContext(cid);
        if (ctx && typeof ctx === 'object') return ctx;
      } catch {
        /* ignore */
      }
    }
    return { workspaceDir: cid ? '' : getWorkspaceDir(), gitOriginRepo: '' };
  }

  async function broadcastState() {
    if (attached.size === 0) return;
    // Always ask each attached window to refresh for its own active /c/<conversationId> route
    // so Session A and Session B never share or overwrite each other's capsule!
    const expr = 'globalThis.__agyGithubConnectOverlay?.refreshActiveSession?.()';
    for (const client of attached.values()) {
      void client.send('Runtime.evaluate', { expression: expr }).catch(() => {});
    }
  }

  async function handleAction(rawPayload, client) {
    let payload;
    try {
      payload = JSON.parse(rawPayload);
    } catch {
      return;
    }
    const { reqId, action } = payload;
    const reply = (result, errStr = null) =>
      client
        .send('Runtime.evaluate', {
          expression: `globalThis.__agyGithubConnectOverlay?.resolveCall(${Number(reqId)}, ${JSON.stringify(result ?? null)}, ${JSON.stringify(errStr)})`,
        })
        .catch(() => {});

    const cid = String(payload.conversationId || '').trim();
    const ctx = await sessionCtx(cid);
    try {
      if (action === 'getState') {
        const res = await manager.buildCardPayload({
          includeRepos: true,
          verifyOnline: Boolean(payload.verifyOnline),
          workspaceDir: ctx.workspaceDir || '',
          gitOriginRepo: ctx.gitOriginRepo || '',
          conversationId: cid,
          strictSession: true,
        });
        await reply(res);
      } else if (action === 'connectGhCli') {
        const res = await manager.connectGhCli({ conversationId: cid, workspaceDir: ctx.workspaceDir || '' });
        await reply(res);
        if (!res?.error) void broadcastState();
      } else if (action === 'deviceStart') {
        const res = await manager.startDeviceFlow(payload.clientId, payload.scopes);
        await reply(res);
      } else if (action === 'devicePoll') {
        const res = await manager.pollDeviceFlow(payload.clientId, payload.deviceCode, {
          conversationId: cid,
          workspaceDir: ctx.workspaceDir || '',
        });
        await reply(res);
        if (res?.status === 'authorized' && res.card) void broadcastState();
      } else if (action === 'savePat') {
        const res = await manager.savePat(payload.token, { conversationId: cid, workspaceDir: ctx.workspaceDir || '' });
        await reply(res);
        if (!res?.error) void broadcastState();
      } else if (action === 'enableSession') {
        const res = await manager.enableSession({
          conversationId: cid,
          workspaceDir: ctx.workspaceDir || '',
          gitOriginRepo: ctx.gitOriginRepo || '',
        });
        await reply(res);
        if (!res?.error) void broadcastState();
      } else if (action === 'disableSession') {
        const res = await manager.disableSession({
          conversationId: cid,
          workspaceDir: ctx.workspaceDir || '',
          gitOriginRepo: ctx.gitOriginRepo || '',
        });
        await reply(res);
        void broadcastState();
      } else if (action === 'disconnect') {
        const res = await manager.disconnect({ conversationId: cid });
        await reply(res);
        void broadcastState();
      } else if (action === 'selectRepo') {
        const res = await manager.selectRepo(payload.repo, payload.branch || '', {
          conversationId: cid,
          workspaceDir: ctx.workspaceDir || '',
        });
        await reply(res);
        if (!res?.error) void broadcastState();
      } else if (action === 'unselectRepo') {
        const res = await manager.unselectRepo({
          conversationId: cid,
          workspaceDir: ctx.workspaceDir || '',
        });
        await reply(res);
        void broadcastState();
      } else if (action === 'openExternal') {
        openExternalUrl(payload.url);
        await reply({ ok: true });
      } else {
        await reply(null, `Unknown action: ${action}`);
      }
    } catch (err) {
      await reply(null, err?.message || '操作失败');
    }
  }

  async function injectOverlay(client) {
    await client.send('Runtime.enable');
    await client.send('Runtime.addBinding', { name: BINDING_NAME });
    // Start with empty selectedRepo until the client resolves its own /c/<conversationId>
    const initialState = { connected: false, selectedRepo: '', repos: [], branches: ['main'], recentRepos: [] };
    const source = buildComposerOverlaySource({
      ownerId,
      platform: process.platform,
      initialState,
    });
    await client.send('Runtime.evaluate', { expression: source });
    await client.send('Runtime.evaluate', { expression: 'globalThis.__agyGithubConnectOverlay?.refreshActiveSession?.()' }).catch(() => {});
  }

  async function pollOnce() {
    if (stopped || !enabled) return;
    const portInfo = readDevToolsPort(portFile);
    const candidatePorts = portInfo.ok
      ? portInfo.source === 'env'
        ? [portInfo.port]
        : portInfo.port === 9222
          ? [9222]
          : [portInfo.port, 9222]
      : [9222];

    let foundTargets = null;
    let foundPort = 0;
    let connectErr = '';
    for (const p of candidatePorts) {
      try {
        const res = await fetch(`http://127.0.0.1:${p}/json/list`, {
          signal: AbortSignal.timeout(1400),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const list = await res.json();
        foundTargets = Array.isArray(list) ? list : [];
        foundPort = p;
        break;
      } catch (err) {
        connectErr = err?.message || '未开启本地调试端口';
      }
    }

    if (!foundTargets) {
      state = portInfo.ok ? 'unreachable' : 'inactive';
      activePort = 0;
      lastError = portInfo.ok ? connectErr : '';
      return;
    }

    activePort = foundPort;
    const pageTargets = foundTargets.filter(isAntigravityPageTarget);
    for (const t of pageTargets) {
      if (!attached.has(t.id)) {
        try {
          const client = new CdpPageClient(t.webSocketDebuggerUrl, {
            onBindingCalled: (raw, c) => void handleAction(raw, c),
            onClose: () => attached.delete(t.id),
          });
          await client.connect();
          attached.set(t.id, client);
          await injectOverlay(client);
        } catch {
          /* skip unreachable target */
        }
      } else {
        const existing = attached.get(t.id);
        const check = await existing
          .send('Runtime.evaluate', {
            expression: `Boolean(globalThis.__agyGithubConnectOverlay && globalThis.__agyGithubConnectOverlay.ownerId === ${ownerId})`,
            returnByValue: true,
          })
          .catch(() => null);
        if (check && check.result?.value === false) {
          await injectOverlay(existing).catch(() => {});
        }
      }
    }

    state = attached.size > 0 ? 'connected' : 'inactive';
    if (state === 'connected') lastError = '';
  }

  function start() {
    stopped = false;
    void pollOnce();
    timer = setInterval(() => void pollOnce(), pollMs);
    timer.unref?.();
  }

  async function stop() {
    stopped = true;
    if (timer) clearInterval(timer);
    timer = null;
    for (const client of attached.values()) {
      await client
        .send('Runtime.evaluate', { expression: 'globalThis.__agyGithubConnectOverlay?.dispose?.()' })
        .catch(() => {});
      client.close();
    }
    attached.clear();
    state = 'idle';
  }

  async function setEnabled(next) {
    enabled = Boolean(next);
    if (!enabled) {
      for (const client of attached.values()) {
        await client
          .send('Runtime.evaluate', { expression: 'globalThis.__agyGithubConnectOverlay?.dispose?.()' })
          .catch(() => {});
        client.close();
      }
      attached.clear();
      state = 'inactive';
    } else {
      await pollOnce();
    }
  }

  function status() {
    return {
      enabled,
      state,
      port: activePort,
      attachedPages: attached.size,
      lastError,
      launchHint:
        process.platform === 'win32'
          ? 'powershell -ExecutionPolicy Bypass -File "$env:USERPROFILE\\.gemini\\config\\plugins\\github-connect\\scripts\\launch-with-cdp.ps1"'
          : 'sh ~/.gemini/config/plugins/github-connect/scripts/launch-with-cdp.sh --restart',
    };
  }

  return { start, stop, pollOnce, setEnabled, broadcastState, status };
}
