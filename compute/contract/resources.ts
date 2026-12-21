/** A complete, independently granted combination. A null Computer uses placement policy. */
export type ResourceOption = {
  id: string;
  tree: string;
  label: string;
  directory: string;
  environment: string | null;
  version: string | null;
  profile: string | null;
  computer: string | null;
};
/** Only visible to a paired owner. Revision covers the selection and offered combinations. */
export type ResourceChoices = {
  revision: string;
  source: ResourceSource;
  selected: string | null;
  inherited: string | null;
  options: ResourceOption[];
};
export type ResourceSource = "default" | "session" | "thread" | "unavailable";
