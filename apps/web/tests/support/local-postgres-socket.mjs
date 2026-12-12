// Preloaded only in the isolated Playwright server. Neon ordinarily tunnels this
// same PostgreSQL wire protocol over WebSocket to a managed endpoint.
import { connect } from "node:net";

const target = new URL(process.env.DATABASE_URL);
if (
  target.hostname !== "127.0.0.1" ||
  process.env.DATABASE_MIGRATION_TARGET !== "test"
) {
  throw new Error(
    "Contact browser tests require disposable loopback PostgreSQL",
  );
}

globalThis.WebSocket = class LocalPostgresSocket extends EventTarget {
  constructor() {
    super();
    this.socket = connect({
      host: target.hostname,
      port: Number(target.port || 5432),
    });
    this.socket.on("connect", () => this.dispatchEvent(new Event("open")));
    this.socket.on("data", (data) =>
      this.dispatchEvent(new MessageEvent("message", { data })),
    );
    this.socket.on("error", () => this.dispatchEvent(new Event("error")));
    this.socket.on("close", () => this.dispatchEvent(new Event("close")));
  }
  send(bytes) {
    this.socket.write(bytes);
  }
  close() {
    this.socket.end();
  }
};
