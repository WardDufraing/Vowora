import { expect, it } from "vitest";
import {
  defaultGuestLabels,
  emptyGuestDetails,
  fullEvent,
  guestDetailsSchema,
  guestLabelCommandSchema,
  validDietaryCounts,
} from "./guest-labels.js";

it("requires every active part and at least one for Full event", () => {
  const labels = defaultGuestLabels();
  const d = emptyGuestDetails();
  expect(labels.map((l) => l.id)).toEqual([
    "ceremony",
    "reception",
    "dinner",
    "dance",
    "vegan",
    "vegetarian",
  ]);
  d.labels = ["dance", "ceremony", "dinner", "reception"];
  expect(fullEvent(d, labels)).toBe(true);
  d.labels.pop();
  expect(fullEvent(d, labels)).toBe(false);
  labels[1].hidden = true;
  expect(fullEvent(d, labels)).toBe(true);
  expect(fullEvent(d, [])).toBe(false);
});
it("counts overlapping categories independently and never invents identities", () => {
  const d = emptyGuestDetails();
  const dietary = ["vegan", "vegetarian"];
  d.dietary = dietary.map((id) => ({ id, count: 2 }));
  expect(validDietaryCounts(d, 2, dietary)).toBe(true);
  expect(d.people).toEqual([]);
  expect(validDietaryCounts(d, 1, dietary)).toBe(false);
  d.people.push({
    id: crypto.randomUUID(),
    age: "adult",
    number: 1,
    name: null,
    labels: dietary,
  });
  d.dietary.pop();
  expect(validDietaryCounts(d, 2, dietary)).toBe(false);
  expect(
    guestDetailsSchema.safeParse({ ...d, people: [...d.people, ...d.people] })
      .success,
  ).toBe(false);
});

it("accepts explicit zero without creating assignments, rejects invalid counts, repeated IDs and unconfirmed deletion", () => {
  const details = emptyGuestDetails();
  const parse = (count: number) =>
    guestDetailsSchema.safeParse({
      ...details,
      dietary: [{ id: "vegan", count }],
    });
  expect(parse(0).data).toEqual(details);
  for (const count of [-1, 0.5, Infinity])
    expect(parse(count).success).toBe(false);
  expect(
    guestDetailsSchema.safeParse({ ...details, labels: ["dance", "dance"] })
      .success,
  ).toBe(false);
  for (const change of [
    {
      action: "delete",
      id: "vegan",
      preview: "a".repeat(64),
      confirmed: false,
      replacements: [],
    },
    { action: "color", id: "vegan", color: "url(example)" },
    { action: "order", parts: ["dinner", "dinner"] },
    { action: "grant", enabled: true, weddingId: "other" },
  ])
    expect(
      guestLabelCommandSchema.safeParse({ expectedVersion: 0, change }).success,
    ).toBe(false);
});
