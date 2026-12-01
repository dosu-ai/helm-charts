{{- define "seshi.validateLoadBalancer" -}}
{{- $lb := .Values.loadBalancer | default dict }}
{{- if eq $lb.preset "aws-nlb" }}
{{- if and .Values.service.loadBalancerClass (ne .Values.service.loadBalancerClass "service.k8s.aws/nlb") }}
{{- fail "loadBalancer.preset=aws-nlb needs service.loadBalancerClass=service.k8s.aws/nlb or an empty class" }}
{{- end }}
{{- end }}
{{- if and (has $lb.preset (list "aws-alb" "gke-ingress")) (not .Values.ingress.enabled) }}
{{- fail (printf "loadBalancer.preset=%s needs ingress.enabled=true and ingress.hosts" $lb.preset) }}
{{- end }}
{{- if has $lb.preset (list "gke-ingress" "gke-gateway") }}
{{- if ne .Values.service.type "ClusterIP" }}
{{- fail (printf "loadBalancer.preset=%s needs service.type=ClusterIP for its pod backends" $lb.preset) }}
{{- end }}
{{- end }}
{{- if eq $lb.preset "gke-ingress" }}
{{- if .Values.ingress.className }}
{{- fail "loadBalancer.preset=gke-ingress uses the kubernetes.io/ingress.class annotation; leave ingress.className empty" }}
{{- end }}
{{- include "seshi.requireAPI" (dict "root" . "api" "cloud.google.com/v1" "feature" "loadBalancer.preset=gke-ingress" "controller" "GKE Ingress") }}
{{- end }}
{{- if eq $lb.preset "gke-gateway" }}
{{- if .Values.ingress.enabled }}
{{- fail "loadBalancer.preset=gke-gateway needs ingress.enabled=false because the controllers cannot share a Service" }}
{{- end }}
{{- $_ := required "loadBalancer.preset=gke-gateway needs loadBalancer.gkeGateway.name" ($lb.gkeGateway | default dict).name }}
{{- range $api := list "gateway.networking.k8s.io/v1" "networking.gke.io/v1" }}
{{- include "seshi.requireAPI" (dict "root" $ "api" $api "feature" "loadBalancer.preset=gke-gateway" "controller" "GKE Gateway") }}
{{- end }}
{{- end }}
{{- end }}

{{- define "seshi.serviceAnnotations" -}}
{{- $preset := (.Values.loadBalancer | default dict).preset }}
{{- $annotations := dict }}
{{- if eq $preset "aws-nlb" }}
{{- $annotations = dict
    "service.beta.kubernetes.io/aws-load-balancer-nlb-target-type" "ip"
    "service.beta.kubernetes.io/aws-load-balancer-healthcheck-protocol" "HTTP"
    "service.beta.kubernetes.io/aws-load-balancer-healthcheck-path" "/healthz"
    "service.beta.kubernetes.io/aws-load-balancer-healthcheck-port" "traffic-port" }}
{{- else if eq $preset "gke-ingress" }}
{{- $annotations = dict "cloud.google.com/neg" (dict "ingress" true | toJson) "cloud.google.com/backend-config" (dict "default" (include "seshi.fullname" .) | toJson) }}
{{- end }}
{{- with mergeOverwrite $annotations (.Values.service.annotations | default dict) }}
{{- toYaml . }}
{{- end }}
{{- end }}

{{- define "seshi.ingressAnnotations" -}}
{{- $lb := .Values.loadBalancer | default dict }}
{{- $user := .Values.ingress.annotations | default dict }}
{{- $annotations := dict }}
{{- if eq $lb.preset "aws-alb" }}
{{- $annotations = dict
    "alb.ingress.kubernetes.io/healthcheck-path" "/healthz"
    "alb.ingress.kubernetes.io/target-type" "ip"
    "alb.ingress.kubernetes.io/load-balancer-attributes" (printf "idle_timeout.timeout_seconds=%d" (int ($lb.timeoutSeconds | default 120))) }}
{{- $cert := include "seshi.albCertificate" . }}
{{- if $cert }}
{{- $_ := set $annotations "alb.ingress.kubernetes.io/certificate-arn" $cert }}
{{- $_ := set $annotations "alb.ingress.kubernetes.io/listen-ports" `[{"HTTP":80},{"HTTPS":443}]` }}
{{- $_ := set $annotations "alb.ingress.kubernetes.io/ssl-redirect" "443" }}
{{- end }}
{{- else if eq $lb.preset "gke-ingress" }}
{{- $annotations = dict "kubernetes.io/ingress.class" "gce" }}
{{- end }}
{{- with mergeOverwrite $annotations $user }}
{{- toYaml . }}
{{- end }}
{{- end }}

{{- define "seshi.lbDrainSeconds" -}}
{{- $value := (.Values.loadBalancer | default dict).connectionDrainingSeconds }}
{{- if kindIs "invalid" $value }}30{{ else }}{{ int $value }}{{ end }}
{{- end }}

{{- define "seshi.albCertificate" -}}
{{- $lb := .Values.loadBalancer | default dict }}
{{- if eq $lb.preset "aws-alb" }}
{{- /* coalesce gives nil when both are empty, which would print as "<no value>". */}}
{{- coalesce (get (.Values.ingress.annotations | default dict) "alb.ingress.kubernetes.io/certificate-arn") ($lb.awsAlb | default dict).certificateArn | default "" }}
{{- end }}
{{- end }}
