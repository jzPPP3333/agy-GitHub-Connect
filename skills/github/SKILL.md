---
name: github
description: 呼出 GitHub 连接与仓库/分支选择卡片及右侧「GitHub 工作台」（支持一键复用本机 gh CLI、OAuth 设备流、PAT 登录，支持输入框左下角常驻按钮与原生仓库小胶囊），并通过 github_api / github_repo_overview 操作目标 GitHub 仓库的 PR、Issue、代码与 Actions。当用户输入 /github、要求连接/切换 GitHub 仓库或操作远程 GitHub 仓库时使用。
---

# agyConnect · GitHub 连接与双模协同技能（会话隔离 + 原生联合）

本技能由 `github-connect` 插件（移植并增强自 `Moon-shiyue/dsh-github-connect`）提供，支持**账号全局登录、目标仓库按会话（`conversation_id`）独立分布**，并与 Antigravity 原生 GitHub 能力（`git` + `gh` + `permissioned-github`）无缝联合。

## 1. 工具箱速查（MCP 服务：`github-connect_github_connect`）

> 调用以下工具时，请始终从 `<user_information>` 传入可选参数 `conversation_id`，使当前对话拥有独立的仓库锁定状态。

1. **`github_connect_card`**：
   - 在当前对话流内弹出交互式 GitHub 连接与选库卡片（支持 `gh` CLI 免密直连 / OAuth 设备流 / PAT，选中仓库后通过 `ui/update-model-context` 自动在当前会话输入框顶部挂出 `🐙 owner/repo · branch` 原生胶囊）。
2. **`github_status`**：
   - 只读查看当前是否已连接 GitHub、登录账号、最近在线验证时间，以及当前会话锁定的 `selectedRepo`、`selectedBranch` 与 `repoScope`（`session` / `workspace` / `global`）。
3. **`github_repo_overview`**：
   - 一次性聚合拉取目标仓库（省略时用当前会话锁定仓库）的未关闭 Pull Requests、未关闭 Issues 与最近 5 次 GitHub Actions 状态。
4. **`github_api`**：
   - 对 `https://api.github.com` 发起任意 REST 请求（`GET` / `POST` / `PATCH` / `PUT` / `DELETE`）。
   - `path` 支持查询参数（如 `?per_page=30&state=open`）及 `{repo}` 占位符（自动替换为本会话锁定的 `owner/repo`）。

## 2. 标准工作流与原生 GitHub 联合分工

- **连接或切换仓库**：当用户说「连接 GitHub」「切换仓库」「/github」时，调用 `github_connect_card`（传入 `conversation_id`，若提到了仓库名可传 `repo` 预选），并在需要常驻面板时附上 `[打开 GitHub 工作台](sidecar://github-connect/workbench/)`。
- **MCP 与原生 GitHub 双剑合璧**：
  1. **远端 API 读写 / PR & Issue 评审 / Actions 检查**：优先调用 `github_repo_overview` 或 `github_api`（零本地克隆开销，直接复用本插件系统代理与 CA 信任链）。
  2. **本地仓库 `git clone` / `fetch` / `push` 与受控 CLI 操作**：联合使用 Antigravity 原生 `git`（HTTPS）与 `gh -R owner/repo`（如遇沙箱权限拦截，按内置 `permissioned-github` 规范申请最小权限）。
  3. **先读后写，遇 `401` 不盲目重试**：不可逆写操作前先说明影响；一旦 `github_api` 返回 `401`，停止重试并调用一次 `github_connect_card` 引导授权。
