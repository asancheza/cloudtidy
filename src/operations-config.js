export function operationsConfiguration(env = process.env) {
  const mode = env.CLOUDTIDY_MODE || "local";
  if (!["local", "internal"].includes(mode)) throw new Error("Invalid CLOUDTIDY_MODE.");
  const minutes = Number(env.CLOUDTIDY_SCAN_MINUTES || 0);
  if (!Number.isInteger(minutes) || minutes < 0 || (minutes !== 0 && minutes < 5) || minutes > 10080)
    throw new Error("Scan interval must be disabled (0) or 5–10080 minutes.");
  const csv = value => (value || "").split(",").map(s => s.trim()).filter(Boolean);
  const telemetry = csv(env.CLOUDTIDY_TELEMETRY);
  if (!telemetry.every(p => ["aws", "azure", "gcp"].includes(p))) throw new Error("Invalid telemetry provider.");
  const awsAccounts = csv(env.CLOUDTIDY_AWS_ACCOUNTS);
  if (!awsAccounts.every(id => /^\d{12}$/.test(id))) throw new Error("Invalid AWS account allowlist.");
  const profile = env.CLOUDTIDY_AWS_PROFILE || "";
  if (profile && !/^[A-Za-z0-9][A-Za-z0-9_.@-]{0,127}$/.test(profile)) throw new Error("Invalid AWS profile.");
  const webhook = env.CLOUDTIDY_SLACK_WEBHOOK || "";
  if (webhook) {
    const url = new URL(webhook);
    if (url.protocol !== "https:" || url.hostname !== "hooks.slack.com" || url.port || url.username || url.password
      || url.search || url.hash || !/^\/services\/[A-Za-z0-9/]+$/.test(url.pathname)) throw new Error("Invalid Slack webhook.");
  }
  const github = env.CLOUDTIDY_GITHUB_PROPOSALS === "1";
  const publicUrl = env.CLOUDTIDY_PUBLIC_URL || "";
  const oidc = { issuer: env.CLOUDTIDY_OIDC_ISSUER || "", clientId: env.CLOUDTIDY_OIDC_CLIENT_ID || "",
    clientSecret: env.CLOUDTIDY_OIDC_CLIENT_SECRET || "", orgClaim: env.CLOUDTIDY_OIDC_ORG_CLAIM || "",
    orgValue: env.CLOUDTIDY_OIDC_ORG_VALUE || "", admins: csv(env.CLOUDTIDY_OIDC_ADMINS), reviewers: csv(env.CLOUDTIDY_OIDC_REVIEWERS) };
  if (mode === "internal") {
    for (const value of [publicUrl, oidc.issuer]) {
      const url = new URL(value);
      if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash)
        throw new Error("Internal deployment requires HTTPS public URL and OIDC issuer.");
    }
    if (new URL(publicUrl).pathname !== "/" || !oidc.clientId || !oidc.orgValue || !oidc.admins.length
      || !/^[A-Za-z0-9_.-]+$/.test(oidc.orgClaim)) throw new Error("Incomplete internal OIDC organization/role configuration.");
  }
  return { mode, minutes, telemetry, awsAccounts, profile, webhook, github, publicUrl, oidc };
}
