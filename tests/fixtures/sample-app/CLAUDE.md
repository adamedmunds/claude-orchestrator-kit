# Sample app

A tiny Node web app used to test the orchestrator kit's setup: one page with a refund form, a JSON API, an in-memory store.

## Architecture

- `server.mjs` starts it: `npm start` (or `node server.mjs`), on `PORT` (default 3100). `GET /health` answers `{ "ok": true }`.
- `src/` holds plain ES modules; no framework, no dependencies. `src/app.mjs` has the routes and the page.
- `test/` holds `node:test` tests, one file per module.

## Conventions

- Run the tests with `npm test`.
- Conventional commit messages.
