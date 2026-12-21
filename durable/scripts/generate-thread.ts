// Translate just the wire contract's records, string enums and tagged unions.
// Reject unsupported syntax so a new field can never silently disappear.
import ts from "typescript";
import { readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { URL, fileURLToPath } from "node:url";

const dir = fileURLToPath(new URL("../../protocol/thread/", import.meta.url));
// Keep declaration order (and therefore the generated bindings) stable.
function records(path: URL): ts.Statement[] {
  const file = ts.createSourceFile(path.pathname, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
  return file.statements.flatMap((s): ts.Statement[] => {
    if (ts.isImportDeclaration(s) && s.importClause?.isTypeOnly) return [];
    if (
      ts.isExportDeclaration(s) &&
      s.isTypeOnly &&
      !s.exportClause &&
      s.moduleSpecifier &&
      ts.isStringLiteral(s.moduleSpecifier)
    )
      return records(new URL(s.moduleSpecifier.text, path));
    return [s];
  });
}
const declarations = records(new URL("../../protocol/thread/v2.ts", import.meta.url));
const unsupported = (n: ts.Node): never => {
  throw Error("Unsupported wire declaration: " + n.getText());
};
const derived = (
  copy = false,
) => `#[derive(Clone,${copy ? " Copy," : ""} Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature="schema",derive(schemars::JsonSchema))]`;
function type(n: ts.TypeNode, inline = false): string {
  if (ts.isTypeReferenceNode(n) && !n.typeArguments) {
    // Keep other directory replies small. The Rust representation has
    // no effect on the generated wire format or JSON Schema.
    const name = n.typeName.getText();
    return !inline &&
      [
        "TreeResult",
        "GitResult",
        "GitSummary",
        "GitReview",
        "ProcessResult",
        "ComputeResult",
        "ComputeAction",
        "CommandResult",
        "CommandInfo",
        "ComputeGrant",
        "Review",
        "Visual",
        "ResourceResult",
      ].includes(name)
      ? "Box<" + name + ">"
      : name;
  }
  if (ts.isArrayTypeNode(n)) return "Vec<" + type(n.elementType, true) + ">";
  if (ts.isUnionTypeNode(n) && n.types.length === 2 && n.types[1].getText() === "null")
    return "Option<" + type(n.types[0]) + ">";
  if (n.kind === ts.SyntaxKind.StringKeyword) return "String";
  if (n.kind === ts.SyntaxKind.BooleanKeyword) return "bool";
  if (n.kind === ts.SyntaxKind.NumberKeyword) return "u64";
  return unsupported(n);
}
function fields(nodes: readonly ts.TypeElement[], pub = "") {
  return nodes
    .map((n) => {
      if (!ts.isPropertySignature(n) || !ts.isIdentifier(n.name) || !n.type) return unsupported(n);
      const name = n.name.text.replace(/[A-Z]/g, (c) => "_" + c.toLowerCase());
      const rust = type(n.type);
      if (!!n.questionToken && !rust.startsWith("Option<")) return unsupported(n);
      const attrs = n.questionToken
        ? '#[serde(default,skip_serializing_if="Option::is_none")]'
        : rust === "u64"
          ? '#[serde(deserialize_with="safe_integer")] #[cfg_attr(feature = "schema", schemars(range(max = MAX_SAFE)))]'
          : "";
      return attrs + pub + name + ":" + rust + ",";
    })
    .join("\n");
}
function literal(n: ts.TypeNode) {
  if (!ts.isLiteralTypeNode(n) || !ts.isStringLiteral(n.literal)) return unsupported(n);
  return n.literal.text;
}
const variant = (s: string) => s[0].toUpperCase() + s.slice(1);
function docs(n: ts.Node) {
  const comment = n
    .getFullText()
    .slice(0, n.getLeadingTriviaWidth())
    .match(/\/\*\*([\s\S]*?)\*\//);
  return comment ? "/// " + comment[1].trim() + "\n" : "";
}
function declaration(n: ts.Statement) {
  if (!ts.isTypeAliasDeclaration(n) || n.typeParameters) return unsupported(n);
  const {
    type: t,
    name: { text: name },
  } = n;
  if (ts.isTypeLiteralNode(t))
    return `${derived()}
    #[serde(deny_unknown_fields,rename_all="camelCase")]
    pub struct ${name}{${fields(t.members, "pub ")}}`;
  const values = ts.isUnionTypeNode(t) ? [...t.types] : [t];
  if (values.every(ts.isLiteralTypeNode))
    return `${derived(true)}
    #[serde(rename_all="camelCase")]
    pub enum ${name}{${values.map((v) => (name === "Protocol" ? "#[serde(rename=" + v.getText() + ")] V2," : docs(v) + variant(literal(v)) + ",")).join("\n")}}`;
  const items = values.map((v) => {
    if (!ts.isTypeLiteralNode(v)) return unsupported(v);
    const [tag, ...props] = v.members;
    if (!ts.isPropertySignature(tag) || tag.name.getText() !== "kind" || !tag.type) return unsupported(v);
    return docs(v) + variant(literal(tag.type)) + "{" + fields(props) + "},";
  });
  return `${derived()}
    #[serde(tag="kind",rename_all="camelCase",rename_all_fields="camelCase",deny_unknown_fields)]
    pub enum ${name}{${items.join("\n")}}`;
}

const source = `// Generated from protocol/thread/v2.ts by npm run generate --prefix durable.
use serde::Deserialize;
use serde::Serialize;

#[cfg(feature = "schema")]
use crate::MAX_SAFE;
use crate::safe_integer;

${declarations.map((n) => docs(n) + declaration(n)).join("\n\n")}`;
const rust = execFileSync("rustfmt", ["--edition", "2024", "--emit", "stdout"], {
  cwd: dir,
  input: source,
  encoding: "utf8",
});
const path = dir + "src/v2.rs";
if (process.argv.includes("--check")) {
  if (readFileSync(path, "utf8") !== rust)
    throw Error("Stale Thread bindings. Run npm run generate --prefix durable");
} else {
  writeFileSync(path, rust);
  execFileSync("cargo", ["test", "-p", "weave-thread-protocol", "--test", "schema", "published_v2"], {
    cwd: dir,
    stdio: "inherit",
    env: { ...process.env, UPDATE_THREAD_SCHEMA: "1" },
  });
}
