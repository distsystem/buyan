# Repository Guidelines

## Project Structure & Module Organization

- `server.ts`: Node.js HTTP + WebSocket server (repo browsing + collab sync).
- `public/`: browser client (`app.ts`, `index.html`). Generated bundles like `public/app.js` are build outputs and should not be committed.
- `scripts/`: developer utilities (for example `scripts/smoke.ts`).
- `collab.json`: registry of collaborative document paths (metadata only; document contents are in-memory).

## Build, Test, and Development Commands

- `pnpm install`: install dependencies.
- `REPO_DIR=/abs/path/to/your/repo pnpm start`: build the client and run the server (default: `http://localhost:8787`, override with `PORT`).
- `pnpm build`: bundle `public/app.ts` via esbuild.
- `pnpm typecheck`: run strict TypeScript type checking (`tsc --noEmit`).
- `pnpm smoke`: start a temporary server and validate basic REST + WebSocket sync.

## Coding Style & Naming Conventions

- TypeScript ESM: keep Node stdlib imports as `node:*` and prefer `async/await`.
- Formatting: 2-space indentation; double quotes; keep changes consistent with existing files.
- Naming: `camelCase` (vars/functions), `PascalCase` (types/classes), `UPPER_SNAKE_CASE` (constants).
- Comments: minimal and in English; focus on non-obvious logic and invariants.
- Design: keep patches small and DRY (“Don’t Copy Yourself”).

## Testing Guidelines

- There is no unit-test runner yet. Update `scripts/smoke.ts` when you change APIs or the sync protocol.
- If you add/modify endpoints, also update `README.md` (“接口”) and cover the happy-path in smoke.

## Commit & Pull Request Guidelines

- Commits: English Conventional Commits (seen in history), e.g. `feat: ...`, `fix: ...`, `test: ...`, `chore: ...`.
- PRs: include a brief summary, how to test locally, and a screenshot/GIF for UI changes.
- Security note: the server reads from `REPO_DIR` and may bind to `0.0.0.0`; run only in a trusted environment.

