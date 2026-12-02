{{/* Names and labels. */}}
{{- define "seshi.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "seshi.fullname" -}}
{{- if .Values.fullnameOverride }}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- $name := default .Chart.Name .Values.nameOverride }}
{{- if contains $name .Release.Name }}
{{- .Release.Name | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" }}
{{- end }}
{{- end }}
{{- end }}

{{/* Labels on everything the release makes, without a component. */}}
{{- define "seshi.releaseLabels" -}}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" | quote }}
app.kubernetes.io/name: {{ include "seshi.name" . | quote }}
app.kubernetes.io/instance: {{ .Release.Name | quote }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service | quote }}
{{- end }}

{{/* <fullname>-<suffix>, kept to Kubernetes' 63 characters: a long fullname is cut and given a
hash of itself, so names stay unique and stable. Takes (dict "root" $ "suffix" "config"). */}}
{{- define "seshi.suffixed" -}}
{{- $full := include "seshi.fullname" .root }}
{{- $name := printf "%s-%s" $full .suffix }}
{{- if gt (len $name) 63 }}
{{- $keep := int (sub 63 (add (len .suffix) 10)) }}
{{- $name = printf "%s-%s-%s" ($full | trunc $keep | trimSuffix "-") ($full | sha256sum | trunc 8) .suffix }}
{{- end }}
{{- $name }}
{{- end }}

{{- define "seshi.labels" -}}
{{ include "seshi.releaseLabels" . }}
app.kubernetes.io/component: server
{{- end }}

{{- define "seshi.selectorLabels" -}}
app.kubernetes.io/name: {{ include "seshi.name" . | quote }}
app.kubernetes.io/instance: {{ .Release.Name | quote }}
app.kubernetes.io/component: server
{{- end }}

{{- define "seshi.serviceAccountName" -}}
{{- if .Values.serviceAccount.create }}
{{- default (include "seshi.fullname" .) .Values.serviceAccount.name }}
{{- else }}
{{- default "default" .Values.serviceAccount.name }}
{{- end }}
{{- end }}

{{/* The image reference: a digest wins over the tag, and the tag defaults to appVersion. */}}
{{- define "seshi.image" -}}
{{- if .Values.image.digest }}
{{- printf "%s@%s" .Values.image.repository .Values.image.digest }}
{{- else }}
{{- printf "%s:%s" .Values.image.repository (default .Chart.AppVersion .Values.image.tag) }}
{{- end }}
{{- end }}

{{/* The Secret holding the bucket's keys, or "" when there is none. */}}
{{- define "seshi.storeSecretName" -}}
{{- $c := .Values.store.credentials }}
{{- if $c.existingSecret }}
{{- $c.existingSecret }}
{{- else if $c.accessKeyId }}
{{- include "seshi.suffixed" (dict "root" . "suffix" "store") }}
{{- end }}
{{- end }}

{{/* The store URL's scheme: s3, r2, az, gs, or file for a folder store. */}}
{{- define "seshi.storeScheme" -}}
{{- $url := .Values.store.url }}
{{- if hasPrefix "/" $url }}file
{{- else }}{{ regexReplaceAll "^([a-z0-9]+)://.*$" $url "${1}" }}
{{- end }}
{{- end }}

{{/* Where a gs:// bucket's service account key is mounted. */}}
{{- define "seshi.gcsKeyDir" -}}/var/run/secrets/seshi/gcs{{- end }}

{{/* Where an EKS Pod Identity token is mounted (the EKS webhook's exact volume name and path,
so pods admitted after the PodIdentityAssociation propagates never collide with webhook injection). */}}
{{- define "seshi.podIdentityDir" -}}/var/run/secrets/pods.eks.amazonaws.com/serviceaccount{{- end }}
{{- define "seshi.podIdentityTokenName" -}}eks-pod-identity-token{{- end }}

{{/* EKS Pod Identity IP family ("ipv4" or "ipv6"), or "" when explicit projection is off.
cloud.aws.enabled enables it automatically ("ipv4" unless store.credentials.podIdentity is "ipv6"). */}}
{{- define "seshi.podIdentity" -}}
{{- $aws := (.Values.cloud | default dict).aws | default dict }}
{{- $pi := ((.Values.store | default dict).credentials | default dict).podIdentity | default "" }}
{{- if $pi }}
{{- $pi }}
{{- else if $aws.enabled }}ipv4
{{- end }}
{{- end }}

{{- define "seshi.podIdentityURI" -}}
{{- $family := include "seshi.podIdentity" . }}
{{- if eq $family "ipv6" }}http://[fd00:ec2::23]/v1/credentials
{{- else if eq $family "ipv4" }}http://169.254.170.23/v1/credentials
{{- end }}
{{- end }}

{{- define "seshi.dataClaimName" -}}
{{- default (include "seshi.suffixed" (dict "root" . "suffix" "data")) .Values.persistence.existingClaim }}
{{- end }}

{{/* Refuse values that would render something seshi refuses, or that loses data. */}}
{{- define "seshi.validate" -}}
{{- $url := required "store.url is required: s3://bucket/prefix, r2://bucket/prefix, az://container/prefix, gs://bucket/prefix or file:///data/store (the chart's README)" .Values.store.url }}
{{- $config := .Values.config | default dict }}
{{- if hasKey $config "store" }}
{{- fail "config.store: set the store with the chart's store.* values" }}
{{- end }}
{{- $server := get $config "server" | default dict }}
{{- if hasKey $server "listen" }}
{{- fail "config.server.listen: the chart listens on :7200; set service.port to change the Service's port" }}
{{- end }}
{{- if hasKey $server "roles" }}
{{- fail "config.server.roles: the chart sets each pod's roles (api.replicas)" }}
{{- end }}
{{- if or (hasPrefix "file:" $url) (hasPrefix "/" $url) }}
{{- if not .Values.persistence.enabled }}
{{- fail "store.url is a folder store but persistence.enabled is false: the sessions would be lost with the pod" }}
{{- end }}
{{- if or (not (regexMatch "^(file://)?/data(/[A-Za-z0-9._-]+)*/?$" $url)) (regexMatch "(^|/)\\.\\.(/|$)" $url) }}
{{- fail "store.url: a folder store must be under /data (file:///data/store), the only folder on the claim" }}
{{- end }}
{{- end }}
{{- if include "seshi.splitRoles" . }}
{{- if include "seshi.folderStore" . }}
{{- fail "api.replicas / api.autoscaling: a folder store lives on one pod's claim; several API pods need a bucket" }}
{{- end }}
{{- if include "seshi.useDataClaim" . }}
{{- fail "api.replicas above 1 or api.autoscaling.enabled with persistence.enabled: one claim cannot serve several API pods, so each keeps /data on an emptyDir" }}
{{- end }}
{{- end }}
{{- /* Settings the chart's own checks read. A SESHI_* variable would change them after the
checks ran, so they come from the values alone. */}}
{{- $reserved := dict "SESHI_SEARCH__BACKEND" "config.search.backend" "SESHI_SEARCH__LANCE__URI" "config.search.lance.uri" "SESHI_SEARCH__LANCE__ENDPOINT" "config.search.lance.endpoint" "SESHI_STORE__ENDPOINT" "store.endpoint" "SESHI_SERVER__SHUTDOWN_GRACE" "config.server.shutdown_grace" }}
{{- $cloud := .Values.cloud | default dict }}
{{- $podIdentity := include "seshi.podIdentity" . }}
{{- $forbiddenEnv := dict "STORE_URL" "is reserved for the chart's init scripts" "STORE_WAIT_SECONDS" "is reserved for the chart's init scripts" "BOOTSTRAP_OWNER" "is reserved for the chart's init scripts" }}
{{- if $podIdentity }}
{{- $_ := set $reserved "SESHI_STORE__REGION" "store.region" }}
{{- range list "S3_ENDPOINT" "AWS_ENDPOINT" "AWS_ENDPOINT_URL" "AWS_ENDPOINT_URL_S3" }}
{{- $_ := set $reserved . "store.endpoint (EKS Pod Identity uses AWS S3)" }}
{{- end }}
{{- range list "AWS_CONTAINER_CREDENTIALS_FULL_URI" "AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE" "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI" "AWS_CONTAINER_AUTHORIZATION_TOKEN" "AWS_EC2_METADATA_DISABLED" }}
{{- $_ := set $forbiddenEnv . "is managed by the chart when EKS Pod Identity is enabled" }}
{{- end }}
{{- range list "AWS_ACCESS_KEY_ID" "AWS_SECRET_ACCESS_KEY" "AWS_SESSION_TOKEN" "S3_ACCESS_KEY_ID" "S3_SECRET_ACCESS_KEY" "S3_SESSION_TOKEN" "AWS_WEB_IDENTITY_TOKEN_FILE" "AWS_ROLE_ARN" "AWS_PROFILE" "AWS_DEFAULT_PROFILE" "AWS_SHARED_CREDENTIALS_FILE" "AWS_CONFIG_FILE" }}
{{- $_ := set $forbiddenEnv . "cannot be set when EKS Pod Identity is enabled" }}
{{- end }}
{{- end }}
{{- if ($cloud.gcp | default dict).enabled }}
{{- $_ := set $reserved "STORAGE_EMULATOR_HOST" "store.endpoint (managed GCP uses Cloud Storage and Workload Identity)" }}
{{- end }}
{{- range .Values.extraEnv }}
{{- $envName := upper (toString .name) }}
{{- $value := get $reserved $envName }}
{{- if $value }}
{{- fail (printf "extraEnv: %s would change %s after the chart checked it; set %s in the values instead" .name $value $value) }}
{{- end }}
{{- $reason := get $forbiddenEnv $envName }}
{{- if $reason }}
{{- fail (printf "extraEnv: %s %s; remove it from extraEnv" .name $reason) }}
{{- end }}
{{- if and $podIdentity (hasPrefix "SESHI_STORE__CREDENTIALS__" $envName) }}
{{- fail (printf "extraEnv: %s cannot be set when EKS Pod Identity is enabled; remove it from extraEnv" .name) }}
{{- end }}
{{- end }}
{{- $tag := include "seshi.imageTag" . }}
{{- if include "seshi.imageBefore037" . }}
{{- if eq (include "seshi.finalReadinessPath" (dict "root" . "server" true)) "/readyz" }}
{{- fail (printf "the API pods' readiness probe checks /readyz, which seshi serves from 0.37.0, but image.tag is %s: set probes.readinessPath=/healthz, or run seshi 0.37.0 or later" $tag) }}
{{- end }}
{{- if hasKey $server "shutdown_grace" }}
{{- fail (printf "config.server.shutdown_grace is a seshi 0.37.0 setting, but image.tag is %s: remove it, or run seshi 0.37.0 or later" $tag) }}
{{- end }}
{{- end }}
{{- $grace := int (include "seshi.terminationGracePeriodSeconds" .) }}
{{- $drain := int .Values.api.drainSeconds }}
{{- $shutdown := int (include "seshi.shutdownGraceMillis" .) }}
{{- $need := add (mul $drain 1000) (max 5000 $shutdown) 10000 }}
{{- if lt (mul $grace 1000) $need }}
{{- fail (printf "terminationGracePeriodSeconds is %d: it must be at least %d, the sum of api.drainSeconds, the larger of config.server.shutdown_grace and 5s, and 10s for cleanup" $grace (div (add $need 999) 1000)) }}
{{- end }}
{{- include "seshi.validateCloud" . }}
{{- $hpa := .Values.api.autoscaling | default dict }}
{{- if $hpa.enabled }}
{{- range $key := list "minReplicas" "maxReplicas" }}
{{- $n := index $hpa $key }}
{{- if or (kindIs "invalid" $n) (lt (int $n) 1) }}
{{- fail (printf "api.autoscaling.%s must be 1 or more" $key) }}
{{- end }}
{{- end }}
{{- if gt (int $hpa.minReplicas) (int $hpa.maxReplicas) }}
{{- fail (printf "api.autoscaling.minReplicas (%d) cannot exceed maxReplicas (%d)" (int $hpa.minReplicas) (int $hpa.maxReplicas)) }}
{{- end }}
{{- $cpu := index $hpa "targetCPUUtilizationPercentage" }}
{{- $memory := index $hpa "targetMemoryUtilizationPercentage" }}
{{- if and (kindIs "invalid" $cpu) (kindIs "invalid" $memory) }}
{{- fail "api.autoscaling.enabled needs targetCPUUtilizationPercentage or targetMemoryUtilizationPercentage" }}
{{- end }}
{{- /* A Utilization target is a share of the pod's requests: without a non-zero request on seshi
and a matching request (or limit, which Kubernetes copies to requests) on every extra container,
the HPA cannot calculate utilization. */}}
{{- $requests := (.Values.resources | default dict).requests | default dict }}
{{- range $spec := list (dict "target" $cpu "field" "targetCPUUtilizationPercentage" "res" "cpu") (dict "target" $memory "field" "targetMemoryUtilizationPercentage" "res" "memory") }}
{{- if not (kindIs "invalid" $spec.target) }}
{{- $raw := index $requests $spec.res }}
{{- $qty := ternary "" (toString $raw | trim) (kindIs "invalid" $raw) }}
{{- if regexMatch `^[+-]?0*([.]0*)?([numkMGTPE]|[KMGTPE]i|[eE][+-]?[0-9]+)?$` $qty }}
{{- fail (printf "api.autoscaling.%s needs resources.requests.%s to be non-zero: the HPA measures %s as a share of the request" $spec.field $spec.res $spec.res) }}
{{- end }}
{{- range $i, $ec := $.Values.extraContainers }}
{{- $ecRes := (get $ec "resources") | default dict }}
{{- $ecReq := (get $ecRes "requests") | default dict }}
{{- $ecLim := (get $ecRes "limits") | default dict }}
{{- $hasReq := and (hasKey $ecReq $spec.res) (not (kindIs "invalid" (index $ecReq $spec.res))) (ne (toString (index $ecReq $spec.res) | trim) "") }}
{{- $hasLim := and (hasKey $ecLim $spec.res) (not (kindIs "invalid" (index $ecLim $spec.res))) (ne (toString (index $ecLim $spec.res) | trim) "") }}
{{- if and (not $hasReq) (not $hasLim) }}
{{- $label := default (printf "#%d" $i) (get $ec "name") }}
{{- fail (printf "api.autoscaling.%s needs resources.requests.%s (or limits.%s) on extraContainers[%s]: pod-wide HPA utilization requires requests on every container" $spec.field $spec.res $spec.res $label) }}
{{- end }}
{{- end }}
{{- end }}
{{- end }}
{{- end }}
{{- $pdb := .Values.podDisruptionBudget | default dict }}
{{- if $pdb.enabled }}
{{- $hasMin := not (kindIs "invalid" $pdb.minAvailable) }}
{{- $hasMax := not (kindIs "invalid" $pdb.maxUnavailable) }}
{{- if and $hasMin $hasMax }}
{{- fail "podDisruptionBudget: set either minAvailable or maxUnavailable, not both" }}
{{- end }}
{{- if and (not $hasMin) (not $hasMax) }}
{{- fail "podDisruptionBudget.enabled needs minAvailable or maxUnavailable" }}
{{- end }}
{{- if not (include "seshi.splitRoles" .) }}
{{- fail "podDisruptionBudget.enabled requires api.replicas above 1 or api.autoscaling.enabled" }}
{{- end }}
{{- end }}
{{- $c := .Values.store.credentials }}
{{- $scheme := include "seshi.storeScheme" . }}
{{- $search := get $config "search" | default dict }}
{{- if eq (toString $search.backend) "lance" }}
{{- $lance := $search.lance | default dict }}
{{- $uri := $lance.uri | default $url }}
{{- if and (include "seshi.splitRoles" .) (include "seshi.localLance" .) }}
{{- fail "config.search.lance.uri: several API pods need a shared index in object storage" }}
{{- end }}
{{- if hasPrefix "gs://" $uri }}
{{- $endpoint := $lance.endpoint | default "" }}
{{- if and (not $endpoint) (eq $scheme "gs") (eq (include "seshi.bucket" $uri) (include "seshi.bucket" $url)) }}
{{- $endpoint = .Values.store.endpoint }}
{{- end }}
{{- $emulator := false }}
{{- range .Values.extraEnv }}
{{- if eq .name "STORAGE_EMULATOR_HOST" }}{{ $emulator = true }}{{ end }}
{{- end }}
{{- if or (and $endpoint (not (regexMatch "^https://storage[.]googleapis[.]com/?$" $endpoint))) (and (not $endpoint) $emulator) }}
{{- fail "config.search.backend lance: LanceDB cannot reach a gs:// store on another endpoint (store.endpoint or STORAGE_EMULATOR_HOST); set config.search.lance.uri to another bucket or a folder" }}
{{- end }}
{{- end }}
{{- end }}
{{- if and $c.accessKeyId (not $c.existingSecret) (has $scheme (list "az" "gs")) }}
{{- fail (printf "store.credentials.accessKeyId is for s3:// and r2://: give an %s:// bucket's key in store.credentials.existingSecret (store.credentials.keys says which key)" $scheme) }}
{{- end }}
{{- if and $c.accessKeyId (not $c.existingSecret) (eq $scheme "file") }}
{{- fail "store.credentials.accessKeyId is for s3:// and r2://: a folder store takes no bucket keys" }}
{{- end }}
{{- if and $c.secretAccessKey (not $c.accessKeyId) (not $c.existingSecret) }}
{{- fail "store.credentials.accessKeyId is required with store.credentials.secretAccessKey" }}
{{- end }}
{{- if and $c.existingSecret (eq $scheme "az") (not $c.keys.accountKey) (not $c.keys.sasToken) }}
{{- fail "store.credentials.keys.accountKey and sasToken are both empty: name at least one key in store.credentials.existingSecret for the az:// bucket" }}
{{- end }}
{{- if and $c.existingSecret (eq $scheme "gs") (not $c.keys.serviceAccountKey) }}
{{- fail "store.credentials.keys.serviceAccountKey is empty: name the key in store.credentials.existingSecret that holds the gs:// bucket's service account key" }}
{{- end }}
{{- if and $c.accessKeyId (not $c.existingSecret) $c.keys.sessionToken }}
{{- fail "store.credentials.keys.sessionToken names a key in your own Secret: with temporary credentials, use store.credentials.existingSecret" }}
{{- end }}
{{- if and .Values.service.loadBalancerClass (ne .Values.service.type "LoadBalancer") (not ((.Values.loadBalancer | default dict).preset | eq "aws-nlb")) }}
{{- fail "service.loadBalancerClass requires service.type=LoadBalancer" }}
{{- end }}
{{- $podLabels := .Values.podLabels | default dict }}
{{- range $label := list "app.kubernetes.io/name" "app.kubernetes.io/instance" "app.kubernetes.io/component" }}
{{- if hasKey $podLabels $label }}
{{- fail (printf "podLabels cannot override the chart's selector label %s" $label) }}
{{- end }}
{{- end }}
{{- if .Values.ingress.enabled }}
{{- if not .Values.ingress.hosts }}
{{- fail "ingress.enabled needs at least one entry in ingress.hosts" }}
{{- end }}
{{- end }}
{{- range $name, $_ := .Values.dropIns }}
{{- if not (regexMatch "^[a-z0-9][a-z0-9-]*$" $name) }}
{{- fail (printf "dropIns.%s: a drop-in name is lower-case letters, digits and dashes" $name) }}
{{- end }}
{{- end }}
{{- range $file, $_ := .Values.redactionPacks }}
{{- if not (regexMatch "^[A-Za-z0-9][A-Za-z0-9._-]*$" $file) }}
{{- fail (printf "redactionPacks.%s: a pack's file name is letters, digits, dots, dashes and underscores" $file) }}
{{- end }}
{{- end }}
{{- end }}

{{/* seshi.toml: the user's config, with the store, the listen address, the SQLite index's path
and the chart's packs set by the chart. */}}
{{- define "seshi.toml" -}}
{{- $config := deepCopy (.Values.config | default dict) }}
{{- $s := .Values.store }}
{{- $store := dict "url" $s.url }}
{{- range $key, $value := dict "region" $s.region "endpoint" $s.endpoint "account_id" $s.accountId "account_name" $s.accountName "deployment_id" $s.deploymentId "org" $s.org }}
{{- if $value }}
{{- $_ := set $store $key $value }}
{{- end }}
{{- end }}
{{- $_ := set $config "store" $store }}
{{- $server := get $config "server" | default dict }}
{{- $_ := set $server "listen" ":7200" }}
{{- $_ := set $config "server" $server }}
{{- $search := get $config "search" | default dict }}
{{- if and (ne (toString (get $search "backend")) "lance") (not (hasKey $search "path")) }}
{{- $_ := set $search "path" "/data/search/index.sqlite" }}
{{- end }}
{{- $_ := set $config "search" $search }}
{{- if .Values.redactionPacks }}
{{- $redaction := get $config "redaction" | default dict }}
{{- $packs := get $redaction "packs" | default list }}
{{- range $file := keys .Values.redactionPacks | sortAlpha }}
{{- $packs = append $packs (printf "/etc/seshi/packs/%s" $file) }}
{{- end }}
{{- $_ := set $redaction "packs" $packs }}
{{- $_ := set $config "redaction" $redaction }}
{{- end }}
{{- toToml $config }}
{{- end }}

{{/* The seshi container's environment, shared by the server and the bootstrap Job. */}}
{{- define "seshi.env" -}}
{{- $secret := include "seshi.storeSecretName" . }}
{{- $keys := .Values.store.credentials.keys -}}
# Also what `kubectl exec … seshi admin init` and `seshi workers status` read.
- name: SESHI_CONFIG
  value: /etc/seshi/seshi.toml
{{- $scheme := include "seshi.storeScheme" . }}
{{- if and $secret (has $scheme (list "s3" "r2")) }}
- name: AWS_ACCESS_KEY_ID
  valueFrom:
    secretKeyRef:
      name: {{ $secret | quote }}
      key: {{ $keys.accessKeyId | quote }}
- name: AWS_SECRET_ACCESS_KEY
  valueFrom:
    secretKeyRef:
      name: {{ $secret | quote }}
      key: {{ $keys.secretAccessKey | quote }}
{{- if $keys.sessionToken }}
- name: AWS_SESSION_TOKEN
  valueFrom:
    secretKeyRef:
      name: {{ $secret | quote }}
      key: {{ $keys.sessionToken | quote }}
{{- end }}
{{- else if and $secret (eq $scheme "az") }}
{{- /* Optional: the Secret holds an account key or a SAS token, and seshi takes the key first. */}}
{{- range $env, $key := dict "AZURE_STORAGE_KEY" $keys.accountKey "AZURE_STORAGE_SAS_TOKEN" $keys.sasToken }}
{{- if $key }}
- name: {{ $env }}
  valueFrom:
    secretKeyRef:
      name: {{ $secret | quote }}
      key: {{ $key | quote }}
      optional: true
{{- end }}
{{- end }}
{{- else if and $secret (eq $scheme "gs") }}
- name: GOOGLE_APPLICATION_CREDENTIALS
  value: {{ include "seshi.gcsKeyDir" . }}/key.json
{{- end }}
{{- if include "seshi.podIdentity" . }}
- name: AWS_CONTAINER_CREDENTIALS_FULL_URI
  value: {{ include "seshi.podIdentityURI" . | quote }}
- name: AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE
  value: {{ printf "%s/%s" (include "seshi.podIdentityDir" .) (include "seshi.podIdentityTokenName" .) | quote }}
- name: AWS_EC2_METADATA_DISABLED
  value: "true"
{{- end }}
{{- with .Values.extraEnv }}
{{ toYaml . }}
{{- end }}
{{- end }}

{{/* The ConfigMap volume: seshi.toml, seshi.d/ and packs/, as /etc/seshi sees them. */}}
{{- define "seshi.configVolume" -}}
- name: config
  configMap:
    name: {{ include "seshi.suffixed" (dict "root" . "suffix" "config") }}
    items:
      - key: seshi.toml
        path: seshi.toml
      {{- range $name, $_ := .Values.dropIns }}
      - key: dropin.{{ $name }}.toml
        path: seshi.d/{{ $name }}.toml
      {{- end }}
      {{- range $file, $_ := .Values.redactionPacks }}
      - key: pack.{{ $file }}
        path: packs/{{ $file }}
      {{- end }}
{{- end }}

{{/* Store identity volumes (a gs:// bucket's service account key, or an EKS Pod Identity
projected token), and where the seshi containers mount them. */}}
{{- define "seshi.storeVolumes" -}}
{{- $secret := include "seshi.storeSecretName" . }}
{{- if and $secret (eq (include "seshi.storeScheme" .) "gs") }}
- name: store-key
  secret:
    secretName: {{ $secret | quote }}
    defaultMode: 0440
    items:
      - key: {{ .Values.store.credentials.keys.serviceAccountKey | quote }}
        path: key.json
{{- end }}
{{- if include "seshi.podIdentity" . }}
- name: {{ include "seshi.podIdentityTokenName" . }}
  projected:
    sources:
      - serviceAccountToken:
          audience: pods.eks.amazonaws.com
          expirationSeconds: 86400
          path: {{ include "seshi.podIdentityTokenName" . }}
{{- end }}
{{- end }}

{{- define "seshi.storeVolumeMounts" -}}
{{- $secret := include "seshi.storeSecretName" . }}
{{- if and $secret (eq (include "seshi.storeScheme" .) "gs") }}
- name: store-key
  mountPath: {{ include "seshi.gcsKeyDir" . }}
  readOnly: true
{{- end }}
{{- if include "seshi.podIdentity" . }}
- name: {{ include "seshi.podIdentityTokenName" . }}
  mountPath: {{ include "seshi.podIdentityDir" . }}
  readOnly: true
{{- end }}
{{- end }}

{{- define "seshi.bootstrapSecretName" -}}
{{- default (include "seshi.suffixed" (dict "root" . "suffix" "initial-admin")) .Values.bootstrap.secretName }}
{{- end }}

{{/* The pods' terminationGracePeriodSeconds: 30 when the value is null or missing, as it is in a
release upgraded from chart 0.2.0 with --reuse-values. */}}
{{- define "seshi.terminationGracePeriodSeconds" -}}
{{- $v := .Values.terminationGracePeriodSeconds }}
{{- if kindIs "invalid" $v }}30{{ else }}{{ int $v }}{{ end }}
{{- end }}

{{/* Split API and worker into separate Deployments whenever there are multiple API pods or HPA is on. */}}
{{- define "seshi.splitRoles" -}}
{{- if or (gt (int .Values.api.replicas) 1) (.Values.api.autoscaling | default dict).enabled }}true{{ end }}
{{- end }}

{{/* A folder store: file:///data/… or /data/…. */}}
{{- define "seshi.folderStore" -}}
{{- if or (hasPrefix "file:" .Values.store.url) (hasPrefix "/" .Values.store.url) }}true{{ end }}
{{- end }}

{{/* A value as one single-quoted shell word: 'team'\''s' for team's. */}}
{{- define "seshi.shellQuote" -}}
{{- printf "'%s'" (replace "'" "'\\''" .) }}
{{- end }}

{{/* Seshi accepts integer milliseconds or a duration string in server.shutdown_grace. */}}
{{- define "seshi.shutdownGraceMillis" -}}
{{- $server := (.Values.config | default dict).server | default dict }}
{{- $ms := 5000 }}
{{- if hasKey $server "shutdown_grace" }}
{{- $value := get $server "shutdown_grace" }}
{{- $text := toString $value }}
{{- if not (or (and (kindIs "string" $value) (regexMatch `^[0-9]+(ms|s|m|h|d|w)$` $text)) (and (not (kindIs "string" $value)) (regexMatch `^[0-9]+$` $text))) }}
{{- fail "config.server.shutdown_grace must be integer milliseconds or a duration such as 30s" }}
{{- end }}
{{- $unit := regexFind `[a-z]+$` $text | default "ms" }}
{{- $digits := regexReplaceAll `^0+` (trimSuffix $unit $text) "" }}
{{- if gt (len $digits) 6 }}
{{- fail "config.server.shutdown_grace must be above 0 and at most 10m" }}
{{- end }}
{{- $ms = mul (atoi $digits) (index (dict "ms" 1 "s" 1000 "m" 60000 "h" 3600000 "d" 86400000 "w" 604800000) $unit) }}
{{- if or (le $ms 0) (gt $ms 600000) }}
{{- fail "config.server.shutdown_grace must be above 0 and at most 10m" }}
{{- end }}
{{- end }}
{{- $ms }}
{{- end }}

{{/* The image's tag: image.tag, or the chart's appVersion when it is empty. */}}
{{- define "seshi.imageTag" -}}
{{- toString (default .Chart.AppVersion .Values.image.tag) }}
{{- end }}

{{/* "true" when the image is a seshi release before 0.37.0, which has no /readyz and no
server.shutdown_grace. An explicit image.tag that is a valid SemVer version is judged, even
with a digest. A digest with no tag, or a tag that is not a valid version, cannot be judged, so
it counts as current. */}}
{{- define "seshi.imageBefore037" -}}
{{- $tag := include "seshi.imageTag" . }}
{{- $semver := `^v?(0|[1-9][0-9]*)[.](0|[1-9][0-9]*)[.](0|[1-9][0-9]*)(-(0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)([.](0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*))*)?([+][0-9A-Za-z-]+([.][0-9A-Za-z-]+)*)?$` }}
{{- if and (or (not .Values.image.digest) .Values.image.tag) (regexMatch $semver $tag) (semverCompare "<0.37.0-0" $tag) }}true{{ end }}
{{- end }}

{{/* The readiness path before probes.readiness is merged over it. Takes (dict "root" $
"server" bool). Split API pods wait on /readyz when the image serves it. */}}
{{- define "seshi.readinessPath" -}}
{{- if and .server .root.Values.probes.readinessPath -}}
{{- .root.Values.probes.readinessPath -}}
{{- else if and .server (include "seshi.splitRoles" .root) (not (include "seshi.imageBefore037" .root)) -}}
/readyz
{{- else -}}
/healthz
{{- end -}}
{{- end }}

{{/* The readiness probe as the pod gets it: the chart's, with probes.readiness merged over it.
Takes (dict "root" $ "server" bool). */}}
{{- define "seshi.readinessProbe" -}}
{{- $default := dict "httpGet" (dict "path" (include "seshi.readinessPath" .) "port" "http") "periodSeconds" 5 "timeoutSeconds" 5 "failureThreshold" 3 }}
{{- toYaml (mergeOverwrite $default (deepCopy (.root.Values.probes.readiness | default dict))) }}
{{- end }}

{{/* The path the final readiness probe checks, after a legacy probes.readiness.httpGet.path. */}}
{{- define "seshi.finalReadinessPath" -}}
{{- (fromYaml (include "seshi.readinessProbe" .)).httpGet | default dict | dig "path" "" }}
{{- end }}

{{- define "seshi.localLance" -}}
{{- $search := (.Values.config | default dict).search | default dict }}
{{- $uri := ($search.lance | default dict).uri | default .Values.store.url }}
{{- if and (eq (toString $search.backend) "lance") (or (hasPrefix "/" $uri) (hasPrefix "file:" $uri)) }}true{{ end }}
{{- end }}

{{- define "seshi.useDataClaim" -}}
{{- $search := (.Values.config | default dict).search | default dict }}
{{- if and .Values.persistence.enabled (or (ne (toString $search.backend) "lance") (include "seshi.folderStore" .) (include "seshi.localLance" .)) }}true{{ end }}
{{- end }}

{{- define "seshi.bucket" -}}
{{- regexReplaceAll `^[a-z0-9]+://([^/]+).*$` . "${1}" }}
{{- end }}
