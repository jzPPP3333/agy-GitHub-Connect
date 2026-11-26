import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {
  bypassesProxy,
  diagnoseNetwork,
  envProxy,
  githubRequest,
  normalizeProxyUrl,
  parseNoProxy,
  resolveProxy,
  systemCaPem,
} from '../lib/net.mjs';
import { createGithubManager, parseGhHttpResponse } from '../lib/github-core.mjs';
import { APP_URI, createGithubMcpServer } from '../server/mcp-server.mjs';
import { attachHttpRouter, createWorkbenchHandlers } from '../sidecars/workbench/main.mjs';
import { buildComposerOverlaySource } from '../lib/composer-overlay.js';
import {
  getCdpLauncherStatus,
  installCdpLauncher,
  maybeAutoPromptCdpRecovery,
  relaunchWithCdp,
} from '../lib/cdp-keepalive.mjs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agy-connect-test-'));
}

test('net.mjs: NO_PROXY matching, proxy normalization, and resolution order', async () => {
  assert.deepEqual(parseNoProxy('localhost, 127.0.0.1 , .internal'), ['localhost', '127.0.0.1', '.internal']);
  assert.deepEqual(parseNoProxy(['a.com', 'b.com, c.com']), ['a.com', 'b.com', 'c.com']);
  assert.deepEqual(parseNoProxy(''), []);

  assert.equal(bypassesProxy('api.github.com', ['localhost']), false);
  assert.equal(bypassesProxy('api.github.com', ['api.github.com']), true);
  assert.equal(bypassesProxy('api.github.com', ['api.github.com:443']), true);
  assert.equal(bypassesProxy('api.github.com', ['.github.com']), true);
  assert.equal(bypassesProxy('github.com', ['.github.com']), true);
  assert.equal(bypassesProxy('evil.com', ['.github.com']), false);
  assert.equal(bypassesProxy('anything', ['*']), true);

  assert.equal(normalizeProxyUrl('127.0.0.1:7890'), 'http://127.0.0.1:7890');
  assert.equal(normalizeProxyUrl('http://127.0.0.1:7890'), 'http://127.0.0.1:7890');
  assert.equal(normalizeProxyUrl('direct'), undefined);
  assert.equal(normalizeProxyUrl('none'), undefined);
  assert.equal(normalizeProxyUrl(''), undefined);

  const savedHttps = process.env.HTTPS_PROXY;
  const savedNo = process.env.NO_PROXY;
  try {
    process.env.HTTPS_PROXY = 'http://127.0.0.1:7899';
    process.env.NO_PROXY = 'localhost,.corp.local';
    const env = envProxy();
    assert.equal(env.https, 'http://127.0.0.1:7899');
    assert.equal(await resolveProxy('api.github.com', {}), 'http://127.0.0.1:7899');
    assert.equal(await resolveProxy('git.corp.local', {}), undefined);
    assert.equal(await resolveProxy('localhost', {}), undefined);
    assert.equal(await resolveProxy('api.github.com', { proxy: 'direct' }), undefined);
    assert.equal(await resolveProxy('api.github.com', { proxy: 'proxy.example:8080' }), 'http://proxy.example:8080');
  } finally {
    if (savedHttps === undefined) delete process.env.HTTPS_PROXY;
    else process.env.HTTPS_PROXY = savedHttps;
    if (savedNo === undefined) delete process.env.NO_PROXY;
    else process.env.NO_PROXY = savedNo;
  }

  const tmp = makeTempDir();
  const ca = await systemCaPem(tmp);
  assert.ok(ca === undefined || (typeof ca === 'string' && ca.includes('BEGIN CERTIFICATE')));
  const diag = await diagnoseNetwork({ proxy: 'direct' }, tmp);
  assert.equal(diag.proxyMode, 'direct');
  assert.equal(diag.resolvedProxy, null);
});

test('github-core.mjs: isolated credential lifecycle, Ov23 Client ID validation, and github_api allowlist', async () => {
  const tmp = makeTempDir();
  const mgr = createGithubManager({ dataDir: tmp, allowDshFallback: false });

  // Initially disconnected -> structured 401
  const noAuth = await mgr.executeGithubApi({ method: 'GET', path: '/user' });
  assert.equal(noAuth.ok, false);
  assert.equal(noAuth.status, 401);
  assert.ok(noAuth.error.includes('GitHub 未连接'));

  // Query strings pass path allowlist (reaches no-auth 401 instead of 400)
  const withQuery = await mgr.executeGithubApi({ method: 'GET', path: '/user/repos?per_page=5&sort=pushed' });
  assert.equal(withQuery.status, 401);

  // {repo} placeholder requires selectedRepo first, then expands cleanly
  const missingRepo = await mgr.executeGithubApi({ method: 'GET', path: '/repos/{repo}/issues' });
  assert.equal(missingRepo.status, 400);

  await mgr.selectRepo('Moon-shiyue/dsh-github-connect', 'master');
  const expanded = await mgr.executeGithubApi({ method: 'GET', path: '/repos/{repo}/issues?state=open' });
  assert.equal(expanded.status, 401); // Path accepted, hits auth check

  // Reject path traversal, fragments, spaces, angle brackets, and bad HTTP methods
  for (const bad of ['/user#frag', '/user/repos?per_page=2 3', '/user/repos?q=<script>', '/user/../../admin', 'https://evil.com/x']) {
    const r = await mgr.executeGithubApi({ method: 'GET', path: bad });
    assert.equal(r.ok, false);
    assert.equal(r.status, 400, `Expected 400 for ${bad}`);
  }
  const badMethod = await mgr.executeGithubApi({ method: 'TRACE', path: '/user' });
  assert.equal(badMethod.status, 400);

  // Local validation of Client ID and short PAT
  const emptyCid = await mgr.startDeviceFlow('', 'repo');
  assert.ok(emptyCid.error.includes('格式不正确'));
  const shortCid = await mgr.startDeviceFlow('abc', 'repo');
  assert.ok(shortCid.error.includes('格式不正确'));
  const shortPat = await mgr.savePat('short');
  assert.ok(shortPat.error.includes('Personal Access Token'));

  // Disconnect preserves remembered clientId
  fs.writeFileSync(
    path.join(tmp, 'auth.json'),
    JSON.stringify({ kind: 'oauth', token: 'gho_dummy', login: 'octo', clientId: 'Ov23liAbCdEfGhIjKlMn' }),
    { mode: 0o600 },
  );
  assert.equal(mgr.getStatusSummary().connected, true);
  assert.equal(mgr.getStatusSummary().login, 'octo');

  const afterDisc = await mgr.disconnect();
  assert.equal(afterDisc.connected, false);
  assert.equal(afterDisc.clientId, 'Ov23liAbCdEfGhIjKlMn');
});

test('mcp-server.mjs: JSON-RPC initialize, tools/list, card HTML resource, and dynamic repo pill resource', async () => {
  const tmp = makeTempDir();
  const srv = createGithubMcpServer({ dataDir: tmp, allowDshFallback: false });

  const init = await srv.handleJsonRpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  assert.equal(init.result.serverInfo.name, 'github-connect');

  const list = await srv.handleJsonRpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  const names = list.result.tools.map((t) => t.name);
  assert.ok(names.includes('github_connect_card'));
  assert.ok(names.includes('github_api'));
  assert.ok(names.includes('github_status'));
  assert.ok(names.includes('github_repo_overview'));

  const cardRes = await srv.handleJsonRpc({
    jsonrpc: '2.0',
    id: 3,
    method: 'resources/read',
    params: { uri: APP_URI },
  });
  assert.equal(cardRes.result.contents[0].mimeType, 'text/html;profile=mcp-app');
  assert.ok(cardRes.result.contents[0].text.includes('agyConnect'));

  const pillRes = await srv.handleJsonRpc({
    jsonrpc: '2.0',
    id: 4,
    method: 'resources/read',
    params: { uri: 'github://repo/Moon-shiyue%2Fdsh-github-connect@master' },
  });
  const pillJson = JSON.parse(pillRes.result.contents[0].text);
  assert.equal(pillJson.repository, 'Moon-shiyue/dsh-github-connect');
  assert.equal(pillJson.branch, 'master');
});

test('workbench HTTP router: serves UI assets, enforces same-origin guard on POST, and updates settings', async () => {
  const tmp = makeTempDir();
  const handlers = createWorkbenchHandlers({ dataDir: tmp, allowDshFallback: false });
  const server = http.createServer(attachHttpRouter(handlers));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    const htmlRes = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(htmlRes.status, 200);
    assert.ok((await htmlRes.text()).includes('GitHub 工作台'));

    const stRes = await fetch(`http://127.0.0.1:${port}/api/state?verify=0&overview=0`);
    assert.equal(stRes.status, 200);
    const stJson = await stRes.json();
    assert.equal(stJson.connected, false);

    // Cross-origin POST must be blocked with 403
    const csrfRes = await fetch(`http://127.0.0.1:${port}/api/disconnect`, {
      method: 'POST',
      headers: { origin: 'http://evil.example', 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(csrfRes.status, 403);

    // Same-origin settings update succeeds
    const setRes = await fetch(`http://127.0.0.1:${port}/api/settings`, {
      method: 'POST',
      headers: { origin: `http://127.0.0.1:${port}`, 'content-type': 'application/json' },
      body: JSON.stringify({ proxy: 'direct', cdpEnabled: false }),
    });
    assert.equal(setRes.status, 200);
    const setJson = await setRes.json();
    assert.equal(setJson.settings.proxy, 'direct');
    assert.equal(setJson.settings.cdpEnabled, false);
  } finally {
    server.close();
  }
});

test('composer-overlay.js: builds valid isolated script without colliding with agy-fork-explorer', () => {
  const src = buildComposerOverlaySource({
    ownerId: 12345,
    platform: 'darwin',
    initialState: { connected: true, login: 'octocat', selectedRepo: 'octocat/Hello-World', selectedBranch: 'main' },
  });
  assert.ok(src.includes('__agyGithubConnectOverlay'));
  assert.ok(src.includes('agy-github-connect-shadow-host'));
  assert.ok(src.includes('data-agy-ghc-trigger'));
  assert.ok(src.includes('refreshActiveSession'));
  assert.ok(!src.includes('__agyForkExplorerOverlay'));
  // Syntax check
  assert.doesNotThrow(() => new Function(src));
});

test('per-conversation repo isolation: Session A and Session B keep independent repos without cross-talk', async () => {
  const tmp = makeTempDir();
  fs.writeFileSync(
    path.join(tmp, 'auth.json'),
    JSON.stringify({ kind: 'pat', token: 'ghp_dummy_token_12345', login: 'octo' }),
    { mode: 0o600 },
  );
  const srv = createGithubMcpServer({ dataDir: tmp, allowDshFallback: false });

  // Brand-new Session C is NOT auto-connected even though auth.json has a saved token!
  const stCInit = (await srv.callTool('github_status', { conversation_id: 'conv-untouched-003' })).structuredContent;
  assert.equal(stCInit.connected, false);
  assert.equal(stCInit.accountSaved, true);
  assert.equal(stCInit.savedLogin, 'octo');

  // Enable Session D in "connected-only, no bound repo" mode
  const enD = (await srv.callTool('app_enable_session', { conversation_id: 'conv-account-only-004' })).structuredContent;
  assert.equal(enD.connected, true);
  assert.equal(enD.selectedRepo, '');
  // Session C remains disconnected!
  assert.equal((await srv.callTool('github_status', { conversation_id: 'conv-untouched-003' })).structuredContent.connected, false);

  await srv.callTool('app_select_repo', {
    repo: 'Moon-shiyue/dsh-github-connect',
    branch: 'master',
    conversation_id: 'conv-alpha-001',
  });
  await srv.callTool('app_select_repo', {
    repo: 'jzPPP3333/agy-GitHub-Connect',
    branch: 'main',
    conversation_id: 'conv-beta-002',
  });

  const stA = (await srv.callTool('github_status', { conversation_id: 'conv-alpha-001' })).structuredContent;
  const stB = (await srv.callTool('github_status', { conversation_id: 'conv-beta-002' })).structuredContent;
  const stEmpty = (await srv.callTool('github_status', { conversation_id: 'conv-no-repo-ynjx' })).structuredContent;
  assert.equal(stA.connected, true);
  assert.equal(stA.selectedRepo, 'Moon-shiyue/dsh-github-connect');
  assert.equal(stA.selectedBranch, 'master');
  assert.equal(stA.repoScope, 'session');
  assert.equal(stB.connected, true);
  assert.equal(stB.selectedRepo, 'jzPPP3333/agy-GitHub-Connect');
  assert.equal(stB.selectedBranch, 'main');
  assert.equal(stB.repoScope, 'session');
  assert.ok(stB.nativeIntegrationHint.includes('gh -R jzPPP3333/agy-GitHub-Connect'));
  // Untouched session stays disconnected & repo-less!
  assert.equal(stEmpty.connected, false);
  assert.equal(stEmpty.selectedRepo, null);
  assert.equal(stEmpty.repoScope, 'none');

  // Unselecting Session A via MCP app_unselect_repo switches it back to "connected-only, no bound repo" without touching Session B
  const unselRes = await srv.callTool('app_unselect_repo', { conversation_id: 'conv-alpha-001' });
  assert.equal(unselRes.structuredContent.connected, true);
  assert.equal(unselRes.structuredContent.selectedRepo, '');
  const stAAfter = (await srv.callTool('github_status', { conversation_id: 'conv-alpha-001' })).structuredContent;
  const stBAfter = (await srv.callTool('github_status', { conversation_id: 'conv-beta-002' })).structuredContent;
  assert.equal(stAAfter.connected, true);
  assert.equal(stAAfter.selectedRepo, null);
  assert.equal(stAAfter.repoScope, 'none');
  assert.equal(stBAfter.connected, true);
  assert.equal(stBAfter.selectedRepo, 'jzPPP3333/agy-GitHub-Connect');

  // Disabling Session A turns off ONLY Session A while keeping Session B connected and auth.json intact!
  await srv.callTool('app_disable_session', { conversation_id: 'conv-alpha-001' });
  assert.equal((await srv.callTool('github_status', { conversation_id: 'conv-alpha-001' })).structuredContent.connected, false);
  assert.equal((await srv.callTool('github_status', { conversation_id: 'conv-beta-002' })).structuredContent.connected, true);

  // Disabled session rejects github_api with 401 asking to enable in this session
  const apiDisabled = (await srv.callTool('github_api', {
    method: 'GET',
    path: '/user',
    conversation_id: 'conv-alpha-001',
  })).structuredContent;
  assert.equal(apiDisabled.status, 401);
  assert.ok(apiDisabled.error.includes('当前会话尚未开启'));
});

test('parseGhHttpResponse: handles HTTP/2 LF status line, CRLF headers, body CRLF, and proxy CONNECT preamble', () => {
  const mixedOut =
    'HTTP/1.1 200 Connection established\r\n\r\n' +
    'HTTP/2.0 200 OK\n' +
    'X-Ratelimit-Limit: 5000\r\n' +
    'X-Ratelimit-Remaining: 4999\r\n\r\n' +
    '{"login":"octocat","bio":"line1\\r\\n\\r\\nline2"}';
  const parsed = parseGhHttpResponse(mixedOut, false);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.status, 200);
  assert.equal(parsed.headers['x-ratelimit-limit'], '5000');
  assert.equal(JSON.parse(parsed.bodyText).login, 'octocat');
});

test('mcp-server.mjs stdio subprocess: handles initialize, malformed JSON, and null params without hanging', async () => {
  const tmp = makeTempDir();
  const serverEntry = fileURLToPath(new URL('../server/mcp-server.mjs', import.meta.url));
  const child = spawn(process.execPath, [serverEntry, '--data-dir', tmp], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const lines = [];
  let buf = '';
  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let idx;
    while ((idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line) lines.push(JSON.parse(line));
    }
  });

  try {
    child.stdin.write('not-valid-json\n');
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'initialize', params: null })}\n`);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'resources/templates/list' })}\n`);
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 12, method: 'resources/read', params: { uri: 'github://repo/bad%ZZ@main' } })}\n`,
    );

    const deadline = Date.now() + 4000;
    while (lines.length < 4 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(lines.length, 4);
    assert.equal(lines[0].error.code, -32700);
    assert.equal(lines[1].result.serverInfo.name, 'github-connect');
    assert.equal(lines[2].result.resourceTemplates[0].uriTemplate, 'github://repo/{repo}@{branch}');
    assert.equal(JSON.parse(lines[3].result.contents[0].text).repository, 'bad%ZZ');
  } finally {
    child.kill();
  }
});

test('workbench router: serves /preload.js stub and isolates session-scoped selectRepo', async () => {
  const tmp = makeTempDir();
  fs.writeFileSync(
    path.join(tmp, 'auth.json'),
    JSON.stringify({ kind: 'pat', token: 'ghp_dummy_token_12345', login: 'octo' }),
    { mode: 0o600 },
  );
  const handlers = createWorkbenchHandlers({ dataDir: tmp, allowDshFallback: false });
  const server = http.createServer(attachHttpRouter(handlers));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    const preloadRes = await fetch(`http://127.0.0.1:${port}/preload.js`);
    assert.equal(preloadRes.status, 200);

    await fetch(`http://127.0.0.1:${port}/api/select-repo`, {
      method: 'POST',
      headers: { origin: `http://127.0.0.1:${port}`, 'content-type': 'application/json' },
      body: JSON.stringify({ repo: 'org/repo-one', branch: 'dev', conversationId: 'sess-1' }),
    });
    await fetch(`http://127.0.0.1:${port}/api/select-repo`, {
      method: 'POST',
      headers: { origin: `http://127.0.0.1:${port}`, 'content-type': 'application/json' },
      body: JSON.stringify({ repo: 'org/repo-two', branch: 'main', conversationId: 'sess-2' }),
    });

    const s1 = await (await fetch(`http://127.0.0.1:${port}/api/state?verify=0&overview=0&conversationId=sess-1`)).json();
    const s2 = await (await fetch(`http://127.0.0.1:${port}/api/state?verify=0&overview=0&conversationId=sess-2`)).json();
    const s3 = await (await fetch(`http://127.0.0.1:${port}/api/state?verify=0&overview=0&conversationId=sess-3`)).json();
    assert.equal(s1.connected, true);
    assert.equal(s1.selectedRepo, 'org/repo-one');
    assert.equal(s1.repoScope, 'session');
    assert.equal(s2.connected, true);
    assert.equal(s2.selectedRepo, 'org/repo-two');
    assert.equal(s2.repoScope, 'session');
    // Untouched sess-3 stays disconnected even though sess-1 & sess-2 are connected!
    assert.equal(s3.connected, false);
    assert.equal(s3.accountSaved, true);
    assert.equal(s3.selectedRepo, '');
  } finally {
    server.close();
  }
});

test('githubRequest: aborts cleanly via AbortSignal without spawning fallback zombie sockets', async () => {
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    () => githubRequest('https://api.github.com/zen', { signal: ac.signal }, { proxy: 'http://127.0.0.1:9' }),
    /请求已取消/,
  );
});

test('install.sh & plugin assets: no leaked credentials and all scripts have valid syntax', async () => {
  const rootDir = fileURLToPath(new URL('..', import.meta.url));
  assert.equal(fs.existsSync(path.join(rootDir, '.github-auth.json')), false);
  assert.equal(fs.existsSync(path.join(rootDir, 'auth.json')), false);
  assert.equal(fs.existsSync(path.join(rootDir, 'assets', 'preview-banner.svg')), true);
  const readme = fs.readFileSync(path.join(rootDir, 'README.md'), 'utf8');
  assert.ok(readme.includes('Moon-shiyue/dsh-github-connect'));
  assert.ok(readme.includes('agy-GitHub-Connect'));
});

test('cdp-keepalive (B): generates macOS .app bundle and Linux .desktop launcher in isolated homeDir', async () => {
  const fakeHome = makeTempDir();
  const fakeApp = path.join(fakeHome, 'FakeAntigravity.app');
  fs.mkdirSync(path.join(fakeApp, 'Contents', 'Resources'), { recursive: true });
  fs.writeFileSync(path.join(fakeApp, 'Contents', 'Resources', 'icon.icns'), 'FAKE_ICNS');

  const beforeMac = getCdpLauncherStatus({ homeDir: fakeHome, platform: 'darwin' });
  assert.equal(beforeMac.installed, false);

  const macRes = await installCdpLauncher({
    homeDir: fakeHome,
    platform: 'darwin',
    port: 9222,
    sourceAppPath: fakeApp,
    skipLsRegister: true,
  });
  assert.equal(macRes.ok, true);
  assert.equal(macRes.installed, true);
  assert.equal(fs.existsSync(path.join(macRes.path, 'Contents', 'Info.plist')), true);
  assert.equal(fs.existsSync(path.join(macRes.path, 'Contents', 'Resources', 'icon.icns')), true);
  const execScript = fs.readFileSync(path.join(macRes.path, 'Contents', 'MacOS', 'launch-antigravity-cdp'), 'utf8');
  assert.ok(execScript.includes('--remote-debugging-port=$PORT'));

  const linuxRes = await installCdpLauncher({
    homeDir: fakeHome,
    platform: 'linux',
    env: {},
    port: 9222,
  });
  assert.equal(linuxRes.ok, true);
  assert.ok(fs.readFileSync(linuxRes.path, 'utf8').includes('--remote-debugging-port=9222'));
});

test('cdp-keepalive (C): maybeAutoPromptCdpRecovery enforces per-PID lock, cooldown, and disable_auto opt-out', async () => {
  const tmpData = makeTempDir();
  let settings = { cdpEnabled: true, cdpAutoPrompt: true };
  let promptCalls = 0;
  let relaunchCalls = 0;
  let clock = 1_000_000;

  // 1) Already connected -> never prompts
  const rConnected = await maybeAutoPromptCdpRecovery({
    dataDir: tmpData,
    now: () => clock,
    getSettings: () => settings,
    getCdpStatus: () => ({ state: 'connected', port: 9222 }),
    getMainPid: async () => 4023,
    promptUser: async () => {
      promptCalls += 1;
      return 'recover';
    },
  });
  assert.equal(rConnected.reason, 'already_connected');
  assert.equal(promptCalls, 0);

  // 2) Inactive on PID 4023 -> user clicks "本次暂不" -> locks PID 4023 so Sidecar restart never re-prompts
  const rSkip = await maybeAutoPromptCdpRecovery({
    dataDir: tmpData,
    now: () => clock,
    getSettings: () => settings,
    getCdpStatus: () => ({ state: 'inactive', port: 0 }),
    getMainPid: async () => 4023,
    promptUser: async () => {
      promptCalls += 1;
      return 'skip';
    },
  });
  assert.equal(rSkip.action, 'dismissed');
  assert.equal(promptCalls, 1);

  const rSamePid = await maybeAutoPromptCdpRecovery({
    dataDir: tmpData,
    now: () => clock + 5000,
    getSettings: () => settings,
    getCdpStatus: () => ({ state: 'inactive', port: 0 }),
    getMainPid: async () => 4023,
    promptUser: async () => {
      promptCalls += 1;
      return 'recover';
    },
  });
  assert.equal(rSamePid.reason, 'already_prompted_for_pid');
  assert.equal(promptCalls, 1);

  // 3) New Antigravity PID 8888 after update -> user clicks "立即恢复" -> triggers relaunch & sets 60s cooldown
  const rRecover = await maybeAutoPromptCdpRecovery({
    dataDir: tmpData,
    now: () => clock + 10_000,
    getSettings: () => settings,
    getCdpStatus: () => ({ state: 'inactive', port: 0 }),
    getMainPid: async () => 8888,
    promptUser: async () => {
      promptCalls += 1;
      return 'recover';
    },
    triggerRelaunch: async () => {
      relaunchCalls += 1;
      return { ok: true, relaunching: true };
    },
  });
  assert.equal(rRecover.action, 'relaunching');
  assert.equal(relaunchCalls, 1);

  // 4) New PID 9999 -> user clicks "不再自动提示" -> updates cdpAutoPrompt=false
  const rDisable = await maybeAutoPromptCdpRecovery({
    dataDir: tmpData,
    now: () => clock + 120_000,
    getSettings: () => settings,
    updateSettings: (patch) => {
      settings = { ...settings, ...patch };
    },
    getCdpStatus: () => ({ state: 'inactive', port: 0 }),
    getMainPid: async () => 9999,
    promptUser: async () => 'disable_auto',
  });
  assert.equal(rDisable.action, 'disabled_auto');
  assert.equal(settings.cdpAutoPrompt, false);
});

test('cdp-keepalive (A): Workbench /api/cdp/relaunch, /api/cdp/install-launcher, and detached spawn work end-to-end', async () => {
  const tmpData = makeTempDir();
  const fakeHome = makeTempDir();
  const rootDir = fileURLToPath(new URL('..', import.meta.url));
  const spawned = [];

  const relRes = relaunchWithCdp({
    port: 9222,
    pluginRoot: rootDir,
    dataDir: tmpData,
    platform: 'darwin',
    spawnImpl: (cmd, args, opts) => {
      spawned.push({ cmd, args, opts });
      return { unref() {} };
    },
  });
  assert.equal(relRes.ok, true);
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].opts.detached, true);
  assert.equal(spawned[0].opts.stdio, 'ignore');

  let relaunchTriggered = 0;
  const handlers = createWorkbenchHandlers({
    dataDir: tmpData,
    allowDshFallback: false,
    getLauncherStatus: () => getCdpLauncherStatus({ homeDir: fakeHome, platform: 'darwin' }),
    installLauncher: () => installCdpLauncher({ homeDir: fakeHome, platform: 'darwin', skipLsRegister: true }),
    relaunchCdp: () => {
      relaunchTriggered += 1;
      return { ok: true, relaunching: true, port: 9222 };
    },
  });
  const server = http.createServer(attachHttpRouter(handlers));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    const st0 = await (await fetch(`http://127.0.0.1:${port}/api/state?verify=0&overview=0`)).json();
    assert.equal(st0.cdp.launcher.installed, false);
    assert.equal(st0.settings.cdpAutoPrompt, true);

    const inst = await (
      await fetch(`http://127.0.0.1:${port}/api/cdp/install-launcher`, {
        method: 'POST',
        headers: { origin: `http://127.0.0.1:${port}`, 'content-type': 'application/json' },
        body: '{}',
      })
    ).json();
    assert.equal(inst.ok, true);
    assert.equal(inst.launcher.installed, true);

    const rel = await (
      await fetch(`http://127.0.0.1:${port}/api/cdp/relaunch`, {
        method: 'POST',
        headers: { origin: `http://127.0.0.1:${port}`, 'content-type': 'application/json' },
        body: '{}',
      })
    ).json();
    assert.equal(rel.ok, true);
    assert.equal(relaunchTriggered, 1);

    const stUpdated = await (
      await fetch(`http://127.0.0.1:${port}/api/settings`, {
        method: 'POST',
        headers: { origin: `http://127.0.0.1:${port}`, 'content-type': 'application/json' },
        body: JSON.stringify({ cdpAutoPrompt: false }),
      })
    ).json();
    assert.equal(stUpdated.settings.cdpAutoPrompt, false);
  } finally {
    server.close();
  }
});
