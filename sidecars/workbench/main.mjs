import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createGithubManager, readJsonSafe, resolveAppDataDir } from '../../lib/github-core.mjs';
import { createGithubCdpBridge, openExternalUrl } from '../../lib/cdp-bridge.mjs';
import {
  getCdpLauncherStatus,
  installCdpLauncher,
  maybeAutoPromptCdpRecovery,
  relaunchWithCdp,
  revealInFileManager,
} from '../../lib/cdp-keepalive.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..', '..');

function readLocalAsset(filename) {
  return fs.readFileSync(path.join(__dirname, filename), 'utf8');
}

function renderBundledHtml() {
  const rawHtml = readLocalAsset('index.html');
  const css = readLocalAsset('styles.css');
  const js = readLocalAsset('app.js');
  // Inline styles.css & app.js so Electron's custom `plugin://` token gateway never 401s subresources!
  return rawHtml
    .replace('<link rel="stylesheet" href="/styles.css" />', () => `<style>\n${css}\n</style>`)
    .replace('<script src="/app.js"></script>', () => `<script>\n${js}\n</script>`);
}

function cleanWorkspacePath(raw = '') {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (/^file:/i.test(s)) {
    try {
      return fileURLToPath(new URL(s));
    } catch {
      return s.replace(/^file:\/\//i, '');
    }
  }
  return s;
}

export function sameOriginGuard(req) {
  const origin = req.headers?.origin;
  if (origin === undefined || origin === 'null') return true;
  const host = req.headers?.host;
  if (!host) return false;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

function parseGithubRepoSlug(remoteUrl = '') {
  const m = /github\.com[:/]([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\s*$/i.exec(String(remoteUrl || ''));
  return m?.[1] || '';
}

export function createWorkbenchHandlers({
  dataDir = '',
  allowDshFallback = true,
  manager: externalManager = null,
  getDefaultWorkspace = () => '',
  getDefaultConversationId = () => '',
  resolveSessionContext = null,
  getCdpStatus = () => ({ enabled: false, state: 'inactive', attachedPages: 0 }),
  setCdpEnabled = async () => {},
  getLauncherStatus = () => getCdpLauncherStatus(),
  installLauncher = () => installCdpLauncher(),
  revealLauncher = (p) => revealInFileManager(p),
  relaunchCdp = (opts) => relaunchWithCdp({ pluginRoot: PLUGIN_ROOT, dataDir, ...opts }),
  onStateMutated = async () => {},
  startTaskConversation = null,
} = {}) {
  const manager = externalManager || createGithubManager({ dataDir, allowDshFallback });

  async function resolveCtx(overrideRoot = '', overrideConvId = '') {
    const cid = String(overrideConvId || getDefaultConversationId() || '').trim();
    const cleanOverride = cleanWorkspacePath(overrideRoot);
    if (cleanOverride && fs.existsSync(cleanOverride)) {
      return { cid, workspaceDir: cleanOverride, gitOriginRepo: '' };
    }
    if (cid && typeof resolveSessionContext === 'function') {
      try {
        const resolved = await resolveSessionContext(cid);
        if (resolved) return { cid, workspaceDir: resolved.workspaceDir || '', gitOriginRepo: resolved.gitOriginRepo || '' };
      } catch {
        /* ignore */
      }
    }
    const defWs = cleanWorkspacePath(getDefaultWorkspace());
    return { cid, workspaceDir: cid ? defWs : defWs || process.cwd(), gitOriginRepo: '' };
  }

  async function withExtras(card) {
    return {
      ...card,
      cdp: {
        ...getCdpStatus(),
        launcher: getLauncherStatus(),
      },
    };
  }

  return {
    manager,
    async getState(q = {}) {
      const ctx = await resolveCtx(q.workspaceRoot, q.conversationId);
      const card = await manager.buildCardPayload({
        includeRepos: true,
        refreshRepos: q.refresh === '1' || q.refresh === true,
        verifyOnline: q.verify === '1' || q.verify === true,
        includeOverview: q.overview !== '0',
        workspaceDir: ctx.workspaceDir,
        gitOriginRepo: ctx.gitOriginRepo,
        conversationId: ctx.cid,
        strictSession: Boolean(ctx.cid),
      });
      return withExtras(card);
    },
    async verify(body = {}) {
      const ctx = await resolveCtx(body.workspaceRoot, body.conversationId);
      const card = await manager.buildCardPayload({
        includeRepos: true,
        verifyOnline: true,
        includeOverview: true,
        workspaceDir: ctx.workspaceDir,
        gitOriginRepo: ctx.gitOriginRepo,
        conversationId: ctx.cid,
        strictSession: Boolean(ctx.cid),
      });
      await onStateMutated(card);
      return withExtras(card);
    },
    async connectGhCli(body = {}) {
      const ctx = await resolveCtx(body.workspaceRoot, body.conversationId);
      const res = await manager.connectGhCli({ conversationId: ctx.cid, workspaceDir: ctx.workspaceDir });
      if (res?.error) return res;
      await onStateMutated(res);
      return withExtras(res);
    },
    async deviceStart(body = {}) {
      return manager.startDeviceFlow(body.clientId, body.scopes);
    },
    async devicePoll(body = {}) {
      const ctx = await resolveCtx(body.workspaceRoot, body.conversationId);
      const res = await manager.pollDeviceFlow(body.clientId, body.deviceCode, {
        conversationId: ctx.cid,
        workspaceDir: ctx.workspaceDir,
      });
      if (res?.status === 'authorized' && res.card) {
        await onStateMutated(res.card);
        return { ...res, card: await withExtras(res.card) };
      }
      return res;
    },
    async savePat(body = {}) {
      const ctx = await resolveCtx(body.workspaceRoot, body.conversationId);
      const res = await manager.savePat(body.token, { conversationId: ctx.cid, workspaceDir: ctx.workspaceDir });
      if (res?.error) return res;
      await onStateMutated(res);
      return withExtras(res);
    },
    async enableSession(body = {}) {
      const ctx = await resolveCtx(body.workspaceRoot, body.conversationId);
      const res = await manager.enableSession({
        conversationId: ctx.cid,
        workspaceDir: ctx.workspaceDir,
        gitOriginRepo: ctx.gitOriginRepo,
      });
      if (res?.error) return res;
      await onStateMutated(res);
      return withExtras(res);
    },
    async disableSession(body = {}) {
      const ctx = await resolveCtx(body.workspaceRoot, body.conversationId);
      const res = await manager.disableSession({
        conversationId: ctx.cid,
        workspaceDir: ctx.workspaceDir,
        gitOriginRepo: ctx.gitOriginRepo,
      });
      await onStateMutated(res);
      return withExtras(res);
    },
    async disconnect(body = {}) {
      const ctx = await resolveCtx(body.workspaceRoot, body.conversationId);
      const res = await manager.disconnect({ conversationId: ctx.cid });
      await onStateMutated(res);
      return withExtras(res);
    },
    async selectRepo(body = {}) {
      const ctx = await resolveCtx(body.workspaceRoot, body.conversationId);
      const res = await manager.selectRepo(body.repo, body.branch || '', { conversationId: ctx.cid, workspaceDir: ctx.workspaceDir });
      if (res?.error) return res;
      res.overview = await manager.fetchRepoOverview(res.selectedRepo, { force: Boolean(body.refresh), conversationId: ctx.cid });
      res.gitAhead = (await manager.buildCardPayload({ includeRepos: false, workspaceDir: ctx.workspaceDir, conversationId: ctx.cid })).gitAhead;
      await onStateMutated(res);
      return withExtras(res);
    },
    async unselectRepo(body = {}) {
      const ctx = await resolveCtx(body.workspaceRoot, body.conversationId);
      const res = await manager.unselectRepo({ conversationId: ctx.cid, workspaceDir: ctx.workspaceDir });
      await onStateMutated(res);
      return withExtras(res);
    },
    async refreshOverview(q = {}) {
      const cid = String(q.conversationId || getDefaultConversationId() || '').trim();
      return manager.fetchRepoOverview(q.repo || '', { force: true, conversationId: cid });
    },
    async saveSettings(body = {}) {
      const ctx = await resolveCtx(body.workspaceRoot, body.conversationId);
      const next = manager.updateSettings(body);
      if (typeof body.cdpEnabled === 'boolean') {
        await setCdpEnabled(next.cdpEnabled);
      }
      const card = await manager.buildCardPayload({
        includeRepos: true,
        includeOverview: false,
        workspaceDir: ctx.workspaceDir,
        gitOriginRepo: ctx.gitOriginRepo,
        conversationId: ctx.cid,
        strictSession: Boolean(ctx.cid),
      });
      await onStateMutated(card);
      return withExtras(card);
    },
    async startTask(body = {}) {
      const prompt = String(body.prompt || '').trim();
      if (!prompt) return { ok: false, error: '缺少任务指令内容' };
      if (typeof startTaskConversation === 'function') {
        try {
          const launched = await startTaskConversation(prompt);
          return { ok: true, launched: true, ...launched };
        } catch (err) {
          return { ok: false, error: err?.message || '发起会话失败' };
        }
      }
      return { ok: true, launched: false, prompt };
    },
    async openUrl(body = {}) {
      const ok = openExternalUrl(body.url);
      return { ok };
    },
    async cdpRelaunch(body = {}) {
      return relaunchCdp({ port: body?.port || 9222 });
    },
    async cdpInstallLauncher() {
      const launcher = await installLauncher();
      return { ok: Boolean(launcher?.ok), launcher };
    },
    async cdpRevealLauncher() {
      const st = getLauncherStatus();
      return revealLauncher(st?.path || '');
    },
  };
}

export async function loadSidecarSdk() {
  try {
    return await import('sidecar_sdk');
  } catch (primaryErr) {
    const candidates = [];
    if (process.env.NODE_PATH) {
      for (const dir of process.env.NODE_PATH.split(path.delimiter)) {
        if (dir) candidates.push(path.join(dir, 'sidecar_sdk', 'index.mjs'));
      }
    }
    const appDataDir = resolveAppDataDir();
    candidates.push(
      path.join(appDataDir, 'lib', 'node_modules', 'sidecar_sdk', 'index.mjs'),
      path.join(os.homedir(), '.gemini', 'config', 'node_modules', 'sidecar_sdk', 'index.mjs'),
      path.join(os.homedir(), '.gemini', 'antigravity', 'lib', 'node_modules', 'sidecar_sdk', 'index.mjs'),
    );
    for (const entry of candidates) {
      try {
        if (fs.existsSync(entry)) return await import(pathToFileURL(entry).href);
      } catch {
        /* try next */
      }
    }
    throw primaryErr;
  }
}

export function attachHttpRouter(handlers) {
  return async function routeRequest(req, res) {
    const send = (status, data, contentType = 'application/json; charset=utf-8') => {
      const body = typeof data === 'string' ? data : JSON.stringify(data);
      res.writeHead(status, {
        'content-type': contentType,
        'cache-control': 'no-store',
        'content-length': Buffer.byteLength(body),
      });
      res.end(body);
    };

    const readJson = async () => {
      const chunks = [];
      let total = 0;
      for await (const c of req) {
        total += c.length;
        if (total > 65536) throw new Error('请求体过大');
        chunks.push(c);
      }
      if (!chunks.length) return {};
      const txt = Buffer.concat(chunks).toString('utf8').trim();
      return txt ? JSON.parse(txt) : {};
    };

    let url;
    try {
      url = new URL(req.url || '/', 'http://127.0.0.1');
    } catch {
      send(400, { error: 'bad request' });
      return;
    }

    const method = req.method || 'GET';
    const p = url.pathname;

    if (method === 'GET' && (p === '/' || p === '/sidebar')) {
      send(200, renderBundledHtml(), 'text/html; charset=utf-8');
      return;
    }
    if (method === 'GET' && p === '/styles.css') {
      send(200, readLocalAsset('styles.css'), 'text/css; charset=utf-8');
      return;
    }
    if (method === 'GET' && p === '/app.js') {
      send(200, readLocalAsset('app.js'), 'application/javascript; charset=utf-8');
      return;
    }
    if (method === 'GET' && p === '/preload.js') {
      send(200, '// standalone mode (no sidecar host preload)\n', 'application/javascript; charset=utf-8');
      return;
    }

    if (method === 'POST' && !sameOriginGuard(req)) {
      send(403, { error: '跨域请求被拒绝' });
      return;
    }

    try {
      const q = Object.fromEntries(url.searchParams.entries());
      if (method === 'GET' && p === '/api/state') {
        send(200, await handlers.getState(q));
      } else if (method === 'POST' && p === '/api/verify') {
        send(200, await handlers.verify(await readJson()));
      } else if (method === 'POST' && p === '/api/gh-cli') {
        send(200, await handlers.connectGhCli(await readJson()));
      } else if (method === 'POST' && p === '/api/device/start') {
        send(200, await handlers.deviceStart(await readJson()));
      } else if (method === 'POST' && p === '/api/device/poll') {
        send(200, await handlers.devicePoll(await readJson()));
      } else if (method === 'POST' && p === '/api/pat') {
        send(200, await handlers.savePat(await readJson()));
      } else if (method === 'POST' && p === '/api/session/enable') {
        send(200, await handlers.enableSession(await readJson()));
      } else if (method === 'POST' && p === '/api/session/disable') {
        send(200, await handlers.disableSession(await readJson()));
      } else if (method === 'POST' && p === '/api/disconnect') {
        send(200, await handlers.disconnect(await readJson()));
      } else if (method === 'POST' && p === '/api/select-repo') {
        send(200, await handlers.selectRepo(await readJson()));
      } else if (method === 'POST' && p === '/api/unselect-repo') {
        send(200, await handlers.unselectRepo(await readJson()));
      } else if (method === 'GET' && p === '/api/overview') {
        send(200, await handlers.refreshOverview(q));
      } else if (method === 'POST' && p === '/api/settings') {
        send(200, await handlers.saveSettings(await readJson()));
      } else if (method === 'POST' && p === '/api/start-task') {
        send(200, await handlers.startTask(await readJson()));
      } else if (method === 'POST' && p === '/api/open-url') {
        send(200, await handlers.openUrl(await readJson()));
      } else if (method === 'POST' && p === '/api/cdp/relaunch') {
        send(200, await handlers.cdpRelaunch(await readJson()));
      } else if (method === 'POST' && p === '/api/cdp/install-launcher') {
        send(200, await handlers.cdpInstallLauncher(await readJson()));
      } else if (method === 'POST' && p === '/api/cdp/reveal-launcher') {
        send(200, await handlers.cdpRevealLauncher(await readJson()));
      } else {
        send(404, { error: 'not found' });
      }
    } catch (err) {
      send(400, { error: err?.message || String(err) });
    }
  };
}

export async function startStandalone(port = 4178, options = {}) {
  const manager = createGithubManager({ dataDir: options.dataDir || '' });
  const cdpBridge = createGithubCdpBridge({
    manager,
    getWorkspaceDir: () => process.cwd(),
  });
  const handlers = createWorkbenchHandlers({
    manager,
    getDefaultWorkspace: () => process.cwd(),
    getCdpStatus: () => cdpBridge.status(),
    setCdpEnabled: (en) => cdpBridge.setEnabled(en),
    onStateMutated: (st) => cdpBridge.broadcastState(st),
  });
  const server = http.createServer(attachHttpRouter(handlers));
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  console.log(`[github-connect] Standalone GitHub Workbench running at http://127.0.0.1:${port}`);
  return { server, handlers, cdpBridge };
}

function extractConversationId(obj) {
  if (!obj || typeof obj !== 'object') return '';
  if (typeof obj.conversationId === 'string' && obj.conversationId) return obj.conversationId;
  if (typeof obj.conversation_id === 'string' && obj.conversation_id) return obj.conversation_id;
  for (const val of Object.values(obj)) {
    if (val && typeof val === 'object') {
      const found = extractConversationId(val);
      if (found) return found;
    }
  }
  return '';
}

async function startSidecar() {
  const { SidecarApp, Response } = await loadSidecarSdk();
  const app = new SidecarApp();
  const manager = createGithubManager();
  const initialCard = await manager.buildCardPayload({ includeRepos: false });

  const sessionMetaCache = new Map();
  const resolveSessionContext = async (cid) => {
    if (!cid) return { workspaceDir: '', gitOriginRepo: '' };
    const now = Date.now();
    const hit = sessionMetaCache.get(cid);
    if (hit && now - hit.at < 20_000) return hit.val;
    try {
      const md = app.getConversationMetadata(cid);
      const metaEvent = md?.response?.conversationMetadata || md?.response?.conversation_metadata;
      const m = metaEvent?.metadata || md?.metadata || md || {};
      const wsUri =
        (Array.isArray(m.workspaceUris) && m.workspaceUris[0]) ||
        (Array.isArray(m.workspaces) && m.workspaces[0]?.workspaceFolderAbsoluteUri) ||
        '';
      const gitOriginUrl = (Array.isArray(m.workspaces) && m.workspaces[0]?.repository?.gitOriginUrl) || '';
      const val = {
        workspaceDir: cleanWorkspacePath(wsUri),
        gitOriginRepo: parseGithubRepoSlug(gitOriginUrl),
      };
      sessionMetaCache.set(cid, { at: now, val });
      return val;
    } catch {
      return { workspaceDir: '', gitOriginRepo: '' };
    }
  };

  const cdpBridge = createGithubCdpBridge({
    manager,
    getWorkspaceDir: () => '',
    resolveSessionContext,
  });

  const handlers = createWorkbenchHandlers({
    manager,
    getDefaultWorkspace: () => app.config?.workspaceUri || process.env.ANTIGRAVITY_WORKSPACE_ROOT || '',
    getDefaultConversationId: () => app.config?.conversationId || process.env.ANTIGRAVITY_CONVERSATION_ID || '',
    resolveSessionContext,
    getCdpStatus: () => cdpBridge.status(),
    setCdpEnabled: (en) => cdpBridge.setEnabled(en),
    onStateMutated: (st) => cdpBridge.broadcastState(st),
    startTaskConversation: async (prompt) => {
      let projectId = app.config?.projectId || '';
      if (!projectId && app.config?.conversationId) {
        try {
          const md = app.getConversationMetadata(app.config.conversationId);
          const metaEvent = md?.response?.conversationMetadata || md?.response?.conversation_metadata;
          const m = metaEvent?.metadata || md?.metadata || md;
          projectId = m?.projectId || m?.project_id || '';
        } catch {
          /* fallback to default projectId */
        }
      }
      const res = app.startConversation(prompt, {
        ...(projectId ? { projectId } : {}),
      });
      return { projectId, conversationId: extractConversationId(res) };
    },
  });

  if (initialCard.settings?.cdpEnabled !== false) {
    cdpBridge.start();
    const autoHealTimer = setTimeout(() => {
      void maybeAutoPromptCdpRecovery({
        dataDir: manager.dataDir,
        pluginRoot: PLUGIN_ROOT,
        getSettings: () => {
          const st = readJsonSafe(path.join(manager.dataDir, 'state.json'), {}) || {};
          return {
            cdpEnabled: typeof st.cdpEnabled === 'boolean' ? st.cdpEnabled : true,
            cdpAutoPrompt: typeof st.cdpAutoPrompt === 'boolean' ? st.cdpAutoPrompt : true,
          };
        },
        updateSettings: (patch) => manager.updateSettings(patch),
        pollCdp: () => cdpBridge.pollOnce(),
        getCdpStatus: () => cdpBridge.status(),
      }).catch(() => {});
    }, 3500);
    autoHealTimer.unref?.();
  }

  const html = () => renderBundledHtml();
  app.page('/', html);
  app.page('/sidebar', html);
  app.api('/styles.css', () => new Response(readLocalAsset('styles.css'), { contentType: 'text/css; charset=utf-8' }), 'GET');
  app.api('/app.js', () => new Response(readLocalAsset('app.js'), { contentType: 'application/javascript; charset=utf-8' }), 'GET');

  app.api('/api/state', (d) => handlers.getState(d), 'GET');
  app.api('/api/verify', (d) => handlers.verify(d), 'POST');
  app.api('/api/gh-cli', (d) => handlers.connectGhCli(d), 'POST');
  app.api('/api/device/start', (d) => handlers.deviceStart(d), 'POST');
  app.api('/api/device/poll', (d) => handlers.devicePoll(d), 'POST');
  app.api('/api/pat', (d) => handlers.savePat(d), 'POST');
  app.api('/api/session/enable', (d) => handlers.enableSession(d), 'POST');
  app.api('/api/session/disable', (d) => handlers.disableSession(d), 'POST');
  app.api('/api/disconnect', (d) => handlers.disconnect(d), 'POST');
  app.api('/api/select-repo', (d) => handlers.selectRepo(d), 'POST');
  app.api('/api/unselect-repo', (d) => handlers.unselectRepo(d), 'POST');
  app.api('/api/overview', (d) => handlers.refreshOverview(d), 'GET');
  app.api('/api/settings', (d) => handlers.saveSettings(d), 'POST');
  app.api('/api/start-task', (d) => handlers.startTask(d), 'POST');
  app.api('/api/open-url', (d) => handlers.openUrl(d), 'POST');
  app.api('/api/cdp/relaunch', (d) => handlers.cdpRelaunch(d), 'POST');
  app.api('/api/cdp/install-launcher', (d) => handlers.cdpInstallLauncher(d), 'POST');
  app.api('/api/cdp/reveal-launcher', (d) => handlers.cdpRevealLauncher(d), 'POST');

  for (const sig of ['SIGTERM', 'SIGINT']) {
    process.once(sig, async () => {
      await cdpBridge.stop().catch(() => {});
      process.exit(0);
    });
  }

  app.run();
}

const isEntry = (() => {
  if (process.env.AGY_TEST_NO_START === '1' || !process.argv[1]) return false;
  try {
    return (
      fs.realpathSync(path.resolve(process.argv[1])).toLowerCase() ===
      fs.realpathSync(fileURLToPath(import.meta.url)).toLowerCase()
    );
  } catch {
    return path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase();
  }
})();

if (isEntry) {
  if (process.argv.includes('--standalone')) {
    const portArg = process.argv.find((a) => a.startsWith('--port='));
    const port = portArg ? Number(portArg.split('=')[1]) || 4178 : 4178;
    startStandalone(port).catch((err) => {
      console.error('[github-connect] standalone failed:', err);
      process.exit(1);
    });
  } else {
    startSidecar().catch((err) => {
      console.error('[github-connect] sidecar failed:', err);
      process.exit(1);
    });
  }
}
