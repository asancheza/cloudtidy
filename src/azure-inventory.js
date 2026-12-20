import { text, list, lifecycleMetadata } from "./metadata.js";

export const AZURE_SERVICES = [
  { id: "AZ_VM", label: "Azure virtual machines", type: "Microsoft.Compute/virtualMachines" },
  { id: "AZ_DISK", label: "Azure managed disks", type: "Microsoft.Compute/disks" },
  { id: "AZ_IP", label: "Azure public IPs", type: "Microsoft.Network/publicIPAddresses" },
  { id: "AZ_LB", label: "Azure load balancers", type: "Microsoft.Network/loadBalancers" },
  { id: "AZ_STORAGE", label: "Azure Storage Accounts", type: "Microsoft.Storage/storageAccounts" },
  { id: "AZ_AKS", label: "Azure Kubernetes Service", type: "Microsoft.ContainerService/managedClusters" },
  { id: "AZ_ARO", label: "Azure Red Hat OpenShift", type: "Microsoft.RedHatOpenShift/openShiftClusters" }
];

export async function azureInventory(config, run) {
  const resources = [], coverage = [];
  for (const subscription of config.azureSubscriptions) {
    const az = (...args) => run("az", [...args, "--subscription", subscription, "--output", "json", "--only-show-errors"]);
    const identity = await az("account", "show");
    if (identity.id?.toLowerCase() !== subscription.toLowerCase()) throw new Error("Azure returned a different subscription.");
    if (identity.environmentName && identity.environmentName !== "AzureCloud") throw new Error("Only Azure commercial-cloud ARM endpoints are supported.");
    for (const service of config.azureServices) {
      const definition = AZURE_SERVICES.find(item => item.id === service);
      const path = `/subscriptions/${subscription}/resources`;
      const query = new URLSearchParams({ "$filter": `resourceType eq '${definition.type}'`, "api-version": "2021-04-01" });
      let url = `https://management.azure.com${path}?${query}`;
      const items = [], pages = new Set();
      // ARM avoids implicit CLI resource-group/location defaults narrowing the inventory.
      while (url) {
        const target = new URL(url);
        if (target.protocol !== "https:" || target.host !== "management.azure.com" || target.username || target.password || target.hash
          || target.pathname.toLowerCase() !== path.toLowerCase()
          || pages.has(url) || pages.size >= 100) throw new Error("Invalid or excessive Azure inventory pagination.");
        pages.add(url);
        const response = await az("rest", "--method", "get", "--url", url);
        items.push(...list(response.value, "Azure resource list"));
        url = response.nextLink || "";
      }
      for (const item of items) {
        const id = text(item.id, "Azure resource ID");
        if (!id.toLowerCase().startsWith(`/subscriptions/${subscription.toLowerCase()}/`)) throw new Error("Azure returned an out-of-scope resource.");
        const data = await az("resource", "show", "--ids", id);
        if (data.id?.toLowerCase() !== id.toLowerCase() || !data.properties || typeof data.properties !== "object")
          throw new Error("Azure returned invalid resource details.");
        const p = data.properties;
        const details = { "Resource group": id.split("/")[4] || "Unknown", "Provisioning state": p.provisioningState || "Unknown" };
        let state = p.provisioningState || "exists";
        const findings = [];
        if (service === "AZ_VM") details["VM size"] = p.hardwareProfile?.vmSize || "Unknown";
        if (service === "AZ_DISK") {
          state = p.diskState || state;
          details["Disk state"] = p.diskState || "Unknown";
          details["Disk size"] = p.diskSizeGB === undefined ? "Unknown" : `${p.diskSizeGB} GiB`;
          if (p.diskState === "Unattached") findings.push("Azure reports an unattached disk. Data, backups and retention still require review.");
        }
        if (service === "AZ_IP") {
          details["IP address"] = p.ipAddress || "Not allocated";
          details.Association = p.ipConfiguration?.id || p.natGateway?.id || "None reported";
          if (!p.ipConfiguration && !p.natGateway) findings.push("Azure reports no public IP association. DNS and reservation intent are unverified.");
        }
        if (service === "AZ_LB") {
          const pools = list(p.backendAddressPools, "Azure backend pools");
          details["Backend pools"] = String(pools.length);
          if (!pools.length) findings.push("Azure load balancer has no backend pools. Rules, traffic and dependencies are not inspected.");
        }
        if (service === "AZ_STORAGE") {
          details["Access tier"] = p.accessTier || "Unknown";
          details["Data visibility"] = "No keys, blobs, files or objects are read.";
        }
        if (service === "AZ_AKS" || service === "AZ_ARO") {
          details.Version = p.kubernetesVersion || p.clusterProfile?.version || "Unknown";
          details["Workload visibility"] = "Metadata only. Configure a Kubernetes context separately.";
        }
        resources.push({
          provider: "azure", account: subscription.toLowerCase(), kind: service, id: id.toLowerCase(),
          name: text(data.name, "Azure resource name"), region: data.location || "global", state,
          tags: lifecycleMetadata(data.tags), details, configurationFindings: findings, scanScope: subscription.toLowerCase(),
          references: service === "AZ_VM" ? [p.storageProfile?.osDisk?.managedDisk?.id,
            ...(p.storageProfile?.dataDisks || []).map(d => d.managedDisk?.id)]
            .filter(id => typeof id === "string").map(id => ({ kind: "AZ_DISK", id: id.toLowerCase() })) : []
        });
      }
      coverage.push({ provider: "azure", account: subscription.toLowerCase(), service, region: "subscription",
        scanScope: subscription.toLowerCase(), count: items.length });
    }
  }
  return { resources, coverage };
}
