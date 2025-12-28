## 目标与技术栈（极简版）

* 目标：一个网页能打开仓库只读文件；对“协作文件”用 Loro + CodeMirror 6 实时协作；协作文件是**可列出的多个**，用一个 `collab_files: string[]` 表示。
* 前端：单页 `public/index.html + public/app.ts`（原生 DOM，不用 React）。
* 后端：单进程 `src/main.rs`（Rust + axum + 静态文件服务）。
* 仓库：假设已经在本机有一个工作目录 `REPO_DIR`（POC 不做 git sync / webhooks）。
* 持久化：**先不做**（重启丢数据）。需要的话再加“每个 doc 一份快照文件”，也能控制在 +100 行以内。

---

## 模块与接口（把所有东西压成 2~3 个文件）

### A) Repo 只读查看（~120 LOC）

* `GET /api/repo/list`

  * 返回一个扁平列表（不做树）：`{ files: string[] }`
  * 实现：`git -C REPO_DIR ls-files`（或遍历目录，但要做 ignore + 安全，LOC 会涨）
* `GET /api/repo/file?path=`

  * 只读返回文本（限制大小，例如 1MB；超出直接 413）
  * path 必须：不含 `..`，必须在 `REPO_DIR` 内

> 只做扁平 list + file，UI 侧用搜索过滤代替文件树（省 200 行+）。

### B) 协作文件注册表 Collab Registry（~80 LOC）

* 内存结构：

  * `collab_files: Set<string>`（启动时从 `collab.json` 读一次；写入也只写这一个文件）
* 规则（减少安全/复杂度）：

  * 任何用户都能创建协作文件，但只能创建到 `collab/` 前缀下，例如 `collab/<name>.<ext>`
  * 这样你不用 RBAC，也不至于用户乱写覆盖仓库文件
* 接口：

  * `GET /api/collab/list` -> `{ files: string[] }`
  * `POST /api/collab/create { path }`

    * 校验 path 前缀 + 字符集 + 不重复
    * 创建后加入 `collab_files` 并写 `collab.json`

> “后台标记哪些文件可协作”这条在 POC 里可以退化为：你手改 `collab.json` 或用一个 admin token 接口（可选，+30 行）。

### C) CRDT 文档与 WS 同步（~350 LOC）

* 文档管理：

  * `docs: Map<doc_id, LoroDoc>`
  * `doc_id = repo_id + ":" + path`（POC 不 hash，直接拼字符串）
* 文档初始化：

  * 如果 `path` 在 `collab_files`：

    * 若 doc 不存在：从 `REPO_DIR/path` 读一次作为初始内容（如果不存在就空）
    * 用 Loro text container 保存（比如 `doc.getText("t")`）
* WS：

  * `ws://host/ws?path=<协作文件路径>&sid=<session_id>`
  * 加入房间：`rooms: Map<path, Set<ws>>`
  * 消息最小化就两种：

    1. `sync`：新连接加入后，服务端直接发一次“当前完整状态”（POC 直接发 export 快照/updates）
    2. `update`：客户端发增量，服务端 apply 后广播给同房间其它连接
* 注意：POC 不做 presence、光标、多光标渲染（省 150~250 行）。

> 关键取舍：**不做 state_vector 差量补丁算法**，新加入就直接发“当前完整状态”。对 POC 足够，且大幅减代码。

### D) 前端（~300 LOC）

* 左侧：两个列表

  1. Repo files（只读）：来自 `/api/repo/list`
  2. Collab files（可编辑）：来自 `/api/collab/list`
* 点击 repo file：`fetch /api/repo/file` -> 用 CodeMirror 只读模式展示
* 点击 collab file：

  * 打开 WS
  * 初始化 CodeMirror + loro-codemirror binding
* “创建协作文件”按钮：输入文件名（自动前缀 `collab/`），POST `/api/collab/create`

> UI 不做路由、不做复杂布局，纯 DOM 拼起来即可。CodeMirror 的语言模式也先不做自动检测（省很多行），先统一纯文本。

---

## 代码量预算（确保 ≤1000 行）

* `src/main.rs`：~300 行

  * 静态文件服务 + 2 个 repo API + 2 个 collab API + ws rooms + doc map + 安全校验
* `public/app.ts`：~320 行

  * DOM UI + fetch + CodeMirror 初始化 + WS 连接 + loro 绑定
* `public/index.html`：~60 行
* `collab.json`：数据文件，不算 LOC
* 可选测试脚本 `tests/smoke.ts`：~50 行（或不要测试文件，用 node 脚本手测）

合计：**~930 行**（不含依赖、lockfile、node_modules）。

---

## 测试方式（不写很多代码也能覆盖关键路径）

1. 手测脚本（0 行）：开两个浏览器窗口（或无痕）同时编辑同一 collab 文件，看是否实时同步。
2. 最小自动化（可选 ~50 行）：

* node 脚本起两个 WS 客户端，对同一 doc 发 update，最后从服务端拉取“完整状态”比对一致。

3. 安全回归（手测）：

* `path=../../etc/passwd` 应该 400
* 超大文件应 413 或提示

---
