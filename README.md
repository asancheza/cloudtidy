# CloudTidy

A local, read-only cleanup review application for AWS, Azure, Google Cloud and Kubernetes/OpenShift. Its compact dark/light web interface adapts Argorun's MIT-licensed visual theme (see `NOTICE`).

## Run

Requires Node.js 22.13 or newer. Install the maintained OIDC client with `npm ci` before `npm start`.

```sh
npm start
```

Open `http://127.0.0.1:4318`. The first report uses clearly labeled synthetic demo data for all providers. Search resources, filter by provider/type/status, inspect evidence, mark candidates reviewed or dismissed, and export JSON. Reports, reviews, jobs, sessions, proposals and durable audit persist in `.data/cloudtidy.sqlite`. Existing `.data/state.json` is imported once and preserved untouched. Review identities include mode, provider, account/context, region, namespace and resource ID; existing AWS review records migrate without being lost.

## GitHub Pages website

The public site opens with a **project landing page** explaining CloudTidy, its provider coverage, review workflow, guardrails and local/internal deployment. The **Overview / Demo** tabs embed the interactive application without leaving the site; the demo loads only when selected and keeps its state when switching tabs. `#demo` links directly to the Demo tab, and `demo.html` opens the standalone full-screen application. Without JavaScript, the Demo link still opens that standalone page.

The website uses Kube Commander's MIT-licensed **Linear design language**: the same neutral dark/light palettes, locally bundled Inter variable font, heading scale, pill buttons, understated navigation and wide product preview. The demo shares that palette and font. Licenses are included in `NOTICE` and `web/Inter-LICENSE.txt`.

The application is a **static, synthetic demo**, not a hosted cloud scanner. It reuses the Linear-inspired UI: provider/type filters, resource evidence, light/dark themes, browser-only reviews/drafts/history and downloadable demo JSON. The landing page and demo have independent theme controls.

```sh
npm ci
npm run build:pages
npm run preview:pages
```

Preview at `http://127.0.0.1:4319/cloudtidy/`. Project-relative assets work under `/cloudtidy/` on Pages. Stylesheets, scripts and demo links carry content-based versions so a redeployment does not reuse an older cached design. Only thirteen allowlisted files are generated in `dist/`; the build never reads `.data`, credentials, environment-specific inventory or a running backend. Unexpected output files cause a failure instead of being published or deleted.

Reviews and drafts remain in browser storage and never call `/api` endpoints. If browser storage is blocked, the UI discloses that changes are temporary. Export reflects the current browser's synthetic reviews. Live scans, OIDC, scheduling, database backups, Slack and GitHub publication are unavailable on Pages and need the separate Node backend. No live report should ever be copied into the public artifact.

Publish the built static files to the `gh-pages` branch with `npm run deploy:pages`. This command requires repository write/admin access, uses the configured GitHub account for the repository owner unless `GH_TOKEN` is explicitly provided, and never changes the globally active account. It uploads only the thirteen static files, then configures Pages to serve `gh-pages` at `/`. Concurrent branch updates are rejected, never force-pushed. `NOTICE.txt` preserves Argorun's MIT design attribution.

An optional Actions workflow is in `config/pages-workflow.yml.example`. If your credentials permit creating workflows, copy it to `.github/workflows/pages.yml` and select **Settings → Pages → Source → GitHub Actions**. It builds on the default branch or manual dispatch and deploys only `dist/`. The branch-based deployment does not require workflow-edit permission.

## Live inventory

Authenticate the relevant CLIs locally: `aws`, `az`, `gcloud`, `kubectl`, and optionally `gh` for PR lifecycle. The browser never receives their credentials. Live scans are opt-in and run only when you choose **Run scan → Scan configured providers**. CLIs and credentials are not installed or configured automatically.

```sh
CLOUDTIDY_LIVE=1 \
CLOUDTIDY_REGIONS=us-east-1,eu-west-1 \
CLOUDTIDY_SERVICES=EC2,EBS,EIP,NAT,ELB,RDS,SNAPSHOT,EKS,S3,LOGS,ECS,LAMBDA,ASG,ECR,RDS_CLUSTER \
CLOUDTIDY_REPOSITORIES=your-org/your-repo \
CLOUDTIDY_GP3_RATE=0.08 \
npm start
```

Only AWS is selected by default. All fifteen AWS service IDs are enabled by default. Set `CLOUDTIDY_SERVICES` to a comma-separated subset to limit scope and permissions; for example, `EC2,EBS,EIP`. Empty or unknown service IDs are rejected. Disabled services/providers are not claimed as scanned. Coverage records the last successful scan's service/scope counts, including inspected empty inventories; it is independent of the current configuration.

Use a dedicated AWS read-only identity. [`config/readonly-policy.json`](config/readonly-policy.json) lists the metadata-read actions needed for all collectors. It grants no resource mutations, object reads or log event reads. The policy uses `Resource: "*"` for account discovery; remove actions for disabled collectors and restrict resource-scoped tag/bucket reads where your access model permits. Existing IAM policies, bucket policies and SCPs still apply. No policy is installed automatically.

GitHub needs read access to pull requests in allowlisted GitHub.com repositories. AWS CLI handles inventory pagination. Every selected service and configured region must scan successfully; API/authentication errors preserve the previous inventory instead of silently presenting partial coverage. More resources mean more CLI calls and longer scans.

## Resource coverage

| ID | Inventory | Review signal / limitations |
| --- | --- | --- |
| `EC2` | Non-terminated instances | Lifecycle tags; no traffic/utilization metrics. |
| `EBS` | Volumes | Detached state; storage may still contain required data. Only gp3 base storage is estimated. |
| `EIP` | Elastic IP allocations | Missing association is a configuration finding, not proof the IP is disposable. |
| `NAT` | Non-deleted NAT gateways | State, VPC and subnet; routes and utilization are not inspected. |
| `ELB` | Application, Network and Gateway load balancers (v2) | Tags and target group count; no target groups is a finding, not proof of no traffic. Classic ELB, listeners and health are not inspected. |
| `RDS` | DB instances | Tags, engine, backup retention and deletion protection. AWS deletion protection blocks candidacy. Cluster membership links to the separate `RDS_CLUSTER` collector. |
| `SNAPSHOT` | EBS snapshots owned by this account (`--owner-ids self`) | Creation/source metadata and lifecycle tags. Age alone is not a cleanup criterion; source size is not billed snapshot size. |
| `EKS` | AWS EKS cluster metadata | Tags, version and AWS deletion protection when reported. No kubeconfig changes, Kubernetes API calls, nodes, pods or namespaces. |
| `S3` | General-purpose buckets in configured regions | Account-wide bucket listing and region discovery happen once; only configured regions get tag inventory. No objects, versions, size, Object Lock, replication or directory buckets are inspected. |
| `LOGS` | CloudWatch log groups | Tags, stored bytes and retention. Unlimited retention is a configuration finding, not deletion approval. No log events are read. |
| `ECS` | Services in listed ECS clusters | Tags, desired/running task counts; no task definitions, containers or utilization inspected. |
| `LAMBDA` | Lambda functions | Tags, runtime and memory; code and environment are not persisted. |
| `ASG` | Auto Scaling groups | Tags and configured capacities; scaling policies and utilization are not inspected. |
| `ECR` | Private ECR repositories | Tags and creation date; no image contents or deployment consumers inspected. |
| `RDS_CLUSTER` | RDS/Aurora clusters | Tags, engine, member count, backup retention and deletion protection. |

Configuration findings have their own view and do not enter cleanup savings unless they independently satisfy the lifecycle rule. RDS and EKS AWS deletion protection, when enabled, blocks cleanup candidacy alongside production/protected tags. S3's explicit `NoSuchTagSet` response is recorded as an untagged bucket; access denial and other failures remain scan errors.

All new resource types have unknown cleanup costs: there are no invented NAT hourly prices, snapshot-size estimates or bucket costs. Optional provider billing is shown separately. The demo includes all providers, protected resources and findings, with synthetic coverage explicitly labeled.

## Azure and Google Cloud

Select providers explicitly; multiple scopes are supported:

```sh
CLOUDTIDY_LIVE=1 \
CLOUDTIDY_PROVIDERS=azure,gcp \
CLOUDTIDY_AZURE_SUBSCRIPTIONS=00000000-0000-0000-0000-000000000000 \
CLOUDTIDY_GCP_PROJECTS=your-project-id \
npm start
```

Azure uses explicit `--subscription` for every read, never `az account set`. Subscription-wide ARM GET enumeration avoids implicit CLI resource-group/location defaults; continuation links must remain on the same subscription's commercial-cloud ARM endpoint. Sovereign Azure endpoints are not supported. It inventories VMs, managed disks, public IPs, load balancers, Storage Accounts, AKS and ARO through ARM resource metadata. IDs: `AZ_VM,AZ_DISK,AZ_IP,AZ_LB,AZ_STORAGE,AZ_AKS,AZ_ARO`. Select a subset with `CLOUDTIDY_AZURE_SERVICES`. Use Azure **Reader** on each approved subscription. It does not query storage keys, credentials, blob contents, VM environments or Kubernetes workloads. Unattached disks, unassociated IPs and absent backend pools are findings, not cleanup permission.

GCP uses explicit `--project` for every read, never `gcloud config set`. It inventories Compute instances, persistent disks, reserved IPs, forwarding rules, GKE and Storage buckets. IDs: `GCP_VM,GCP_DISK,GCP_IP,GCP_LB,GCP_GKE,GCP_STORAGE`. Select a subset with `CLOUDTIDY_GCP_SERVICES`. [`config/gcp-readonly.yaml`](config/gcp-readonly.yaml) lists custom-role permissions; no role is created automatically. Forwarding rules are not a complete load-balancer topology. Locked bucket retention and reported deletion protection block candidacy; storage objects are not read.

Azure tags normalize case-insensitive `environment`/`owner` to the existing lifecycle keys. GCP label syntax cannot represent GitHub slashes or ISO timestamps. Use label-compatible values:

```text
environment=preview
cloudtidy_owner=platform
cloudtidy_repo_owner=your-org
cloudtidy_repo_name=your-repo
cloudtidy_pr=284
cloudtidy_expires_on=2026-12-18
cloudtidy_protected=true
```

`cloudtidy_expires_on` becomes midnight UTC on that explicit date; invalid calendar dates do not trigger candidacy. Split repository labels work only for label-compatible owner/repository names; otherwise use expiry-based review without PR verification. Untagged resources remain in inventory without invented lifecycle.

## Kubernetes, ROSA and ARO

Use existing authenticated kubeconfig contexts. No kubeconfig, context, cloud credentials or cluster objects are modified:

```sh
CLOUDTIDY_LIVE=1 \
CLOUDTIDY_PROVIDERS=kubernetes \
CLOUDTIDY_KUBE_CONTEXTS=your-rosa-context,your-aro-context \
CLOUDTIDY_KUBE_NAMESPACES=preview-checkout,preview-payments \
CLOUDTIDY_KUBE_FLAVOR=openshift \
npm start
```

The connector works with EKS, AKS, GKE, ROSA, ARO and other compatible Kubernetes/OpenShift clusters. Contexts and namespace scope are required. Set `CLOUDTIDY_KUBE_NAMESPACES='*'` only for explicitly intended cluster-wide namespace inventory.

Supported IDs: `KUBE_NAMESPACE,KUBE_POD,KUBE_DEPLOYMENT,KUBE_STATEFULSET,KUBE_DAEMONSET,KUBE_PVC,KUBE_SERVICE,KUBE_QUOTA,KUBE_ROUTE`. Default Kubernetes flavor excludes routes; `openshift` enables them. Override with `CLOUDTIDY_KUBE_SERVICES`. Route API failures are surfaced, not silently treated as no routes.

[`config/kubernetes-readonly.yaml`](config/kubernetes-readonly.yaml) defines a **ClusterRole only**, with get/list for supported types and no Secrets, exec, logs or mutation permissions. An administrator must bind permissions appropriately. Prefer namespace RoleBindings for namespaced reads plus explicitly scoped namespace-get permissions; wildcard inventory requires namespace-list permission. Nothing is applied automatically.

Use the `cloudtidy.io/environment` label and annotations `cloudtidy.io/owner`, `repository`, `pr`, `expires-at`, `protected` (each with the `cloudtidy.io/` prefix). Missing lifecycle fields inherit from namespace metadata. Namespace production/protection cannot be overridden by children. `default`, `kube-system`, `kube-public`, `kube-node-lease` and `openshift*` namespaces are protected.

Only selected metadata, status and whitelisted spec fields are persisted. Pod environments, container specs, Secret references, arbitrary annotations, route TLS keys and log contents are not persisted or exported. Pending PVCs and Failed/Unknown pods are findings, not deletion signals. Namespace cleanup requires reviewing every dependency and storage retention.

## Activity history

The latest 50 audit events are shown through **Activity history**, `/api/history` and report export. The full audit is retained in SQLite: `/api/audit` returns 100 records; pass `?before=SEQUENCE` using the last returned sequence for the next page. Events include actors, scan failures, retries, reviews, schedules, backups and publication outcomes. Each successful scan records up to 100 added/changed/no-longer-listed observations, with truncation explicitly indicated. Removal observations require matching scope coverage. Failed scans preserve the last successful report and create failure, not success, audit events.

## Optional reported spend

Billing queries are disabled by default. Enable only selected cloud providers:

```text
CLOUDTIDY_BILLING=aws,azure,gcp
CLOUDTIDY_GCP_BILLING_TABLE=export-project.dataset.gcp_billing_export_v1_account
```

- AWS: Cost Explorer `UnblendedCost` grouped by service. Requires `ce:GetCostAndUsage`; see [`config/aws-billing-policy.json`](config/aws-billing-policy.json).
- Azure: Cost Management read-only POST query with `ActualCost`/`PreTaxCost`, subscription scope. Requires **Cost Management Reader** and a supported billing agreement.
- GCP: existing **standard Cloud Billing BigQuery export**, queried using `bq`; net cost includes credits. Requires BigQuery Data Viewer on the export dataset and BigQuery Job User on each query project. CloudTidy does not create billing exports or datasets.

Queries may incur charges. GCP query jobs are capped at 1 GB processed each; a read-only SQL query still creates a billable job. The window is the last 30 completed UTC days; provider/export reporting lag applies. Currency is preserved per row, never combined across currencies. Reported spend is not resource-attributed savings, and cannot justify deletion. Billing failures preserve the whole previous report. Synthetic demo amounts are explicitly labeled.

Supported tags:

| Tag | Meaning |
| --- | --- |
| `Environment` | `preview`, `pr`, or `ephemeral` enables lifecycle candidacy. `prod`/`production` protects a resource. |
| `cloudtidy:repository` | Exact GitHub.com `owner/repo`, explicitly listed in `CLOUDTIDY_REPOSITORIES`. |
| `cloudtidy:pr` | Positive PR number; lifecycle checked with `gh api`. |
| `cloudtidy:expires-at` | Valid ISO timestamp with date, time and explicit timezone (`Z` or offset). An invalid value is reported, not used. |
| `cloudtidy:owner` or `Owner` | Claimed resource owner; must still be verified by a reviewer. |
| `cloudtidy:protected` | `true` blocks candidacy, even for closed PRs or expired previews. |

A non-protected, explicitly temporary resource becomes a candidate if its tagged PR is closed or its explicit expiration has passed. Detached storage alone is **not** sufficient. EC2 terminated instances are excluded.

## Costs and safety boundaries

- Estimates are not actual spend or realized savings. Only gp3 EBS base storage is estimated using the configured USD/GiB-month assumption (default `0.08`); verify the appropriate rate yourself. IOPS, throughput, discounts and taxes are excluded.
- Compute and other storage types have unknown costs. Unknowns are counted separately, never silently replaced with zero. Dismissed candidates are excluded from potential savings.
- Read-only inventory and optional telemetry report selected evidence, not complete utilization/dependency coverage, backup contents or compliance retention. Tags and a closed PR do not prove a resource is safe to delete.
- Reviewed does not mean approved for deletion. No destructive cloud calls, automatic cleanup, IaC writes or automatic PR creation exist. Optional GitHub investigation issues require explicit admin approval.
- Default mode is single-user localhost. Never expose local mode publicly. Internal mode requires configured OIDC and an HTTPS reverse proxy; it is single-organization, single-process, not a multi-tenant SaaS.
- Local exports/state contain inventory metadata; handle them as sensitive operational data.

## Usage, dependencies and resource costs

```text
CLOUDTIDY_EVIDENCE=1
CLOUDTIDY_TELEMETRY=aws,azure,gcp
CLOUDTIDY_RESOURCE_COSTS=aws,azure,gcp
CLOUDTIDY_GCP_DETAILED_BILLING_TABLE=export-project.dataset.gcp_billing_export_resource_v1_account
```

These are independent opt-ins; select only configured providers. No real account/cluster acceptance validation has been performed during development.

- AWS metrics: EC2 CPU, EBS read operations, NAT outbound bytes, ALB request counts, RDS connections and Lambda invocations. Other types remain unknown. Azure VM CPU uses Azure Monitor; GCP VM CPU uses Monitoring with a transient CLI access token that is neither persisted nor returned to the browser.
- Metrics cover the last 14 completed UTC days at hourly resolution. Positive observations are review blockers. Empty/sparse series and observed zeros do not prove absence of traffic; missing metrics stay unknown. Azure Reader must cover monitoring reads; GCP telemetry needs `monitoring.timeSeries.list`.
- Inventory links EC2/disks, Azure VMs/disks, GCP VMs/disks, RDS cluster membership, Kubernetes owner references, pod/workload PVC references, service selectors and route/service references. Namespaces list only selected inventoried consumers. Extra evidence reads NAT route tables, S3 versioning/Object Lock and PVC-bound PV reclaim policies. Object Lock enabled blocks candidacy. Owned snapshots are related backup metadata, not live volume consumers.
- Evidence permissions: [`config/evidence-policy.json`](config/evidence-policy.json) and [`config/kubernetes-evidence.yaml`](config/kubernetes-evidence.yaml). No bindings or policies are automatically installed. Backups, restoration, DNS, hidden consumers and legal retention still require human verification.
- Resource costs are observed spend, **not monthly savings**. AWS supports EC2 through `GetCostAndUsageWithResources` for 14 days; enable resource-level data in Cost Explorer yourself and use [`config/resource-cost-policy.json`](config/resource-cost-policy.json). Azure groups ActualCost by ResourceId. GCP requires the **detailed**, not standard, export with resource names. Unknown/unmatched IDs remain unknown; currencies and provider-estimated periods remain distinct. Queries can incur charges and are not automatically retried.

## Background scans, Slack and GitHub proposals

The UI queues scans through `/api/jobs` (202). One worker runs at a time, with at most three queued/running scans and a 15-minute execution budget checked between CLI calls (a current call can take up to 60 seconds). Jobs persist through restarts; interrupted running jobs become failed, while queued jobs resume. Only transient read failures retry, at most three attempts with exponential backoff. Permission/configuration errors, billing queries and external publications are not retried.

```text
CLOUDTIDY_SCAN_MINUTES=60
CLOUDTIDY_SLACK_WEBHOOK=https://hooks.slack.com/services/REPLACE/WITH/APPROVED_WEBHOOK
CLOUDTIDY_GITHUB_PROPOSALS=1
CLOUDTIDY_REPOSITORIES=your-org/your-repo
```

Scheduling requires explicit live mode. Admins can set 5–10080 minutes or disable with 0 in **Operations & proposals**; the schedule persists. A configured Slack webhook enables notices after successful **live** background scans. Up to 20 new lifecycle notices are sent per scan; remaining notices are sent on later scans. Dismissed resources and synthetic data are never sent. Notices deduplicate by resource/lifecycle signal. Webhook secrets stay server-side. Uncertain/rejected delivery is recorded and not retried; inspect the destination and reconcile the corresponding outbox entry in SQLite before any operator-initiated retry.

Reviewers can draft investigation proposals from candidates. Drafts are persisted and contain a bounded evidence snapshot, uncertainties and a human review checklist. An **admin** must explicitly approve publication, after marking a fresh live candidate reviewed. The repository must be allowlisted. Publication creates a **GitHub issue**, not a PR, Terraform deletion plan or approval to apply changes. Use a dedicated GitHub identity with Issues write permission only on approved repositories. No GitHub write happens merely by configuring the integration or drafting a proposal. Failed/interrupted publication becomes uncertain and blocks duplicate proposals until manually reconciled with GitHub.

## Internal OIDC deployment

Local mode remains the default and must not be exposed. Internal mode fails closed when identity configuration is incomplete:

```text
CLOUDTIDY_MODE=internal
CLOUDTIDY_PUBLIC_URL=https://cloudtidy.example.com
CLOUDTIDY_OIDC_ISSUER=https://your-identity-provider.example.com
CLOUDTIDY_OIDC_CLIENT_ID=your-registered-client
CLOUDTIDY_OIDC_ORG_CLAIM=tid
CLOUDTIDY_OIDC_ORG_VALUE=your-organization-tenant-id
CLOUDTIDY_OIDC_ADMINS=approved-admin-subject
CLOUDTIDY_OIDC_REVIEWERS=approved-reviewer-subject
CLOUDTIDY_AWS_ACCOUNTS=123456789012
CLOUDTIDY_AWS_PROFILE=readonly-temporary-profile
```

Register the exact callback `https://cloudtidy.example.com/auth/callback`, authorization-code flow and `openid` scope. Set `CLOUDTIDY_OIDC_CLIENT_SECRET` in the protected server environment if your registered client requires one. The selected organization claim must be included in the **ID token**; no email-domain inference or implicit membership is accepted. Entra commonly uses `tid`; configure the matching claim for your IdP. Admin/reviewer lists use exact verified `sub` values, not email addresses. Other verified members become viewers.

OIDC uses the maintained `openid-client` library: issuer/audience/expiry checks, PKCE, state, nonce and explicit ID-token signature/JWKS verification. Login transactions are one-use and expire after 10 minutes. Opaque server-side sessions use Secure/HttpOnly/SameSite cookies and expire at the earlier of ID-token expiry or eight hours; local sign-out revokes the app session, not the IdP session. Role changes are applied on each request. Viewers cannot mutate; reviewers can scan/review/draft; admins also manage schedules/backups and approve issue publication.

Use an HTTPS reverse proxy with the exact configured Host, TLS, HSTS and login rate limiting; [`config/nginx.conf.example`](config/nginx.conf.example) and [`config/cloudtidy.service.example`](config/cloudtidy.service.example) are starting points, **not installed infrastructure**. Node continues listening only on loopback; network policy/firewalls must prevent direct backend access. Keep the IdP, proxy and CLI configuration under administrator control. This is one organization and **one Node process per database**, not a multi-tenant/HA service. A live-process database lease rejects a second server; do not share SQLite over NFS or run replicas against the same file.

Cloud access is independent of user SSO: use dedicated least-privilege identities with temporary credentials/STS, workload identity or managed identity through the provider CLIs, and existing scoped Kubernetes contexts. Internal live AWS scans require an account allowlist; Azure subscriptions, GCP projects and Kubernetes scopes are always explicit. Credentials and refresh material must be readable only by the service account, never stored in reports, source, browser configuration or public deployment manifests. Authentication bootstrap and your platform's credential renewal must be configured separately.

## Persistence, backups and operational readiness

SQLite uses FULL synchronous transactions for report/review/audit updates. Full audit is retained rather than trimmed to 50 events. `/health` checks the running service; watch failed jobs, scan freshness, auth failures, disk space and CLI credential renewal with your existing monitoring.

Admins can create a consistent database snapshot through **Create database backup**. Named `.data/backup-*.sqlite` files contain sensitive inventory, audit and session data: encrypt them, copy to approved off-host storage and establish a retention policy outside this app. Restore by stopping the service, preserving the current database, replacing `.data/cloudtidy.sqlite` with a verified backup and restarting; never restore over a running service. Backups omit the source process lease. A local snapshot is not disaster recovery until an off-host restore has been exercised.

**Still requires environment acceptance:** real AWS/Azure/GCP/Kubernetes scopes and permissions, your IdP login/logout and organization claims, Slack destination, GitHub identity, TLS deployment, temporary credential renewal, off-host backup/restore and alerts/monitoring. No real accounts, messages or GitHub writes were used during implementation.

## Tests

```sh
npm test
```
