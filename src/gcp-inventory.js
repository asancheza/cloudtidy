import { text, list, lifecycleMetadata } from "./metadata.js";

export const GCP_SERVICES = [
  { id: "GCP_VM", label: "GCP Compute instances", command: ["compute", "instances", "list"] },
  { id: "GCP_DISK", label: "GCP persistent disks", command: ["compute", "disks", "list"] },
  { id: "GCP_IP", label: "GCP reserved IPs", command: ["compute", "addresses", "list"] },
  { id: "GCP_LB", label: "GCP forwarding rules", command: ["compute", "forwarding-rules", "list"] },
  { id: "GCP_GKE", label: "Google Kubernetes Engine", command: ["container", "clusters", "list"] },
  { id: "GCP_STORAGE", label: "GCP Storage buckets", command: ["storage", "buckets", "list", "--raw"] }
];

export async function gcpInventory(config, run) {
  const resources = [], coverage = [];
  for (const project of config.gcpProjects) {
    const gcloud = (...args) => run("gcloud", [...args, "--project", project, "--format", "json", "--quiet"]);
    const identity = await gcloud("projects", "describe", project);
    if (identity.projectId !== project) throw new Error("GCP returned a different project.");
    for (const service of config.gcpServices) {
      const definition = GCP_SERVICES.find(item => item.id === service);
      const items = list(await gcloud(...definition.command), "GCP resource list");
      for (const data of items) {
        const name = text(data.name, "GCP resource name");
        const region = (data.location || data.zone || data.region || "global").split("/").at(-1).toLowerCase();
        const id = service === "GCP_STORAGE" ? `gs://${name}` : data.selfLink
          || (service === "GCP_GKE" ? `https://container.googleapis.com/v1/projects/${project}/locations/${region}/clusters/${name}` : null);
        if (service !== "GCP_STORAGE" && !text(id, "GCP resource ID").includes(`/projects/${project}/`))
          throw new Error("GCP returned an out-of-scope resource.");
        const details = {}, findings = [];
        if (service === "GCP_VM") details["Machine type"] = data.machineType?.split("/").at(-1) || "Unknown";
        if (service === "GCP_DISK") {
          details["Provisioned size"] = data.sizeGb === undefined ? "Unknown" : `${data.sizeGb} GiB`;
          details.Users = String(list(data.users ?? [], "GCP disk users").length);
          if (!data.users?.length) findings.push("GCP reports no disk users. Snapshots and data-retention requirements are unverified.");
        }
        if (service === "GCP_IP") {
          details.Address = data.address || "Unknown";
          if (data.status === "RESERVED") findings.push("GCP address is reserved, not in use. Ownership and reservation intent still require review.");
        }
        if (service === "GCP_LB") details.Target = data.target || data.backendService || "Not reported";
        if (service === "GCP_GKE") {
          details.Version = data.currentMasterVersion || "Unknown";
          details["Workload visibility"] = "Metadata only. Configure a Kubernetes context separately.";
        }
        if (service === "GCP_STORAGE") {
          details["Storage class"] = data.storageClass || "Unknown";
          details["Object visibility"] = "No objects or versions are read.";
          details["Retention policy"] = data.retentionPolicy ? "Present; review before any change" : "Not reported";
        }
        resources.push({
          provider: "gcp", account: project, kind: service, id: text(id, "GCP resource ID"), name, region,
          state: data.status || "exists", tags: lifecycleMetadata(data.resourceLabels || data.labels),
          metricId: service === "GCP_VM" && /^\d+$/.test(String(data.id)) ? String(data.id) : undefined,
          references: (data.disks || []).filter(d => typeof d.source === "string").map(d => ({ kind: "GCP_DISK", id: d.source })),
          deleteProtected: data.deletionProtection === true || data.retentionPolicy?.isLocked === true,
          details, configurationFindings: findings, scanScope: project
        });
      }
      coverage.push({ provider: "gcp", account: project, service, region: "project", scanScope: project, count: items.length });
    }
  }
  return { resources, coverage };
}
