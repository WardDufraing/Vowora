import {
  guestCollectionResponseSchema,
  type GuestLabelCommand,
} from "@vowora/contracts";

// New groups and label management have no group record to re-read.
// Use the authorized directory snapshot, with the smallest possible page.
export async function freshCatalog(api: string, tag: string) {
  const response = await fetch(api + "?limit=1", {
    headers: { "x-vowora-guest-session": tag },
    cache: "no-store",
  });
  if (response.status === 401 || response.status === 403) return null;
  if (!response.ok) throw new Error();
  const { data } = guestCollectionResponseSchema.parse(await response.json());
  return data.editable ? data.catalog : null;
}

export type ReorderUndo = { expectedVersion: number; parts: string[] };
export function postLabelChange(
  api: string,
  tag: string,
  command: GuestLabelCommand,
) {
  return fetch(api + "/labels", {
    method: "POST",
    headers: {
      "x-vowora-guest-session": tag,
      "content-type": "application/json",
    },
    body: JSON.stringify(command),
  });
}
