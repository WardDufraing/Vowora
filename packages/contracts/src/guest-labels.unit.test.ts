import { expect, it } from "vitest";
import {
  defaultGuestLabels,
  emptyGuestDetails,
  fullEvent,
  guestDetailsSchema,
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
