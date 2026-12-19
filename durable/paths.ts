// Workspace-relative paths shared by resource selection and file tools.
export function relativePath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    (value === "" ||
      value === "." ||
      value
        .split("/")
        .every((p) => p !== "" && p !== "." && p !== ".." && !/[\\\0]/.test(p) && !/^[a-z]:/i.test(p)))
  );
}
