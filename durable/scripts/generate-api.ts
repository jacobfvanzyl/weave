// Generate the CLI decoder and its offline discovery data from the same contract.
import { URL } from "node:url";
import { readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { catalog } from "../../protocol/api/operations.ts";

const methods = catalog("person");
const actions: string[] = [];
const variants = methods.map(({ name, input, output }) => {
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
      object:
        field === "definition"
          ? "TemplateDefinition"
          : field === "policy"
            ? "ComputePolicy"
            : field === "registration"
              ? "ComputerRegistration"
              : "Cursor",
      integer: "u64",
    }[schema.type];
    if (!type) throw Error("Unknown API field type");
    return required.includes(field) ? key + ": " + type : key + ": Option<" + type + ">";
  });
  if (output === "library") {
    const args = fields.map((s) => s.split(":")[0]).join(", ");
    actions.push(
      `Self::${variant}{${args}} => Some(DirectoryRequest::Library{action:TreeLibraryAction::${variant.slice(7)}{${args}}})`,
    );
  } else if (output === "command") {
    const args = fields.map((s) => s.split(":")[0]).join(", ");
    actions.push(
      `Self::${variant}{${args}} => Some(DirectoryRequest::Command{action:CommandAction::${variant.slice(7)}{${args}}})`,
    );
  } else if (name.startsWith("compute.")) {
    const args = fields.map((s) => s.split(":")[0]).join(", ");
    actions.push(
      `Self::${variant}{${args}} => {let action=ComputeAction::${variant.slice(7)}{${args}};Some(DirectoryRequest::Compute{action:Box::new(action)})}`,
    );
  }
  if (name.startsWith("process.") || name.startsWith("tree.") || name.startsWith("git.")) {
    const keys = fields.map((s) => s.split(":")[0]);
    const args = keys.join(", ");
    const tree = name.startsWith("tree.");
    const type = tree ? "Tree" : name.startsWith("git.") ? "Git" : "Process";
    const inner = keys.filter((field) => field !== "project").join(", ");
    const action = `${type}Action::${variant.slice(type.length)}{${inner}}`;
    const route =
      type === "Git"
        ? "DirectoryRequest::ProjectGit { project, action }"
        : keys.includes("project")
          ? `match project { Some(project) => DirectoryRequest::Project${type}{project,action}, None => DirectoryRequest::${type}{action} }`
          : `DirectoryRequest::${type}{action}`;
    actions.push(`Self::${variant}{${args}} => {let action=${action};Some(${route})}`);
  }
  return '#[serde(rename = "' + name + '")] ' + variant + " { " + fields.join(", ") + " }";
});
const rust = execFileSync("rustfmt", ["--edition", "2024", "--emit", "stdout"], {
  encoding: "utf8",
  input: `// Generated from protocol/api/operations.ts by npm run generate --prefix durable.
use serde::Deserialize;
use weave_thread_protocol::v2::CommandAction;
use weave_thread_protocol::v2::ComputeAction;
use weave_thread_protocol::v2::ComputePolicy;
use weave_thread_protocol::v2::ComputerRegistration;
use weave_thread_protocol::v2::Cursor;
use weave_thread_protocol::v2::DirectoryRequest;
use weave_thread_protocol::v2::GitAction;
use weave_thread_protocol::v2::ProcessAction;
use weave_thread_protocol::v2::TemplateDefinition;
use weave_thread_protocol::v2::TreeAction;
use weave_thread_protocol::v2::TreeLibraryAction;

#[derive(Debug, Deserialize)]
#[serde(tag="method", content="args", rename_all_fields="camelCase", deny_unknown_fields)]
pub enum Call { ${variants.join(",\n")} }
impl Call {
    pub(super) fn directory(self) -> Option<DirectoryRequest> {
        match self { ${actions.join(",\n")}, _ => None }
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
