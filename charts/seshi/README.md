# seshi

Runs the [seshi](https://github.com/dosu-ai/seshi) server, `seshi serve`, on Kubernetes: one pod
with both roles (api and worker) against a bucket in S3 (or an S3-compatible service), R2, Azure
Blob Storage or Google Cloud Storage. `appVersion` is the seshi
release the chart runs; the chart's own `version` moves on its own.

## Install

seshi keeps sessions in a bucket ([server.md](https://github.com/dosu-ai/seshi/blob/main/docs/server.md#deploying)).
Put the bucket's keys in a Secret (on EKS, AKS and GKE the pod's cloud identity also works,
[below](#buckets-and-keys)), then install:

```sh
kubectl create namespace seshi
kubectl -n seshi create secret generic seshi-store \
  --from-literal=access-key-id=AKIA… --from-literal=secret-access-key=…
helm install seshi oci://ghcr.io/dosu-ai/charts/seshi -n seshi \
  --set store.url=s3://acme-sessions/seshi --set store.region=us-east-1 \
  --set store.credentials.existingSecret=seshi-store \
  --set persistence.enabled=true
```

After the first install, the chart's bootstrap Job leaves the first admin token and the org key
in the Secret `seshi-initial-admin`:

```sh
kubectl -n seshi get secret seshi-initial-admin -o jsonpath='{.data.org-key}' | base64 -d
```

Members then run `seshi login --server https://seshi.example.com --key <org key>` and
`seshi capture install`.

### Try it on kind

A folder store needs no bucket, so one pod on [kind](https://kind.sigs.k8s.io) runs the whole
server:

```sh
kind create cluster --name seshi
helm install seshi oci://ghcr.io/dosu-ai/charts/seshi -n seshi --create-namespace \
  --set store.url=file:///data/store --set persistence.enabled=true --wait
kubectl -n seshi exec deploy/seshi -- seshi admin init --json --set store.url=file:///data/store
kubectl -n seshi port-forward svc/seshi 7200:7200 &
curl http://127.0.0.1:7200/healthz
```

The bootstrap Job does not run for a folder store, so `admin init` makes the first admin token
and the org key; keep its output. `kind delete cluster --name seshi` removes everything. To try
the chart against a bucket,
[`scripts/seshi-e2e.sh`](https://github.com/dosu-ai/helm-charts/blob/main/scripts/seshi-e2e.sh)
installs it on kind with RustFS, Azurite or fake-gcs-server in the cluster.

## Values

[`values.yaml`](values.yaml) comments every value, and `values.schema.json` refuses unknown
chart keys. What goes under `config` and `dropIns` is seshi's own config, which the schema
passes through and seshi checks when it starts. The ones most installs set:

| Value | What it sets |
|---|---|
| `store.url` | `[store] url`. Required. `s3://bucket/prefix`, `r2://bucket/prefix`, `az://container/prefix`, `gs://bucket/prefix`, or `file:///data/store` with `persistence.enabled` |
| `store.region`, `store.endpoint`, `store.accountId`, `store.accountName`, `store.deploymentId`, `store.org` | The rest of `[store]` ([config.md](https://github.com/dosu-ai/seshi/blob/main/docs/config.md)) |
| `store.credentials.existingSecret` | A Secret with the bucket's keys ([below](#buckets-and-keys)). `store.credentials.keys` names its keys |
| `serviceAccount.annotations`, `podLabels` | Workload identity, in place of keys ([below](#buckets-and-keys)) |
| `config` | The rest of `seshi.toml`, written as YAML: `auth`, `filter`, `limits`, `redaction`, `review`, `sources`, `search`, `worker`, `capture` and the others in [config.md](https://github.com/dosu-ai/seshi/blob/main/docs/config.md) |
| `dropIns` | Files for `seshi.d/`, by name ([below](#drop-ins-and-rule-packs)) |
| `redactionPacks` | Rule packs, by file name ([redaction.md](https://github.com/dosu-ai/seshi/blob/main/docs/redaction.md)) |
| `bootstrap.*` | The first admin token ([below](#first-tokens)) |
| `persistence.enabled` | `/data` on a PersistentVolumeClaim instead of an emptyDir ([below](#storage)) |
| `api.replicas` | Several API pods and one worker pod, in place of one pod with both roles ([below](#several-api-pods)) |
| `api.drainSeconds`, `config.server.shutdown_grace`, `terminationGracePeriodSeconds` | Endpoint removal delay, in-flight request budget, and pod termination budget |
| `api.autoscaling.*` | A HorizontalPodAutoscaler for the API pods, which splits the roles ([below](#autoscaling)) |
| `worker.*` | `resources`, `nodeSelector`, `tolerations` and `affinity` for the worker pod; null takes the top-level value |
| `podDisruptionBudget.*`, `topologySpreadConstraints` | Disruption budget and node/zone spread for multi-replica API pods |
| `emptyDir.*` | Optional `sizeLimit` for `/data` (`dataSizeLimit`) and `/tmp` (`tmpSizeLimit`) |
| `ingress.*`, `networkPolicy.*`, `resources`, `probes.*` | Kubernetes ingress, network rules, resource requests and probe overrides |
| `cloud.aws.*`, `cloud.gcp.*` | Optional bucket and workload identity resources ([below](#chart-managed-cloud-storage)) |
| `loadBalancer.*`, `service.loadBalancerClass` | Optional [cloud load balancer presets](#cloud-load-balancers) and Service controller class |

The chart writes `seshi.toml` into a ConfigMap mounted at `/etc/seshi`, and sets
`SESHI_CONFIG=/etc/seshi/seshi.toml`, so `kubectl exec … seshi <command>` finds the config
without a flag. A change to the config restarts the pod. The chart sets `[store]`,
`server.listen` (`:7200`) and, for seshi's default SQLite index unless `config.search.path`
says otherwise, `search.path` (`/data/search/index.sqlite`). It refuses `config.store`, `config.server.listen` and
`config.server.roles`, and starts seshi with `--listen :7200`, `--roles` (`api,worker`, or
per pod with `api.replicas`) and `--set store.url=…`, which win over any `SESHI_*` variable.

Startup and liveness check `/healthz`. Liveness and readiness give seshi 5 seconds per request
because uploads and indexing can delay the response. Liveness restarts the container after six
consecutive misses.

With more than one API replica or HPA enabled, API readiness uses `/readyz`. Kubernetes
holds the pod out of the Service while its search index catches up. For a single API pod,
readiness uses `/healthz` so uploads and reads stay available during the build. Set
`probes.readinessPath` to choose a different path. The existing `probes.readiness.httpGet.path`
override takes precedence, and NOTES.txt reports the path the pods end up with.

seshi serves `/readyz` and reads `server.shutdown_grace` from 0.37.0. When `image.tag` pins an
older release, split API pods check `/healthz` instead, the chart leaves out the
`server.shutdown_grace` flag, and it refuses a `/readyz` you set yourself. The chart judges an
explicit `image.tag` that is a valid version even when you also set `image.digest`. A digest with
no tag, or a tag that is not a valid version, counts as 0.37.0 or later. An older release fails
to start with that flag, so when you pin an older release by digest, also set `image.tag` to its
version.

### Secrets

Keep secrets out of `config`. seshi reads a secret setting from a variable or a file, so give
the container one with `extraEnv`, `envFrom` or `extraVolumes`/`extraVolumeMounts`, and name
it in `config`:

```yaml
extraEnv:
  - name: OIDC_SESSION_KEY
    valueFrom: { secretKeyRef: { name: seshi-auth, key: session-key } }
config:
  auth:
    oidc: { issuer: https://acme.okta.com, client_id: seshi }
    session_keys: { k1: { env: OIDC_SESSION_KEY } }
```

A variable whose name starts with `SESHI_` must be a real setting (`SESHI_AUTH__ORG_KEY__ENABLED`),
because seshi refuses to start on one it does not know. For the same reason the chart turns
Kubernetes' service links off (`enableServiceLinks: false`). Otherwise a Service named `seshi`
in the namespace would give the pod `SESHI_SERVICE_HOST`, and seshi would not start.

The chart checks some settings against each other before it renders: the search backend and
the LanceDB index's location against the number of API pods, the store's endpoint against the
cloud options, and the shutdown budget against `terminationGracePeriodSeconds`. It refuses
`SESHI_SEARCH__BACKEND`, `SESHI_SEARCH__LANCE__URI`, `SESHI_SEARCH__LANCE__ENDPOINT`,
`SESHI_STORE__ENDPOINT` and `SESHI_SERVER__SHUTDOWN_GRACE` in `extraEnv`, because they would
change those settings after the check. Set `config.search.*`, `store.endpoint` and
`config.server.shutdown_grace` instead. The chart cannot read a Secret or ConfigMap named in
`envFrom`, so keep these variables out of it too.

## First tokens

With `bootstrap.enabled` (the default), a post-install Job makes the store's first admin token
and, when `auth.org_key` is on (the default), the org key, and saves them in the Secret
`<fullname>-initial-admin` (`admin-token`, `admin-owner`, `org-key`). Argo CD keeps its initial
admin password the same way. The Job has five steps:

1. **store** asks seshi which store the config and the pod's environment pick, and takes a
   fingerprint of it. The Secret records it as `seshi.dosu.ai/store`.
2. **reach** asks seshi to read the bucket. A wrong or missing key, a role not attached yet or
   an endpoint out of reach stops the Job here, before anything is recorded. An empty bucket
   passes.
3. **check** reads the Secret. If it already holds this store's tokens, the Job is done. If it
   holds another store's, the Job stops before making any: move the Secret aside, or set
   `bootstrap.secretName`. Otherwise it records `minting` in the ConfigMap `<fullname>-bootstrap`.
4. **admin-init** runs `seshi admin init` against the bucket.
5. **save** creates the Secret and records `initialized`.

The tokens pass between the steps in a memory-backed volume. A failed step restarts in the same
pod, which keeps them, so a brief API outage does not lose them. A pod that is lost (a node
failure, or the Job giving up after its retries) loses them with it; the next run notices.

- **The store already had an admin**, made outside this release. The Secret is not written,
  and the ConfigMap says `already-initialized`. When that store has no org key yet and the org
  key is on, the Job makes one, saves a Secret that holds only `org-key`, and records
  `initialized`.
- **An earlier attempt made tokens and lost them.** `seshi admin init` says "already set up"
  after an attempt that never finished: one recorded as `minting`, or one in the same pod. An
  attempt seshi ended with exit 3, because it could not start or reach the bucket, made no
  token and does not count. The
  Job fails, and its log gives the commands that make new tokens in the server pod
  (`seshi admin init --force`, `--rotate-org-key`), and the one that marks the ConfigMap
  `already-initialized` so a reinstall does not stop at the same place. When only the admin
  token was lost, the Secret holds the org key and carries
  `seshi.dosu.ai/bootstrap: admin-token-lost`, and the Job refuses it on every later install.
  The log then gives `seshi admin init --force` and the `kubectl annotate` command that clears
  the note, after which the Secret counts as this store's.
- **Not on upgrade, by default.** The Job runs after `helm install`. With
  `bootstrap.runOnUpgrade=true` it also runs after each `helm upgrade` that sets it, which is
  how the staged EKS install makes its tokens. Without it, turning `bootstrap.enabled` on later
  does nothing, so run `seshi admin init` in the server pod instead.
- **Not for a folder store.** The server pod holds the claim, so make the tokens there.

The Job runs as the ServiceAccount the chart makes for the server (`serviceAccount.create`, the
default), so workload identity gets `seshi admin init` into the bucket the same way it gets the
server in, and its pod carries `podLabels`. With an account the chart does not make
(`serviceAccount.create: false`), which other workloads may share, the Job gets an account of
its own instead: workload identity then does not reach it, so give it keys in
`store.credentials`, or set `bootstrap.enabled: false` and run `seshi admin init` in the server
pod. A Role bound to the Job's account while the hook runs may create Secrets and ConfigMaps in
the namespace, read its Secret, and read and replace its ConfigMap. Only the two curl steps
mount the Kubernetes API token; the seshi steps never see it. Helm deletes the Role and its
binding when the Job succeeds or fails, and the Job itself when it succeeds. Helm also counts
the Job as failed when `helm install --timeout` runs out first, and deletes the Role then, so
a Job still retrying cannot save its tokens. Give the install time for image pulls (the default
5m is usually enough). One case escapes
that: when the API refuses to create the Job at all (a ResourceQuota on Jobs, an admission
policy), Helm stops with the Role and binding in place, and the Job's own ServiceAccount when
it has one. Delete them by hand then, or the next install replaces them:

```sh
kubectl -n seshi delete role,rolebinding,serviceaccount \
  -l app.kubernetes.io/instance=seshi,app.kubernetes.io/component=bootstrap
```

The Secret and the ConfigMap are not part of the release: they outlive `helm uninstall`, like
the store's admin they belong to. seshi never reads the Secret: copy the tokens to a password
manager and delete it when you like.

`networkPolicy.egress` applies to the server and worker pods, not to the Job. When a policy of
your own denies egress across the namespace, add one for the Job's pods
(`app.kubernetes.io/component: bootstrap`) that allows DNS, the bucket, the workload identity
endpoint and the Kubernetes API server. Read the API server's addresses with
`kubectl get endpoints kubernetes -n default`. Most network plugins match the endpoint's address
and port, not the `kubernetes` Service's.

```yaml
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: seshi-bootstrap
  namespace: seshi
spec:
  podSelector:
    matchLabels:
      app.kubernetes.io/instance: seshi
      app.kubernetes.io/component: bootstrap
  policyTypes: [Egress]
  egress:
    - ports: [{ port: 53, protocol: UDP }, { port: 53, protocol: TCP }]
    # The Kubernetes API server, from `kubectl get endpoints kubernetes -n default`.
    - to: [{ ipBlock: { cidr: 10.0.0.10/32 } }]
      ports: [{ port: 443, protocol: TCP }]
    # Add the rules from networkPolicy.egress for the bucket and workload identity.
```

`bootstrap.enabled: false` skips all of it. Then run `seshi admin init` yourself:

```sh
kubectl -n seshi exec deploy/seshi -- seshi admin init --json --set 'store.url=s3://acme-sessions/seshi'
```

`--set store.url` keeps the command on the chart's store even when the pod's environment says
otherwise. Admins make more tokens with `seshi tokens` or `POST /v1/tokens`. With an IdP, add
`config.auth.oidc` and members sign in through it; the admin token still works.

## Buckets and keys

seshi finds its way into the bucket the way each cloud's own tools do
([config.md](https://github.com/dosu-ai/seshi/blob/main/docs/config.md#store)). With
`store.credentials.existingSecret`, the chart hands seshi the Secret's keys for the URL's
scheme. Without a Secret, a store on AWS, Azure or Google Cloud uses the pod's identity:

| `store.url` | From `existingSecret` (`store.credentials.keys` names the keys) | Without a Secret |
|---|---|---|
| `s3://`, `r2://` | `access-key-id` and `secret-access-key`. Set `keys.sessionToken` for temporary keys | For S3 on AWS, use EKS Pod Identity with object access on the prefix and list access on the bucket. seshi 0.37.0 supports EKS Pod Identity or keys on EKS. R2 and other endpoints need keys |
| `az://` with `store.accountName` | `account-key` as `AZURE_STORAGE_KEY`, else `sas-token` as `AZURE_STORAGE_SAS_TOKEN`: whichever the Secret has | AKS workload identity: `azure.workload.identity/client-id` on the ServiceAccount, `azure.workload.identity/use: "true"` in `podLabels`, and **Storage Blob Data Contributor** on the container |
| `gs://` | `service-account-key.json` mounted at `GOOGLE_APPLICATION_CREDENTIALS` | Workload Identity Federation for GKE. Grant `roles/storage.objectUser` on the bucket to the Kubernetes identity or to its linked IAM service account |

Supply an existing container or bucket, or let the chart provision one on EKS or GKE.
`store.credentials.accessKeyId` and `secretAccessKey` create a Secret for S3 and R2.

The association names the ServiceAccount the pods run as: `serviceAccount.name`, or the release's
full name when that is empty (`seshi` for the install above). When the bucket is encrypted with a
KMS key of your own (SSE-KMS), the role also needs `kms:GenerateDataKey` and `kms:Decrypt` on
that key: seshi reads each object back after writing it there.

An `s3://` store with no keys and no Pod Identity association asks the instance metadata service
for the node's role, which every pod on the node shares. `AWS_EC2_METADATA_DISABLED: "true"` in
`extraEnv` turns that off, so a missing association stops seshi instead.

```yaml
# AWS, through EKS Pod Identity: associate the role with the release's ServiceAccount
store:
  url: s3://acme-sessions/seshi
  region: us-east-1
extraEnv:
  - name: AWS_EC2_METADATA_DISABLED
    value: "true"
---
# Azure, with a SAS token in the Secret seshi-azure
store:
  url: az://sessions/seshi
  accountName: acmeseshi
  credentials:
    existingSecret: seshi-azure
    keys: { accountKey: "", sasToken: sas-token }
---
# Google Cloud, through GKE Workload Identity
store:
  url: gs://acme-seshi/prod
serviceAccount:
  annotations:
    iam.gke.io/gcp-service-account: seshi@acme.iam.gserviceaccount.com
```

## Chart-managed cloud storage

Bucket and identity provisioning is off by default. Install the cloud controllers and grant
their controller identities permission to reconcile the resources before using these options.
The Helm release owns the custom resources. `store.url` supplies the bucket name and seshi's
object prefix, and the chart creates a dedicated Kubernetes ServiceAccount for seshi and
bootstrap. Leave `store.credentials` empty and keep static cloud credentials out of
`extraEnv` and `envFrom`.

Both providers enable bucket versioning and keep the bucket on uninstall by default. Old
object versions can contain data that seshi has deleted or redacted. Set versioning and any
noncurrent version expiration to match your retention requirements. Use a dedicated bucket,
or check the settings on an existing bucket before letting a controller manage it.

### EKS with ACK

Install the [ACK S3, IAM and EKS controllers](https://docs.aws.amazon.com/eks/latest/userguide/ack.html)
and enable the [EKS Pod Identity Agent](https://docs.aws.amazon.com/eks/latest/userguide/pod-id-how-it-works.html).
The bucket and cluster use the same `store.region` in the same AWS account. The managed role
trusts the named EKS cluster, namespace and ServiceAccount. Its S3 policy grants object and
list access in the prefix from `store.url`. Omit the prefix only for a dedicated bucket.

Save these values as `eks.yaml`:

```yaml
store:
  url: s3://example-seshi-sessions/production
  region: us-west-2
cloud:
  aws:
    enabled: true
    clusterName: example-eks
    accountId: "123456789012"
```

First create the resources with seshi pods and bootstrap paused:

```sh
chart=oci://ghcr.io/dosu-ai/charts/seshi
helm install seshi "$chart" -n seshi --create-namespace -f eks.yaml \
  --set cloud.aws.provisionOnly=true
for resource in buckets.s3.services.k8s.aws roles.iam.services.k8s.aws \
  podidentityassociations.eks.services.k8s.aws; do
  kubectl -n seshi wait --for=condition=ACK.ResourceSynced=True \
    "$resource/seshi" --timeout=5m || exit
done
```

`ACK.ResourceSynced=True` means AWS accepted the association. EKS may still create pods
without its credentials for a while. Before the next step, create a throwaway pod as the seshi
ServiceAccount until EKS adds `AWS_CONTAINER_CREDENTIALS_FULL_URI` to its spec:

```sh
cat > pod-identity-check.yaml <<'EOF'
apiVersion: v1
kind: Pod
metadata:
  name: seshi-pod-identity-check
spec:
  serviceAccountName: seshi
  restartPolicy: Never
  securityContext:
    runAsNonRoot: true
    runAsUser: 1000
    runAsGroup: 999
    seccompProfile: { type: RuntimeDefault }
  containers:
    - name: check
      image: ghcr.io/dosu-ai/seshi:0.40.0
      args: [--version]
      securityContext:
        allowPrivilegeEscalation: false
        readOnlyRootFilesystem: true
        capabilities: { drop: [ALL] }
EOF
until
  kubectl -n seshi delete pod seshi-pod-identity-check --ignore-not-found --wait
  kubectl -n seshi create -f pod-identity-check.yaml >/dev/null &&
    kubectl -n seshi get pod seshi-pod-identity-check \
      -o jsonpath='{.spec.containers[0].env[*].name}' | grep -qw AWS_CONTAINER_CREDENTIALS_FULL_URI
do sleep 15; done
kubectl -n seshi delete pod seshi-pod-identity-check
```

An injected credential endpoint does not mean credentials work yet. The Pod Identity Agent
still has to get them from EKS, and IAM changes take effect eventually, with no fixed bound. A
seshi pod that starts too early exits and Kubernetes restarts it, but the bootstrap Job gives up
after 6 retries and fails the upgrade. So also check that a pod as the seshi ServiceAccount can
call STS:

```sh
cat > pod-identity-sts.yaml <<'EOF'
apiVersion: v1
kind: Pod
metadata:
  name: seshi-pod-identity-sts
spec:
  serviceAccountName: seshi
  restartPolicy: Never
  securityContext:
    runAsNonRoot: true
    runAsUser: 1000
    runAsGroup: 1000
    seccompProfile: { type: RuntimeDefault }
  containers:
    - name: sts
      image: public.ecr.aws/aws-cli/aws-cli:2.27.50
      args: [sts, get-caller-identity]
      env:
        - { name: HOME, value: /tmp }
      securityContext:
        allowPrivilegeEscalation: false
        readOnlyRootFilesystem: true
        capabilities: { drop: [ALL] }
      volumeMounts:
        - { name: tmp, mountPath: /tmp }
  volumes:
    - { name: tmp, emptyDir: {} }
EOF
until
  kubectl -n seshi delete pod seshi-pod-identity-sts --ignore-not-found --wait
  kubectl -n seshi create -f pod-identity-sts.yaml >/dev/null &&
    kubectl -n seshi wait pod seshi-pod-identity-sts --timeout=2m \
      --for=jsonpath='{.status.phase}'=Succeeded
do sleep 15; done
kubectl -n seshi logs seshi-pod-identity-sts
kubectl -n seshi delete pod seshi-pod-identity-sts
```

Then start seshi and bootstrap the first tokens in the same release:

```sh
helm upgrade seshi "$chart" -n seshi -f eks.yaml --wait --timeout 10m \
  --set bootstrap.runOnUpgrade=true
```

For later upgrades, use the same values file without `bootstrap.runOnUpgrade` and without
`--reuse-values`. Use the provision-only setting for a fresh release. It removes the seshi
Deployments if you turn it on for a running release.

EKS adds credential environment variables and mounts when it admits a pod. If the association
is still propagating when a pod starts, a container restart in that pod cannot add the
missing settings. After the association has propagated, replace the affected Deployment pods
with `kubectl rollout restart` and rerun the Helm upgrade with `bootstrap.runOnUpgrade=true`
if the bootstrap Job missed the association. The bootstrap reach step retries store access
once the pod has credentials. The chart sets `AWS_EC2_METADATA_DISABLED=true` for the managed
AWS store so seshi does not fall back to the node role.

The chart refuses three things in this mode:

- **A bucket name with a dot.** seshi reaches S3 over virtual-hosted HTTPS
  (`https://<bucket>.s3.<region>.amazonaws.com`), and AWS's wildcard certificate does not cover
  a dotted name.
- **The IRSA annotation** `eks.amazonaws.com/role-arn` on the ServiceAccount. A release that
  used IRSA before may still carry it, and seshi 0.37.0 does not start with both.
- **A LanceDB index outside the bucket.** The role reaches the store's prefix in one bucket.
  With `config.search.backend: lance`, the default index is under that prefix. A
  `config.search.lance.uri` elsewhere in the same bucket, such as `s3://<bucket>/search-index`,
  adds that prefix to the role. An index in another bucket needs its own keys in
  `config.search.lance.credentials`.

ACK creates or adopts the bucket and applies encryption, public access blocking and
versioning. Set `cloud.aws.kmsKeyArn` to use a customer-managed key and grant the workload role
access in the key policy. Without a key the bucket uses SSE-S3. Set `cloud.aws.tags` for bucket
tags or pass [ACK Bucket lifecycle rules](https://github.com/aws-controllers-k8s/s3-controller/blob/main/config/crd/bases/s3.services.k8s.aws_buckets.yaml)
in `cloud.aws.lifecycleRules`. Run ACK with permission to reconcile these settings.

### GKE with Config Connector

Enable [Workload Identity Federation for GKE](https://docs.cloud.google.com/kubernetes-engine/docs/how-to/workload-identity)
on the cluster and its node pools, and install
[Config Connector](https://docs.cloud.google.com/config-connector/docs/overview).
Use a project where Config Connector can manage buckets and their IAM bindings. The chart
uses this project's workload identity pool for the pods and creates the bucket in the same
project.

```yaml
store:
  url: gs://example-seshi-sessions/production
cloud:
  gcp:
    enabled: true
    projectId: example-seshi
    projectNumber: "123456789012"
    location: US
```

Install normally with these values and allow time for the bucket and IAM to reconcile. The
chart grants `roles/storage.objectUser` on the bucket to the release's Kubernetes identity.
If your setup needs a linked Google IAM service account, set
`cloud.gcp.identity: serviceAccount`. The chart creates the IAM service account, grants the
Kubernetes ServiceAccount `roles/iam.workloadIdentityUser` on it, and adds the
`iam.gke.io/gcp-service-account` annotation. You can omit `projectNumber` in this mode.
Workloads in another GKE cluster in the same project with the same namespace and Kubernetes ServiceAccount
name share the identity. Use distinct namespaces or account names across trust boundaries.

The bucket's IAM binding names the bucket by its Cloud Storage name, so `helm uninstall` removes
the grant even when Helm deletes the StorageBucket object first and the bucket stays. On
install, the binding reports an error until the bucket exists, then applies. Config Connector
does not allow changes to a binding's spec, so each binding's name carries a hash of its
bucket, role and member. A new `serviceAccount.name`, `identity` or bucket creates new bindings,
and Helm deletes the old ones.

## Storage

Sessions live in the bucket. `/data` holds the SQLite search index, and the sessions themselves
only for a folder store such as `file:///data/store`. With `config.search.backend: lance`,
the index goes in the store's bucket by default. The chart skips the claim when both
the store and the index are remote, even if `persistence.enabled` is true.

- `persistence.enabled: false` (the default) puts `/data` on an emptyDir. Each new pod rebuilds
  the SQLite index from the bucket's change feed. Until it has caught up, `GET /v1/search` and
  `GET /v1/changes/all` answer `503 index_building`; uploads and reads are unaffected.
- `persistence.enabled: true` puts `/data` on a claim (`persistence.size`, `storageClass`,
  `existingClaim`). The index survives restarts. Recommended for a single pod in production,
  and for readers of `/v1/changes/all`. With several API pods each keeps its own index on an
  emptyDir instead ([below](#several-api-pods)).

A folder store must be a plain path under `/data` (letters, digits, `.`, `_`, `-`; no `..`)
and needs `persistence.enabled`;
the chart refuses anything else. The chart passes `store.url` to seshi as a flag, so a
`SESHI_STORE__URL` in `extraEnv` or `envFrom` cannot point it elsewhere.

The chart keeps the claim when the release is uninstalled or persistence is turned off
(`helm.sh/resource-policy: keep`). Delete it by hand when you mean to.

### Block storage on EKS and GKE

Have a cluster operator create the StorageClass and set `persistence.storageClass` to its
name. StorageClasses apply across namespaces. Keeping them outside the release lets operators
share and update storage policy without tying it to an application's lifecycle. Use
`persistence.accessModes: [ReadWriteOnce]` for the single-pod claim.

For EKS with the [EBS CSI driver](https://docs.aws.amazon.com/eks/latest/userguide/ebs-csi.html):

```yaml
apiVersion: storage.k8s.io/v1
kind: StorageClass
metadata:
  name: seshi-ebs
provisioner: ebs.csi.aws.com
parameters:
  type: gp3
  encrypted: "true"
  # kmsKeyId: arn:aws:kms:us-west-2:123456789012:key/…
volumeBindingMode: WaitForFirstConsumer
allowVolumeExpansion: true
reclaimPolicy: Retain
```

For GKE with the [Persistent Disk CSI driver](https://docs.cloud.google.com/kubernetes-engine/docs/how-to/persistent-volumes/gce-pd-csi-driver):

```yaml
apiVersion: storage.k8s.io/v1
kind: StorageClass
metadata:
  name: seshi-pd
provisioner: pd.csi.storage.gke.io
parameters:
  type: pd-balanced
  # disk-encryption-kms-key: projects/PROJECT/locations/REGION/keyRings/RING/cryptoKeys/KEY
volumeBindingMode: WaitForFirstConsumer
allowVolumeExpansion: true
reclaimPolicy: Retain
```

GKE nodes that support Hyperdisk can use `hyperdisk-balanced`. Keep `Retain` for a file store,
because its volume holds the sessions. Each SQLite API pod has its own WAL database.
EFS and Filestore use NFS, where SQLite's locking and shared memory assumptions do not hold.
Use block storage or `emptyDir` for SQLite. To share an index between pods, use LanceDB in
object storage. [SQLite WAL documentation](https://sqlite.org/wal.html).

## Drop-ins and rule packs

`dropIns` writes each entry to `seshi.d/<name>.toml` beside `seshi.toml`, loaded in name order.
A drop-in may add sources, `redaction.packs`, `capture.exclude` and `capture.redact_tool_calls`:

```yaml
dropIns:
  10-org:
    capture:
      exclude: [acme/secret-repo]
redactionPacks:
  acme.toml: |
    id = "acme"
    [[rules]]
    id = "acme-key"
    pattern = 'ACME-[0-9A-F]{32}'
```

Each pack is mounted at `/etc/seshi/packs/<file>` and added to `redaction.packs`. Both come from
the ConfigMap, so a change is a `helm upgrade` and a restart.

### Runtime config in the bucket

With `config.server.runtime_config: store`, the data policy (`capture`, `redaction`, `filter`,
`review`, `records`, `default_visibility`) and sources can also live in the bucket, where the
admin API changes them without a `helm upgrade` (`PATCH /v1/admin/config`,
`PUT /v1/admin/sources/<id>`, `seshi admin config push`;
[config.md](https://github.com/dosu-ai/seshi/blob/main/docs/config.md#runtime-config-in-the-bucket-serverruntime_config--store)).
Those changes outlive the pod. What the chart's values set still wins and is locked against
the API, and a list such as `capture.exclude` adds the bucket's entries after the values'. A
source stored with secrets needs a sealing key in `config.secrets`, given as an `env` reference:

```yaml
config:
  server:
    runtime_config: store
  secrets:
    key_id: k1
    keys: { k1: { env: SEAL_KEY_1 } }
extraEnv:
  - name: SEAL_KEY_1   # openssl rand -hex 32, kept in a Secret
    valueFrom: { secretKeyRef: { name: seshi-sealing, key: k1 } }
```

The server does not start when it cannot read the bucket's runtime config.

## Several API pods

By default one pod runs both roles, the API and the worker. Upgrades use the `Recreate`
strategy: the old pod stops before the new one starts, and uploaders retry through the gap. A
pod deleted by hand can overlap its replacement for the few seconds it takes to stop; seshi's
checkpoints and deduplication tolerate a second worker for that long.

`api.replicas` above 1 (or `api.autoscaling.enabled: true`) splits the roles ([server.md](https://github.com/dosu-ai/seshi/blob/main/docs/server.md#roles-and-background-work)):

- **API pods.** `deploy/<fullname>` runs `--roles api` behind the Service and upgrades one pod at
  a time (`RollingUpdate`, `maxUnavailable: 0`). They share the bucket and may share a
  LanceDB index there.
- **One worker pod.** `deploy/<fullname>-worker` runs `--roles worker` (the pollers, the span
  assembler, retention, the sweep and the heartbeat) with `Recreate`, because seshi wants
  exactly one worker. It serves health probes only, and the Service does not select it. Give it its
  own sizing with `worker.resources` (and optional `worker.nodeSelector`, `worker.tolerations`,
  `worker.affinity`).

During shutdown, each API pod waits `api.drainSeconds` (5 by default) for Kubernetes and
the load balancer to stop sending it new requests. The kubelet then sends SIGTERM. seshi
allows in-flight requests up to `config.server.shutdown_grace` (5 seconds by default, up to
10 minutes) and gives background jobs up to 5 seconds in parallel. Set
`terminationGracePeriodSeconds` to at least the preStop delay plus the larger of those two
budgets plus 10 seconds for cleanup, which is 20 with the defaults. For example, use
`api.drainSeconds: 25`, `config.server.shutdown_grace: 120s` and
`terminationGracePeriodSeconds: 160` when uploads need a longer drain window. The kubelet
skips preStop on forced deletion.

The chart passes the budget it checked to seshi as `--set server.shutdown_grace=<ms>ms`, which
wins over a `SESHI_SERVER__SHUTDOWN_GRACE` variable. It leaves the flag out for an image before
0.37.0, which has no such setting and stops within 5 seconds.

**Upgrading from chart 0.5.** Chart 0.5 ran the preStop delay only on split API pods and
required `terminationGracePeriodSeconds` of at least `api.drainSeconds + 5`. Chart 0.6 runs it
on the single pod too and requires the sum above. A release with a lower value, such as
`terminationGracePeriodSeconds: 15`, fails to render on upgrade with a message that names the
minimum. Raise it, or lower `api.drainSeconds`.

Use `helm upgrade --atomic` when switching between 1 pod and split roles (`1 ↔ >1`) so a failed
upgrade does not leave `deploy/<fullname>-worker` running beside a combined `api,worker` pod.
`worker.resources`, `worker.nodeSelector`, `worker.tolerations` and `worker.affinity` take the
top-level value while null; `{}` or `[]` clears it for the worker alone. For high availability
across nodes or zones, enable `podDisruptionBudget` and set `topologySpreadConstraints`
(applied to the API Deployment only):

```yaml
api:
  autoscaling:
    enabled: true
    minReplicas: 2
    maxReplicas: 6
    targetCPUUtilizationPercentage: 75
config:
  server:
    runtime_config: store
  search:
    backend: lance
resources:
  requests: { cpu: 250m, memory: 1Gi }
worker:
  resources:
    requests: { cpu: 500m, memory: 2Gi }
podDisruptionBudget:
  enabled: true
  minAvailable: 1
topologySpreadConstraints:
  - maxSkew: 1
    topologyKey: kubernetes.io/hostname
    whenUnsatisfiable: ScheduleAnyway
    labelSelector:
      matchLabels:
        app.kubernetes.io/component: server
```

With seshi's default SQLite index, each API pod keeps its own on an emptyDir and builds it
from the bucket when it starts. Until a pod has caught up, its `GET /v1/search` and
`GET /v1/changes/all` answer `503 index_building` with `Retry-After`, while the other pods
continue serving through the Service. The chart's default `/readyz` keeps the new pod out of
the Service until it can read the index. Sessions become searchable on the other pods within
`search.interval`. Use an emptyDir for each SQLite index in a split deployment. The chart
refuses to mount one claim across split roles and refuses local LanceDB indexes in this mode.

### Autoscaling

`api.autoscaling.enabled: true` adds an `autoscaling/v2` HorizontalPodAutoscaler for
`deploy/<fullname>` and leaves `spec.replicas` out of that Deployment, so `helm upgrade` never
resets the count the HPA chose. The roles stay split even at `minReplicas: 1`.

The HPA reads the cluster's resource metrics API, which `metrics-server` serves; without it the
HPA never scales. A utilization target is a share of the pod's requests, so the chart refuses
`targetCPUUtilizationPercentage` without `resources.requests.cpu`, and
`targetMemoryUtilizationPercentage` without `resources.requests.memory`. Every container in
`extraContainers` needs the same requests, or the HPA cannot compute the metric. A target may
pass 100: at 150, pods use half again their request before the HPA adds one.

Turning autoscaling on for a running release removes `spec.replicas` from the Deployment.
Kubernetes then sets it to 1, and the API pods scale down to one until the HPA's next sync (15
seconds by default) raises them to `minReplicas`. A release Helm applies server-side (Helm 4's
default for a new install) keeps its pods if another field manager takes over the field first,
as in Kubernetes'
[migration to autoscaling](https://kubernetes.io/docs/tasks/run-application/horizontal-pod-autoscale/#migrating-deployments-and-statefulsets-to-horizontal-autoscaling):

```sh
kubectl -n <namespace> apply --server-side --field-manager=handover-to-hpa -f - <<EOF
apiVersion: apps/v1
kind: Deployment
metadata: { name: <fullname> }
spec: { replicas: <the current api.replicas> }
EOF
helm upgrade <release> ... --set api.autoscaling.enabled=true
```

Helm 3, and Helm 4 on a release it applies client-side, always delete the field, so make that
upgrade when one API pod can carry the traffic for a few seconds.

`podDisruptionBudget.minAvailable: 1` blocks every voluntary eviction, a node drain among them,
while only one API pod runs. With autoscaling, keep `minReplicas` at 2 or more. To budget with
`maxUnavailable` instead, clear the default `minAvailable`:

```yaml
podDisruptionBudget:
  enabled: true
  minAvailable: null
  maxUnavailable: 1
```

### Search freshness

seshi's indexer reads every owner's change feed, indexes what is new, and, once it has caught
up, waits `search.interval` before it reads again. With `search.backend: lance`, each API pod
also keeps the index version it last read for `search.lance.read_consistency` before it looks
for a newer one. Unless `config` sets them, the chart uses `search.interval: 5s` and
`search.lance.read_consistency: 1s`. seshi's own defaults are 15s and 5s. At normal load, an
upload is then searchable within about 1 to 6 seconds. During a large upload burst, freshness
depends on how fast the worker indexes, not on these settings ("Search between compactions"
below).

Each pass lists every owner's feed, so the interval sets your bucket's LIST requests. With
LanceDB one worker runs the indexer; with SQLite every API pod runs its own, so multiply by the
number of API pods. At S3 Standard's $0.005 per 1,000 LIST requests:

| `search.interval` | LIST requests per owner per month, per indexer | Cost per owner per month |
|---|---|---|
| 15s (seshi's default) | about 173,000 | about $0.86 |
| 5s (the chart's default) | about 518,000 | about $2.59 |
| 2s | about 1.3 million | about $6.48 |
| 1s | about 2.6 million | about $12.96 |

`read_consistency` costs a version check per API pod at most once per interval, and only while
searches arrive. Set either value under `config.search` to change it.

### A shared search index

With `search.backend: lance` ([search.md](https://github.com/dosu-ai/seshi/blob/main/docs/search.md#a-shared-index-lancedb)),
seshi keeps one index in the bucket, under `search/<deployment>/`, reached with the store's
keys. The worker pod writes it and every API pod reads it, so a new API pod answers search at
once instead of building its own copy. While at most `search.lance.scan_rows` rows are
unindexed, a session is searchable on every pod within `search.lance.read_consistency`
(5 seconds) of the worker's commit. Past that, searches read the index alone and answer
`partial: true` until a compaction indexes the session; see "Search between compactions" below.

```yaml
api:
  replicas: 3
config:
  server:
    runtime_config: store
  search:
    backend: lance
```

- **One pod** with both roles may use it too; the index is then in the bucket, not on the claim.
- **The first build** answers `503 index_building` until the worker has read every feed once.
  Later rebuilds happen beside the live index.
- **Deleted text** leaves search results at the worker's next commit, and the index's files at
  its next scrub (`search.lance.scrub`, a day).
- **Memory and `/tmp`.** Every pod running LanceDB unpacks ~268Mi into `/tmp` on first use.
  Under heavy upload and search load on kind, API pods reached 2.3Gi and a `1536Mi` limit got
  them killed, and the worker passed `3Gi`. Start with a `3Gi` limit for API pods and `4Gi` for
  the worker (`worker.resources`), and bound `/tmp` with `emptyDir.tmpSizeLimit` (e.g. `1Gi`)
  if nodes enforce ephemeral-storage quotas.
- **Search between compactions.** New rows reach the full-text index only when the worker
  compacts `events`. From seshi 0.40.0, the worker compacts once `search.lance.optimize_rows`
  rows are unindexed (10,000 by default), checking after every page it commits, and a search
  scans the unindexed rows only while there are at most `search.lance.scan_rows` (20,000 by
  default). Past that, a search reads the index alone and answers `partial: true`, so it stays
  fast during a large upload, and the newest sessions appear once a compaction has indexed them.
  `scan_rows` is not a hard cap: a filtered search scans every unindexed row while one of the
  table's scalar indexes is behind the full-text index, and any search does when seshi cannot
  read the index statistics. Size API pods for that work as well.
  On EKS (S3) and GKE (GCS), with 24 clients uploading for 7 minutes, median search was 175 to
  187 ms, and every upload was searchable 4.5 to 12 minutes after the uploads stopped, because a
  compaction there takes 35 to 120 seconds.
  [seshi search documentation](https://github.com/dosu-ai/seshi/blob/main/docs/search.md#a-shared-index-lancedb).
- **Upgrading from chart 0.3.0** (seshi 0.29.0) rebuilds the index: seshi 0.36.1 reads a newer
  index format, so `GET /v1/search` answers `503 index_building` until the worker has read every
  feed again. That took about 20 seconds for 2,500 sessions on kind, and takes longer with more.
- **A `gs://` store on another endpoint** (`store.endpoint`, or `STORAGE_EMULATOR_HOST` in
  `extraEnv`) needs `config.search.lance.uri` pointing at another supported bucket, or a local
  folder for a single pod. LanceDB supports the standard `https://storage.googleapis.com`
  endpoint for GCS. Split roles require an object-store URI.

Files from the chart reach every pod on each `helm upgrade`, which restarts them. A change made
through the admin API is the one that needs `runtime_config: store`: without it the admin
API's write routes answer `409 runtime_config_off`, and `POST /v1/admin/reload` reloads only
the pod that answers it. With it, the pod that takes a change applies it at once and the others
within `server.config_poll` (10 seconds); `GET /v1/admin/config?wait=30s` waits until they all
run it. A revoked token stops at once on the pod that revoked it and within 30 seconds on the
others.

## Ingress and network policy

`ingress.enabled` routes a host to the Service and needs at least one entry in `ingress.hosts`.
Set the controller's request timeout to 120 seconds or more and allow large bodies: a long
transcript takes that long to normalize, and clients send it gzipped. For ingress-nginx:

```yaml
ingress:
  enabled: true
  className: nginx
  annotations:
    nginx.ingress.kubernetes.io/proxy-read-timeout: "120"
    nginx.ingress.kubernetes.io/proxy-body-size: 64m
  hosts:
    - host: seshi.example.com
      paths: [{ path: / }]
  tls:
    - hosts: [seshi.example.com]
      secretName: seshi-tls
```

`networkPolicy.enabled` admits traffic to the API port only from `networkPolicy.ingressFrom`
(pods in the namespace when empty) and from the release's own `helm test` pod. With a separate
worker pod, a second policy denies ingress. The kubelet can still probe the worker on its node.
NetworkPolicy rules are additive. With `networkPolicy.egress: null`, the chart leaves egress
open. Set a Kubernetes egress rule list to restrict the API and worker, or `[]` to deny all
egress. Allow DNS, bucket access, the platform's workload identity endpoint, and configured
sources as needed. If you restrict ingress, add your load balancer traffic and health probe
sources to `networkPolicy.ingressFrom` for the CNI you use.

### Cloud load balancers

Choose one `loadBalancer.preset`. You can select a preset independently of bucket
provisioning. Use `service.annotations` and `ingress.annotations` for overrides.

| Preset | Setup |
|---|---|
| `aws-nlb` | Install the AWS Load Balancer Controller. The chart sets `Service.type: LoadBalancer`, `service.k8s.aws/nlb` and IP targets, and turns NodePort allocation off. Set the scheme and any TLS annotations on the Service. An `aws-load-balancer-nlb-target-type: instance` annotation in `service.annotations` keeps the NodePorts that instance targets need. |
| `aws-alb` | Install the AWS Load Balancer Controller and provide an IngressClass named `alb`, or set `ingress.className`. Set `ingress.enabled: true` and add hosts. Set `loadBalancer.awsAlb.certificateArn` to add HTTPS and redirect HTTP to port 443. Without a certificate, the load balancer listens on HTTP port 80 only. |
| `gke-ingress` | Enable GKE Ingress. Set `ingress.enabled: true` and add hosts. The chart creates a BackendConfig and enables container-native load balancing. For an internal load balancer, see [below](#an-internal-gke-ingress). |
| `gke-gateway` | Enable GKE Gateway and provide an existing single-cluster Gateway in `loadBalancer.gkeGateway.name`. The chart creates an HTTPRoute and two policies for the Service. If the Gateway is in another namespace, configure its listener to accept routes from the release namespace. |

Cloud load balancers check `/healthz` to keep uploads and reads available during a search
rebuild. Kubernetes readiness still controls when a pod joins the Service or NEG.
The GKE backend request timeout and the ALB idle timeout default to 120 seconds to allow for
large uploads. Set `loadBalancer.timeoutSeconds` to change them. GKE backend draining
defaults to 30 seconds and is configurable with `loadBalancer.connectionDrainingSeconds`.
Set the pod shutdown budget separately. Kubernetes treats an existing Service's
`loadBalancerClass` as immutable once set. Plan for Service replacement when changing
controllers.

A LoadBalancer Service, including the `aws-nlb` preset, accepts every client address by
default. Set `service.loadBalancerSourceRanges` to the CIDRs that may connect. Kubernetes refuses a
range with host bits set, so write `203.0.113.0/24`, not `203.0.113.4/24`.

- AWS Load Balancer Controller 2.6 and later turn the ranges into rules on the security group it
  creates for a new NLB. A nonempty list wins over the
  `service.beta.kubernetes.io/load-balancer-source-ranges` annotation.
- An NLB created without a security group, by an older controller or with security groups turned
  off, keeps working without one, and with IP targets it does not enforce the ranges. Replace
  that Service to get a security group.
- With your own frontend security groups (`aws-load-balancer-security-groups`), the controller
  leaves their rules to you, so put the ranges there.
- IPv6 ranges need a dual-stack NLB (`aws-load-balancer-ip-address-type: dualstack`).

A GKE Ingress or Gateway takes no source ranges. Restrict those with a Cloud Armor policy on the
BackendConfig or GCPBackendPolicy. An internal load balancer limits reachability to networks that
can reach it.

#### An internal GKE Ingress

Set the Ingress annotation `kubernetes.io/ingress.class: gce-internal`. An internal Application
Load Balancer needs a proxy-only subnet in the cluster's region and VPC network. Each region and
network has one, which every internal Application Load Balancer there shares. The proxies reach
the pods from that subnet's range, so a VPC firewall rule must allow it on the pods' port, 7200:

```sh
gcloud compute networks subnets create proxy-only \
  --purpose=REGIONAL_MANAGED_PROXY --role=ACTIVE \
  --region=us-central1 --network=default --range=10.129.0.0/23
gcloud compute firewall-rules create allow-proxy-only-to-seshi \
  --network=default --direction=INGRESS --action=ALLOW \
  --rules=tcp:7200 --source-ranges=10.129.0.0/23
```

With `networkPolicy.enabled`, add the same range to `networkPolicy.ingressFrom` as an `ipBlock`.
