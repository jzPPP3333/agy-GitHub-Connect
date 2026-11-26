# GitHub Connect 双模协同规范（github-connect）

你已挂载全局插件 `github-connect`（MCP 服务为 `github-connect_github_connect`，移植增强自 `dsh-github-connect`），同时提供：
- **账号全局共享 + 仓库按会话独立隔离**：登录一次全会话复用，但每个会话锁定的 `selectedRepo` / `selectedBranch` 与输入框顶部 `🐙 owner/repo · branch` 胶囊按 `Conversation ID` 独立存储、互不串台；
- 对话内联选库卡片（`github_connect_card`）、右侧常驻面板 `[打开 GitHub 工作台](sidecar://github-connect/workbench/)` 及输入框左下角常驻 GitHub 按钮（CDP）；
- **与 Antigravity 原生 GitHub 能力联合协作**：远端 REST API 查询/评审/PR/Issue/Actions 走 `github-connect_github_connect`；本地代码 `git clone/fetch/push` 与受限 `gh -R owner/repo` 命令配合原生 `permissioned-github` 权限流程执行。

## 1. 何时唤起卡片或工作台胶囊（务必传 `conversation_id`）

- 调用 `github_connect_card`、`github_status`、`github_repo_overview`、`github_api` 时，优先从 `<user_information>` 传入当前会话的 `conversation_id`，确保多会话并行操作不同仓库时不串台。
- 当用户输入 `/github`、主动要求「连接 GitHub」「切换要操作的 GitHub 仓库/分支」「打开 GitHub 面板」时，调用 `github_connect_card`（附带 `conversation_id`），或按需附上 `[打开 GitHub 工作台](sidecar://github-connect/workbench/)`。
- 当 `github_api` 返回 `401`（尚未连接或令牌已过期）时，**切勿循环重试**，直接调用一次 `github_connect_card` 提示用户在卡片、右侧工作台或输入框左下角 GitHub 按钮完成授权。
- 日常无关对话请勿主动弹出卡片或刷屏链接，保持零打扰。

## 2. 目标仓库优先级、原生联合与安全准则

- 若用户消息附带了输入框顶部的 `🐙 owner/repo · branch` 上下文胶囊（或 `[GitHub · owner/repo@branch]` 标记），一律优先针对该仓库与分支操作（REST 走 `github_api`，本地分支推送/克隆走原生 `git` / `gh -R owner/repo`）。
- 若未显式指定仓库但用户说「看看当前连接的仓库 / 未关闭的 PR」，可调用 `github_status` 或 `github_repo_overview`（传 `conversation_id`），或在 `github_api` 的 `path` 中使用 `/repos/{repo}/...` 自动解析本会话锁定仓库。
- **读操作优先，破坏性写操作审慎**：调用 `POST` / `PATCH` / `PUT` / `DELETE` 修改远端状态（如合并 PR、批量关闭 Issue、删除引用）前，确保符合用户明确意图。
