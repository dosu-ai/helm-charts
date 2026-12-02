{{/* A seshi Deployment. Takes (dict "root" $ "component" "server"|"worker" "roles" "api,worker"
"replicas" n). "server" pods serve the API and are what the Service selects; a "worker" pod runs
the background jobs only and answers /healthz. */}}
{{- define "seshi.deployment" -}}
{{- $root := .root }}
{{- $values := $root.Values }}
{{- $server := eq .component "server" }}
{{- $worker := has "worker" (splitList "," .roles) }}
{{- /* The worker pod takes worker.<key> when it is set, even to {} or [], and the top-level value
when it is null or missing. */}}
{{- $workerVals := $values.worker | default dict }}
{{- $pod := dict }}
{{- range $key := list "resources" "nodeSelector" "tolerations" "affinity" }}
{{- $v := index $values $key }}
{{- if and (not $server) (not (kindIs "invalid" (index $workerVals $key))) }}
{{- $v = index $workerVals $key }}
{{- end }}
{{- $_ := set $pod $key $v }}
{{- end }}
{{- $emptyDir := $values.emptyDir | default dict }}
{{- $podIdentity := include "seshi.podIdentity" $root }}
{{- $annotations := deepCopy ($values.podAnnotations | default dict) }}
{{- $_ := set $annotations "checksum/config" (include (print $root.Template.BasePath "/configmap.yaml") $root | sha256sum) }}
{{- $_ := set $annotations "checksum/secret" (include (print $root.Template.BasePath "/secret.yaml") $root | sha256sum) }}
{{- if $podIdentity }}
{{- $skip := list "seshi" "store-wait" }}
{{- range $values.extraContainers }}
{{- if .name }}
{{- $skip = append $skip (toString .name) }}
{{- end }}
{{- end }}
{{- $_ := set $annotations "eks.amazonaws.com/skip-containers" (join "," $skip) }}
{{- end }}
apiVersion: apps/v1
kind: Deployment
metadata:
  name: {{ if $server }}{{ include "seshi.fullname" $root | quote }}{{ else }}{{ include "seshi.suffixed" (dict "root" $root "suffix" "worker") | quote }}{{ end }}
  labels:
    {{- include "seshi.releaseLabels" $root | nindent 4 }}
    app.kubernetes.io/component: {{ .component }}
spec:
  {{- if not .omitReplicas }}
  replicas: {{ .replicas }}
  {{- end }}
  {{- if and $server (gt (int $values.api.minReadySeconds) 0) }}
  minReadySeconds: {{ int $values.api.minReadySeconds }}
  {{- end }}
  {{- if $worker }}
  # Exactly one instance may run the worker, so an upgrade stops the old pod before starting
  # the new one. A pod deleted by hand can still overlap its replacement while it shuts down
  # during shutdown; seshi's checkpoints and deduplication tolerate that. Uploaders retry
  # through the gap.
  strategy:
    type: Recreate
  {{- else }}
  # API pods hold no shared state, so an upgrade replaces them one at a time.
  strategy:
    type: RollingUpdate
    rollingUpdate:
      maxUnavailable: 0
      maxSurge: 1
  {{- end }}
  selector:
    matchLabels:
      app.kubernetes.io/name: {{ include "seshi.name" $root | quote }}
      app.kubernetes.io/instance: {{ $root.Release.Name | quote }}
      app.kubernetes.io/component: {{ .component }}
  template:
    metadata:
      annotations:
        {{- toYaml $annotations | nindent 8 }}
      labels:
        {{- include "seshi.releaseLabels" $root | nindent 8 }}
        app.kubernetes.io/component: {{ .component }}
        {{- with $values.podLabels }}
        {{- toYaml . | nindent 8 }}
        {{- end }}
    spec:
      # Kubernetes would otherwise set <SERVICE>_SERVICE_HOST and friends for every Service in
      # the namespace. A Service named seshi gives SESHI_SERVICE_HOST, and seshi refuses to
      # start on a SESHI_* variable that is not a setting.
      enableServiceLinks: false
      automountServiceAccountToken: false
      serviceAccountName: {{ include "seshi.serviceAccountName" $root | quote }}
      {{- with $values.imagePullSecrets }}
      imagePullSecrets:
        {{- toYaml . | nindent 8 }}
      {{- end }}
      {{- with $values.priorityClassName }}
      priorityClassName: {{ . | quote }}
      {{- end }}
      securityContext:
        {{- toYaml $values.podSecurityContext | nindent 8 }}
      terminationGracePeriodSeconds: {{ include "seshi.terminationGracePeriodSeconds" $root }}
      {{- if $podIdentity }}
      initContainers:
        - name: store-wait
          image: {{ include "seshi.image" $root | quote }}
          imagePullPolicy: {{ $values.image.pullPolicy }}
          command: ["/bin/sh", "-c"]
          args:
            - |
              {{- include "seshi.bootstrapReach" $root | nindent 14 }}
          env:
            {{- include "seshi.env" $root | nindent 12 }}
            - name: STORE_URL
              value: {{ replace "$" "$$" $values.store.url | quote }}
            - name: STORE_WAIT_SECONDS
              value: "210"
          {{- with $values.envFrom }}
          envFrom:
            {{- toYaml . | nindent 12 }}
          {{- end }}
          securityContext:
            {{- toYaml $values.securityContext | nindent 12 }}
          {{- with $pod.resources }}
          resources:
            {{- toYaml . | nindent 12 }}
          {{- end }}
          volumeMounts:
            - name: config
              mountPath: /etc/seshi
              readOnly: true
            - name: data
              mountPath: /data
            - name: tmp
              mountPath: /tmp
            {{- with include "seshi.storeVolumeMounts" $root | trim }}{{ . | nindent 12 }}{{ end }}
            {{- with $values.extraVolumeMounts }}
            {{- toYaml . | nindent 12 }}
            {{- end }}
      {{- end }}
      containers:
        - name: seshi
          image: {{ include "seshi.image" $root | quote }}
          imagePullPolicy: {{ $values.image.pullPolicy }}
          # Flags win over any SESHI_* in extraEnv or envFrom: the Service, the probes and the
          # one-worker rule depend on the first two, and the chart's checks on the store.
          args:
            - serve
            - --listen
            - ":7200"
            - --roles
            - {{ .roles | quote }}
            - --set
            # Kubernetes expands $(NAME) in args; $$ keeps a $ in the URL as seshi.toml has it.
            - {{ printf "store.url=%s" $values.store.url | replace "$" "$$" | quote }}
            {{- /* Always passed, so the budget the chart checked is the one seshi uses. Releases
            before 0.37.0 have no such setting and stop within 5 seconds. */}}
            {{- if not (include "seshi.imageBefore037" $root) }}
            - --set
            - {{ printf "server.shutdown_grace=%sms" (include "seshi.shutdownGraceMillis" $root) | quote }}
            {{- end }}
          ports:
            - name: http
              containerPort: 7200
              protocol: TCP
          env:
            {{- include "seshi.env" $root | nindent 12 }}
          {{- with $values.envFrom }}
          envFrom:
            {{- toYaml . | nindent 12 }}
          {{- end }}
          # Uploads and indexing share the probe handler's event loop, so allow slow responses.
          # Startup and liveness check HTTP availability even while the index builds.
          startupProbe:
            {{- toYaml (mergeOverwrite (dict "httpGet" (dict "path" "/healthz" "port" "http") "periodSeconds" 2 "failureThreshold" 60) (deepCopy $values.probes.startup)) | nindent 12 }}
          livenessProbe:
            {{- toYaml (mergeOverwrite (dict "httpGet" (dict "path" "/healthz" "port" "http") "periodSeconds" 10 "timeoutSeconds" 5 "failureThreshold" 6) (deepCopy $values.probes.liveness)) | nindent 12 }}
          readinessProbe:
            {{- include "seshi.readinessProbe" (dict "root" $root "server" $server) | nindent 12 }}
          {{- if and $server (gt (int $values.api.drainSeconds) 0) }}
          # seshi closes its listener on SIGTERM, while the Service and kube-proxy may still send
          # it requests for a moment. The pod keeps serving for drainSeconds first.
          lifecycle:
            preStop:
              exec:
                command: ["sleep", {{ int $values.api.drainSeconds | toString | quote }}]
          {{- end }}
          securityContext:
            {{- toYaml $values.securityContext | nindent 12 }}
          {{- with $pod.resources }}
          resources:
            {{- toYaml . | nindent 12 }}
          {{- end }}
          volumeMounts:
            - name: config
              mountPath: /etc/seshi
              readOnly: true
            - name: data
              mountPath: /data
            - name: tmp
              mountPath: /tmp
            {{- with include "seshi.storeVolumeMounts" $root | trim }}{{ . | nindent 12 }}{{ end }}
            {{- with $values.extraVolumeMounts }}
            {{- toYaml . | nindent 12 }}
            {{- end }}
        {{- with $values.extraContainers }}
        {{- toYaml . | nindent 8 }}
        {{- end }}
      volumes:
        {{- include "seshi.configVolume" $root | nindent 8 }}
        # The SQLite search index (each API pod keeps its own), and a folder store. One pod with
        # both roles may keep it on the claim; several API pods each rebuild theirs from the
        # bucket, or read the shared LanceDB index there.
        - name: data
          {{- if and (include "seshi.useDataClaim" $root) $server }}
          persistentVolumeClaim:
            claimName: {{ include "seshi.dataClaimName" $root | quote }}
          {{- else if $emptyDir.dataSizeLimit }}
          emptyDir:
            sizeLimit: {{ $emptyDir.dataSizeLimit | quote }}
          {{- else }}
          emptyDir: {}
          {{- end }}
        - name: tmp
          {{- if $emptyDir.tmpSizeLimit }}
          emptyDir:
            sizeLimit: {{ $emptyDir.tmpSizeLimit | quote }}
          {{- else }}
          emptyDir: {}
          {{- end }}
        {{- with include "seshi.storeVolumes" $root | trim }}{{ . | nindent 8 }}{{ end }}
        {{- with $values.extraVolumes }}
        {{- toYaml . | nindent 8 }}
        {{- end }}
      {{- with $pod.nodeSelector }}
      nodeSelector:
        {{- toYaml . | nindent 8 }}
      {{- end }}
      {{- with $pod.affinity }}
      affinity:
        {{- toYaml . | nindent 8 }}
      {{- end }}
      {{- with $pod.tolerations }}
      tolerations:
        {{- toYaml . | nindent 8 }}
      {{- end }}
      {{- if and $server $values.topologySpreadConstraints }}
      topologySpreadConstraints:
        {{- toYaml $values.topologySpreadConstraints | nindent 8 }}
      {{- end }}
{{- end }}
