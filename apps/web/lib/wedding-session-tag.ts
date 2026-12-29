import { createHash } from "node:crypto";
// A stale browser tab must never retry its draft as a different signed-in user.
// This tag is only a consistency check. Every request authorizes independently.
export function weddingSessionTag(sessionId: string, weddingId: string) {
  return createHash("sha256")
    .update(JSON.stringify([sessionId, weddingId]))
    .digest("base64url");
}
