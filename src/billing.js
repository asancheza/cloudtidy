import { list, text } from "./metadata.js";

function amount(value) {
  if (value === null || value === undefined || value === "" || !Number.isFinite(Number(value)))
    throw new Error("Billing returned an invalid amount.");
  return Number(value);
}

function period(now) {
  const end = new Date(now); end.setUTCHours(0, 0, 0, 0);
  const start = new Date(end); start.setUTCDate(start.getUTCDate() - 30);
  return { start: start.toISOString().slice(0, 10), end: end.toISOString().slice(0, 10) };
}

export async function queryBilling(config, awsAccount, run, now) {
  const window = period(now), summaries = [];
  for (const provider of config.billingProviders) {
    if (provider === "aws") {
      const response = await run("aws", ["ce", "get-cost-and-usage", "--region", "us-east-1",
        "--time-period", `Start=${window.start},End=${window.end}`, "--granularity", "MONTHLY",
        "--metrics", "UnblendedCost", "--group-by", "Type=DIMENSION,Key=SERVICE", "--output", "json"]);
      if (response.NextPageToken) throw new Error("AWS billing returned truncated results; previous report is preserved.");
      const rows = [];
      let estimated = false;
      for (const time of list(response.ResultsByTime, "AWS billing periods")) {
        estimated ||= time.Estimated === true;
        for (const group of list(time.Groups, "AWS billing groups")) rows.push({
          service: text(group.Keys?.[0], "AWS billing service"), currency: text(group.Metrics?.UnblendedCost?.Unit, "AWS billing currency"),
          amount: amount(group.Metrics?.UnblendedCost?.Amount)
        });
      }
      summaries.push({ provider, account: awsAccount, ...window, rows, source: "AWS Cost Explorer · UnblendedCost",
        note: estimated ? "AWS marked at least one period estimated. Not a final invoice or resource-attributed savings." : "Reported unblended spend, not resource-attributed savings." });
    }
    if (provider === "azure") {
      for (const subscription of config.azureSubscriptions) {
        const scope = `/subscriptions/${subscription}/providers/Microsoft.CostManagement/query`;
        let url = `https://management.azure.com${scope}?api-version=2023-11-01`;
        const body = JSON.stringify({
          type: "ActualCost", timeframe: "Custom",
          timePeriod: { from: `${window.start}T00:00:00Z`, to: new Date(Date.parse(`${window.end}T00:00:00Z`) - 1).toISOString() },
          dataset: { granularity: "None", aggregation: { totalCost: { name: "PreTaxCost", function: "Sum" } },
            grouping: [{ type: "Dimension", name: "ServiceName" }] }
        });
        const rows = [], seen = new Set();
        while (url) {
          const target = new URL(url);
          if (target.protocol !== "https:" || target.host !== "management.azure.com" || target.username || target.password || target.hash
            || target.pathname.toLowerCase() !== scope.toLowerCase()
            || seen.has(url) || seen.size >= 100) throw new Error("Invalid or excessive Azure billing pagination.");
          seen.add(url);
          const response = await run("az", ["rest", "--method", "post", "--url", url, "--body", body,
            "--subscription", subscription, "--output", "json", "--only-show-errors"]);
          const properties = response.properties;
          const columns = list(properties?.columns, "Azure billing columns").map(column => column.name);
          const cost = columns.indexOf("PreTaxCost"), currency = columns.indexOf("Currency"), service = columns.indexOf("ServiceName");
          if ([cost, currency, service].some(index => index < 0)) throw new Error("Azure billing omitted required columns.");
          for (const row of list(properties.rows, "Azure billing rows")) {
            if (!Array.isArray(row)) throw new Error("Invalid Azure billing row.");
            rows.push({ service: text(row[service], "Azure billing service"), currency: text(row[currency], "Azure billing currency"), amount: amount(row[cost]) });
          }
          url = properties.nextLink || "";
        }
        summaries.push({ provider, account: subscription.toLowerCase(), ...window, rows, source: "Azure Cost Management · ActualCost",
          note: "Read-only Cost Management POST query; provider reporting lag applies. Not resource-attributed savings." });
      }
    }
    if (provider === "gcp") {
      for (const project of config.gcpProjects) {
        const sql = `SELECT service.description AS service, currency, SUM(cost + IFNULL((SELECT SUM(c.amount) FROM UNNEST(credits) AS c), 0)) AS amount FROM \`${config.billingTable}\` WHERE project.id = '${project}' AND usage_start_time >= TIMESTAMP('${window.start}') AND usage_start_time < TIMESTAMP('${window.end}') GROUP BY service, currency`;
        const response = await run("bq", ["--format=json", `--project_id=${project}`, "query", "--use_legacy_sql=false",
          "--max_rows=10000", "--maximum_bytes_billed=1000000000", sql]);
        const data = list(response, "GCP billing rows");
        if (data.length >= 10000) throw new Error("GCP billing may be truncated; narrow the export scope.");
        const rows = data.map(row => ({ service: text(row.service, "GCP billing service"), currency: text(row.currency, "GCP billing currency"), amount: amount(row.amount) }));
        summaries.push({ provider, account: project, ...window, rows, source: "GCP standard Cloud Billing BigQuery export · cost + credits",
          note: "Export freshness and availability depend on your billing setup. Read-only SQL creates a billable query job (1 GB scan cap); not resource-attributed savings." });
      }
    }
  }
  const grouped = summaries.map(summary => {
    const rows = new Map();
    for (const row of summary.rows) {
      const key = JSON.stringify([row.service, row.currency]);
      const existing = rows.get(key);
      if (existing) existing.amount += row.amount;
      else rows.set(key, { ...row });
    }
    return { ...summary, rows: [...rows.values()] };
  });
  return { enabled: config.billingProviders, summaries: grouped,
    note: "Last 30 completed UTC days. Currencies are never combined. Provider queries may incur charges and are opt-in." };
}
