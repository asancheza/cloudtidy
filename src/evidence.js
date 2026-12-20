const DAYS = 14;
export function evidenceWindow(now) {
  const end = new Date(now); end.setUTCHours(0, 0, 0, 0);
  return { start: new Date(end.getTime() - DAYS * 86400000).toISOString(), end: end.toISOString() };
}
export function observedUsage(values, window, source, expected = DAYS * 24) {
  if (!values.every(v => typeof v === "number" && Number.isFinite(v) && v >= 0)) throw new Error("Invalid telemetry datapoint.");
  return { ...window, source, samples: values.length, expectedSamples: expected,
    status: !values.length ? "unknown" : values.some(v => v > 0) ? "activity-observed" : "zero-observed",
    maximum: values.length ? values.reduce((maximum, value) => Math.max(maximum, value), 0) : null,
    note: "Samples are not proof of continuous coverage or safe deletion. Reporting gaps and unobserved consumers remain possible." };
}
export async function enrichEvidence(resources, config, run, now, fetcher = fetch) {
  const window = evidenceWindow(now);
  for (const r of resources) {
    r.usage = { status: "unknown", source: "Not collected for this resource", samples: 0,
      note: "Unknown usage is not zero. Telemetry is opt-in and only supported metrics are queried." };
    if (config.operations.telemetry.includes(r.provider)) {
      if (r.provider === "aws") {
        const definitions = {
          EC2: ["AWS/EC2", "CPUUtilization", "InstanceId", r.id, "Average"],
          EBS: ["AWS/EBS", "VolumeReadOps", "VolumeId", r.id, "Sum"],
          NAT: ["AWS/NATGateway", "BytesOutToDestination", "NatGatewayId", r.id, "Sum"],
          ELB: r.details?.Type === "application" ? ["AWS/ApplicationELB", "RequestCount", "LoadBalancer", r.id.split(":loadbalancer/")[1], "Sum"] : null,
          RDS: ["AWS/RDS", "DatabaseConnections", "DBInstanceIdentifier", r.name, "Average"],
          LAMBDA: ["AWS/Lambda", "Invocations", "FunctionName", r.name, "Sum"]
        };
        const d = definitions[r.kind];
        if (d?.[3]) {
          const data = await run("aws", ["cloudwatch", "get-metric-statistics", "--namespace", d[0], "--metric-name", d[1],
            "--dimensions", JSON.stringify([{ Name: d[2], Value: d[3] }]), "--statistics", d[4], "--period", "3600",
            "--start-time", window.start, "--end-time", window.end, "--region", r.region, "--output", "json"]);
          if (!Array.isArray(data.Datapoints)) throw new Error("CloudWatch omitted datapoints.");
          r.usage = observedUsage(data.Datapoints.map(p => p[d[4]]), window, `CloudWatch ${d[1]} (${d[4]})`);
        }
      }
      if (r.provider === "azure" && r.kind === "AZ_VM") {
        const response = await run("az", ["monitor", "metrics", "list", "--resource", r.id, "--subscription", r.account,
          "--metric", "Percentage CPU", "--aggregation", "Average", "--interval", "PT1H", "--start-time", window.start,
          "--end-time", window.end, "--output", "json", "--only-show-errors"]);
        if (!Array.isArray(response.value)) throw new Error("Azure Monitor omitted metrics.");
        const values = response.value.flatMap(metric => {
          if (!Array.isArray(metric.timeseries)) throw new Error("Azure Monitor omitted time series.");
          return metric.timeseries.flatMap(series => {
            if (!Array.isArray(series.data)) throw new Error("Azure Monitor omitted datapoints.");
            return series.data.filter(p => p.average !== undefined).map(p => p.average);
          });
        });
        r.usage = observedUsage(values, window, "Azure Monitor Percentage CPU (Average)");
      }
      if (r.provider === "gcp" && r.kind === "GCP_VM" && r.metricId) {
        const auth = await run("gcloud", ["auth", "print-access-token", "--project", r.account]);
        if (typeof auth.accessToken !== "string" || !auth.accessToken) throw new Error("GCP telemetry authentication failed.");
        const url = new URL(`https://monitoring.googleapis.com/v3/projects/${r.account}/timeSeries`);
        url.search = new URLSearchParams({ filter: `metric.type="compute.googleapis.com/instance/cpu/utilization" AND resource.labels.instance_id="${r.metricId}"`,
          "interval.startTime": window.start, "interval.endTime": window.end, "aggregation.alignmentPeriod": "3600s",
          "aggregation.perSeriesAligner": "ALIGN_MEAN", view: "FULL", pageSize: "1000" }).toString();
        const response = await fetcher(url, { headers: { Authorization: `Bearer ${auth.accessToken}` }, signal: AbortSignal.timeout(45000), redirect: "error" });
        if (!response.ok) throw new Error(`GCP Monitoring query failed (${response.status}).`);
        const data = await response.json();
        if (data.nextPageToken || (data.timeSeries !== undefined && !Array.isArray(data.timeSeries))) throw new Error("Invalid or truncated GCP telemetry.");
        const values = (data.timeSeries || []).flatMap(series => {
          if (!Array.isArray(series.points)) throw new Error("GCP Monitoring omitted datapoints.");
          return series.points.map(point => point.value?.doubleValue);
        });
        r.usage = observedUsage(values, window, "GCP Monitoring CPU utilization (fraction, hourly mean)");
      }
    }
    r.dependencies = { consumers: [], references: r.references || [], coverage: "Selected inventory only; not a complete dependency graph." };
    if (config.evidence && r.provider === "aws" && r.kind === "S3") {
      const args = ["--bucket", r.name, "--expected-bucket-owner", r.account, "--region", r.region, "--output", "json"];
      const versioning = await run("aws", ["s3api", "get-bucket-versioning", ...args]);
      r.details["Bucket versioning"] = versioning.Status || "Not enabled";
      try {
        const lock = await run("aws", ["s3api", "get-object-lock-configuration", ...args]);
        if (!lock.ObjectLockConfiguration) throw new Error("S3 omitted Object Lock configuration.");
        r.details["Object Lock"] = lock.ObjectLockConfiguration.ObjectLockEnabled || "Unknown";
        if (lock.ObjectLockConfiguration.ObjectLockEnabled === "Enabled") r.deleteProtected = true;
      } catch (error) {
        if (error.awsErrorCode !== "ObjectLockConfigurationNotFoundError") throw error;
        r.details["Object Lock"] = "AWS explicitly reports no Object Lock configuration";
      }
    }
    if (r.kind === "NAT" && config.evidence) {
      const data = await run("aws", ["ec2", "describe-route-tables", "--filters", `Name=route.nat-gateway-id,Values=${r.id}`,
        "--region", r.region, "--output", "json"]);
      if (!Array.isArray(data.RouteTables)) throw new Error("AWS omitted route tables.");
      r.dependencies.consumers.push(...data.RouteTables.map(route => ({ kind: "ROUTE_TABLE", name: route.RouteTableId, id: route.RouteTableId })));
    }
    r.retention = { status: "unverified", note: "Verify backups, legal retention and restore capability with the owner; metadata is not a tested backup.",
      metadata: Object.fromEntries(Object.entries(r.details || {}).filter(([key]) => /retention|backup|snapshot|reclaim/i.test(key))) };
  }
  for (const source of resources) {
    for (const target of resources) {
      if (source === target || source.provider !== target.provider || source.account !== target.account) continue;
      if (source.kind === "SNAPSHOT" && (source.references || []).some(ref => ref.id === target.id))
        target.retention.metadata["Related owned snapshots"] = [...(target.retention.metadata["Related owned snapshots"] || []), source.id];
      if (source.kind !== "SNAPSHOT" && (source.references || []).some(ref => ref.id === target.id || (ref.name === target.name && ref.kind === target.kind
        && source.namespace === target.namespace))) target.dependencies.consumers.push({ id: source.id, name: source.name, kind: source.kind });
      if (target.kind === "KUBE_NAMESPACE" && source.namespace === target.name) target.dependencies.consumers.push({ id: source.id, name: source.name, kind: source.kind });
    }
  }
  for (const r of resources) {
    r.readiness = { status: r.deleteProtected || r.dependencies.consumers.length || r.usage.status === "activity-observed" ? "blocked" : "needs-review",
      note: "Never an automatic deletion approval. Active use, consumers and protection are review blockers; unknown evidence still requires investigation." };
  }
}
