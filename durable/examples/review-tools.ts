import type { ClientDefinition } from "../platform/definitions.ts";
type Shape = ClientDefinition["inputSchema"];
const shape = (properties: Shape["properties"]): Shape => ({
  type: "object",
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});
const path = { type: "string" as const, maxLength: 256 };
const line = { type: "integer" as const, minimum: 1, maximum: 100000 };
export const reviewTools: ClientDefinition[] = [
  {
    name: "client_context",
    description: "Return the path selected in the review editor.",
    scope: "The selected Working Tree path only",
    inputSchema: shape({}),
    outputSchema: shape({ path }),
    approval: "installation",
    shared: false,
  },
  {
    name: "client_navigate",
    description: "Navigate the selected editor to the source of a review finding.",
    scope: "Reveal one line in the selected file and share the cursor with review viewers",
    inputSchema: shape({ path, line }),
    outputSchema: shape({ path, line }),
    approval: "owner",
    shared: true,
  },
];
