import { evidenceWindow } from "./evidence.js";

export async function resourceCosts(resources, config, run, now) {
  const window = evidenceWindow(now);
  const attach = (provider, account, id, currency, amount, source) => {
    if (typeof id !== "string" || typeof currency !== "string" || !currency || !["string", "number"].includes(typeof amount)
      || (typeof amount === "string" && !amount.trim()) || !Number.isFinite(Number(amount)))
      throw new Error("Invalid resource-attributed billing row.");
    const canonical = value => provider === "azure" ? value.toLowerCase()
      : provider === "gcp" ? value.replace(/^https:\/\/[^/]+\/(?:compute\/v1|v1)\//, "").replace(/^\/\/[^/]+\//, "") : value;
    const resource = resources.find(r => r.provider === provider && r.account === account && canonical(r.id) === canonical(id));
    if (!resource) return;
    resource.reportedCosts ??= [];
    const row = resource.reportedCosts.find(cost => cost.currency === currency && cost.source === source);
    if (row) row.amount += Number(amount);
    else resource.reportedCosts.push({ ...window, currency, amount: Number(amount), source,
      note: "Observed spend for this completed 14-day window; not a monthly forecast, realized savings or deletion approval." });
  };
  if (config.resourceCosts.includes("aws")) {
    const accounts = new Set(resources.filter(r => r.provider === "aws" && r.kind === "EC2").map(r => r.account));
    for (const account of accounts) {
      const ids = resources.filter(r => r.provider === "aws" && r.account === account && r.kind === "EC2").map(r => r.id);
      for (let offset = 0; offset < ids.length; offset += 20) {
        const filter = { And: [{ Dimensions: { Key: "LINKED_ACCOUNT", Values: [account] } },
          { Dimensions: { Key: "SERVICE", Values: ["Amazon Elastic Compute Cloud - Compute"] } },
          { Dimensions: { Key: "RESOURCE_ID", Values: ids.slice(offset, offset + 20) } }] };
        const data = await run("aws", ["ce", "get-cost-and-usage-with-resources", "--time-period",
          `Start=${window.start.slice(0, 10)},End=${window.end.slice(0, 10)}`, "--granularity", "DAILY", "--metrics", "UnblendedCost",
          "--filter", JSON.stringify(filter), "--group-by", "Type=DIMENSION,Key=RESOURCE_ID", "--region", "us-east-1", "--output", "json"]);
        if (data.NextPageToken || !Array.isArray(data.ResultsByTime)) throw new Error("Invalid or truncated AWS resource costs.");
        for (const period of data.ResultsByTime) {
          if (!Array.isArray(period.Groups)) throw new Error("AWS omitted resource-cost groups.");
          for (const group of period.Groups) attach("aws", account, group.Keys?.[0], group.Metrics?.UnblendedCost?.Unit,
            group.Metrics?.UnblendedCost?.Amount, period.Estimated ? "AWS Cost Explorer (provider marked estimated)" : "AWS Cost Explorer UnblendedCost");
        }
      }
    }
  }
  if (config.resourceCosts.includes("azure")) {
    for (const subscription of config.azureSubscriptions) {
      const scope = `/subscriptions/${subscription}/providers/Microsoft.CostManagement/query`;
      let url = `https://management.azure.com${scope}?api-version=2023-11-01`;
      const seen = new Set();
      const body = JSON.stringify({ type: "ActualCost", timeframe: "Custom",
        timePeriod: { from: window.start, to: new Date(Date.parse(window.end) - 1).toISOString() },
        dataset: { granularity: "None", aggregation: { total: { name: "PreTaxCost", function: "Sum" } },
          grouping: [{ type: "Dimension", name: "ResourceId" }] } });
      while (url) {
        const target = new URL(url);
        if (target.protocol !== "https:" || target.host !== "management.azure.com" || target.pathname.toLowerCase() !== scope.toLowerCase()
          || target.username || target.password || seen.has(url) || seen.size >= 100) throw new Error("Invalid Azure resource-cost pagination.");
        seen.add(url);
        const data = await run("az", ["rest", "--method", "post", "--url", url, "--body", body, "--subscription", subscription, "--output", "json"]);
        if (!Array.isArray(data.properties?.columns) || !Array.isArray(data.properties?.rows)) throw new Error("Azure omitted resource costs.");
        const columns = data.properties.columns.map(c => c.name);
        const indices = ["ResourceId", "Currency", "PreTaxCost"].map(c => columns.indexOf(c));
        if (indices.includes(-1)) throw new Error("Azure omitted resource-cost columns.");
        for (const row of data.properties.rows) {
          if (!Array.isArray(row)) throw new Error("Invalid Azure resource-cost row.");
          attach("azure", subscription.toLowerCase(), row[indices[0]], row[indices[1]], row[indices[2]], "Azure Cost Management ActualCost");
        }
        url = data.properties.nextLink || "";
      }
    }
  }
  if (config.resourceCosts.includes("gcp")) {
    for (const project of config.gcpProjects) {
      const sql = `SELECT resource.name AS resource_id, currency, SUM(cost + IFNULL((SELECT SUM(c.amount) FROM UNNEST(credits) c), 0)) AS amount FROM \`${config.detailedBillingTable}\` WHERE project.id='${project}' AND usage_start_time >= TIMESTAMP('${window.start}') AND usage_start_time < TIMESTAMP('${window.end}') AND resource.name IS NOT NULL GROUP BY resource_id,currency`;
      const rows = await run("bq", ["--format=json", `--project_id=${project}`, "query", "--use_legacy_sql=false",
        "--max_rows=10000", "--maximum_bytes_billed=1000000000", sql]);
      if (!Array.isArray(rows) || rows.length >= 10000) throw new Error("Invalid or truncated GCP resource costs.");
      for (const row of rows) attach("gcp", project, row.resource_id, row.currency, row.amount, "GCP detailed billing export · cost + credits");
    }
  }
}
