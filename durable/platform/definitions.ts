import { z } from "zod";

// Small, closed JSON Schema subset. No code, references, regular expressions,
// recursive shapes or runtime-provided schema fragments reach the model.
export const clientName = z.string().regex(/^client_[a-z][a-z0-9_]{0,47}$/);
const key = z
  .string()
  .regex(/^[a-z][A-Za-z0-9_]{0,47}$/)
  .refine((k) => !["constructor", "prototype", "toString", "valueOf", "toJSON"].includes(k));
const field = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("string"), maxLength: z.int().positive().max(16384) }),
  z
    .strictObject({ type: z.literal("integer"), minimum: z.int(), maximum: z.int() })
    .refine((f) => f.minimum <= f.maximum),
  z.strictObject({ type: z.literal("boolean") }),
]);
const shape = z
  .strictObject({
    type: z.literal("object"),
    properties: z.record(key, field),
    required: z.array(key).max(16),
    additionalProperties: z.literal(false),
  })
  .refine(
    (s) =>
      s.required.length === Object.keys(s.properties).length &&
      new Set(s.required).size === s.required.length &&
      s.required.every((k) => Object.hasOwn(s.properties, k)),
  );
export const clientDefinition = z.strictObject({
  name: clientName,
  description: z.string().trim().min(1).max(512),
  scope: z.string().trim().min(1).max(256),
  inputSchema: shape,
  outputSchema: shape,
  approval: z.enum(["owner", "installation"]),
  shared: z.boolean(),
});
export type ClientDefinition = z.infer<typeof clientDefinition>;

export function matches(schema: ClientDefinition["inputSchema"], data: unknown) {
  if (
    !data ||
    Array.isArray(data) ||
    typeof data !== "object" ||
    Object.keys(data).length !== schema.required.length ||
    JSON.stringify(data).length > 32768
  )
    return false;
  const values = data as Record<string, unknown>;
  return schema.required.every((key) => {
    if (!Object.hasOwn(data, key)) return false;
    const item = values[key];
    const f = schema.properties[key];
    switch (f.type) {
      case "boolean":
        return typeof item === "boolean";
      case "string":
        return typeof item === "string" && item.length <= f.maxLength;
      case "integer":
        return (
          typeof item === "number" && Number.isSafeInteger(item) && item >= f.minimum && item <= f.maximum
        );
    }
  });
}
