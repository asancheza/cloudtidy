import { text, list, lifecycleMetadata } from "./metadata.js";

export const KUBE_SERVICES = [
  { id: "KUBE_NAMESPACE", label: "Kubernetes namespaces", resource: "namespaces" },
  { id: "KUBE_POD", label: "Kubernetes pods", resource: "pods" },
  { id: "KUBE_DEPLOYMENT", label: "Kubernetes deployments", resource: "deployments.apps" },
  { id: "KUBE_STATEFULSET", label: "Kubernetes StatefulSets", resource: "statefulsets.apps" },
  { id: "KUBE_DAEMONSET", label: "Kubernetes DaemonSets", resource: "daemonsets.apps" },
  { id: "KUBE_PVC", label: "Kubernetes PVCs", resource: "persistentvolumeclaims" },
  { id: "KUBE_SERVICE", label: "Kubernetes services", resource: "services" },
  { id: "KUBE_QUOTA", label: "Kubernetes resource quotas", resource: "resourcequotas" },
  { id: "KUBE_ROUTE", label: "OpenShift routes", resource: "routes.route.openshift.io" }
];

function metadata(data) {
  const allowed = new Set(["cloudtidy.io/environment", "cloudtidy.io/owner", "cloudtidy.io/repository",
    "cloudtidy.io/pr", "cloudtidy.io/expires-at", "cloudtidy.io/protected"]);
  const annotations = Object.fromEntries(Object.entries(data.metadata?.annotations || {}).filter(([key]) => allowed.has(key)));
  return lifecycleMetadata({ ...data.metadata?.labels, ...annotations });
}

export async function kubernetesInventory(config, run) {
  const resources = [], coverage = [], labels = new Map(), selectors = new Map();
  for (const context of config.kubeContexts) {
    const kubectl = (...args) => run("kubectl", ["--context", context, ...args, "--output", "json", "--request-timeout=45s"]);
    let namespaces;
    if (config.kubeNamespaces.includes("*")) {
      const response = await kubectl("get", "namespaces");
      namespaces = list(response.items, "Kubernetes namespaces");
    } else {
      namespaces = [];
      for (const name of config.kubeNamespaces) {
        const response = await kubectl("get", "namespace", name);
        if (response.kind !== "Namespace" || response.metadata?.name !== name) throw new Error("Kubernetes returned a different namespace.");
        namespaces.push(response);
      }
    }
    const scanScope = JSON.stringify([...config.kubeNamespaces].sort());
    for (const service of config.kubeServices) {
      const definition = KUBE_SERVICES.find(item => item.id === service);
      let count = 0;
      for (const namespace of namespaces) {
        const namespaceName = text(namespace.metadata?.name, "namespace name");
        const inherited = metadata(namespace);
        const namespaceProtected = ["kube-system", "kube-public", "kube-node-lease", "default"].includes(namespaceName)
          || namespaceName.startsWith("openshift") || ["prod", "production"].includes((inherited.Environment || "").trim().toLowerCase())
          || (inherited["cloudtidy:protected"] || "").trim().toLowerCase() === "true";
        const items = service === "KUBE_NAMESPACE" ? [namespace] : list(
          (await kubectl("get", definition.resource, "--namespace", namespaceName)).items, "Kubernetes resources"
        );
        for (const data of items) {
          if (service !== "KUBE_NAMESPACE" && data.metadata?.namespace !== namespaceName) throw new Error("Kubernetes returned an out-of-scope object.");
          const own = metadata(data);
          const inheritedFields = new Set(["Environment", "Owner", "cloudtidy:owner", "cloudtidy:repository",
            "cloudtidy:pr", "cloudtidy:expires-at", "cloudtidy:protected"]);
          const parent = Object.fromEntries(Object.entries(inherited).filter(([key]) => inheritedFields.has(key)));
          const lifecycle = { ...parent, ...own };
          if (own.Owner !== undefined && own["cloudtidy:owner"] === undefined) lifecycle["cloudtidy:owner"] = own.Owner;
          const details = { Namespace: namespaceName }, findings = [];
          const references = (data.metadata?.ownerReferences || []).map(ref => ({ id: ref.uid, name: ref.name, kind: ref.kind }));
          const podSpec = service === "KUBE_POD" ? data.spec : data.spec?.template?.spec;
          for (const volume of podSpec?.volumes || []) if (volume.persistentVolumeClaim?.claimName)
            references.push({ kind: "KUBE_PVC", name: volume.persistentVolumeClaim.claimName });
          if (service === "KUBE_POD") labels.set(data.metadata.uid, data.metadata.labels || {});
          if (service === "KUBE_SERVICE") selectors.set(data.metadata.uid, data.spec?.selector || {});
          let state = data.status?.phase || "exists";
          if (["KUBE_DEPLOYMENT", "KUBE_STATEFULSET", "KUBE_DAEMONSET"].includes(service)) {
            details["Desired replicas"] = String(data.spec?.replicas ?? data.status?.desiredNumberScheduled ?? "Unknown");
            details["Ready replicas"] = String(data.status?.readyReplicas ?? data.status?.numberReady ?? 0);
          }
          if (service === "KUBE_POD" && ["Failed", "Unknown"].includes(state)) findings.push(`Pod phase is ${state}. Investigate its controller; phase alone does not permit cleanup.`);
          if (service === "KUBE_PVC") {
            details["Storage class"] = data.spec?.storageClassName || "Not specified";
            details["Requested storage"] = data.spec?.resources?.requests?.storage || "Unknown";
            details["Persistent volume"] = data.spec?.volumeName || "Not bound";
            if (state === "Pending") findings.push("PVC is pending. Provisioning and data dependencies require investigation, not deletion.");
            if (config.evidence && data.spec?.volumeName) {
              const pv = await kubectl("get", "persistentvolume", data.spec.volumeName);
              if (pv.kind !== "PersistentVolume" || pv.metadata?.name !== data.spec.volumeName || pv.spec?.claimRef?.uid !== data.metadata.uid)
                throw new Error("Persistent volume does not match the selected PVC.");
              details["PV reclaim policy"] = pv.spec.persistentVolumeReclaimPolicy || "Unknown";
              details["PV snapshot / restore"] = "Not verified";
            }
          }
          if (service === "KUBE_SERVICE") details.Type = data.spec?.type || "Unknown";
          if (service === "KUBE_QUOTA") details["Resource limits"] = Object.entries(data.status?.hard || {}).map(([key, value]) => `${key}: ${value}`).join(", ") || "Not reported";
          if (service === "KUBE_ROUTE") {
            details.Host = data.spec?.host || "Not assigned";
            details["Target service"] = data.spec?.to?.name || "Unknown";
            if (data.spec?.to?.name) references.push({ kind: "KUBE_SERVICE", name: data.spec.to.name });
          }
          resources.push({
            provider: "kubernetes", account: context, cluster: context, namespace: namespaceName,
            kind: service, id: text(data.metadata?.uid, "Kubernetes resource UID"), name: text(data.metadata?.name, "Kubernetes object name"),
            region: context, state, tags: lifecycle, deleteProtected: namespaceProtected,
            details, references, configurationFindings: findings, scanScope,
            inventoryNote: service !== "KUBE_NAMESPACE" ? `Missing lifecycle metadata is inherited from namespace ${namespaceName}; namespace protection cannot be overridden by a child.` : undefined
          });
          count++;
        }
        for (const service of resources.filter(r => r.kind === "KUBE_SERVICE")) {
          const selector = selectors.get(service.id);
          if (!selector || !Object.keys(selector).length) continue;
          for (const pod of resources.filter(r => r.kind === "KUBE_POD" && r.account === service.account && r.namespace === service.namespace))
            if (Object.entries(selector).every(([key, value]) => labels.get(pod.id)?.[key] === value))
              service.references.push({ kind: "KUBE_POD", id: pod.id, name: pod.name });
        }
      }
      coverage.push({ provider: "kubernetes", account: context, service, region: context, scanScope, count });
    }
  }
  return { resources, coverage };
}
