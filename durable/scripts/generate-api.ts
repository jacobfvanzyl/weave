// Generate the CLI decoder and its offline discovery data from the same contract.
import { URL } from "node:url";
import { readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { catalog } from "../../protocol/api/operations.ts";

const methods = catalog("person");
const processActions: string[] = [];
const variants = methods.map(({ name, input }) => {
  const variant = name
    .split(".")
    .map((word) => word[0].toUpperCase() + word.slice(1))
    .join("");
  const required: readonly string[] = input.required;
  const fields = Object.entries(
    input.properties as Record<string, { type: "string" | "boolean" | "object" | "integer" }>,
  ).map(([field, schema]) => {
    const key = field.replace(/[A-Z]/g, (letter) => "_" + letter.toLowerCase());
    const type = {
      string: "String",
      boolean: "bool",
      object: field === "definition" ? "TemplateDefinition" : "Cursor",
      integer: "u64",
    }[schema.type];
    if (!type) throw Error("Unknown API field type");
    return required.includes(field) ? key + ": " + type : key + ": Option<" + type + ">";
  });
  if (name.startsWith("process.")) {
    const args = fields.map((s) => s.split(":")[0]).join(", ");
    processActions.push(
      "Self::" + variant + "{" + args + "} => Some(ProcessAction::" + variant.slice(7) + "{" + args + "})",
    );
  }
  return '#[serde(rename = "' + name + '")] ' + variant + " { " + fields.join(", ") + " }";
});
const rust = execFileSync("rustfmt", ["--edition", "2024", "--emit", "stdout"], {
  encoding: "utf8",
  input: `// Generated from protocol/api/operations.ts by npm run generate --prefix durable.
use serde::Deserialize;
use weave_thread_protocol::v2::Cursor;
use weave_thread_protocol::v2::ProcessAction;
use weave_thread_protocol::v2::TemplateDefinition;

#[derive(Debug, Deserialize)]
#[serde(tag="method", content="args", rename_all_fields="camelCase", deny_unknown_fields)]
pub enum Call { ${variants.join(",\n")} }
impl Call {
    pub(super) fn process(self) -> Option<ProcessAction> {
        match self { ${processActions.join(",\n")}, _ => None }
    }
}
`,
});
for (const [file, contents] of [
  ["cli/src/commands/api/call.rs", rust],
  ["protocol/api/catalog.json", JSON.stringify(methods, null, 2) + "\n"],
]) {
  const path = new URL("../../" + file, import.meta.url);
  if (!process.argv.includes("--check")) writeFileSync(path, contents);
  else if (readFileSync(path, "utf8") !== contents)
    throw Error("Stale API bindings. Run npm run generate --prefix durable");
}
