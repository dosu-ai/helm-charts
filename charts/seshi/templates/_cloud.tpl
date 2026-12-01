{{- define "seshi.requireAPI" -}}
{{- if not (.root.Capabilities.APIVersions.Has .api) }}
{{- fail (printf "%s needs the %s API (%s); install its controller and CRDs first, or pass --api-versions %s when rendering offline" .feature .api .controller .api) }}
{{- end }}
{{- end }}

{{- define "seshi.provisionOnly" -}}
{{- $aws := (.Values.cloud | default dict).aws | default dict }}
{{- if and $aws.enabled $aws.provisionOnly }}true{{ end }}
{{- end }}

{{- define "seshi.gcpAccount" -}}
{{- printf "seshi-%s" (printf "%s/%s/%s" .Release.Namespace .Release.Name (include "seshi.serviceAccountName" .) | sha256sum | trunc 20) }}
{{- end }}

{{- define "seshi.validateCloud" -}}
{{- $cloud := .Values.cloud | default dict }}
{{- $aws := $cloud.aws | default dict }}
{{- $gcp := $cloud.gcp | default dict }}
{{- if and $aws.enabled $gcp.enabled }}
{{- fail "enable only one of cloud.aws and cloud.gcp" }}
{{- end }}
{{- if and $aws.provisionOnly (not $aws.enabled) }}
{{- fail "cloud.aws.provisionOnly needs cloud.aws.enabled" }}
{{- end }}
{{- if or $aws.enabled $gcp.enabled }}
{{- $credentials := .Values.store.credentials }}
{{- if or $credentials.existingSecret $credentials.accessKeyId $credentials.secretAccessKey }}
{{- fail "the chart-managed cloud store uses workload identity; remove store.credentials keys and existingSecret" }}
{{- end }}
{{- if not .Values.serviceAccount.create }}
{{- fail "the chart-managed cloud store needs serviceAccount.create=true for the server and bootstrap Job" }}
{{- end }}
{{- end }}
{{- if $aws.enabled }}
{{- if or .Values.store.endpoint (regexMatch `/\.{1,2}(/|$)` .Values.store.url) (not (regexMatch `^s3://[a-z0-9][a-z0-9.-]{1,61}[a-z0-9](/[A-Za-z0-9._-]+)*/?$` .Values.store.url)) }}
{{- fail "cloud.aws.enabled needs an AWS s3://bucket[/prefix] store.url with letters, digits, dots, underscores or hyphens in prefix segments and no store.endpoint" }}
{{- end }}
{{- $bucket := include "seshi.bucket" .Values.store.url }}
{{- if contains "." $bucket }}
{{- fail (printf "cloud.aws.enabled: the bucket name %s has a dot. seshi reaches S3 over virtual-hosted HTTPS, and AWS's certificate does not cover dotted bucket names: choose a name without dots" $bucket) }}
{{- end }}
{{- if hasKey (.Values.serviceAccount.annotations | default dict) "eks.amazonaws.com/role-arn" }}
{{- fail "cloud.aws.enabled uses EKS Pod Identity: remove the IRSA annotation eks.amazonaws.com/role-arn from serviceAccount.annotations, because seshi 0.37.0 does not start with both" }}
{{- end }}
{{- $search := (.Values.config | default dict).search | default dict }}
{{- $lance := $search.lance | default dict }}
{{- if and (eq (toString $search.backend) "lance") $lance.uri }}
{{- $uri := toString $lance.uri }}
{{- if and (hasPrefix "s3://" $uri) (eq (include "seshi.bucket" $uri) $bucket) }}
{{- if or (regexMatch `/\.{1,2}(/|$)` $uri) (not (regexMatch `^s3://[^/]+(/[A-Za-z0-9._-]+)*/?$` $uri)) }}
{{- fail "config.search.lance.uri: a prefix in the store's bucket takes letters, digits, dots, underscores or hyphens in each segment" }}
{{- end }}
{{- else if not (or (hasPrefix "/" $uri) (hasPrefix "file:" $uri) $lance.credentials) }}
{{- fail (printf "config.search.lance.uri %s is outside the bucket %s, and the chart's IAM role reaches only that bucket: put the index under s3://%s/, or give its keys in config.search.lance.credentials" $uri $bucket $bucket) }}
{{- end }}
{{- end }}
{{- $region := required "cloud.aws.enabled needs store.region" .Values.store.region }}
{{- if hasPrefix "cn-" $region }}
{{- fail "seshi 0.37.0 does not derive S3 endpoints for AWS China regions" }}
{{- end }}
{{- range .Values.extraEnv }}
{{- if and (eq .name "AWS_EC2_METADATA_DISABLED") (ne .value "true") }}
{{- fail "the chart-managed AWS store requires AWS_EC2_METADATA_DISABLED=true" }}
{{- end }}
{{- end }}
{{- $_ := required "cloud.aws.enabled needs cloud.aws.clusterName" $aws.clusterName }}
{{- $_ := required "cloud.aws.enabled needs cloud.aws.accountId" $aws.accountId }}
{{- range $api := list "s3.services.k8s.aws/v1alpha1" "iam.services.k8s.aws/v1alpha1" "eks.services.k8s.aws/v1alpha1" }}
{{- include "seshi.requireAPI" (dict "root" $ "api" $api "feature" "cloud.aws.enabled" "controller" "ACK") }}
{{- end }}
{{- end }}
{{- if $gcp.enabled }}
{{- if or (not (regexMatch `^gs://[a-z0-9][a-z0-9._-]{1,220}[a-z0-9](/.*)?$` .Values.store.url)) (and .Values.store.endpoint (not (regexMatch "^https://storage[.]googleapis[.]com/?$" .Values.store.endpoint))) }}
{{- fail "cloud.gcp.enabled needs a Google Cloud Storage gs://bucket[/prefix] store.url and the Google Cloud Storage endpoint" }}
{{- end }}
{{- $_ := required "cloud.gcp.enabled needs cloud.gcp.projectId" $gcp.projectId }}
{{- $_ := required "cloud.gcp.enabled needs cloud.gcp.location" $gcp.location }}
{{- if ne $gcp.identity "serviceAccount" }}
{{- $_ := required "cloud.gcp direct identity needs cloud.gcp.projectNumber" $gcp.projectNumber }}
{{- if hasKey (.Values.serviceAccount.annotations | default dict) "iam.gke.io/gcp-service-account" }}
{{- fail "cloud.gcp direct identity requires removing the iam.gke.io/gcp-service-account annotation" }}
{{- end }}
{{- end }}
{{- range $api := list "storage.cnrm.cloud.google.com/v1beta1" "iam.cnrm.cloud.google.com/v1beta1" }}
{{- include "seshi.requireAPI" (dict "root" $ "api" $api "feature" "cloud.gcp.enabled" "controller" "Config Connector") }}
{{- end }}
{{- end }}
{{- include "seshi.validateLoadBalancer" . }}
{{- end }}
