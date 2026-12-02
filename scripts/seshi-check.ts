/** Checks charts/seshi without a cluster.
 *
 * For every values file in charts/seshi/ci/: `helm lint --strict` and `helm template`, then
 * the config the pod would see. The check reads the seshi container's volume mounts and the
 * ConfigMap volume's items from the rendered Deployment, writes those files where the pod would
 * see them, and runs the chart's own seshi release (ghcr.io/dosu-ai/seshi:<appVersion>) on
 * them with the container's environment. That run must pass `seshi config check`. Every
 * drop-in the chart mounts must also be an origin of the effective config, so a drop-in
 * mounted where seshi never looks fails here.
 *
 * It also checks that every pod spec turns Kubernetes' service links off, that the values the
 * chart must refuse fail to render, that a release upgraded from 0.2.0 with --reuse-values
 * renders, that worker.* overrides replace the top-level values, that NOTES.txt renders for
 * each search setting, and, with kubeconform on PATH, the manifests against Kubernetes'
 * schemas.
 *
 * Needs helm and docker: bun scripts/seshi-check.ts */

import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";

const ROOT = join(import.meta.dir, "..");
const CHART = join(ROOT, "charts/seshi");
const CI_VALUES = join(CHART, "ci");
const RELEASE = "seshi";
const CONCURRENCY = Math.min(8, Math.max(2, availableParallelism()));

const S3 = ["--set", "store.url=s3://b/p"];

const ACK_APIS = [
  "s3.services.k8s.aws/v1alpha1",
  "iam.services.k8s.aws/v1alpha1",
  "eks.services.k8s.aws/v1alpha1",
];
const KCC_APIS = ["storage.cnrm.cloud.google.com/v1beta1", "iam.cnrm.cloud.google.com/v1beta1"];
const FIXTURE_APIS: Record<string, string[]> = {
  "ack-nlb-values.yaml": ACK_APIS,
  "ack-lance-values.yaml": ACK_APIS,
  "gke-ingress-values.yaml": [...KCC_APIS, "cloud.google.com/v1"],
  "gke-gateway-values.yaml": [...KCC_APIS, "gateway.networking.k8s.io/v1", "networking.gke.io/v1"],
};
const apiFlags = (apis: string[]) => apis.flatMap((api) => ["--api-versions", api]);
const ACK = ["-f", join(CI_VALUES, "ack-nlb-values.yaml"), ...apiFlags(ACK_APIS)];

/** SESHI_* variables the chart's own checks read, and the value that sets each instead. */
const RESERVED_ENV: Record<string, string> = {
  SESHI_SEARCH__BACKEND: "config.search.backend",
  SESHI_SEARCH__LANCE__URI: "config.search.lance.uri",
  SESHI_SEARCH__LANCE__ENDPOINT: "config.search.lance.endpoint",
  SESHI_STORE__ENDPOINT: "store.endpoint",
  SESHI_SERVER__SHUTDOWN_GRACE: "config.server.shutdown_grace",
};

/** Values the chart must refuse, each with what its error must say. values.schema.json refuses
 * some before the templates do, and Helm 3 and 4 word that differently, so the expected text
 * is the part both share. */
const REFUSED: { name: string; args: string[]; error: string }[] = [
  { name: "no store", args: [], error: "store.url is required" },
  {
    name: "a local LanceDB index with several API pods",
    args: [
      ...S3,
      "--set",
      "config.search.backend=lance,config.search.lance.uri=file:///data/lance,api.replicas=3",
    ],
    error: "need a shared index",
  },
  {
    name: "a local LanceDB index with HPA",
    args: [
      ...S3,
      "--set",
      "config.search.backend=lance,config.search.lance.uri=/data/lance,api.autoscaling.enabled=true",
    ],
    error: "need a shared index",
  },
  {
    name: "an API shutdown without time for cleanup",
    args: [...S3, "--set", "config.server.shutdown_grace=30s,terminationGracePeriodSeconds=44"],
    error: "terminationGracePeriodSeconds is 44: it must be at least 45",
  },
  {
    name: "a grace period below the defaults' 20 seconds",
    args: [...S3, "--set", "terminationGracePeriodSeconds=19"],
    error: "terminationGracePeriodSeconds is 19: it must be at least 20",
  },
  ...Object.entries(RESERVED_ENV).map(([name, value]) => ({
    name: `${name} in extraEnv`,
    args: [...S3, "--set", `extraEnv[0].name=${name}`, "--set", "extraEnv[0].value=x"],
    error: `extraEnv: ${name} would change ${value}`,
  })),
  {
    name: "/readyz on an image before 0.37.0",
    args: [...S3, "--set", "api.replicas=2,image.tag=0.36.1,probes.readinessPath=/readyz"],
    error: "which seshi serves from 0.37.0, but image.tag is 0.36.1",
  },
  {
    name: "a legacy /readyz probe override on an image before 0.37.0",
    args: [...S3, "--set", "image.tag=v0.36.1,probes.readiness.httpGet.path=/readyz"],
    error: "which seshi serves from 0.37.0, but image.tag is v0.36.1",
  },
  {
    name: "server.shutdown_grace on an image before 0.37.0",
    args: [...S3, "--set", "image.tag=0.36.1,config.server.shutdown_grace=10s"],
    error: "config.server.shutdown_grace is a seshi 0.37.0 setting",
  },
  {
    name: "S3_ENDPOINT in managed AWS",
    args: [...ACK, "--set", "extraEnv[0].name=S3_ENDPOINT,extraEnv[0].value=http://rustfs:9000"],
    error: "extraEnv: S3_ENDPOINT would change store.endpoint",
  },
  {
    name: "STORAGE_EMULATOR_HOST in managed GCP",
    args: [
      "-f",
      join(CI_VALUES, "gke-ingress-values.yaml"),
      ...apiFlags([...KCC_APIS, "cloud.google.com/v1"]),
      "--set",
      "extraEnv[0].name=STORAGE_EMULATOR_HOST,extraEnv[0].value=http://gcs:4443",
    ],
    error: "extraEnv: STORAGE_EMULATOR_HOST would change store.endpoint",
  },
  {
    name: "a dotted bucket name in managed AWS",
    args: [...ACK, "--set", "store.url=s3://example.seshi.sessions/production"],
    error: "has a dot",
  },
  {
    name: "the IRSA annotation in managed AWS",
    args: [
      ...ACK,
      "--set-json",
      'serviceAccount.annotations={"eks.amazonaws.com/role-arn":"arn:aws:iam::123456789012:role/old"}',
    ],
    error: "remove the IRSA annotation eks.amazonaws.com/role-arn",
  },
  {
    name: "a LanceDB index in another bucket in managed AWS",
    args: [...ACK, "--set", "config.search.backend=lance,config.search.lance.uri=s3://other/index"],
    error: "the chart's IAM role reaches only that bucket",
  },
  {
    name: "a LanceDB index on another cloud in managed AWS",
    args: [...ACK, "--set", "config.search.backend=lance,config.search.lance.uri=gs://other/index"],
    error: "the chart's IAM role reaches only that bucket",
  },
  {
    name: "a LanceDB index climbing out of its prefix in managed AWS",
    args: [
      ...ACK,
      "--set",
      "config.search.backend=lance,config.search.lance.uri=s3://example-seshi-sessions/../index",
    ],
    error: "a prefix in the store's bucket takes",
  },
  {
    name: "zero seshi shutdown grace",
    args: [...S3, "--set", "config.server.shutdown_grace=0s"],
    error: "shutdown_grace must be above 0",
  },
  {
    name: "a source range that is not a CIDR",
    args: [...S3, "--set", "service.loadBalancerSourceRanges={203.0.113.4}"],
    error: "loadBalancerSourceRanges",
  },
  {
    name: "a source range with an IPv4 prefix over 32",
    args: [...S3, "--set", "service.loadBalancerSourceRanges={203.0.113.4/33}"],
    error: "loadBalancerSourceRanges",
  },
  {
    name: "a source range with an IPv6 prefix over 128",
    args: [...S3, "--set", "service.loadBalancerSourceRanges={2001:db8::/129}"],
    error: "loadBalancerSourceRanges",
  },
  {
    name: "a source range with octets over 255",
    args: [...S3, "--set", "service.loadBalancerSourceRanges={999.999.999.999/24}"],
    error: "loadBalancerSourceRanges",
  },
  {
    name: "a source range with too many colons",
    args: [...S3, "--set", "service.loadBalancerSourceRanges={::::/64}"],
    error: "loadBalancerSourceRanges",
  },
  {
    name: "a load balancer class on a ClusterIP Service",
    args: [...S3, "--set", "service.loadBalancerClass=service.k8s.aws/nlb"],
    error: "requires service.type=LoadBalancer",
  },
  {
    name: "a chart-managed AWS bucket without ACK",
    args: ["-f", join(CI_VALUES, "ack-nlb-values.yaml")],
    error: "needs the s3.services.k8s.aws/v1alpha1 API",
  },
  {
    name: "a chart-managed GCP bucket without Config Connector",
    args: ["-f", join(CI_VALUES, "gke-ingress-values.yaml")],
    error: "needs the storage.cnrm.cloud.google.com/v1beta1 API",
  },
  {
    name: "a GKE Ingress without BackendConfig",
    args: ["-f", join(CI_VALUES, "gke-ingress-values.yaml"), ...apiFlags(KCC_APIS)],
    error: "needs the cloud.google.com/v1 API",
  },
  {
    name: "a GKE Gateway without networking policies",
    args: [
      "-f",
      join(CI_VALUES, "gke-gateway-values.yaml"),
      ...apiFlags([...KCC_APIS, "gateway.networking.k8s.io/v1"]),
    ],
    error: "needs the networking.gke.io/v1 API",
  },
  {
    name: "a file store without a claim",
    args: ["--set", "store.url=file:///data/store"],
    error: "persistence.enabled is false",
  },
  {
    name: "a bare-path store without a claim",
    args: ["--set", "store.url=/data/store"],
    error: "persistence.enabled is false",
  },
  {
    name: "a folder store outside the claim",
    args: ["--set", "store.url=file:///tmp/store", "--set", "persistence.enabled=true"],
    error: "must be under /data",
  },
  {
    name: "a folder store climbing out of the claim",
    args: ["--set", "store.url=file:///data/../tmp", "--set", "persistence.enabled=true"],
    error: "must be under /data",
  },
  {
    name: "a folder store escaping the claim with a percent escape",
    args: ["--set", "store.url=file:///data/%2e%2e/tmp/seshi", "--set", "persistence.enabled=true"],
    error: "must be under /data",
  },
  {
    name: "a folder store with a control character in its path",
    args: ["--set", "store.url=file:///data/.\t./tmp/seshi", "--set", "persistence.enabled=true"],
    error: "must be under /data",
  },
  {
    name: "a service owner for the first admin",
    args: [...S3, "--set", "bootstrap.owner=svc:thing"],
    error: "svc:thing",
  },
  {
    name: "a session token with inline keys",
    args: [
      ...S3,
      "--set",
      "store.credentials.accessKeyId=a",
      "--set",
      "store.credentials.secretAccessKey=b",
      "--set",
      "store.credentials.keys.sessionToken=session-token",
    ],
    error: "existingSecret",
  },
  {
    name: "inline keys for an az:// store",
    args: ["--set", "store.url=az://c/p", "--set", "store.credentials.accessKeyId=a"],
    error: "store.credentials.existingSecret",
  },
  {
    name: "inline keys for a gs:// store",
    args: ["--set", "store.url=gs://b/p", "--set", "store.credentials.accessKeyId=a"],
    error: "store.credentials.existingSecret",
  },
  {
    name: "a gs:// Secret with no key named for the service account key",
    args: [
      "--set",
      "store.url=gs://b/p",
      "--set",
      "store.credentials.existingSecret=s",
      "--set-string",
      "store.credentials.keys.serviceAccountKey=",
    ],
    error: "serviceAccountKey is empty",
  },
  {
    name: "a server account named like the bootstrap's own",
    args: [
      ...S3,
      "--set",
      "serviceAccount.create=false",
      "--set",
      "serviceAccount.name=seshi-bootstrap",
    ],
    error: "the bootstrap Job's own account",
  },
  {
    name: "several API pods with a claim",
    args: [...S3, "--set", "api.replicas=2", "--set", "persistence.enabled=true"],
    error: "persistence.enabled",
  },
  {
    name: "several API pods on a folder store",
    args: [
      "--set",
      "store.url=file:///data/store",
      "--set",
      "persistence.enabled=true",
      "--set",
      "api.replicas=2",
    ],
    error: "several API pods need a bucket",
  },
  {
    name: "a shared index for a gs:// store on an emulator",
    args: [
      "--set",
      "store.url=gs://b/p",
      "--set",
      "config.search.backend=lance",
      "--set",
      "extraEnv[0].name=STORAGE_EMULATOR_HOST",
      "--set",
      "extraEnv[0].value=http://gcs:4443",
    ],
    error: "LanceDB cannot reach",
  },
  {
    name: "a drain longer than the grace period allows",
    args: [...S3, "--set", "api.replicas=2", "--set", "api.drainSeconds=30"],
    error: "drainSeconds",
  },
  {
    name: "autoscaling with a claim",
    args: [...S3, "--set", "api.autoscaling.enabled=true", "--set", "persistence.enabled=true"],
    error: "persistence.enabled",
  },
  {
    name: "autoscaling on a folder store",
    args: [
      "--set",
      "store.url=file:///data/store",
      "--set",
      "persistence.enabled=true",
      "--set",
      "api.autoscaling.enabled=true",
    ],
    error: "several API pods need a bucket",
  },
  {
    name: "autoscaling with minReplicas above maxReplicas",
    args: [
      ...S3,
      "--set",
      "api.autoscaling.enabled=true",
      "--set",
      "api.autoscaling.minReplicas=5",
      "--set",
      "api.autoscaling.maxReplicas=2",
    ],
    error: "cannot exceed maxReplicas",
  },
  {
    name: "autoscaling with no utilization target",
    args: [
      ...S3,
      "--set",
      "api.autoscaling.enabled=true",
      "--set",
      "api.autoscaling.targetCPUUtilizationPercentage=null",
      "--set",
      "api.autoscaling.targetMemoryUtilizationPercentage=null",
    ],
    error: "targetCPUUtilizationPercentage or targetMemoryUtilizationPercentage",
  },
  {
    name: "PDB on a single-replica release",
    args: [...S3, "--set", "podDisruptionBudget.enabled=true"],
    error: "podDisruptionBudget.enabled requires",
  },
  {
    name: "PDB with both minAvailable and maxUnavailable",
    args: [
      ...S3,
      "--set",
      "api.replicas=2",
      "--set",
      "podDisruptionBudget.enabled=true",
      "--set",
      "podDisruptionBudget.minAvailable=1",
      "--set",
      "podDisruptionBudget.maxUnavailable=1",
    ],
    error: "not both",
  },
  {
    name: "PDB with neither minAvailable nor maxUnavailable",
    args: [
      ...S3,
      "--set",
      "api.replicas=2",
      "--set",
      "podDisruptionBudget.enabled=true",
      "--set",
      "podDisruptionBudget.minAvailable=null",
      "--set",
      "podDisruptionBudget.maxUnavailable=null",
    ],
    error: "podDisruptionBudget.enabled needs",
  },
  {
    name: "autoscaling with minReplicas null",
    args: [
      ...S3,
      "--set",
      "api.autoscaling.enabled=true",
      "--set",
      "api.autoscaling.minReplicas=null",
    ],
    error: "api.autoscaling.minReplicas must be 1 or more",
  },
  {
    name: "autoscaling with maxReplicas null",
    args: [
      ...S3,
      "--set",
      "api.autoscaling.enabled=true",
      "--set",
      "api.autoscaling.maxReplicas=null",
    ],
    error: "api.autoscaling.maxReplicas must be 1 or more",
  },
  {
    name: "a CPU target with no CPU request",
    args: [...S3, "--set", "api.autoscaling.enabled=true", "--set", "resources.requests.cpu=null"],
    error: "needs resources.requests.cpu",
  },
  {
    name: "a CPU target with an empty CPU request",
    args: [
      ...S3,
      "--set",
      "api.autoscaling.enabled=true",
      "--set-string",
      "resources.requests.cpu=",
    ],
    error: "needs resources.requests.cpu",
  },
  {
    name: "a CPU target with a quoted zero CPU request",
    args: [
      ...S3,
      "--set",
      "api.autoscaling.enabled=true",
      "--set-string",
      "resources.requests.cpu=0",
    ],
    error: "needs resources.requests.cpu to be non-zero",
  },
  {
    name: "a CPU target with a zero millicore CPU request",
    args: [
      ...S3,
      "--set",
      "api.autoscaling.enabled=true",
      "--set-string",
      "resources.requests.cpu=0m",
    ],
    error: "needs resources.requests.cpu to be non-zero",
  },
  {
    name: "a memory target with no memory request",
    args: [
      ...S3,
      "--set",
      "api.autoscaling.enabled=true",
      "--set",
      "api.autoscaling.targetMemoryUtilizationPercentage=80",
      "--set",
      "resources.requests.memory=null",
    ],
    error: "needs resources.requests.memory",
  },
  {
    name: "a memory target with a zero memory request",
    args: [
      ...S3,
      "--set",
      "api.autoscaling.enabled=true",
      "--set",
      "api.autoscaling.targetMemoryUtilizationPercentage=80",
      "--set-string",
      "resources.requests.memory=0Mi",
    ],
    error: "needs resources.requests.memory to be non-zero",
  },
  {
    name: "a CPU target with an extraContainer missing CPU request",
    args: [
      ...S3,
      "--set",
      "api.autoscaling.enabled=true",
      "--set-json",
      'extraContainers=[{"name":"sidecar","image":"busybox:1"}]',
    ],
    error: "extraContainers[sidecar]",
  },
  {
    name: "a memory target with an extraContainer missing memory request",
    args: [
      ...S3,
      "--set",
      "api.autoscaling.enabled=true",
      "--set",
      "api.autoscaling.targetMemoryUtilizationPercentage=80",
      "--set-json",
      'extraContainers=[{"name":"sidecar","image":"busybox:1","resources":{"requests":{"cpu":"10m"}}}]',
    ],
    error: "extraContainers[sidecar]",
  },
  {
    name: "minReadySeconds at the Deployment's progress deadline",
    args: [...S3, "--set", "api.minReadySeconds=600"],
    error: "minReadySeconds",
  },
  {
    name: "a topology spread constraint that is not an object",
    args: [...S3, "--set-json", "topologySpreadConstraints=[true]"],
    error: "topologySpreadConstraints",
  },
  {
    name: "an ingress with no hosts",
    args: [...S3, "--set", "ingress.enabled=true"],
    error: "ingress.hosts",
  },
  {
    name: "the store in config",
    args: [...S3, "--set", "config.store.url=s3://other"],
    error: "config.store",
  },
  {
    name: "a listen address in config",
    args: [...S3, "--set", "config.server.listen=:8080"],
    error: "config.server.listen",
  },
  {
    name: "roles in config",
    args: [...S3, "--set", "config.server.roles={api}"],
    error: "config.server.roles",
  },
  {
    name: "a drop-in name with a dot",
    args: [...S3, "--set-json", 'dropIns={"a.b":{}}'],
    error: "a.b",
  },
  {
    name: "inline secretAccessKey without accessKeyId",
    args: [...S3, "--set", "store.credentials.secretAccessKey=only-secret"],
    error: "accessKeyId is required",
  },
  {
    name: "inline keys for a folder store",
    args: [
      "--set",
      "store.url=file:///data/store",
      "--set",
      "persistence.enabled=true",
      "--set",
      "store.credentials.accessKeyId=a",
      "--set",
      "store.credentials.secretAccessKey=b",
    ],
    error: "a folder store takes no bucket keys",
  },
  {
    name: "an az:// Secret with both key names empty",
    args: [
      "--set",
      "store.url=az://c/p",
      "--set",
      "store.credentials.existingSecret=s",
      "--set-string",
      "store.credentials.keys.accountKey=",
      "--set-string",
      "store.credentials.keys.sasToken=",
    ],
    error: "accountKey and sasToken are both empty",
  },
  {
    name: "podLabels overriding a chart selector label",
    args: [...S3, "--set-json", 'podLabels={"app.kubernetes.io/component":"other"}'],
    error: "podLabels cannot override",
  },
  {
    name: "an invalid bootstrap.secretName",
    args: [...S3, "--set", "bootstrap.secretName=Bad_Name"],
    error: "Bad_Name",
  },
  {
    name: "an unknown key in ingress.hosts",
    args: [
      ...S3,
      "--set",
      "ingress.enabled=true",
      "--set-json",
      'ingress.hosts=[{"host":"a.b","paths":[{"path":"/","pathtype":"Prefix"}]}]',
    ],
    error: "pathtype",
  },
  {
    name: "removed cloud.aws.provisionOnly",
    args: [...ACK, "--set", "cloud.aws.provisionOnly=true"],
    error: "provisionOnly",
  },
  {
    name: "removed bootstrap.runOnUpgrade",
    args: [...S3, "--set", "bootstrap.runOnUpgrade=true"],
    error: "runOnUpgrade",
  },
  {
    name: "an invalid store.credentials.podIdentity value",
    args: [...S3, "--set", "store.region=us-east-1,store.credentials.podIdentity=dualstack"],
    error: "podIdentity",
  },
  {
    name: "a URL in store.credentials.podIdentity",
    args: [
      ...S3,
      "--set",
      "store.region=us-east-1,store.credentials.podIdentity=http://169.254.170.23/v1/credentials",
    ],
    error: "podIdentity",
  },
  {
    name: "podIdentity on an r2:// store",
    args: ["--set", "store.url=r2://b/p,store.region=us-east-1,store.credentials.podIdentity=ipv4"],
    error: "requires an s3:// store.url",
  },
  {
    name: "podIdentity on an az:// store",
    args: ["--set", "store.url=az://c/p,store.region=us-east-1,store.credentials.podIdentity=ipv4"],
    error: "requires an s3:// store.url",
  },
  {
    name: "podIdentity on a gs:// store",
    args: ["--set", "store.url=gs://b/p,store.region=us-east-1,store.credentials.podIdentity=ipv4"],
    error: "requires an s3:// store.url",
  },
  {
    name: "podIdentity on a file:// store",
    args: [
      "--set",
      "store.url=file:///data/store,persistence.enabled=true,store.region=us-east-1,store.credentials.podIdentity=ipv4",
    ],
    error: "requires an s3:// store.url",
  },
  {
    name: "podIdentity with cloud.gcp.enabled",
    args: [
      "-f",
      join(CI_VALUES, "gke-ingress-values.yaml"),
      ...apiFlags([...KCC_APIS, "cloud.google.com/v1"]),
      "--set",
      "store.region=us-east-1,store.credentials.podIdentity=ipv4",
    ],
    error: "cannot be combined with cloud.gcp.enabled",
  },
  {
    name: "podIdentity without store.region",
    args: [...S3, "--set", "store.credentials.podIdentity=ipv4"],
    error: "requires store.region",
  },
  {
    name: "podIdentity with a non-AWS store.endpoint",
    args: [
      ...S3,
      "--set",
      "store.region=us-east-1,store.endpoint=http://rustfs:9000,store.credentials.podIdentity=ipv4",
    ],
    error: "requires an AWS S3 endpoint",
  },
  {
    name: "podIdentity with a plaintext amazonaws.com store.endpoint",
    args: [
      ...S3,
      "--set",
      "store.region=us-east-1,store.endpoint=http://s3.us-east-1.amazonaws.com,store.credentials.podIdentity=ipv4",
    ],
    error: "requires an AWS S3 endpoint",
  },
  {
    name: "podIdentity with a spoofed amazonaws.com store.endpoint",
    args: [
      ...S3,
      "--set",
      "store.region=us-east-1,store.endpoint=https://s3.amazonaws.com.evil.com,store.credentials.podIdentity=ipv4",
    ],
    error: "requires an AWS S3 endpoint",
  },
  {
    name: "podIdentity with store.credentials.existingSecret",
    args: [
      ...S3,
      "--set",
      "store.region=us-east-1,store.credentials.podIdentity=ipv4,store.credentials.existingSecret=s",
    ],
    error: "cannot be combined with store.credentials keys or existingSecret",
  },
  {
    name: "podIdentity with inline store.credentials keys",
    args: [
      ...S3,
      "--set",
      "store.region=us-east-1,store.credentials.podIdentity=ipv4,store.credentials.accessKeyId=a,store.credentials.secretAccessKey=b",
    ],
    error: "cannot be combined with store.credentials keys or existingSecret",
  },
  {
    name: "podIdentity with the IRSA annotation",
    args: [
      ...S3,
      "--set",
      "store.region=us-east-1,store.credentials.podIdentity=ipv4",
      "--set-json",
      'serviceAccount.annotations={"eks.amazonaws.com/role-arn":"arn:aws:iam::123456789012:role/old"}',
    ],
    error: "remove the IRSA annotation eks.amazonaws.com/role-arn",
  },
  {
    name: "podIdentity with serviceAccount.create=false and bootstrap enabled",
    args: [
      ...S3,
      "--set",
      "store.region=us-east-1,store.credentials.podIdentity=ipv4,serviceAccount.create=false,serviceAccount.name=existing-sa",
    ],
    error: "cannot run the bootstrap Job",
  },
  {
    name: "podIdentity with podAnnotations setting eks.amazonaws.com/skip-containers",
    args: [
      ...S3,
      "--set",
      "store.region=us-east-1,store.credentials.podIdentity=ipv4",
      "--set-json",
      'podAnnotations={"eks.amazonaws.com/skip-containers":"seshi"}',
    ],
    error: "podAnnotations cannot set eks.amazonaws.com/skip-containers",
  },
  {
    name: "podIdentity with extraVolumes colliding on eks-pod-identity-token",
    args: [
      ...S3,
      "--set",
      "store.region=us-east-1,store.credentials.podIdentity=ipv4",
      "--set-json",
      'extraVolumes=[{"name":"eks-pod-identity-token","emptyDir":{}}]',
    ],
    error: "extraVolumes cannot define volume eks-pod-identity-token",
  },
  {
    name: "podIdentity with extraVolumeMounts colliding on eks-pod-identity-token name",
    args: [
      ...S3,
      "--set",
      "store.region=us-east-1,store.credentials.podIdentity=ipv4",
      "--set-json",
      'extraVolumeMounts=[{"name":"eks-pod-identity-token","mountPath":"/other"}]',
    ],
    error: "extraVolumeMounts cannot use name eks-pod-identity-token",
  },
  {
    name: "podIdentity with extraVolumeMounts colliding on token mountPath",
    args: [
      ...S3,
      "--set",
      "store.region=us-east-1,store.credentials.podIdentity=ipv4",
      "--set-json",
      'extraVolumeMounts=[{"name":"other","mountPath":"/var/run/secrets/pods.eks.amazonaws.com/serviceaccount/"}]',
    ],
    error: "extraVolumeMounts cannot use name eks-pod-identity-token",
  },
  {
    name: "podIdentity with extraVolumeMounts colliding via dot segment",
    args: [
      ...S3,
      "--set",
      "store.region=us-east-1,store.credentials.podIdentity=ipv4",
      "--set-json",
      'extraVolumeMounts=[{"name":"other","mountPath":"/var/run/secrets/pods.eks.amazonaws.com/./serviceaccount"}]',
    ],
    error: "extraVolumeMounts cannot use name eks-pod-identity-token",
  },
  {
    name: "podIdentity with extraVolumeMounts colliding via /run alias",
    args: [
      ...S3,
      "--set",
      "store.region=us-east-1,store.credentials.podIdentity=ipv4",
      "--set-json",
      'extraVolumeMounts=[{"name":"other","mountPath":"/run/secrets/pods.eks.amazonaws.com/serviceaccount"}]',
    ],
    error: "extraVolumeMounts cannot use name eks-pod-identity-token",
  },
  {
    name: "podIdentity with extraContainers mounting eks-pod-identity-token",
    args: [
      ...S3,
      "--set",
      "store.region=us-east-1,store.credentials.podIdentity=ipv4",
      "--set-json",
      'extraContainers=[{"name":"sidecar","image":"busybox:1","volumeMounts":[{"name":"eks-pod-identity-token","mountPath":"/tok"}]}]',
    ],
    error: "extraContainers[sidecar] cannot mount eks-pod-identity-token",
  },
  ...["S3_ENDPOINT", "AWS_ENDPOINT", "AWS_ENDPOINT_URL", "AWS_ENDPOINT_URL_S3"].map((name) => ({
    name: `${name} in extraEnv with podIdentity`,
    args: [
      ...S3,
      "--set",
      `store.region=us-east-1,store.credentials.podIdentity=ipv4,extraEnv[0].name=${name},extraEnv[0].value=x`,
    ],
    error: `extraEnv: ${name} would change store.endpoint`,
  })),
  {
    name: "SESHI_STORE__REGION in extraEnv with podIdentity",
    args: [
      ...S3,
      "--set",
      "store.region=us-east-1,store.credentials.podIdentity=ipv4,extraEnv[0].name=SESHI_STORE__REGION,extraEnv[0].value=eu-west-1",
    ],
    error: "extraEnv: SESHI_STORE__REGION would change store.region",
  },
  {
    name: "SESHI_STORE__CREDENTIALS__ in extraEnv with podIdentity",
    args: [
      ...S3,
      "--set",
      "store.region=us-east-1,store.credentials.podIdentity=ipv4,extraEnv[0].name=SESHI_STORE__CREDENTIALS__ACCESS_KEY_ID,extraEnv[0].value=x",
    ],
    error:
      "extraEnv: SESHI_STORE__CREDENTIALS__ACCESS_KEY_ID cannot be set when EKS Pod Identity is enabled",
  },
  ...[
    "AWS_CONTAINER_CREDENTIALS_FULL_URI",
    "AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE",
    "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
    "AWS_CONTAINER_AUTHORIZATION_TOKEN",
    "AWS_EC2_METADATA_DISABLED",
  ].map((name) => ({
    name: `${name} in extraEnv with podIdentity`,
    args: [
      ...S3,
      "--set",
      `store.region=us-east-1,store.credentials.podIdentity=ipv4,extraEnv[0].name=${name},extraEnv[0].value=x`,
    ],
    error: `extraEnv: ${name} is managed by the chart when EKS Pod Identity is enabled`,
  })),
  ...[
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_SESSION_TOKEN",
    "S3_ACCESS_KEY_ID",
    "S3_SECRET_ACCESS_KEY",
    "S3_SESSION_TOKEN",
    "AWS_WEB_IDENTITY_TOKEN_FILE",
    "AWS_ROLE_ARN",
    "AWS_PROFILE",
    "AWS_DEFAULT_PROFILE",
    "AWS_SHARED_CREDENTIALS_FILE",
    "AWS_CONFIG_FILE",
  ].map((name) => ({
    name: `${name} in extraEnv with podIdentity`,
    args: [
      ...S3,
      "--set",
      `store.region=us-east-1,store.credentials.podIdentity=ipv4,extraEnv[0].name=${name},extraEnv[0].value=x`,
    ],
    error: `extraEnv: ${name} cannot be set when EKS Pod Identity is enabled`,
  })),
  ...["STORE_URL", "STORE_WAIT_SECONDS", "BOOTSTRAP_OWNER"].map((name) => ({
    name: `${name} in extraEnv`,
    args: [...S3, "--set", `extraEnv[0].name=${name},extraEnv[0].value=x`],
    error: `extraEnv: ${name} is reserved for the chart's init scripts`,
  })),
  {
    name: "AWS_ENDPOINT in managed AWS",
    args: [...ACK, "--set", "extraEnv[0].name=AWS_ENDPOINT,extraEnv[0].value=http://rustfs:9000"],
    error: "extraEnv: AWS_ENDPOINT would change store.endpoint",
  },
  {
    name: "AWS_EC2_METADATA_DISABLED=false in managed AWS",
    args: [...ACK, "--set", "extraEnv[0].name=AWS_EC2_METADATA_DISABLED,extraEnv[0].value=false"],
    error: "extraEnv: AWS_EC2_METADATA_DISABLED is managed by the chart",
  },
  {
    name: "AWS_EC2_METADATA_DISABLED=true in managed AWS",
    args: [...ACK, "--set", "extraEnv[0].name=AWS_EC2_METADATA_DISABLED,extraEnv[0].value=true"],
    error: "extraEnv: AWS_EC2_METADATA_DISABLED is managed by the chart",
  },
];

interface EnvVar {
  name: string;
  value?: string;
  valueFrom?: unknown;
}
interface Container {
  name: string;
  image: string;
  args?: string[];
  readinessProbe?: { httpGet?: { path?: string } };
  env?: EnvVar[];
  resources?: { requests?: Record<string, string> };
  volumeMounts?: { name: string; mountPath: string; subPath?: string; readOnly?: boolean }[];
}
interface ProjectedSource {
  serviceAccountToken?: { audience?: string; expirationSeconds?: number; path?: string };
}
interface Volume {
  name: string;
  configMap?: { name: string; items?: { key: string; path: string }[] };
  projected?: { sources?: ProjectedSource[] };
}
interface PodSpec {
  serviceAccountName?: string;
  enableServiceLinks?: boolean;
  automountServiceAccountToken?: boolean;
  terminationGracePeriodSeconds?: number;
  nodeSelector?: Record<string, string>;
  tolerations?: unknown[];
  affinity?: unknown;
  topologySpreadConstraints?: unknown[];
  containers: Container[];
  initContainers?: Container[];
  volumes?: Volume[];
}
/** The fields of a Deployment, HorizontalPodAutoscaler and PodDisruptionBudget spec the checks read. */
interface Scaling {
  replicas?: number;
  scaleTargetRef?: { kind?: string; name?: string };
  minReplicas?: number;
  maxReplicas?: number;
  minAvailable?: number | string;
  selector?: { matchLabels?: Record<string, string> };
}
interface Metadata {
  name?: string;
  annotations?: Record<string, string>;
}
interface Manifest {
  kind?: string;
  metadata?: Metadata;
  data?: Record<string, string>;
  spec?: PodSpec &
    Scaling & {
      loadBalancerClass?: string;
      loadBalancerSourceRanges?: string[];
      template?: { spec?: PodSpec; metadata?: Metadata };
    };
}

async function run(cmd: string[], stdin?: string) {
  const proc = Bun.spawn(cmd, {
    cwd: ROOT,
    stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

async function must(cmd: string[], what: string): Promise<string> {
  const result = await run(cmd);
  if (result.code !== 0) {
    throw new Error(`${what} failed (exit ${result.code}):\n${result.stdout}${result.stderr}`);
  }
  return result.stdout;
}

async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

const pulledImages = new Map<string, Promise<void>>();

/** Pulls an image once before parallel containers start, so cold runners do not race on pulls. */
function ensureImage(image: string): Promise<void> {
  let pending = pulledImages.get(image);
  if (pending === undefined) {
    pending = (async () => {
      const present = await run(["docker", "image", "inspect", image]);
      if (present.code !== 0) await must(["docker", "pull", image], `docker pull ${image}`);
    })();
    pulledImages.set(image, pending);
  }
  return pending;
}

function manifests(rendered: string): Manifest[] {
  return rendered
    .split(/^---\s*$/m)
    .map((doc) => Bun.YAML.parse(doc) as Manifest | null)
    .filter((doc): doc is Manifest => doc !== null && typeof doc === "object" && "kind" in doc);
}

function podSpec(manifest: Manifest): PodSpec | undefined {
  if (manifest.kind === "Pod") return manifest.spec;
  return manifest.spec?.template?.spec;
}

interface Mounted {
  /** Absolute path in the pod -> contents. */
  files: Map<string, string>;
  /** The drop-ins among them, as paths in the pod. */
  dropIns: string[];
}

/** The files the seshi container sees from ConfigMaps, at the paths it sees them. */
function mountedFiles(docs: Manifest[], spec: PodSpec, container: Container): Mounted {
  const files = new Map<string, string>();
  const dropIns: string[] = [];
  for (const mount of container.volumeMounts ?? []) {
    const volume = spec.volumes?.find((v) => v.name === mount.name);
    if (volume?.configMap === undefined) continue;
    const configMap = docs.find(
      (d) => d.kind === "ConfigMap" && d.metadata?.name === volume.configMap?.name,
    );
    if (configMap === undefined) throw new Error(`ConfigMap ${volume.configMap.name} not rendered`);
    const items =
      volume.configMap.items ??
      Object.keys(configMap.data ?? {}).map((key) => ({ key, path: key }));
    for (const item of items) {
      const content = configMap.data?.[item.key];
      if (content === undefined) throw new Error(`ConfigMap has no key ${item.key}`);
      const path = posix.join(mount.mountPath, item.path);
      files.set(path, content);
      if (item.key.startsWith("dropin.")) dropIns.push(path);
    }
  }
  return { files, dropIns };
}

function containerEnv(container: Container): string[] {
  const args: string[] = [];
  for (const variable of container.env ?? []) {
    // A value from a Secret is a stand-in: config check only needs it to be set.
    args.push("-e", `${variable.name}=${variable.value ?? "check"}`);
  }
  return args;
}

async function seshiRun(
  image: string,
  root: string,
  env: string[],
  command: string[],
): Promise<string> {
  await ensureImage(image);
  return must(
    [
      "docker",
      "run",
      "--rm",
      "--network",
      "none",
      "--read-only",
      // The pod's /tmp is an emptyDir; seshi caches the bucket's runtime config there.
      "--tmpfs",
      "/tmp",
      "--user",
      "1000:999",
      ...env,
      // Each folder the chart mounts under /etc, so the image keeps the rest of its /etc.
      ...readdirSync(join(root, "etc")).flatMap((dir) => [
        "-v",
        `${join(root, "etc", dir)}:/etc/${dir}:ro`,
      ]),
      image,
      ...command,
    ],
    `seshi ${command.join(" ")}`,
  );
}

async function checkValues(file: string, scratch: string): Promise<string> {
  const values = join(CI_VALUES, file);
  const [, rendered] = await Promise.all([
    must(["helm", "lint", CHART, "-f", values, "--strict"], `helm lint -f ${file}`),
    must(
      ["helm", "template", RELEASE, CHART, "-f", values, ...apiFlags(FIXTURE_APIS[file] ?? [])],
      `helm template -f ${file}`,
    ),
  ]);
  const docs = manifests(rendered);

  for (const doc of docs) {
    const spec = podSpec(doc);
    if (spec !== undefined && spec.enableServiceLinks !== false) {
      throw new Error(`${doc.kind} ${doc.metadata?.name} leaves service links on`);
    }
    if (spec !== undefined) checkMounts(doc, spec);
  }

  checkRoles(file, docs);
  if (file === "scale-values.yaml") checkScale(docs);
  if (file === "gke-ingress-values.yaml" && docs.some((d) => d.kind === "PersistentVolumeClaim")) {
    throw new Error(`${file}: created a PVC for a remote LanceDB index`);
  }
  if (file === "gke-gateway-values.yaml") checkHookPods(docs);
  if (file === "aws-alb-values.yaml") checkAlb(docs, true);
  if (file === "aws-alb-http-values.yaml") checkAlb(docs, false);
  if (file === "ack-nlb-values.yaml") checkNlb(docs, false);
  if (file === "ack-lance-values.yaml") {
    checkNlb(docs, true);
    checkLanceGrant(docs);
  }
  if (file === "gke-ingress-values.yaml" || file === "gke-gateway-values.yaml") {
    checkBucketBinding(file, docs);
  }
  const deployment = docs.find((d) => d.kind === "Deployment");
  const spec = deployment && podSpec(deployment);
  const container = spec?.containers.find((c) => c.name === "seshi");
  if (spec === undefined || container === undefined) throw new Error("no seshi container");
  const { files, dropIns } = mountedFiles(docs, spec, container);
  // Every drop-in the chart renders must reach the pod, not only the ones it mounts.
  const renderedDropIns = docs
    .filter((d) => d.kind === "ConfigMap")
    .flatMap((d) => Object.keys(d.data ?? {}).filter((key) => key.startsWith("dropin.")));
  if (renderedDropIns.length !== dropIns.length) {
    throw new Error(
      `the chart renders ${renderedDropIns.length} drop-in(s) but mounts ${dropIns.length} into the seshi container`,
    );
  }
  const config = container.env?.find((e) => e.name === "SESHI_CONFIG")?.value;
  if (config === undefined || !files.has(config)) {
    throw new Error(`SESHI_CONFIG (${config}) is not a file the chart mounts`);
  }

  const root = join(scratch, file.replace(/\.yaml$/, ""));
  for (const [path, content] of files) {
    if (!path.startsWith("/etc/")) throw new Error(`${path}: the check mounts only /etc`);
    const target = join(root, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
    chmodSync(target, 0o644);
  }
  const env = containerEnv(container);
  const [, shownRaw] = await Promise.all([
    seshiRun(container.image, root, env, ["config", "check", "--config", config]),
    seshiRun(container.image, root, env, [
      "config",
      "show",
      "--config",
      config,
      "--origin",
      "--json",
    ]),
  ]);
  const shown = JSON.parse(shownRaw) as { values: { path: string; origin?: { path?: string } }[] };
  const origins = new Set(shown.values.map((v) => v.origin?.path).filter(Boolean));
  for (const dropIn of dropIns) {
    if (!origins.has(dropIn)) throw new Error(`seshi never read the drop-in ${dropIn}`);
  }
  return rendered;
}

function checkHookPods(docs: Manifest[]): void {
  const job = find(docs, "Job", "seshi-bootstrap");
  const test = find(docs, "Pod", "seshi-test");
  for (const pod of [job.spec?.template, test]) {
    if (!pod?.spec?.affinity || pod.metadata?.annotations?.["example.com/annotation"] !== "value") {
      throw new Error("bootstrap and helm test must inherit affinity and podAnnotations");
    }
  }
}

/** The ALB preset adds HTTPS and the redirect only with a certificate. */
function checkAlb(docs: Manifest[], https: boolean): void {
  const annotations = find(docs, "Ingress", RELEASE).metadata?.annotations ?? {};
  for (const key of ["certificate-arn", "listen-ports", "ssl-redirect"]) {
    const value = annotations[`alb.ingress.kubernetes.io/${key}`];
    if ((value !== undefined && value !== "") !== https) {
      throw new Error(`ALB ${https ? "with" : "without"} a certificate: ${key} is ${value}`);
    }
  }
}

/** IP targets turn NodePorts off; instance targets need them. */
function checkNlb(docs: Manifest[], instance: boolean): void {
  const spec = find(docs, "Service", RELEASE).spec as { allocateLoadBalancerNodePorts?: boolean };
  const want = instance ? undefined : false;
  if (spec.allocateLoadBalancerNodePorts !== want) {
    throw new Error(
      `NLB with ${instance ? "instance" : "IP"} targets: allocateLoadBalancerNodePorts is ${spec.allocateLoadBalancerNodePorts}`,
    );
  }
}

interface PolicyStatement {
  Action: string | string[];
  Resource: string | string[];
  Condition?: { StringLike?: { "s3:prefix"?: string | string[] } };
}

/** A LanceDB index elsewhere in the store's bucket gets its own prefix in the role. */
function checkLanceGrant(docs: Manifest[]): void {
  const spec = find(docs, "Role", RELEASE).spec as { inlinePolicies?: Record<string, string> };
  const policy = JSON.parse(spec.inlinePolicies?.["seshi-store"] ?? "{}") as {
    Statement: PolicyStatement[];
  };
  const all = (v: string | string[] | undefined) => (v === undefined ? [] : [v].flat());
  const list = policy.Statement.find((s) => s.Action === "s3:ListBucket");
  const objects = policy.Statement.find((s) => all(s.Action).includes("s3:PutObject"));
  for (const prefix of ["production", "search-index"]) {
    if (!all(list?.Condition?.StringLike?.["s3:prefix"]).includes(`${prefix}/*`)) {
      throw new Error(`the role cannot list ${prefix}/`);
    }
    if (!all(objects?.Resource).includes(`arn:aws:s3:::example-seshi-sessions/${prefix}/*`)) {
      throw new Error(`the role cannot write ${prefix}/`);
    }
  }
}

interface PolicyMember {
  resourceRef?: { kind?: string; name?: string; external?: string };
  member?: string;
}

/** The bucket binding names the bucket by its Cloud Storage name, which outlives the
 * StorageBucket object. */
function checkBucketBinding(file: string, docs: Manifest[]): void {
  const binding = docs.find(
    (d) =>
      d.kind === "IAMPolicyMember" &&
      (d.spec as PolicyMember | undefined)?.resourceRef?.kind === "StorageBucket",
  );
  const ref = (binding?.spec as PolicyMember | undefined)?.resourceRef;
  if (ref?.external !== "example-seshi-sessions" || ref.name !== undefined) {
    throw new Error(`${file}: the bucket binding refers to ${JSON.stringify(ref)}`);
  }
}

/** IAMPolicyMember specs are immutable, so another identity must give another object name. */
async function checkBindingNames(): Promise<string[]> {
  const outputs: string[] = [];
  for (const file of ["gke-ingress-values.yaml", "gke-gateway-values.yaml"]) {
    const apis = apiFlags(FIXTURE_APIS[file] ?? []);
    const args = ["helm", "template", RELEASE, CHART, "-f", join(CI_VALUES, file), ...apis];
    const [before, after] = await Promise.all([
      must(args, `${file} bindings`),
      must([...args, "--set", "serviceAccount.name=renamed"], `${file} renamed bindings`),
    ]);
    const names = (out: string) =>
      manifests(out)
        .filter((d) => d.kind === "IAMPolicyMember")
        .map((d) => d.metadata?.name ?? "");
    const kept = names(after).filter((name) => names(before).includes(name));
    if (kept.length > 0) {
      throw new Error(`${file}: a new ServiceAccount name kept the bindings ${kept.join(", ")}`);
    }
    outputs.push(before, after);
  }
  return outputs;
}

/** Readiness and shutdown follow the image: /readyz and server.shutdown_grace from seshi
 * 0.37.0, /healthz and no flag before it, and 0.37.0 or later for what the chart cannot judge. */
async function checkImageVersions(): Promise<string[]> {
  const cases: { set: string[]; current: boolean }[] = [
    { set: [], current: true },
    { set: ["--set", "image.tag=0.36.1"], current: false },
    { set: ["--set", "image.tag=v0.36.1-rc.1"], current: false },
    { set: ["--set", "image.tag=0.37.0-rc.1"], current: true },
    { set: ["--set", "image.tag=latest"], current: true },
    { set: ["--set", "image.tag=0.37.0-rc.01"], current: true },
    {
      set: ["--set", "image.tag=0.36.1", "--set", `image.digest=sha256:${"0".repeat(64)}`],
      current: false,
    },
    { set: ["--set", `image.digest=sha256:${"0".repeat(64)}`], current: true },
  ];
  return mapLimit(cases, CONCURRENCY, async ({ set, current }) => {
    const what = `split roles with ${set.join(" ") || "the default image"}`;
    const out = await must(
      ["helm", "template", RELEASE, CHART, ...S3, "--set", "api.replicas=2", ...set],
      what,
    );
    const docs = manifests(out);
    const server = seshiContainer(find(docs, "Deployment", RELEASE));
    const path = server.readinessProbe?.httpGet?.path;
    if (path !== (current ? "/readyz" : "/healthz")) {
      throw new Error(`${what}: API readiness checks ${path}`);
    }
    for (const name of [RELEASE, `${RELEASE}-worker`]) {
      const args = seshiContainer(find(docs, "Deployment", name)).args ?? [];
      if (args.includes("server.shutdown_grace=5000ms") !== current) {
        throw new Error(`${what}: ${name} args are ${args.join(" ")}`);
      }
    }
    return out;
  });
}

const POD_IDENTITY_DIR = "/var/run/secrets/pods.eks.amazonaws.com/serviceaccount";
const POD_IDENTITY_TOKEN = "eks-pod-identity-token";
const POD_IDENTITY_TOKEN_FILE = `${POD_IDENTITY_DIR}/${POD_IDENTITY_TOKEN}`;
const POD_IDENTITY_URI_V4 = "http://169.254.170.23/v1/credentials";
const POD_IDENTITY_URI_V6 = "http://[fd00:ec2::23]/v1/credentials";

function envOf(container: Container, name: string): string | undefined {
  return container.env?.find((e) => e.name === name)?.value;
}

function assertPodIdentityPod(
  what: string,
  doc: Manifest,
  expectedUri: string,
  expectedSeshiContainers: string[],
  expectedSkip: string[],
): void {
  const spec = podSpec(doc);
  if (spec === undefined) throw new Error(`${what}: no podSpec`);
  if (spec.automountServiceAccountToken !== false) {
    throw new Error(`${what}: automountServiceAccountToken must be false`);
  }
  const volume = spec.volumes?.find((v) => v.name === POD_IDENTITY_TOKEN);
  const sat = volume?.projected?.sources?.find((s) => s.serviceAccountToken)?.serviceAccountToken;
  if (
    sat?.audience !== "pods.eks.amazonaws.com" ||
    sat.path !== POD_IDENTITY_TOKEN ||
    sat.expirationSeconds !== 86400
  ) {
    throw new Error(`${what}: invalid Pod Identity volume: ${JSON.stringify(volume)}`);
  }
  const annotations =
    doc.kind === "Pod"
      ? (doc.metadata?.annotations ?? {})
      : (doc.spec?.template?.metadata?.annotations ?? {});
  const skip = (annotations["eks.amazonaws.com/skip-containers"] ?? "").split(",").filter(Boolean);
  for (const name of expectedSkip) {
    if (!skip.includes(name)) {
      throw new Error(`${what}: eks.amazonaws.com/skip-containers missing ${name}: ${skip}`);
    }
  }
  const containers = [...(spec.initContainers ?? []), ...spec.containers];
  for (const expected of expectedSeshiContainers) {
    if (!containers.some((c) => c.name === expected)) {
      throw new Error(`${what}: missing expected container ${expected}`);
    }
  }
  for (const container of containers) {
    const isSeshi = expectedSeshiContainers.includes(container.name);
    const hasUri = envOf(container, "AWS_CONTAINER_CREDENTIALS_FULL_URI");
    const hasTokenFile = envOf(container, "AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE");
    const hasImdsOff = envOf(container, "AWS_EC2_METADATA_DISABLED");
    const mount = container.volumeMounts?.find((m) => m.name === POD_IDENTITY_TOKEN);
    if (isSeshi) {
      if (hasUri !== expectedUri) {
        throw new Error(`${what}/${container.name}: expected URI ${expectedUri}, got ${hasUri}`);
      }
      if (hasTokenFile !== POD_IDENTITY_TOKEN_FILE) {
        throw new Error(`${what}/${container.name}: unexpected token file ${hasTokenFile}`);
      }
      if (hasImdsOff !== "true") {
        throw new Error(`${what}/${container.name}: AWS_EC2_METADATA_DISABLED is ${hasImdsOff}`);
      }
      if (mount?.mountPath !== POD_IDENTITY_DIR || mount.readOnly !== true) {
        throw new Error(
          `${what}/${container.name}: unexpected token mount ${JSON.stringify(mount)}`,
        );
      }
    } else {
      if (hasUri !== undefined || hasTokenFile !== undefined || mount !== undefined) {
        throw new Error(`${what}/${container.name}: non-seshi container received Pod Identity`);
      }
    }
  }
}

async function checkPodIdentity(scratch: string): Promise<string[]> {
  const [ackNlb, ackLance, byoExistingSa, s3NoPi, s3SkipMerge] = await Promise.all([
    must(
      [
        "helm",
        "template",
        RELEASE,
        CHART,
        "-f",
        join(CI_VALUES, "ack-nlb-values.yaml"),
        ...apiFlags(ACK_APIS),
      ],
      "single-step ACK install (IPv4)",
    ),
    must(
      [
        "helm",
        "template",
        RELEASE,
        CHART,
        "-f",
        join(CI_VALUES, "ack-lance-values.yaml"),
        ...apiFlags(ACK_APIS),
      ],
      "single-step ACK install (IPv6 + split roles)",
    ),
    must(
      [
        "helm",
        "template",
        RELEASE,
        CHART,
        ...S3,
        "--set",
        "store.region=us-west-2,store.endpoint=https://s3.us-west-2.amazonaws.com,store.credentials.podIdentity=ipv4,serviceAccount.create=false,serviceAccount.name=existing-sa,bootstrap.enabled=false",
        "--set-json",
        'extraContainers=[{"name":"metrics","image":"busybox:1"}]',
      ],
      "BYO Pod Identity with existing ServiceAccount and sidecar",
    ),
    must(
      ["helm", "template", RELEASE, CHART, "-f", join(CI_VALUES, "s3-values.yaml")],
      "static-key S3 without Pod Identity",
    ),
    must(
      [
        "helm",
        "template",
        RELEASE,
        CHART,
        ...S3,
        "--set-json",
        'podAnnotations={"eks.amazonaws.com/skip-containers":"sidecar"}',
      ],
      "non-Pod-Identity skip-containers merge on bootstrap",
    ),
  ]);

  // 1. Single-step ACK (IPv4): CRDs + Deployment + post-install Job all in one install.
  const ackDocs = manifests(ackNlb);
  for (const kind of ["Bucket", "Role", "PodIdentityAssociation", "ServiceAccount"]) {
    const doc = find(ackDocs, kind, RELEASE);
    if (doc.metadata?.annotations?.["helm.sh/hook"]) {
      throw new Error(`${kind} must be owned by the release`);
    }
  }
  const ackDeploy = find(ackDocs, "Deployment", RELEASE);
  assertPodIdentityPod(
    "ack-nlb Deployment",
    ackDeploy,
    POD_IDENTITY_URI_V4,
    ["seshi", "store-wait"],
    ["seshi", "store-wait"],
  );
  const ackWait = podSpec(ackDeploy)?.initContainers?.find((c) => c.name === "store-wait");
  if (envOf(ackWait ?? ({} as Container), "STORE_WAIT_SECONDS") !== "210") {
    throw new Error("ack-nlb store-wait must wait 210s");
  }
  const ackJob = find(ackDocs, "Job", `${RELEASE}-bootstrap`);
  if (ackJob.metadata?.annotations?.["helm.sh/hook"] !== "post-install") {
    throw new Error("bootstrap Job hook must be post-install");
  }
  assertPodIdentityPod(
    "ack-nlb Job",
    ackJob,
    POD_IDENTITY_URI_V4,
    ["store", "reach", "admin-init"],
    ["store", "reach", "check", "admin-init", "save"],
  );
  const ackReach = podSpec(ackJob)?.initContainers?.find((c) => c.name === "reach");
  if (envOf(ackReach ?? ({} as Container), "STORE_WAIT_SECONDS") !== "210") {
    throw new Error("ack-nlb bootstrap reach must wait 210s");
  }

  // 2. ACK IPv6 + split roles: both API and worker Deployments + Job use IPv6 endpoint.
  const lanceDocs = manifests(ackLance);
  for (const name of [RELEASE, `${RELEASE}-worker`]) {
    assertPodIdentityPod(
      `ack-lance Deployment/${name}`,
      find(lanceDocs, "Deployment", name),
      POD_IDENTITY_URI_V6,
      ["seshi", "store-wait"],
      ["seshi", "store-wait"],
    );
  }
  assertPodIdentityPod(
    "ack-lance Job",
    find(lanceDocs, "Job", `${RELEASE}-bootstrap`),
    POD_IDENTITY_URI_V6,
    ["store", "reach", "admin-init"],
    ["store", "reach", "check", "admin-init", "save"],
  );

  // 3. BYO existing ServiceAccount + AWS endpoint + sidecar (extraContainers).
  const byoDocs = manifests(byoExistingSa);
  if (byoDocs.some((d) => d.kind === "Job" || d.kind === "ServiceAccount")) {
    throw new Error(
      "BYO existing SA with bootstrap disabled must not render Job or ServiceAccount",
    );
  }
  const byoDeploy = find(byoDocs, "Deployment", RELEASE);
  if (podSpec(byoDeploy)?.serviceAccountName !== "existing-sa") {
    throw new Error("BYO existing SA Deployment did not use existing-sa");
  }
  assertPodIdentityPod(
    "BYO existing SA Deployment",
    byoDeploy,
    POD_IDENTITY_URI_V4,
    ["seshi", "store-wait"],
    ["seshi", "store-wait", "metrics"],
  );

  // 4. Non-Pod-Identity S3: never projects Pod Identity or store-wait; Job still skips check,save.
  const s3Docs = manifests(s3NoPi);
  const s3DeploySpec = podSpec(find(s3Docs, "Deployment", RELEASE));
  if (
    s3DeploySpec?.initContainers?.some((c) => c.name === "store-wait") ||
    s3DeploySpec?.volumes?.some((v) => v.name === POD_IDENTITY_TOKEN) ||
    envOf(seshiContainer(find(s3Docs, "Deployment", RELEASE)), "AWS_CONTAINER_CREDENTIALS_FULL_URI")
  ) {
    throw new Error("static-key S3 must never project Pod Identity");
  }
  const s3Job = find(s3Docs, "Job", `${RELEASE}-bootstrap`);
  const s3Reach = podSpec(s3Job)?.initContainers?.find((c) => c.name === "reach");
  if (envOf(s3Reach ?? ({} as Container), "STORE_WAIT_SECONDS") !== "0") {
    throw new Error("non-Pod-Identity bootstrap reach must not wait");
  }
  if (
    s3Job.spec?.template?.metadata?.annotations?.["eks.amazonaws.com/skip-containers"] !==
    "check,save"
  ) {
    throw new Error("non-Pod-Identity bootstrap Job must skip check,save");
  }

  // 5. Non-Pod-Identity skip-containers merge preserves user entry plus check,save, and
  // chart checksum/* annotations win over user podAnnotations.
  const mergedDocs = manifests(s3SkipMerge);
  const mergedJob = find(mergedDocs, "Job", `${RELEASE}-bootstrap`);
  if (
    mergedJob.spec?.template?.metadata?.annotations?.["eks.amazonaws.com/skip-containers"] !==
    "sidecar,check,save"
  ) {
    throw new Error("bootstrap Job did not merge eks.amazonaws.com/skip-containers cleanly");
  }
  const mergedTest = find(mergedDocs, "Pod", `${RELEASE}-test`);
  if (
    mergedTest.metadata?.annotations?.["eks.amazonaws.com/skip-containers"] !==
    "sidecar,healthcheck"
  ) {
    throw new Error("helm test Pod did not merge eks.amazonaws.com/skip-containers cleanly");
  }
  const checksumBaseArgs = [
    "helm",
    "template",
    RELEASE,
    CHART,
    ...S3,
    "--set",
    "store.credentials.accessKeyId=ak,store.credentials.secretAccessKey=sk",
  ];
  const [checksumBaseline, checksumCheck] = await Promise.all([
    must(checksumBaseArgs, "chart checksum baseline"),
    must(
      [
        ...checksumBaseArgs,
        "--set-json",
        'podAnnotations={"checksum/config":"spoofed","checksum/secret":"spoofed"}',
      ],
      "chart checksum annotations win over podAnnotations",
    ),
  ]);
  const baselineAnns =
    find(manifests(checksumBaseline), "Deployment", RELEASE).spec?.template?.metadata
      ?.annotations ?? {};
  const checksumAnns =
    find(manifests(checksumCheck), "Deployment", RELEASE).spec?.template?.metadata?.annotations ??
    {};
  for (const key of ["checksum/config", "checksum/secret"]) {
    if (!baselineAnns[key] || checksumAnns[key] !== baselineAnns[key]) {
      throw new Error(
        `podAnnotations overrode or dropped ${key}: got ${checksumAnns[key]}, want ${baselineAnns[key]}`,
      );
    }
  }

  // 6. Exercise the rendered reach script in Docker: permanent errors fail immediately;
  // STORE_WAIT_SECONDS=0 fails on first try without waiting; transient store errors retry.
  const reachScript = ackReach?.args?.[0];
  const config = find(ackDocs, "ConfigMap", `${RELEASE}-config`).data?.["seshi.toml"];
  if (!reachScript || !config || !ackReach) throw new Error("no reach script in ack-nlb");
  await ensureImage(ackReach.image);
  const dir = mkdtempSync(join(scratch, "reach-"));
  chmodSync(dir, 0o755);
  writeFileSync(join(dir, "seshi.toml"), config);
  chmodSync(join(dir, "seshi.toml"), 0o644);
  const baseDocker = [
    "docker",
    "run",
    "--rm",
    "--network",
    "none",
    "--read-only",
    "--tmpfs",
    "/tmp:mode=1777",
    "--user",
    "1000:999",
    "-v",
    `${dir}:/etc/seshi:ro`,
    "-e",
    "SESHI_CONFIG=/etc/seshi/seshi.toml",
    "-e",
    "STORE_URL=s3://example-seshi-sessions/production",
  ];
  const [permResult, noWait, transient] = await Promise.all([
    (async () => {
      const started = Date.now();
      const res = await run([
        ...baseDocker,
        "-e",
        "STORE_WAIT_SECONDS=30",
        "-e",
        "AWS_WEB_IDENTITY_TOKEN_FILE=/tmp/irsa",
        "-e",
        "AWS_ROLE_ARN=arn:aws:iam::123456789012:role/x",
        "--entrypoint",
        "/bin/sh",
        ackReach.image,
        "-c",
        reachScript,
      ]);
      return { ...res, elapsedMs: Date.now() - started };
    })(),
    run([
      ...baseDocker,
      "-e",
      "STORE_WAIT_SECONDS=0",
      "-e",
      `AWS_CONTAINER_CREDENTIALS_FULL_URI=${POD_IDENTITY_URI_V4}`,
      "-e",
      "AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE=/etc/hostname",
      "-e",
      "AWS_EC2_METADATA_DISABLED=true",
      "--entrypoint",
      "/bin/sh",
      ackReach.image,
      "-c",
      reachScript,
    ]),
    run([
      ...baseDocker,
      "-e",
      "STORE_WAIT_SECONDS=2",
      "-e",
      `AWS_CONTAINER_CREDENTIALS_FULL_URI=${POD_IDENTITY_URI_V4}`,
      "-e",
      "AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE=/etc/hostname",
      "-e",
      "AWS_EC2_METADATA_DISABLED=true",
      "--entrypoint",
      "/bin/sh",
      ackReach.image,
      "-c",
      reachScript,
    ]),
  ]);
  if (
    permResult.code === 0 ||
    permResult.elapsedMs > 15_000 ||
    !permResult.stderr.includes("AWS_WEB_IDENTITY_TOKEN_FILE")
  ) {
    throw new Error(
      `reach permanent error check failed (code=${permResult.code}, ${permResult.elapsedMs}ms): ${permResult.stderr}`,
    );
  }
  const storeErr = "cannot read s3://example-seshi-sessions/production";
  const countErr = (s: string) => s.split(storeErr).length - 1;
  if (
    noWait.code === 0 ||
    noWait.stderr.includes("waiting for store") ||
    countErr(noWait.stderr) !== 1
  ) {
    throw new Error(
      `reach STORE_WAIT_SECONDS=0 check failed (code=${noWait.code}): ${noWait.stderr}`,
    );
  }
  if (
    transient.code === 0 ||
    !transient.stderr.includes("waiting for store") ||
    countErr(transient.stderr) < 2
  ) {
    throw new Error(
      `reach transient retry check failed (code=${transient.code}): ${transient.stderr}`,
    );
  }

  return [ackNlb, ackLance, byoExistingSa, s3NoPi, s3SkipMerge, checksumBaseline, checksumCheck];
}

async function checkProbeAndServiceOverrides(): Promise<string[]> {
  const base = ["helm", "template", RELEASE, CHART, ...S3];
  const [defaulted, overridden] = await Promise.all([
    must(
      [...base, "--set", "service.loadBalancerSourceRanges={203.0.113.4/32}"],
      "single API pod readiness, with source ranges on a ClusterIP Service",
    ),
    must(
      [
        ...base,
        "--set",
        "probes.readinessPath=/healthz,service.type=LoadBalancer,service.loadBalancerClass=example.com/nlb,api.replicas=2",
        "--set",
        "service.loadBalancerSourceRanges={203.0.113.4/32,2001:db8::/48}",
      ],
      "readiness and LoadBalancer class overrides",
    ),
  ]);
  for (const out of [defaulted, overridden]) {
    const docs = manifests(out);
    if (
      seshiContainer(find(docs, "Deployment", RELEASE)).readinessProbe?.httpGet?.path !== "/healthz"
    ) {
      throw new Error("single API pod and explicit /healthz override must use /healthz");
    }
  }
  if (
    find(manifests(overridden), "Service", RELEASE).spec?.loadBalancerClass !== "example.com/nlb"
  ) {
    throw new Error("the Service lost its custom loadBalancerClass");
  }
  const ranges = find(manifests(overridden), "Service", RELEASE).spec?.loadBalancerSourceRanges;
  if (JSON.stringify(ranges) !== JSON.stringify(["203.0.113.4/32", "2001:db8::/48"])) {
    throw new Error(`a LoadBalancer Service has source ranges ${JSON.stringify(ranges)}`);
  }
  if (find(manifests(defaulted), "Service", RELEASE).spec?.loadBalancerSourceRanges) {
    throw new Error("a ClusterIP Service rendered loadBalancerSourceRanges");
  }
  return [defaulted, overridden];
}

/** Exactly one pod runs the worker, the pods the Service selects serve the API, and an
 * autoscaled API Deployment omits spec.replicas so HPA never conflicts with Helm upgrades. */
function checkRoles(file: string, docs: Manifest[]): void {
  const hasHpa = docs.some((d) => d.kind === "HorizontalPodAutoscaler");
  let workers = 0;
  for (const doc of docs.filter((d) => d.kind === "Deployment")) {
    const args = podSpec(doc)?.containers.find((c) => c.name === "seshi")?.args ?? [];
    const roles = (args[args.indexOf("--roles") + 1] ?? "").split(",");
    const rawReplicas = (doc.spec as { replicas?: number } | undefined)?.replicas;
    const replicas = rawReplicas ?? 1;
    const component = (doc.spec?.template as { metadata?: { labels?: Record<string, string> } })
      ?.metadata?.labels?.["app.kubernetes.io/component"];
    if (roles.includes("worker")) workers += replicas;
    if (component === "server" && !roles.includes("api")) {
      throw new Error(`${file}: ${doc.metadata?.name} is behind the Service but runs no API`);
    }
    if (component === "server" && hasHpa && rawReplicas !== undefined) {
      throw new Error(`${file}: ${doc.metadata?.name} sets spec.replicas while HPA is enabled`);
    }
  }
  if (workers !== 1) throw new Error(`${file}: ${workers} pods run the worker, not 1`);
}

/** The rendered object of that kind and name, or an error. */
function find(docs: Manifest[], kind: string, name: string): Manifest {
  const doc = docs.find((d) => d.kind === kind && d.metadata?.name === name);
  if (doc === undefined) throw new Error(`no ${kind} ${name}`);
  return doc;
}

function seshiContainer(doc: Manifest): Container {
  const container = podSpec(doc)?.containers.find((c) => c.name === "seshi");
  if (container === undefined)
    throw new Error(`${doc.kind} ${doc.metadata?.name}: no seshi container`);
  return container;
}

/** ci/scale-values.yaml: the HPA, the PDB, the worker's own requests, and the topology spread
 * on the API pods alone. */
function checkScale(docs: Manifest[]): void {
  const fail = (what: string) => {
    throw new Error(`scale-values.yaml: ${what}`);
  };
  const hpa = find(docs, "HorizontalPodAutoscaler", RELEASE).spec;
  if (hpa?.scaleTargetRef?.kind !== "Deployment" || hpa.scaleTargetRef.name !== RELEASE) {
    fail(`the HPA targets ${JSON.stringify(hpa?.scaleTargetRef)}, not Deployment/${RELEASE}`);
  }
  if (hpa?.minReplicas !== 2 || hpa.maxReplicas !== 6) {
    fail(`the HPA scales ${hpa?.minReplicas}-${hpa?.maxReplicas}, not 2-6`);
  }
  const pdb = find(docs, "PodDisruptionBudget", RELEASE).spec;
  if (pdb?.minAvailable !== 1) fail(`the PDB keeps ${pdb?.minAvailable} available, not 1`);
  if (pdb?.selector?.matchLabels?.["app.kubernetes.io/component"] !== "server") {
    fail("the PDB does not select the API pods");
  }
  const server = find(docs, "Deployment", RELEASE);
  const worker = find(docs, "Deployment", `${RELEASE}-worker`);
  if (server.spec?.replicas !== undefined) fail("the API Deployment sets spec.replicas");
  if (!podSpec(server)?.topologySpreadConstraints?.length) {
    fail("the API pods carry no topologySpreadConstraints");
  }
  if (podSpec(worker)?.topologySpreadConstraints !== undefined) {
    fail("the worker pod carries topologySpreadConstraints");
  }
  if (seshiContainer(server).readinessProbe?.httpGet?.path !== "/readyz") {
    fail("autoscaled API pods must wait for the search index");
  }
  if (seshiContainer(worker).readinessProbe?.httpGet?.path !== "/healthz") {
    fail("worker probes must use /healthz");
  }
  const memory = seshiContainer(worker).resources?.requests?.memory;
  if (memory !== "2Gi") fail(`the worker requests ${memory} memory, not worker.resources' 2Gi`);
  for (const doc of [server, worker]) {
    const grace = podSpec(doc)?.terminationGracePeriodSeconds;
    if (grace !== 120)
      fail(`${doc.metadata?.name} has terminationGracePeriodSeconds ${grace}, not 120`);
  }
}

/** Keys new in chart 0.3.0. `helm upgrade --reuse-values` from 0.2.0 keeps 0.2.0's defaults, so
 * they are missing; `--set <key>=null` drops them the same way. */
const NEW_KEYS = [
  "terminationGracePeriodSeconds",
  "api.minReadySeconds",
  "api.autoscaling",
  "worker",
  "emptyDir",
  "podDisruptionBudget",
  "topologySpreadConstraints",
  "store.credentials.podIdentity",
];

/** Renders that must succeed, and what they must render: a release upgraded from 0.2.0 with
 * --reuse-values, and worker.* values that clear the top-level ones. */
async function checkRenders(): Promise<string[]> {
  const split = [...S3, "--set", "api.replicas=2"];
  const reused = must(
    [
      "helm",
      "template",
      RELEASE,
      CHART,
      ...split,
      ...NEW_KEYS.flatMap((k) => ["--set", `${k}=null`]),
    ],
    "a 0.2.0 release with --reuse-values",
  ).then((out) => {
    const deployments = manifests(out).filter((d) => d.kind === "Deployment");
    if (deployments.length !== 2)
      throw new Error(`--reuse-values: ${deployments.length} Deployments, not 2`);
    for (const doc of deployments) {
      const grace = podSpec(doc)?.terminationGracePeriodSeconds;
      if (grace !== 30) {
        throw new Error(
          `--reuse-values: ${doc.metadata?.name} has terminationGracePeriodSeconds ${grace}, not 30`,
        );
      }
    }
    return out;
  });
  const overridden = must(
    [
      "helm",
      "template",
      RELEASE,
      CHART,
      ...split,
      "--set-json",
      'nodeSelector={"disk":"ssd"}',
      "--set-json",
      'tolerations=[{"key":"pool","operator":"Exists","effect":"NoSchedule"}]',
      "--set-json",
      'affinity={"podAntiAffinity":{"preferredDuringSchedulingIgnoredDuringExecution":[{"weight":1,"podAffinityTerm":{"topologyKey":"kubernetes.io/hostname","labelSelector":{"matchLabels":{"app.kubernetes.io/component":"server"}}}}]}}',
      "--set-json",
      "worker.affinity={}",
      "--set-json",
      "worker.tolerations=[]",
      "--set-json",
      "worker.resources={}",
    ],
    "worker.* overrides",
  ).then((out) => {
    const docs = manifests(out);
    const server = podSpec(find(docs, "Deployment", RELEASE));
    const worker = find(docs, "Deployment", `${RELEASE}-worker`);
    const spec = podSpec(worker);
    if (!server?.affinity || !server.tolerations || !server.nodeSelector) {
      throw new Error("worker.* overrides: the API pods lost the top-level scheduling");
    }
    if (spec?.affinity !== undefined)
      throw new Error("worker.affinity {} left the worker an affinity");
    if (spec?.tolerations !== undefined)
      throw new Error("worker.tolerations [] left the worker tolerations");
    if (seshiContainer(worker).resources !== undefined) {
      throw new Error("worker.resources {} left the worker resources");
    }
    if (spec?.nodeSelector?.disk !== "ssd") {
      throw new Error("worker.nodeSelector null did not take the top-level nodeSelector");
    }
    return out;
  });
  return Promise.all([reused, overridden]);
}

/** NOTES.txt for each search setting: whether it warns that the index is on an emptyDir. */
const NOTES: { name: string; args: string[]; warns: boolean; says?: string }[] = [
  {
    name: "a digest-pinned image",
    args: ["--set", `image.digest=sha256:${"0".repeat(64)}`],
    warns: true,
    says: `ghcr.io/dosu-ai/seshi@sha256:${"0".repeat(64)} is starting`,
  },
  {
    name: "a tagged image",
    args: ["--set", "image.tag=0.39.0"],
    warns: true,
    says: "ghcr.io/dosu-ai/seshi:0.39.0 is starting",
  },
  { name: "config.search null", args: ["--set", "config.search=null"], warns: true },
  { name: "search turned off", args: ["--set", "config.search.enabled=false"], warns: false },
  { name: "the LanceDB index", args: ["--set", "config.search.backend=lance"], warns: false },
  {
    name: "split roles",
    args: ["--set", "api.replicas=2"],
    warns: true,
    says: "API pods wait for the index",
  },
  {
    name: "split roles with a legacy /healthz probe override",
    args: ["--set", "api.replicas=2,probes.readiness.httpGet.path=/healthz"],
    warns: true,
    says: "can return 503 index_building",
  },
  {
    name: "managed AWS with ACK",
    args: ["-f", join(CI_VALUES, "ack-nlb-values.yaml"), ...apiFlags(ACK_APIS)],
    warns: true,
    says: "ACK is provisioning",
  },
];

/** NOTES.txt as `helm install` prints it. Helm 3 runs no `install --dry-run` without a cluster,
 * so a copy of the chart renders NOTES.txt into a ConfigMap that `helm template` shows. */
async function checkNotes(scratch: string): Promise<void> {
  const chart = join(scratch, "notes-chart");
  cpSync(CHART, chart, { recursive: true });
  writeFileSync(
    join(chart, "templates/notes-check.yaml"),
    "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: notes\ndata:\n" +
      '  notes: {{ include (print .Template.BasePath "/NOTES.txt") . | quote }}\n',
  );
  await mapLimit(NOTES, CONCURRENCY, async (notes) => {
    const what = `NOTES.txt with ${notes.name}`;
    const out = await must(
      ["helm", "template", RELEASE, chart, "--show-only", "templates/notes-check.yaml"].concat(
        notes.args.includes("-f") ? [] : S3,
        notes.args,
      ),
      what,
    );
    const text = manifests(out)[0]?.data?.notes;
    if (text === undefined) throw new Error(`${what}: nothing rendered:\n${out}`);
    if (text.includes("on an emptyDir") !== notes.warns) {
      throw new Error(`${what}: ${notes.warns ? "no" : "a"} warning about the emptyDir index`);
    }
    if (notes.says !== undefined && !text.includes(notes.says)) {
      throw new Error(`${what}: no "${notes.says}" in:\n${text}`);
    }
  });
}

const KUBE_API = "/var/run/secrets/kubernetes.io/serviceaccount";

/** A key file named in a container's env must be mounted in that container, Pod Identity tokens
 * must match a projected pods.eks.amazonaws.com volume, and in the bootstrap Job the Kubernetes
 * API token reaches the curl steps only while AWS Pod Identity never reaches them. */
function checkMounts(doc: Manifest, spec: PodSpec): void {
  const what = `${doc.kind} ${doc.metadata?.name}`;
  if (spec.automountServiceAccountToken !== false) {
    throw new Error(`${what} mounts the Kubernetes API token in every container`);
  }
  const containers = [...(spec.initContainers ?? []), ...spec.containers];
  for (const container of containers) {
    const mounts = container.volumeMounts ?? [];
    const keyFile = container.env?.find((e) => e.name === "GOOGLE_APPLICATION_CREDENTIALS")?.value;
    if (keyFile !== undefined && !mounts.some((m) => keyFile.startsWith(`${m.mountPath}/`))) {
      throw new Error(`${what}: ${container.name} names ${keyFile} but mounts nothing there`);
    }
    const podIdFile = container.env?.find(
      (e) => e.name === "AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE",
    )?.value;
    if (podIdFile !== undefined) {
      const matched = mounts.some((m) => {
        const vol = spec.volumes?.find((v) => v.name === m.name);
        return vol?.projected?.sources?.some(
          (s) =>
            s.serviceAccountToken?.audience === "pods.eks.amazonaws.com" &&
            s.serviceAccountToken.path !== undefined &&
            posix.join(m.mountPath, s.serviceAccountToken.path) === podIdFile,
        );
      });
      if (!matched) {
        throw new Error(
          `${what}: ${container.name} names ${podIdFile} without a matching pods.eks.amazonaws.com token mount`,
        );
      }
    }
    const token = mounts.some((m) => m.mountPath === KUBE_API);
    if (doc.kind === "Job") {
      const isSeshi = container.image.includes("/seshi");
      if (token === isSeshi) {
        throw new Error(
          `${what}: ${container.name} ${token ? "gets" : "lacks"} the Kubernetes API token`,
        );
      }
      if (
        !isSeshi &&
        (podIdFile !== undefined ||
          mounts.some((m) => {
            if (m.name === POD_IDENTITY_TOKEN) return true;
            const vol = spec.volumes?.find((v) => v.name === m.name);
            return vol?.projected?.sources?.some(
              (s) => s.serviceAccountToken?.audience === "pods.eks.amazonaws.com",
            );
          }))
      ) {
        throw new Error(`${what}: ${container.name} must not receive the EKS Pod Identity token`);
      }
    }
  }
  if (doc.kind === "Job") {
    const skip = (
      doc.spec?.template?.metadata?.annotations?.["eks.amazonaws.com/skip-containers"] ?? ""
    )
      .split(",")
      .filter(Boolean);
    for (const curlStep of ["check", "save"]) {
      if (!skip.includes(curlStep)) {
        throw new Error(`${what}: eks.amazonaws.com/skip-containers must include ${curlStep}`);
      }
    }
  }
  if (doc.kind === "Pod" && doc.metadata?.name?.endsWith("-test")) {
    const skip = (doc.metadata?.annotations?.["eks.amazonaws.com/skip-containers"] ?? "")
      .split(",")
      .filter(Boolean);
    if (!skip.includes("healthcheck")) {
      throw new Error(`${what}: eks.amazonaws.com/skip-containers must include healthcheck`);
    }
  }
}

async function checkRefused(): Promise<void> {
  await mapLimit(REFUSED, CONCURRENCY, async (refused) => {
    const result = await run(["helm", "template", RELEASE, CHART, ...refused.args]);
    if (result.code === 0) throw new Error(`${refused.name}: the chart rendered it`);
    if (!result.stderr.includes(refused.error)) {
      throw new Error(`${refused.name}: expected "${refused.error}" in:\n${result.stderr}`);
    }
  });
}

/** Release names Helm accepts that are easy to get wrong: one YAML reads as a boolean, and one
 * long enough that "<fullname>-<suffix>" would pass Kubernetes' 63 characters. */
const AWKWARD_RELEASES = ["true", "internal-platform-observability-staging-us-west-2"];

/** Renders the chart under awkward release names, and with a `$(NAME)` in the store URL, which
 * Kubernetes would expand in args and env unless the chart writes it as `$$(NAME)`. */
async function checkAwkwardInputs(): Promise<string[]> {
  const values = join(CI_VALUES, "s3-values.yaml");
  const tasks: Promise<string>[] = [
    ...AWKWARD_RELEASES.map(async (release) => {
      const out = await must(
        ["helm", "template", release, CHART, "-f", values],
        `release ${release}`,
      );
      for (const doc of manifests(out)) {
        const name = doc.metadata?.name ?? "";
        if (name.length > 63) {
          throw new Error(`release ${release}: ${doc.kind} ${name} is too long`);
        }
      }
      return out;
    }),
    (async () => {
      const url = "s3://seshi/prod/$(TEAM)";
      const out = await must(
        ["helm", "template", RELEASE, CHART, "-f", values, "--set", `store.url=${url}`],
        "$ url",
      );
      const docs = manifests(out);
      const server = podSpec(docs.find((d) => d.kind === "Deployment") ?? {})?.containers[0];
      if (!server?.args?.includes("store.url=s3://seshi/prod/$$(TEAM)")) {
        throw new Error(
          `the server's --set store.url does not escape $: ${server?.args?.join(" ")}`,
        );
      }
      const job = podSpec(docs.find((d) => d.kind === "Job") ?? {});
      for (const container of job?.initContainers ?? []) {
        const value = container.env?.find((e) => e.name === "STORE_URL")?.value;
        if (value !== undefined && value !== "s3://seshi/prod/$$(TEAM)") {
          throw new Error(`the bootstrap's STORE_URL does not escape $: ${value}`);
        }
      }
      return out;
    })(),
    // A ServiceAccount name YAML would read as a boolean, made by the chart or not.
    ...["true", "false"].map((create) =>
      must(
        [
          "helm",
          "template",
          RELEASE,
          CHART,
          ...S3,
          "--set",
          `serviceAccount.create=${create}`,
          "--set-string",
          "serviceAccount.name=true",
        ],
        `account true (${create})`,
      ),
    ),
    // Secret keys that YAML would read as numbers: kubeconform checks these render as strings.
    ...[
      ["az://c/p", "accountKey"],
      ["gs://b/p", "serviceAccountKey"],
    ].map(([url, key]) =>
      must(
        [
          "helm",
          "template",
          RELEASE,
          CHART,
          "--set",
          `store.url=${url}`,
          "--set",
          "store.accountName=acct",
          "--set-string",
          "store.credentials.existingSecret=1234",
          "--set-string",
          `store.credentials.keys.${key}=1234`,
        ],
        `numeric ${key}`,
      ),
    ),
    // YAML boolean/number words in names, claim, class, priorityClassName, and namespace, plus a
    // redaction pack whose first line starts with spaces (requires explicit YAML block indent).
    must(
      [
        "helm",
        "template",
        RELEASE,
        CHART,
        "-n",
        "true",
        ...S3,
        "--set-string",
        "fullnameOverride=true",
        "--set",
        "persistence.enabled=true",
        "--set-string",
        "persistence.existingClaim=1234",
        "--set-string",
        "priorityClassName=1234",
        "--set",
        "ingress.enabled=true",
        "--set-string",
        "ingress.className=true",
        "--set-json",
        'ingress.hosts=[{"host":"seshi.example.com","paths":[{"path":"/"}]}]',
        "--set",
        "networkPolicy.enabled=true",
        "--set-json",
        'redactionPacks={"indented.toml":"  # leading spaces on line 1\\nid = \\"acme\\"\\n"}',
      ],
      "awkward string fields and indented redaction pack",
    ),
  ];
  return Promise.all(tasks);
}

interface Setup {
  set: string[];
  env?: Record<string, string>;
}

const ACCT = ["store.url=az://c/p", "store.accountName=acct"];
const GOV = "AccountName=acct;EndpointSuffix=core.usgovcloudapi.net";

/** Pairs of setups that seshi resolves to the same store (same: true) or to different ones, so
 * the bootstrap's fingerprint must agree or differ. */
const FINGERPRINTS: { name: string; a: Setup; b: Setup; same: boolean }[] = [
  {
    name: "az:// account from config or AZURE_STORAGE_ACCOUNT",
    a: { set: ACCT },
    b: { set: ["store.url=az://c/p"], env: { AZURE_STORAGE_ACCOUNT: "acct" } },
    same: true,
  },
  {
    name: "az:// default endpoint, implicit or written out",
    a: { set: ACCT },
    b: { set: [...ACCT, "store.endpoint=https://acct.blob.core.windows.net/"] },
    same: true,
  },
  {
    name: "az:// a connection string for another account",
    a: { set: ACCT },
    b: {
      set: ACCT,
      env: { AZURE_STORAGE_CONNECTION_STRING: "AccountName=other;BlobEndpoint=http://other" },
    },
    same: true,
  },
  {
    name: "az:// an empty BlobEndpoint overrides EndpointSuffix",
    a: { set: ["store.url=az://c/p"], env: { AZURE_STORAGE_CONNECTION_STRING: GOV } },
    b: {
      set: ["store.url=az://c/p"],
      env: { AZURE_STORAGE_CONNECTION_STRING: `${GOV};BlobEndpoint=` },
    },
    same: false,
  },
  {
    name: "az:// a BlobEndpoint after a non-breaking space",
    a: { set: ACCT },
    b: {
      set: ACCT,
      env: {
        AZURE_STORAGE_CONNECTION_STRING:
          "AccountName=acct;\u00a0BlobEndpoint=http://127.0.0.1:10000/acct",
      },
    },
    same: false,
  },
  {
    name: "az:// another account",
    a: { set: ACCT },
    b: { set: ["store.url=az://c/p", "store.accountName=other"] },
    same: false,
  },
  {
    name: "gs:// emulator as host:port or as the endpoint",
    a: { set: ["store.url=gs://b/p"], env: { STORAGE_EMULATOR_HOST: "fake-gcs:4443" } },
    b: { set: ["store.url=gs://b/p", "store.endpoint=http://fake-gcs:4443/"] },
    same: true,
  },
  {
    name: "gs:// default endpoint, implicit or written out",
    a: { set: ["store.url=gs://b/p"] },
    b: { set: ["store.url=gs://b/p", "store.endpoint=https://storage.googleapis.com"] },
    same: true,
  },
  {
    name: "gs:// Cloud Storage or an emulator",
    a: { set: ["store.url=gs://b/p"] },
    b: { set: ["store.url=gs://b/p"], env: { STORAGE_EMULATOR_HOST: "fake-gcs:4443" } },
    same: false,
  },
  {
    name: "s3:// endpoint from config or S3_ENDPOINT",
    a: { set: ["store.url=s3://b/p", "store.endpoint=http://rustfs:9000"] },
    b: { set: ["store.url=s3://b/p"], env: { S3_ENDPOINT: "http://rustfs:9000" } },
    same: true,
  },
];

/** Runs the bootstrap's store step, as the chart renders it, in the chart's seshi image. */
async function fingerprint(setup: Setup, scratch: string): Promise<string> {
  const what = setup.set.join(" ");
  const sets = setup.set.flatMap((v) => ["--set", v]);
  const docs = manifests(
    await must(["helm", "template", RELEASE, CHART, ...sets], `template ${what}`),
  );
  const config = docs.find((d) => d.kind === "ConfigMap")?.data?.["seshi.toml"];
  const job = podSpec(docs.find((d) => d.kind === "Job") ?? {});
  const store = job?.initContainers?.find((c) => c.name === "store");
  if (config === undefined || store === undefined) throw new Error("no bootstrap store step");
  await ensureImage(store.image);
  const dir = mkdtempSync(join(scratch, "fingerprint-"));
  chmodSync(dir, 0o755);
  writeFileSync(join(dir, "seshi.toml"), config);
  chmodSync(join(dir, "seshi.toml"), 0o644);
  // The pod's own env, with Kubernetes' $$ escape undone, then the setup's.
  const env: Record<string, string> = {};
  for (const variable of store.env ?? []) {
    if (variable.value !== undefined) env[variable.name] = variable.value.replaceAll("$$", "$");
  }
  Object.assign(env, setup.env);
  const docker = ["docker", "run", "--rm", "--network", "none", "--read-only"];
  docker.push("--tmpfs", "/tmp", "--tmpfs", "/work:mode=1777", "--user", "1000:999");
  docker.push("-v", `${dir}:/etc/seshi:ro`);
  for (const [name, value] of Object.entries(env)) docker.push("-e", `${name}=${value}`);
  docker.push("--entrypoint", "/bin/sh", store.image, "-c", store.args?.[0] ?? "");
  const out = await must(docker, `the store step for ${what}`);
  const id = /^store ([0-9a-f]{16}):/m.exec(out)?.[1];
  if (id === undefined) throw new Error(`the store step for ${what} printed no fingerprint`);
  return id;
}

async function checkFingerprints(scratch: string): Promise<void> {
  // Deduplicate repeated setups across pairs (such as ACCT) before fanning out.
  const unique = new Map<string, Setup>();
  const keyOf = (setup: Setup) => JSON.stringify(setup);
  for (const pair of FINGERPRINTS) {
    unique.set(keyOf(pair.a), pair.a);
    unique.set(keyOf(pair.b), pair.b);
  }
  const entries = [...unique.entries()];
  const ids = await mapLimit(entries, CONCURRENCY, ([, setup]) => fingerprint(setup, scratch));
  const byKey = new Map(entries.map(([key], i) => [key, ids[i] as string]));
  for (const pair of FINGERPRINTS) {
    const a = byKey.get(keyOf(pair.a)) as string;
    const b = byKey.get(keyOf(pair.b)) as string;
    if ((a === b) !== pair.same) {
      const want = pair.same ? "match" : "differ";
      throw new Error(`${pair.name}: fingerprints ${a} and ${b} should ${want}`);
    }
  }
}

async function kubeconform(rendered: string[]): Promise<string> {
  if (Bun.which("kubeconform") === null) return "skipped kubeconform: not on PATH";
  const catalog =
    "https://raw.githubusercontent.com/datreeio/CRDs-catalog/b50f3fbc45169a14b6d2d3f767b32fd96ef4a3fa";
  const result = await run(
    [
      "kubeconform",
      "-strict",
      "-summary",
      "-schema-location",
      "default",
      "-schema-location",
      `${catalog}/{{.Group}}/{{.ResourceKind}}_{{.ResourceAPIVersion}}.json`,
      "-",
    ],
    rendered.join("\n---\n"),
  );
  if (result.code !== 0) throw new Error(`kubeconform:\n${result.stdout}${result.stderr}`);
  return result.stdout.trim();
}

if (import.meta.main) {
  for (const tool of ["helm", "docker"]) {
    if (Bun.which(tool) === null) {
      console.error(`seshi-check: ${tool} is not on PATH`);
      process.exit(2);
    }
  }
  const scratch = mkdtempSync(join(tmpdir(), "seshi-chart-"));
  chmodSync(scratch, 0o755);
  try {
    const files = readdirSync(CI_VALUES)
      .filter((f) => f.endsWith("-values.yaml"))
      .sort();
    const [
      valuesRendered,
      awkwardRendered,
      otherRendered,
      cloudRendered,
      probeRendered,
      versionRendered,
      bindingRendered,
    ] = await Promise.all([
      mapLimit(files, CONCURRENCY, (file) => checkValues(file, scratch)),
      checkAwkwardInputs(),
      checkRenders(),
      checkPodIdentity(scratch),
      checkProbeAndServiceOverrides(),
      checkImageVersions(),
      checkBindingNames(),
      checkRefused(),
      checkNotes(scratch),
      checkFingerprints(scratch),
    ]);
    for (const file of files) {
      console.log(`ok ${file}: lint, template, config check, drop-ins read`);
    }
    console.log(`ok refused: ${REFUSED.length} value sets`);
    console.log(`ok store fingerprints: ${FINGERPRINTS.length} pairs`);
    console.log(`ok release names ${AWKWARD_RELEASES.join(", ")}; $ in store.url`);
    console.log("ok a 0.2.0 release with --reuse-values; worker.* overrides");
    console.log(`ok NOTES.txt: ${NOTES.length} search settings`);
    console.log("ok single-step EKS Pod Identity, API probe defaults and Service class overrides");
    console.log("ok readiness and shutdown by image version; GKE binding names by identity");
    const rendered = [
      ...valuesRendered,
      ...awkwardRendered,
      ...otherRendered,
      ...cloudRendered,
      ...probeRendered,
      ...versionRendered,
      ...bindingRendered,
    ];
    console.log(await kubeconform(rendered));
  } catch (err) {
    console.error(`seshi-check: ${(err as Error).message}`);
    process.exitCode = 1;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
