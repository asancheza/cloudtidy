export function text(value, field) {
  if (typeof value !== "string" || !value) throw new Error(`Inventory is missing ${field}.`);
  return value;
}

export function list(value, field) {
  if (!Array.isArray(value)) throw new Error(`Inventory is missing ${field}.`);
  return value;
}

export function tags(value) {
  if (value === undefined) return {};
  if (Array.isArray(value)) return Object.fromEntries(value.map(tag => [
    text(tag.Key ?? tag.key, "tag key"), typeof (tag.Value ?? tag.value) === "string" ? (tag.Value ?? tag.value) : text(tag.Value ?? tag.value, "tag value")
  ]));
  if (value && typeof value === "object" && Object.values(value).every(item => typeof item === "string")) return value;
  throw new Error("Inventory has invalid tags or labels.");
}

export function lifecycleMetadata(value) {
  const result = { ...tags(value) };
  const aliases = {
    environment: "Environment", owner: "Owner", name: "Name",
    "cloudtidy.io/environment": "Environment", "cloudtidy.io/owner": "cloudtidy:owner",
    "cloudtidy.io/repository": "cloudtidy:repository", "cloudtidy.io/pr": "cloudtidy:pr",
    "cloudtidy.io/expires-at": "cloudtidy:expires-at", "cloudtidy.io/protected": "cloudtidy:protected",
    cloudtidy_owner: "cloudtidy:owner", cloudtidy_pr: "cloudtidy:pr", cloudtidy_protected: "cloudtidy:protected"
  };
  for (const [key, value] of Object.entries(result)) {
    const canonical = aliases[key.toLowerCase()];
    if (canonical && result[canonical] === undefined) result[canonical] = value;
  }
  if (!result["cloudtidy:repository"] && result.cloudtidy_repo_owner && result.cloudtidy_repo_name)
    result["cloudtidy:repository"] = `${result.cloudtidy_repo_owner}/${result.cloudtidy_repo_name}`;
  if (!result["cloudtidy:expires-at"] && /^\d{4}-\d{2}-\d{2}$/.test(result.cloudtidy_expires_on || ""))
    result["cloudtidy:expires-at"] = `${result.cloudtidy_expires_on}T00:00:00Z`;
  return result;
}
