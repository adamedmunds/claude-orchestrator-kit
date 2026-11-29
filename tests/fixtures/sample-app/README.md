# sample-app

A fixture for the orchestrator kit's tests. Tests copy it into a temporary git repo; never change it in place.

`node server.mjs` serves a refund page on `PORT` (default 3100): an "Amount" field and a "Refund" button that posts to `POST /api/refunds` and shows "Refund issued: <amount>". `GET /health` is the health check. Refunds live in memory until the server stops.
