import { describe, expect, it } from "vitest";
import {
  contactFieldsSchema,
  contactQuerySchema,
  updateContactSchema,
} from "./contacts.js";

const fields = {
  name: " Person ",
  types: ["vendor", "guest"],
  role: null,
  company: null,
  address: null,
  notes: null,
  methods: [
    { kind: "phone", label: "mobile", value: "+32 555 0100", preferred: true },
    {
      kind: "email",
      label: "work",
      value: "test@example.test",
      preferred: false,
    },
  ],
  visibility: "shared",
};

describe("manual contact input", () => {
  it("accepts multiple labels and one preferred method", () => {
    expect(contactFieldsSchema.parse(fields).name).toBe("Person");
    expect(
      contactFieldsSchema.safeParse({ ...fields, visibility: "private" })
        .success,
    ).toBe(true);
  });
  it("rejects duplicate types, invalid methods, unknown ownership fields and competing preferences", () => {
    for (const patch of [
      { types: ["guest", "Guest"] },
      { name: "  " },
      { creatorActorId: "spoof" },
      {
        methods: fields.methods.map((method) => ({
          ...method,
          preferred: true,
        })),
      },
      { methods: [{ ...fields.methods[0], value: "----" }] },
      { methods: [{ ...fields.methods[1], value: "wrong" }] },
    ])
      expect(
        contactFieldsSchema.safeParse({ ...fields, ...patch }).success,
      ).toBe(false);
  });
  it("canonicalizes appointment IDs and rejects repeated membership across letter cases", () => {
    const member = "019a1f5e-70a0-7000-8000-00000000000a";
    const update = {
      ...fields,
      expectedVersion: 1,
      appointedMembershipIds: [member.toUpperCase()],
    };
    expect(updateContactSchema.parse(update).appointedMembershipIds).toEqual([
      member,
    ]);
    expect(
      updateContactSchema.safeParse({
        ...update,
        appointedMembershipIds: [member, member.toUpperCase()],
      }).success,
    ).toBe(false);
  });
  it("bounds and allowlists search", () => {
    expect(contactQuerySchema.parse({}).limit).toBe(50);
    for (const input of [
      { limit: 101 },
      { limit: 0 },
      { visibility: "private" },
      { duplicateOf: "other" },
    ])
      expect(contactQuerySchema.safeParse(input).success).toBe(false);
  });
});
