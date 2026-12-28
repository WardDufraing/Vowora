import { expect, it } from "vitest";
import {
  defaultGuestLabels,
  emptyGuestDetails,
  fullEvent,
  guestDetailsSchema,
  guestLabelCommandSchema,
  validDietaryCounts,
  removeGuestLabelAssignments,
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
    { action: "grant", enabled: true, confirmed: true, weddingId: "other" },
  ])
    expect(
      guestLabelCommandSchema.safeParse({ expectedVersion: 0, change }).success,
    ).toBe(false);
});

it("projects removals without changing the source preview or duplicating replacements", () => {
  const details = emptyGuestDetails();
  details.labels = ["brunch", "ceremony", "family"];
  details.dietary = [
    { id: "nuts", count: 2 },
    { id: "vegan", count: 1 },
  ];
  details.people = [
    {
      age: "adult",
      number: 1,
      id: crypto.randomUUID(),
      name: null,
      labels: ["family", "nuts", "vegan"],
    },
  ];
  const original = structuredClone(details);
  const attendance = removeGuestLabelAssignments(details, "brunch", [
    "ceremony",
    "dinner",
  ]);
  expect(attendance.labels).toEqual(["ceremony", "family", "dinner"]);
  const dietary = removeGuestLabelAssignments(attendance, "nuts", []);
  expect(dietary.dietary).toEqual([{ id: "vegan", count: 1 }]);
  expect(dietary.people[0].labels).toEqual(["family", "vegan"]);
  const general = removeGuestLabelAssignments(dietary, "family", []);
  expect(general.labels).toEqual(["ceremony", "dinner"]);
  expect(general.people[0].labels).toEqual(["vegan"]);
  expect(details).toEqual(original);
});

it.each([true, false])(
  "requires explicit confirmation when setting planner management to %s",
  (enabled) => {
    const request = {
      expectedVersion: 0,
      change: { action: "grant", enabled },
    };
    expect(guestLabelCommandSchema.safeParse(request).success).toBe(false);
    for (const confirmed of [false, "true", 1, true])
      expect(
        guestLabelCommandSchema.safeParse({
          ...request,
          change: { ...request.change, confirmed },
        }).success,
      ).toBe(confirmed === true);
  },
);
