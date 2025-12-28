# Buyan 重构计划（以“用组件替换自写、显著降代码量”为目标）

## 1. 目标（可量化）

- 代码量：在不降功能的前提下，整体 LOC 目标 **-15% ~ -25%**（主要来自 UI/CSS 与样板代码）。
- 复杂度：把“手写 glue”替换为成熟组件（样式、渲染、HTTP、原子写文件、错误类型）。
- 体验：保持现有交互（Repo 只读浏览 + Collab 协作编辑 + 重启丢内容但保留列表）。

## 2. 约束与非目标

- 不引入“必须部署外部服务”的要求；默认仍是本地单机运行。
- 不做高级功能：presence/光标、权限系统、持久化协作文档内容、文件树、多语言高亮。
- 不为了“少几行”牺牲安全校验（路径穿越、大小限制等仍要保留）。

## 3. 现状热点（按代码量/重复度排序）

- `public/index.html`：大量内联 CSS（~130 行）。
- `public/app.ts`：手写 DOM 渲染 + 状态同步 + WS glue（~300 行）。
- `src/main.rs`：WS 房间广播 + JSON/BASE64 消息 + registry 读写样板（~460 行）。
- `scripts/smoke.ts`：与前端重复的 “WS/bytes/协议” glue（~150 行）。

## 4. 重构后目标架构（不改变产品形态）

- **前端**：组件化 UI（声明式渲染）+ 现成样式库（删内联 CSS）+ 统一的 API/错误处理工具。
- **后端**：保持 axum；用 `thiserror`/typed serde/原子写文件组件减少样板；WS 仍维持现有简化模型（加入即发快照）。
- **共享 TS**：抽出 `shared/`（API client、错误格式、bytes 编码/WS 消息类型）供浏览器与 smoke 复用，避免重复实现。

## 5. 依赖替换清单（建议）

### 5.1 前端（Node 依赖）

- 样式：`@picocss/pico`（或 `water.css`/`new.css`，择一）  
  目标：删除 `public/index.html` 中大段 `<style>`，只保留布局需要的少量 CSS。
- 渲染：`lit`（`lit` / `lit-html`）  
  目标：用模板渲染替代 `document.createElement` + 手写列表 diff。
- HTTP：`ky`（或 `ofetch`，择一）  
  目标：替换 `apiGetJson/apiPostJson` 的样板错误处理。
- 运行时校验（可选）：`zod`  
  目标：如果后端返回变更，前端更早报错；但可选（POC 可不加）。

### 5.2 后端（Rust 依赖）

- 错误类型：`thiserror`  
  目标：替代当前 `ApiError` 的样板构造函数，让错误更可组合。
- 原子写文件：`atomicwrites`（或 `staged_file`，择一）  
  目标：替代 `write_collab_registry_file` 中的临时文件命名/rename 样板。
- （可选）日志：`tracing` + `tracing-subscriber`  
  目标：让调试信息结构化；如果你更关注“降代码量”，这项可以不做或最后再加。

## 6. 分阶段实施计划（推荐顺序）

### Phase 0：基线与护栏（必做）

- 固化 smoke：确保 `pnpm smoke` 覆盖核心 happy-path（创建 collab、双端同步、repo 列表可用）。
- 记录当前 LOC：作为重构前后对比基线（只做一次，例如 `wc -l src/main.rs public/app.ts public/index.html scripts/smoke.ts`）。

**验收**：重构开始前 `pnpm smoke`、`pnpm typecheck`、`pnpm build` 均通过。

### Phase 1：删内联 CSS（最大收益、低风险）

- 引入 `@picocss/pico`（或替代品），`public/index.html` 移除大段 `<style>`。
- 把少量必须的布局 CSS 放到 `public/app.css`（例如 grid 两列/高度/CodeMirror 容器）。
- 对现有 `color-mix()` 用法做兼容处理：要么删掉 hover 的混色效果，要么给一个无 `color-mix()` 的降级样式。

**验收**：UI 可用且不明显退化；`public/index.html` 行数显著下降。

### Phase 2（可选）：前端模板化渲染（减少手写 DOM glue）

- 引入 `lit`（只用 `lit-html` 风格的 `render()` 即可，避免 decorators/自定义元素的样板），将列表渲染改为模板驱动（Repo 列表 + Collab 列表 + 顶部状态/标题）。
- 把“session token + dispose”逻辑保留，但将渲染与副作用拆开：
  - `state`：当前文件、模式、状态文本、列表数据
  - `effects`：openRepoFile/openCollabFile/createCollab/refresh 刷新
- CodeMirror 挂载保持 imperative（EditorView 本质上要 imperative），但用组件生命周期统一管理销毁。

**验收**：功能一致；`public/app.ts` 代码量下降、逻辑更集中；无重复的 DOM 创建代码。

### Phase 3：共享 TS 工具（DCY：浏览器 + smoke 复用）

- 新增 `shared/` 目录：
  - `shared/api.ts`：`ky` 实例、统一错误转文本
  - `shared/collab-wire.ts`：WS 消息类型（snapshot/update）、bytes 编解码（若仍需要）
- `public/app.ts` 与 `scripts/smoke.ts` 复用 `shared/`，删掉重复实现（优先用相对路径导入，避免引入 tsconfig paths/alias 的额外配置）。

**验收**：`scripts/smoke.ts` 明显变短；协议/错误处理只维护一份。

### Phase 4：后端去样板（类型化 + 组件化）

- `collab.json`：
  - 用 typed struct（如 `CollabRegistry { files: BTreeSet<String> }`）替代 `serde_json::Value` 手写解析。
  - 用 `atomicwrites` 替代临时文件命名/rename 代码。
- WS 消息：
  - 用 typed enum（`enum WsMsg { Snapshot{...}, Update{...} }`）替代 `parse_ws_message` 的动态 JSON 解析。
- 错误处理：
  - 用 `thiserror` 简化错误构造与转换；统一返回 `{ "error": "..." }`。

**验收**：`src/main.rs` 逻辑不变但更短；边界错误行为与 HTTP status 保持兼容。

### Phase 5：清理与文档

- 更新 `README.md`：补充“依赖变化/运行方式不变”的说明；如有新增端口/路径也要写清楚。
- 确保 `public/app.js` 仍是构建产物且不提交。

**验收**：README 与实际一致；新同学按 README 能跑通。

## 7. 预期 LOC 收益（粗估）

- `public/index.html`：177 → ~90–120（主要靠去掉内联 CSS）
- `public/app.ts`：304 → ~250–280（shared 工具；Phase 2 做模板化可再小幅下降）
- `scripts/smoke.ts`：157 → ~100–130（复用 shared 工具）
- `src/main.rs`：462 → ~420–450（typed serde + thiserror + atomicwrites）

## 8. 风险与回滚策略

- 风险：UI 框架/样式库替换带来的细节回归（布局、暗色模式、滚动）。
- 回滚：按 phase 合并；每个 phase 都保持 smoke 通过，必要时可单独回退到上一阶段。
