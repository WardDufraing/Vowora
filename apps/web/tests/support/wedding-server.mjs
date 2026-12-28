import "./local-postgres-socket.mjs";
import { nextStart } from "next/dist/cli/next-start.js";

// A timed-out Playwright worker can exit without running test teardown.
process.once("disconnect", () => process.exit(0));

// Use the production CLI's start routine. Port zero lets the OS bind a
// separate loopback listener for each schema, even across worker restarts.
const hostname = "127.0.0.1";
await nextStart({ hostname, port: 0 });
const port = Number(process.env.PORT);
if (!Number.isInteger(port) || port <= 0 || port > 65535)
  throw new Error("Missing wedding browser server port");
process.env.NEXT_PUBLIC_APP_URL = `http://${hostname}:${port}`;
process.send(port);
