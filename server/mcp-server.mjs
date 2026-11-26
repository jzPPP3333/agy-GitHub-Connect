import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { createGithubManager } from '../lib/github-core.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const APP_URI = 'ui://github-connect/card.html';

function parseCliDataDir(argv = process.argv) {
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--data-dir=')) return a.slice('--data-dir='.length);
    if (a === '--data-dir' && typeof argv[i + 1] === 'string') return argv[i + 1];
  }
  return '';
}

function safeDecode(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

export function createGithubMcpServer({ dataDir = '', allowDshFallback = true } = {}) {
  const manager = createGithubManager({ dataDir, allowDshFallback });

  const tools = [
    {
      name: 'github_connect_card',
      title: '打开 GitHub 连接与仓库工作台卡片',
      description:
        '在对话流内展示 GitHub 连接与仓库/分支选择卡片（支持一键复用本机 gh CLI、OAuth 设备流、粘贴 PAT、在线校验令牌、搜索选库与切分支、查看 PR/Issue 速览，并自动在聊天输入框顶部挂出原生仓库胶囊）。当用户说「/github」「连接 GitHub」「切换仓库」或 github_api 返回未连接/401 时调用。',
      inputSchema: {
        type: 'object',
        properties: {
          repo: {
            type: 'string',
            description: '可选：预选中的仓库全名（owner/repo）',
          },
          branch: {
            type: 'string',
            description: '可选：预选中的分支名（如 main）',
          },
          conversation_id: {
            type: 'string',
            description: '可选：当前对话的 Conversation ID（传入后该会话独立保存目标仓库与胶囊，与其他会话互不串台）',
          },
        },
      },
      _meta: {
        ui: { resourceUri: APP_URI },
      },
    },
    {
      name: 'github_api',
      title: '调用已连接账号的 GitHub REST API',
      description:
        '使用用户已连接的 GitHub 账号调用 https://api.github.com 的 REST 接口（Issues、Pull Requests、仓库文件、Commits、Actions、Gists 等）。path 支持 {repo} 占位符（例如 /repos/{repo}/pulls?state=open），会自动替换为当前会话（或全局）选定的目标仓库。本地克隆/推送请联合使用原生 git 与 gh -R owner/repo。',
      inputSchema: {
        type: 'object',
        properties: {
          method: {
            type: 'string',
            enum: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE'],
            description: 'HTTP 方法：GET、POST、PATCH、PUT 或 DELETE',
          },
          path: {
            type: 'string',
            description: '以 / 开头的相对路径（支持查询串），例如 /repos/{repo}/issues?state=open 或 /user/repos?per_page=30&sort=pushed',
          },
          body: {
            type: 'object',
            additionalProperties: true,
            description: '可选：写操作 JSON 请求体',
          },
          conversation_id: {
            type: 'string',
            description: '可选：当前对话的 Conversation ID，用于解析本会话独立锁定的 {repo}',
          },
        },
        required: ['method', 'path'],
      },
    },
    {
      name: 'github_status',
      title: '查看当前会话 GitHub 连接与锁定仓库状态',
      description: '只读查看当前是否已连接 GitHub 账号、登录名、最近验证时间，以及当前会话（或全局）锁定的目标仓库（selectedRepo）和分支（selectedBranch）。',
      inputSchema: {
        type: 'object',
        properties: {
          conversation_id: {
            type: 'string',
            description: '可选：当前对话的 Conversation ID',
          },
        },
      },
    },
    {
      name: 'github_repo_overview',
      title: '读取目标仓库未关闭 PR、Issue 与最新 Actions 状态',
      description: '一次性聚合读取指定仓库（省略则用当前会话或全局锁定仓库）的未关闭 Pull Requests、Issues 与最近 GitHub Actions 运行结果。',
      inputSchema: {
        type: 'object',
        properties: {
          repo: {
            type: 'string',
            description: '可选：仓库全名 owner/repo，省略时默认使用当前会话选定仓库',
          },
          conversation_id: {
            type: 'string',
            description: '可选：当前对话的 Conversation ID',
          },
        },
      },
    },
    // ── App-only tools invoked by the inline card over JSON-RPC ──
    {
      name: 'app_get_state',
      title: '在线校验并刷新卡片状态',
      inputSchema: {
        type: 'object',
        properties: {
          refreshRepos: { type: 'boolean' },
          verifyOnline: { type: 'boolean' },
          includeOverview: { type: 'boolean' },
          conversation_id: { type: 'string' },
        },
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'app_connect_gh_cli',
      title: '一键复用本机 gh CLI 登录',
      inputSchema: { type: 'object', properties: {} },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'app_device_start',
      title: '发起 GitHub OAuth 设备流',
      inputSchema: {
        type: 'object',
        properties: {
          clientId: { type: 'string' },
          scopes: { type: 'string' },
        },
        required: ['clientId'],
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'app_device_poll',
      title: '轮询 GitHub OAuth 设备流状态',
      inputSchema: {
        type: 'object',
        properties: {
          clientId: { type: 'string' },
          deviceCode: { type: 'string' },
        },
        required: ['clientId', 'deviceCode'],
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'app_save_pat',
      title: '验证并保存 GitHub PAT',
      inputSchema: {
        type: 'object',
        properties: {
          token: { type: 'string' },
        },
        required: ['token'],
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'app_enable_session',
      title: '在当前会话启用已保存的 GitHub 账号连接',
      inputSchema: {
        type: 'object',
        properties: {
          conversation_id: { type: 'string' },
        },
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'app_disable_session',
      title: '仅断开当前会话的 GitHub 连接（保留本机账号凭据）',
      inputSchema: {
        type: 'object',
        properties: {
          conversation_id: { type: 'string' },
        },
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'app_disconnect',
      title: '彻底注销本机保存的 GitHub 账号',
      inputSchema: { type: 'object', properties: {} },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'app_select_repo',
      title: '切换目标 GitHub 仓库与分支',
      inputSchema: {
        type: 'object',
        properties: {
          repo: { type: 'string' },
          branch: { type: 'string' },
          includeOverview: { type: 'boolean' },
          conversation_id: { type: 'string' },
        },
        required: ['repo'],
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'app_unselect_repo',
      title: '取消当前会话绑定的默认仓库（切回仅连接账号模式）',
      inputSchema: {
        type: 'object',
        properties: {
          conversation_id: { type: 'string' },
        },
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'app_save_proxy',
      title: '更新 GitHub 网络代理配置',
      inputSchema: {
        type: 'object',
        properties: {
          proxy: { type: 'string' },
        },
      },
      _meta: { ui: { visibility: ['app'] } },
    },
  ];

  async function callTool(name, rawArgs = {}) {
    const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
    const convId = args.conversation_id || args.conversationId || process.env.ANTIGRAVITY_CONVERSATION_ID || '';

    if (name === 'github_connect_card') {
      if (args.repo) {
        await manager.selectRepo(args.repo, args.branch || '', { conversationId: convId });
      }
      const card = await manager.buildCardPayload({
        includeRepos: true,
        verifyOnline: true,
        includeOverview: true,
        conversationId: convId,
        preselectRepo: args.repo || '',
        preselectBranch: args.branch || '',
      });
      const scopeLabel = card.conversationId ? '当前会话独立锁定' : '默认锁定';
      const text = card.connected
        ? `已打开 GitHub 连接卡片：当前已连接 @${card.login}（${card.verified === false ? '离线保留令牌' : '在线校验通过'}），${scopeLabel}仓库 ${card.selectedRepo || '(未选)'}@${card.selectedBranch || 'main'}。也可随时通过 [打开 GitHub 工作台](sidecar://github-connect/workbench/) 在右侧栏常驻操作。`
        : `已打开 GitHub 连接卡片：当前尚未连接账号${card.ghCliAvailable ? `（检测到本机已登录 gh CLI @${card.ghCliLogin}，可在卡片中一键免密连接）` : ''}。请提示用户在卡片或右侧工作台完成授权。`;
      return {
        content: [{ type: 'text', text }],
        structuredContent: card,
      };
    }

    if (name === 'github_status') {
      const st = manager.getStatusSummary({ conversationId: convId });
      return {
        content: [{ type: 'text', text: JSON.stringify(st, null, 2) }],
        structuredContent: st,
      };
    }

    if (name === 'github_repo_overview') {
      const ov = await manager.fetchRepoOverview(args.repo || '', { force: true, conversationId: convId });
      return {
        isError: !ov.ok,
        content: [{ type: 'text', text: JSON.stringify(ov, null, 2) }],
        structuredContent: ov,
      };
    }

    if (name === 'github_api') {
      const res = await manager.executeGithubApi({
        method: args.method,
        path: args.path,
        body: args.body,
        conversationId: convId,
      });
      return {
        isError: !res.ok,
        content: [
          {
            type: 'text',
            text: res.ok
              ? `HTTP ${res.status} (${res.rateLimit || ''})\n${res.body}`
              : `HTTP ${res.status || 0} 错误：${res.error || res.body || '请求失败'}`,
          },
        ],
        structuredContent: res,
      };
    }

    if (name === 'app_get_state') {
      const card = await manager.buildCardPayload({
        includeRepos: true,
        refreshRepos: Boolean(args.refreshRepos),
        verifyOnline: args.verifyOnline !== false,
        includeOverview: Boolean(args.includeOverview),
        conversationId: convId,
      });
      return { content: [{ type: 'text', text: 'ok' }], structuredContent: card };
    }

    if (name === 'app_connect_gh_cli') {
      const res = await manager.connectGhCli({ conversationId: convId });
      if (res.error) return { isError: true, content: [{ type: 'text', text: res.error }], structuredContent: res };
      return { content: [{ type: 'text', text: `已在当前会话连接 @${res.login}` }], structuredContent: res };
    }

    if (name === 'app_device_start') {
      const res = await manager.startDeviceFlow(args.clientId, args.scopes);
      if (res.error) return { isError: true, content: [{ type: 'text', text: res.error }], structuredContent: res };
      return { content: [{ type: 'text', text: res.userCode }], structuredContent: res };
    }

    if (name === 'app_device_poll') {
      const res = await manager.pollDeviceFlow(args.clientId, args.deviceCode, { conversationId: convId });
      return { content: [{ type: 'text', text: res.status }], structuredContent: res };
    }

    if (name === 'app_save_pat') {
      const res = await manager.savePat(args.token, { conversationId: convId });
      if (res.error) return { isError: true, content: [{ type: 'text', text: res.error }], structuredContent: res };
      return { content: [{ type: 'text', text: `已在当前会话连接 @${res.login}` }], structuredContent: res };
    }

    if (name === 'app_enable_session') {
      const res = await manager.enableSession({ conversationId: convId });
      if (res.error) return { isError: true, content: [{ type: 'text', text: res.error }], structuredContent: res };
      return { content: [{ type: 'text', text: `已在当前会话启用 @${res.login}` }], structuredContent: res };
    }

    if (name === 'app_disable_session') {
      const res = await manager.disableSession({ conversationId: convId });
      return { content: [{ type: 'text', text: '已关闭当前会话的 GitHub 连接' }], structuredContent: res };
    }

    if (name === 'app_disconnect') {
      const res = await manager.disconnect({ conversationId: convId });
      return { content: [{ type: 'text', text: '已注销本机 GitHub 账号' }], structuredContent: res };
    }

    if (name === 'app_select_repo') {
      const res = await manager.selectRepo(args.repo, args.branch || '', { conversationId: convId });
      if (res.error) return { isError: true, content: [{ type: 'text', text: res.error }], structuredContent: res };
      if (args.includeOverview && res.selectedRepo) {
        res.overview = await manager.fetchRepoOverview(res.selectedRepo, { conversationId: convId });
      }
      return {
        content: [{ type: 'text', text: `已在当前会话切换目标仓库为 ${res.selectedRepo}@${res.selectedBranch}` }],
        structuredContent: res,
      };
    }

    if (name === 'app_unselect_repo') {
      const res = await manager.unselectRepo({ conversationId: convId });
      return {
        content: [{ type: 'text', text: '已切回仅连接账号（不绑定特定仓库）模式' }],
        structuredContent: res,
      };
    }

    if (name === 'app_save_proxy') {
      manager.updateSettings({ proxy: args.proxy || 'auto' });
      const card = await manager.buildCardPayload({ includeRepos: false, verifyOnline: true });
      return { content: [{ type: 'text', text: '已保存代理设置' }], structuredContent: card };
    }

    return { isError: true, content: [{ type: 'text', text: `Unknown tool: ${name}` }] };
  }

  async function readResource(uri) {
    if (uri === APP_URI) {
      const htmlPath = process.env.GITHUB_CONNECT_APP_HTML || path.join(__dirname, 'card.html');
      const html = fs.readFileSync(htmlPath, 'utf8');
      return {
        contents: [
          {
            uri: APP_URI,
            mimeType: 'text/html;profile=mcp-app',
            text: html,
            _meta: {
              ui: {
                prefersBorder: false,
                csp: {
                  resourceDomains: ['https://avatars.githubusercontent.com'],
                },
              },
            },
          },
        ],
      };
    }

    if (typeof uri === 'string' && uri.startsWith('github://repo/')) {
      const raw = uri.slice('github://repo/'.length);
      const atIdx = raw.indexOf('@');
      const repoPart = atIdx === -1 ? raw : raw.slice(0, atIdx);
      const branchPart = atIdx === -1 ? 'main' : raw.slice(atIdx + 1) || 'main';
      const st = manager.getStatusSummary();
      const decodedRepo = safeDecode(repoPart);
      const decodedBranch = safeDecode(branchPart);
      const info = {
        connectedAccount: st.login,
        repository: decodedRepo,
        branch: decodedBranch,
        sessionScoped: true,
        hint: `Session-scoped GitHub target (${decodedRepo}@${decodedBranch}): use github_api (/repos/${decodedRepo}/...) or github_repo_overview for REST API / PR / Issue / Actions queries, and collaborate with Antigravity native git & gh -R ${decodedRepo} (permissioned-github) for local clone/fetch/push.`,
      };
      return {
        contents: [
          {
            uri,
            mimeType: 'application/json',
            text: JSON.stringify(info, null, 2),
          },
        ],
      };
    }

    return null;
  }

  async function handleJsonRpc(msg) {
    if (!msg || typeof msg !== 'object') return null;
    const { id, method } = msg;
    const params = msg.params && typeof msg.params === 'object' ? msg.params : {};

    if (method === 'notifications/initialized') return null;

    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: params.protocolVersion || '2024-11-05',
          capabilities: {
            tools: {},
            resources: {},
          },
          serverInfo: {
            name: 'github-connect',
            version: '2.0.0',
          },
        },
      };
    }

    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }

    if (method === 'tools/list') {
      return { jsonrpc: '2.0', id, result: { tools } };
    }

    if (method === 'tools/call') {
      try {
        const result = await callTool(params.name, params.arguments || {});
        return { jsonrpc: '2.0', id, result };
      } catch (err) {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [{ type: 'text', text: err?.message || 'Tool execution failed' }],
          },
        };
      }
    }

    if (method === 'resources/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          resources: [
            {
              uri: APP_URI,
              name: 'agyConnect GitHub Inline Card',
              mimeType: 'text/html;profile=mcp-app',
            },
          ],
        },
      };
    }

    if (method === 'resources/templates/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          resourceTemplates: [
            {
              uriTemplate: 'github://repo/{repo}@{branch}',
              name: 'GitHub Repository Context',
              mimeType: 'application/json',
            },
          ],
        },
      };
    }

    if (method === 'resources/read') {
      try {
        const res = await readResource(params.uri);
        if (!res) {
          return { jsonrpc: '2.0', id, error: { code: -32602, message: `Resource not found: ${params.uri}` } };
        }
        return { jsonrpc: '2.0', id, result: res };
      } catch (err) {
        return { jsonrpc: '2.0', id, error: { code: -32603, message: err?.message || 'Resource read failed' } };
      }
    }

    if (id === undefined || id === null) return null;
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  }

  return { tools, callTool, readResource, handleJsonRpc, manager };
}

const isMain = (() => {
  if (process.env.AGY_TEST_NO_START === '1' || !process.argv[1]) return false;
  try {
    return (
      fs.realpathSync(path.resolve(process.argv[1])).toLowerCase() ===
      fs.realpathSync(fileURLToPath(import.meta.url)).toLowerCase()
    );
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
  }
})();

if (isMain) {
  const dataDir = parseCliDataDir();
  const srv = createGithubMcpServer({ dataDir });
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false });
  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch (err) {
      process.stderr.write(`[github-connect] JSON parse error: ${err?.message || err}\n`);
      process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`);
      return;
    }
    try {
      const reply = await srv.handleJsonRpc(msg);
      if (reply) process.stdout.write(`${JSON.stringify(reply)}\n`);
    } catch (err) {
      process.stderr.write(`[github-connect] JSON-RPC error: ${err?.message || err}\n`);
      if (msg && msg.id !== undefined && msg.id !== null) {
        process.stdout.write(
          `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: err?.message || 'Internal error' } })}\n`,
        );
      }
    }
  });
}
