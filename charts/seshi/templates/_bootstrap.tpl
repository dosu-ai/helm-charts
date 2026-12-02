{{/* The bootstrap Job's scripts (templates/bootstrap.yaml). Five steps hand state to each other
in /work, a memory-backed emptyDir that lives as long as the pod:

  store      (seshi) which store this is, as seshi resolves it: /work/store-id
  reach      (seshi) can seshi read the bucket? Nothing is recorded before it can
  check      (curl)  is there anything to do, and is it safe?
  admin-init (seshi) make the tokens
  save       (curl)  keep them in the Secret

The curl steps talk to the Kubernetes API with the Job's ServiceAccount token. The store URL and
the owner reach the scripts as STORE_URL and BOOTSTRAP_OWNER, never inside the script text, so
the shell does not expand anything in them. */}}

{{- define "seshi.bootstrapStatusName" -}}
{{- include "seshi.suffixed" (dict "root" . "suffix" "bootstrap") }}
{{- end }}

{{/* Step 0. The store's identity: the bucket URL, endpoint, account and deployment id seshi
ends up using, in seshi's own order (packages/ts/store/src/open.ts, s3.ts, azure.ts, gcs.ts).
s3:// and r2://: the config's endpoint; else S3_ENDPOINT when it is set at all, even empty; else
R2's own endpoint for an r2:// URL with an account; else AWS_ENDPOINT. The account is the
config's, else R2_ACCOUNT_ID when set. az:// and gs:// record the endpoint seshi connects to,
its default filled in and trailing slashes dropped, so two ways of naming one endpoint agree.
az://: the account is the config's, else AZURE_STORAGE_ACCOUNT, else the connection string's;
the endpoint is the config's, else that of a connection string for this account (BlobEndpoint,
else EndpointSuffix), else https://<account>.blob.core.windows.net. gs://: the config's
endpoint, else STORAGE_EMULATOR_HOST, else https://storage.googleapis.com. */}}
{{- define "seshi.bootstrapStore" -}}
set -u
# Keep config show local: store.* never comes from the bucket's runtime config.
seshi config show --set server.runtime_config=file --set "store.url=$STORE_URL" >/work/config.txt || exit 1
has() { grep -q "^store\.$1 = " /work/config.txt; }
setting() { sed -n "s/^store\.$1 = \"\(.*\)\"\$/\1/p" /work/config.txt; }
# AZURE_STORAGE_CONNECTION_STRING as seshi reads it: `name=value` parts split on `;`, trimmed,
# the last of a name winning; UseDevelopmentStorage=true supplies Azurite's account and endpoint
# unless the string gives its own. A part given empty is still given. ws is what JavaScript's
# trim() removes, as UTF-8 bytes: ASCII space and controls, U+00A0, U+1680, U+2000-U+200A,
# U+2028, U+2029, U+202F, U+205F, U+3000 and U+FEFF.
ws='([[:space:]]|\xc2\xa0|\xe1\x9a\x80|\xe2\x80[\x80-\x8a]|\xe2\x80[\xa8\xa9\xaf]|\xe2\x81\x9f|\xe3\x80\x80|\xef\xbb\xbf)'
given() {
  printf '%s' "${AZURE_STORAGE_CONNECTION_STRING:-}" | tr ';' '\n' |
    LC_ALL=C sed -En "s/^$ws*$1$ws*=.*/given/p" | grep -q given
}
part() {
  printf '%s' "${AZURE_STORAGE_CONNECTION_STRING:-}" | tr ';' '\n' |
    LC_ALL=C sed -En "s/^$ws*$1$ws*=$ws*//p" | tail -n 1 | LC_ALL=C sed -E "s/$ws*\$//"
}
development() { [ "$(part UseDevelopmentStorage | tr '[:upper:]' '[:lower:]')" = true ]; }
conn_has() {
  given "$1" && return 0
  development && case "$1" in AccountName | BlobEndpoint) return 0 ;; esac
  return 1
}
conn() {
  if given "$1"; then part "$1"
  elif development; then
    case "$1" in
      AccountName) printf devstoreaccount1 ;;
      BlobEndpoint) printf http://127.0.0.1:10000/devstoreaccount1 ;;
    esac
  fi
}
url="$(setting url)"
case "$url" in
  az://*)
    # An empty setting is no setting: open.ts passes on only a non-empty one.
    account="$(setting account_name)"
    if [ -n "$account" ]; then :
    elif [ "${AZURE_STORAGE_ACCOUNT+set}" = set ]; then account="$AZURE_STORAGE_ACCOUNT"
    else account="$(conn AccountName)"; fi
    # A connection string for another account lends this one nothing.
    ours=yes
    named="$(conn AccountName)"
    if [ -n "$account" ] && [ -n "$named" ] && [ "$named" != "$account" ]; then ours=no; fi
    endpoint="$(setting endpoint)"
    if [ -z "$endpoint" ] && [ "$ours" = yes ]; then
      if conn_has BlobEndpoint; then endpoint="$(conn BlobEndpoint)"
      elif [ -n "$(conn EndpointSuffix)" ]; then
        if conn_has DefaultEndpointsProtocol; then protocol="$(conn DefaultEndpointsProtocol)"; else protocol=https; fi
        endpoint="$protocol://$account.blob.$(conn EndpointSuffix)"
      fi
    fi
    [ -n "$endpoint" ] || endpoint="https://$account.blob.core.windows.net"
    endpoint="$(printf '%s' "$endpoint" | sed 's:/*$::')"
    account="config:$account"
    ;;
  gs://*)
    account=unset
    endpoint="$(setting endpoint)"
    if [ -z "$endpoint" ] && [ -n "${STORAGE_EMULATOR_HOST:-}" ]; then
      case "$STORAGE_EMULATOR_HOST" in
        http://* | https://*) endpoint="$STORAGE_EMULATOR_HOST" ;;
        *) endpoint="http://$STORAGE_EMULATOR_HOST" ;;
      esac
    fi
    [ -n "$endpoint" ] || endpoint=https://storage.googleapis.com
    endpoint="$(printf '%s' "$endpoint" | sed 's:/*$::')"
    ;;
  *)
    if has account_id; then account="config:$(setting account_id)"
    elif [ "${R2_ACCOUNT_ID+set}" = set ]; then account="config:$R2_ACCOUNT_ID"
    else account=unset; fi
    if has endpoint; then endpoint="$(setting endpoint)"
    elif [ "${S3_ENDPOINT+set}" = set ]; then endpoint="$S3_ENDPOINT"
    else
      case "$url:$account" in
        r2://*:config:?*) endpoint="https://${account#config:}.r2.cloudflarestorage.com" ;;
        *) if [ "${AWS_ENDPOINT+set}" = set ]; then endpoint="$AWS_ENDPOINT"; else endpoint="(default)"; fi ;;
      esac
    fi
    ;;
esac
printf 'url=%s\nendpoint=%s\naccount=%s\ndeployment=%s\n' \
  "$url" "$endpoint" "$account" "$(setting deployment_id)" >/work/store.txt
sha256sum /work/store.txt | cut -c1-16 >/work/store-id
rm -f /work/config.txt
echo "store $(cat /work/store-id): $url"
{{- end }}

{{/* Before anything is recorded (and on Deployment pods in store-wait): can seshi read the
bucket? A wrong key, a role not attached yet or an endpoint out of reach stops the Job here, where
a retry costs nothing: the status ConfigMap does not say `minting` yet, so no later run takes this
one for a mint that was lost.
`seshi workers status` opens the bucket as `seshi admin init` will, and makes no token. It is not
strictly read-only: with `store.org` set and a marker that names no org, it records the org, as
the release's own server pod does when it starts with the same config. It exits 0 when it has
read the bucket, and 8 when it has and something about the workers wants attention, which is not
this step's business. It also refuses a bucket with no seshi in it yet, which is what a first
install can look like and is no failure to reach it. Should a later seshi word that refusal
differently, the step fails until the server pod has started and left its marker in the bucket,
then passes.
When STORE_WAIT_SECONDS is above 0 (EKS Pod Identity), transient store access errors
(`cannot read <store.url>` or `cannot read the runtime config in `) retry every 5s inside the
container while EKS Pod Identity and IAM propagate, instead of hitting exponential
CrashLoopBackOff; permanent local/config errors fail immediately. Note that seshi 0.40.0 treats a
404 NoSuchBucket like an empty bucket here, so if credentials propagate before ACK creates the
bucket, Kubernetes restarts converge once the bucket exists. */}}
{{- define "seshi.bootstrapReach" -}}
set -u
sleep_pid=""
trap '[ -n "$sleep_pid" ] && kill "$sleep_pid" 2>/dev/null; rm -f /tmp/reach.txt; exit 143' TERM INT
wait_seconds="${STORE_WAIT_SECONDS:-0}"
deadline=$(( $(date +%s) + wait_seconds ))
last_log=0
while :; do
  if [ "$wait_seconds" -gt 0 ]; then
    rem=$(( deadline - $(date +%s) ))
    [ "$rem" -lt 1 ] && rem=1
    call_timeout=$rem
    [ "$call_timeout" -gt 30 ] && call_timeout=30
    timeout "$call_timeout" seshi workers status --json --set "store.url=$STORE_URL" >/tmp/reach.txt 2>&1
    rc=$?
    if [ "$rc" -eq 124 ]; then
      printf 'timed out after %ss checking %s\n' "$call_timeout" "$STORE_URL" >>/tmp/reach.txt
    fi
  else
    seshi workers status --json --set "store.url=$STORE_URL" >/tmp/reach.txt 2>&1
    rc=$?
  fi
  case "$rc" in 0 | 8) rm -f /tmp/reach.txt; exit 0 ;; esac
  if grep -Fq 'no seshi deployment at ' /tmp/reach.txt; then
    rm -f /tmp/reach.txt
    exit 0
  fi
  now=$(date +%s)
  if [ "$wait_seconds" -le 0 ] || [ "$now" -ge "$deadline" ] || ! ([ "$rc" -eq 124 ] || grep -Fq -- "cannot read $STORE_URL" /tmp/reach.txt || grep -Fq 'cannot read the runtime config in ' /tmp/reach.txt); then
    cat /tmp/reach.txt >&2
    rm -f /tmp/reach.txt
    exit 1
  fi
  if [ "$last_log" -eq 0 ] || [ $(( now - last_log )) -ge 30 ]; then
    echo "waiting for store ($(( deadline - now ))s left):" >&2
    cat /tmp/reach.txt >&2
    last_log=$now
  fi
  rem=$(( deadline - now ))
  [ "$rem" -gt 5 ] && rem=5
  sleep "$rem" &
  sleep_pid=$!
  wait "$sleep_pid" || true
  sleep_pid=""
done
{{- end }}

{{/* Shell functions the curl steps share. */}}
{{- define "seshi.bootstrapLib" -}}
set -u
sa=/var/run/secrets/kubernetes.io/serviceaccount
ns="$(cat "$sa/namespace")"
api="https://kubernetes.default.svc/api/v1/namespaces/$ns"
secret={{ include "seshi.bootstrapSecretName" . | quote }}
status_name={{ include "seshi.bootstrapStatusName" . | quote }}
store="$(cat /work/store-id)"
# kube <method> <path> [body file]: the HTTP status on stdout, the answer in /work/answer.json.
# A transfer that curl reports as failed (a cut-off answer, a dropped connection) is 000, never
# the status line it may have read first.
kube() {
  method="$1" path="$2" body="${3:-}"
  if [ -n "$body" ]; then
    set -- -H 'Content-Type: application/json' --data-binary "@$body"
  else
    set --
  fi
  # Pass the token on stdin (-K -) so it stays out of /proc/<pid>/cmdline, and bound connect and
  # request time so a stalled API call returns 000 and retries.
  status="$(printf 'header = "Authorization: Bearer %s"\n' "$(cat "$sa/token")" |
    curl -sS --connect-timeout 10 --max-time 30 -K - -o /work/answer.json -w '%{http_code}' \
      --cacert "$sa/ca.crt" -X "$method" "$@" "$api/$path")" || status=000
  printf '%s' "$status"
}
# The bootstrap's note on the Secret in /work/answer.json: "admin-token-lost" or nothing.
answer_note() { grep -o '"seshi\.dosu\.ai/bootstrap": *"[^"]*"' /work/answer.json | sed 's/.*: *"\(.*\)"/\1/'; }
# The store id recorded on the object in /work/answer.json, or nothing. The API pretty-prints
# for curl, so the patterns allow spaces.
answer_store() { grep -o '"seshi\.dosu\.ai/store": *"[^"]*"' /work/answer.json | sed 's/.*: *"\(.*\)"/\1/'; }
# Records the bootstrap's state in the status ConfigMap, creating it the first time.
set_status() {
  cat >/work/status.json <<JSON
{"apiVersion":"v1","kind":"ConfigMap","metadata":{"name":"$status_name","annotations":{"seshi.dosu.ai/store":"$store"},"labels":{"app.kubernetes.io/instance":{{ .Release.Name | quote }},"app.kubernetes.io/component":"bootstrap"}},"data":{"status":"$1","secret":"$secret"}}
JSON
  for _ in $(seq 1 30); do
    code="$(kube PUT "configmaps/$status_name" /work/status.json)"
    [ "$code" = 404 ] && code="$(kube POST configmaps /work/status.json)"
    case "$code" in 200 | 201) return 0 ;; esac
    echo "recording status $1: the API answered $code; retrying" >&2
    sleep 2
  done
  echo "could not record status $1 in $status_name" >&2
  return 1
}
{{- end }}

{{/* The commands that make new tokens by hand, in the server pod, with STORE_URL as one
shell-quoted word, and the one that lets a reinstall go on. Takes (dict "root" . "lost" L): L is
"both" when no Secret was written, "admin" when the Secret holds the org key and the note
admin-token-lost, which stops every later install until it is cleared. */}}
{{- define "seshi.bootstrapRecovery" -}}
{{- $root := .root }}
{{- $exec := printf "kubectl -n %s exec deploy/%s -- seshi admin init" $root.Release.Namespace (include "seshi.fullname" $root) -}}
word="'$(printf '%s' "store.url=$STORE_URL" | sed "s/'/'\\\\''/g")'"
{{- if eq .lost "admin" }}
printf '%s\n' \
  "Make a new admin token in the server pod and keep it yourself:" \
  "  {{ $exec }} --force --json --set $word" \
  "Then revoke the lost one (seshi tokens list, seshi tokens revoke), and clear the note on {{ include "seshi.bootstrapSecretName" $root }}, which keeps the org key, so a reinstall goes on:" \
  "  kubectl -n {{ $root.Release.Namespace }} annotate secret {{ include "seshi.bootstrapSecretName" $root }} seshi.dosu.ai/bootstrap-" >&2
{{- else }}
printf '%s\n' \
  "Make new ones in the server pod and keep them yourself:" \
  "  {{ $exec }} --force --json --set $word   # another admin token" \
  "  {{ $exec }} --rotate-org-key --json --set $word   # a new org key; members sign in again" \
  "Then revoke the lost admin token (seshi tokens list, seshi tokens revoke), and record that the store has its admin, so a reinstall goes on:" \
  "  kubectl -n {{ $root.Release.Namespace }} patch configmap {{ include "seshi.bootstrapStatusName" $root }} --type merge -p '{\"data\":{\"status\":\"already-initialized\"}}'" >&2
{{- end }}
{{- end }}

{{/* Step 1, before any token exists: is there anything to do, and is it safe? */}}
{{- define "seshi.bootstrapCheck" -}}
{{ include "seshi.bootstrapLib" . }}
code="$(kube GET "secrets/$secret")"
case "$code" in
  200)
    if [ "$(answer_store)" = "$store" ]; then
      if [ "$(answer_note)" = admin-token-lost ]; then
        echo "$secret holds only the org key: an earlier bootstrap lost the store's first admin token." >&2
        {{- include "seshi.bootstrapRecovery" (dict "root" . "lost" "admin") | nindent 8 }}
        exit 1
      fi
      echo "$secret already holds this store's first tokens"
      touch /work/done
      exit 0
    fi
    echo "$secret holds the first tokens of another store, or was not made by this chart. Move it aside, or set bootstrap.secretName, then reinstall." >&2
    exit 1
    ;;
  404) ;;
  *) echo "reading $secret: the API answered $code" >&2; exit 1 ;;
esac
code="$(kube GET "configmaps/$status_name")"
case "$code" in
  200)
    if [ "$(answer_store)" = "$store" ] && grep -q '"status": *"minting"' /work/answer.json; then
      touch /work/was-minting
    fi
    ;;
  404) ;;
  *) echo "reading $status_name: the API answered $code" >&2; exit 1 ;;
esac
set_status minting || exit 1
{{- end }}

{{/* Step 2, in the seshi image: make the tokens. A run that follows another attempt (an earlier
pod's, per the status ConfigMap, or this pod's own, restarted) may find tokens that attempt made
and never handed on. */}}
{{- define "seshi.bootstrapInit" -}}
set -u
[ -e /work/done ] && exit 0
# A restart after seshi printed the tokens (the container stopped before it could exit 0):
# keep them. Asking again would only say "already set up", and they would be lost. Only a whole
# document counts: its braces and brackets balance, and the outermost object closes on the last
# line. Its ids, owner and tokens hold none of those characters, so counting them is enough.
complete() {
  awk '{ for (i = 1; i <= length($0); i++) { c = substr($0, i, 1)
           if (c == "{" || c == "[") d++
           else if (c == "}" || c == "]") { if (--d < 0) bad = 1; if (d == 0) closed = NR } } }
       END { exit !(NR > 0 && !bad && d == 0 && closed == NR) }' /work/init.json
}
if [ -e /work/attempted ] && grep -q '"token": "' /work/init.json 2>/dev/null && complete; then
  echo "keeping the tokens an earlier try in this pod got"
  exit 0
fi
[ -e /work/attempted ] && touch /work/was-minting
touch /work/attempted
seshi admin init --json --owner "$BOOTSTRAP_OWNER" --set "store.url=$STORE_URL" >/work/init.json 2>/work/init.err
code=$?
[ "$code" -eq 0 ] && exit 0
# Exit 3: seshi could not start (its config, or a bucket it could not reach or was refused by),
# so it made no token. The next try is a first try again, not one that follows a mint.
if [ "$code" -eq 3 ]; then
  rm -f /work/attempted
  cat /work/init.err >&2
  exit "$code"
fi
if grep -q 'already set up' /work/init.err; then
  if [ -e /work/was-minting ]; then
    echo "An earlier attempt made the store's first tokens but never saved them, so they are lost." >&2
    {{- include "seshi.bootstrapRecovery" (dict "root" . "lost" "both") | nindent 4 }}
    exit 1
  fi
  echo "the store already has an admin, made outside this release; {{ include "seshi.bootstrapSecretName" . }} is not written"
  touch /work/already
  exit 0
fi
cat /work/init.err >&2
exit "$code"
{{- end }}

{{/* Step 3: keep the tokens in the Secret, and record that it is done. */}}
{{- define "seshi.bootstrapSave" -}}
{{ include "seshi.bootstrapLib" . }}
[ -e /work/done ] && exit 0
if [ -e /work/already ]; then
  set_status already-initialized || exit 1
  exit 0
fi
token() { sed -n "/\"$1\": {/,/}/s/^ *\"token\": \"\([A-Za-z0-9_-]*\)\".*/\1/p" /work/init.json; }
admin="$(token admin)"
org="$(token org_key)"
if [ -z "$admin" ] && [ -z "$org" ]; then
  echo "seshi admin init gave no token" >&2
  exit 1
fi
b64() { printf '%s' "$1" | base64 | tr -d '\n'; }
data=""
expect=""
add() { # add <key> <value>: into the Secret, and into what an existing one must hold
  [ -n "$2" ] || return 0
  data="$data${data:+,}\"$1\":\"$(b64 "$2")\""
  expect="$expect $1=$(b64 "$2")"
}
if [ -n "$admin" ]; then
  add admin-token "$admin"
  add admin-owner "$BOOTSTRAP_OWNER"
fi
add org-key "$org"
note=""
if [ -z "$admin" ] && [ -e /work/was-minting ]; then note=admin-token-lost; fi
cat >/work/secret.json <<JSON
{"apiVersion":"v1","kind":"Secret","type":"Opaque","metadata":{"name":"$secret","annotations":{"seshi.dosu.ai/store":"$store","seshi.dosu.ai/bootstrap":"$note"},"labels":{"app.kubernetes.io/instance":{{ .Release.Name | quote }},"app.kubernetes.io/component":"bootstrap"}},"data":{$data}}
JSON
# Is the Secret in /work/answer.json exactly the one this step would make: the same store, the
# same note, and the same data, key for key? The API pretty-prints, with .data at two spaces.
same_secret() {
  [ "$(answer_store)" = "$store" ] && [ "$(answer_note)" = "$note" ] || return 1
  got="$(sed -n '/^  "data": {/,/^  }/p' /work/answer.json | grep -o '"[^"]*": *"[^"]*"' |
    sed 's/": *"/=/; s/"//g' | LC_ALL=C sort)"
  want="$(printf '%s\n' $expect | LC_ALL=C sort)"
  [ "$got" = "$want" ]
}
saved=""
for _ in $(seq 1 30); do
  code="$(kube POST secrets /work/secret.json)"
  case "$code" in
    201) saved=yes; break ;;
    409)
      # Made already: by this step's own earlier try, whose answer was lost, or by someone else.
      code="$(kube GET "secrets/$secret")"
      if [ "$code" = 200 ] && same_secret; then saved=yes; break; fi
      [ "$code" = 200 ] && { echo "$secret appeared during the bootstrap with other contents" >&2; exit 1; }
      ;;
  esac
  echo "saving $secret: the API answered $code; retrying" >&2
  sleep 2
done
if [ -z "$saved" ]; then
  echo "could not save $secret; the Job retries this step in the same pod, which keeps the tokens in memory" >&2
  exit 1
fi
echo "saved the first tokens in $secret"
if [ "$note" = admin-token-lost ]; then
  set_status admin-token-lost || true
  echo "An earlier attempt made the store's first admin token but never saved it; $secret holds only the org key." >&2
  {{- include "seshi.bootstrapRecovery" (dict "root" . "lost" "admin") | nindent 2 }}
  exit 1
fi
set_status initialized || exit 1
{{- end }}
