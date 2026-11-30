// Starts the sample app: node server.mjs (PORT, default 3100; 0 picks a free one).
import http from "node:http";
import { createApp } from "./src/app.mjs";

const port = Number(process.env.PORT ?? 3100);
const server = http.createServer(createApp());
server.listen(port, "127.0.0.1", () => {
  console.log(`sample-app listening on http://127.0.0.1:${server.address().port}`);
});
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => server.close(() => process.exit(0)));
