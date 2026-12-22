# Kubernetes reference deployment

Use Kubernetes 1.29+ with native sidecars, ingress-nginx and a durable StorageClass. Read the [container guide](../README.md) for image builds, PostgreSQL, journal settings and recovery.

[app.yaml](app.yaml) defines a two-pod StatefulSet, HTTP and headless Services, a disruption budget (`minAvailable: 1`) and an ingress NetworkPolicy. [ingress.yaml](ingress.yaml) routes HTTPS by client address, disables access logs and limits bodies to 1 MiB except streamed shared-list parts (8 MiB).

## Install

1. Provision PostgreSQL separately. Startup migrations require write and schema privileges. Replicas migrate under a lock.
2. Replace the hostnames, TLS Secret reference, image, StorageClass and resource limits in the manifests. Build the image with the site's `TREE_DEPTH` and config. Prepare the TLS certificate and Secret (`petitions-tls` by default).
3. Store credentials outside the checkout in `/etc/petitions/kubernetes.env`. `openssl rand -hex 32` generates a Valkey password suitable for the URL and ACL. The manifest supplies `SCRATCH_VALKEY_URL` and `SCRATCH_NODE_ADDRESS`.

```dotenv
DATABASE_URL=postgres://petitions:…@main-rw:5432/petitions
SCRATCH_VALKEY_PASSWORD=…
SERVER_SECRET=…
SMTP_URL=smtps://…
MAIL_FROM=Petitions <petitions@example.org>
```

4. From this directory in the deployment namespace, run the following commands.

```sh
kubectl create secret generic petitions --from-env-file=/etc/petitions/kubernetes.env
kubectl create configmap petitions-site --from-file=site.ts=/etc/petitions/site.ts
kubectl apply -f app.yaml -f ingress.yaml
kubectl rollout status statefulset/petitions-node
```

## Nodes and scaling

Each app listens on 3000 and uses a private Valkey at `127.0.0.1:6379` with a 20 GiB claim.

Each pod registers its stable link name in main, e.g. `petitions-node-0.petitions-nodes:3001`. The headless Service includes unready pods. The NetworkPolicy allows only app pods to reach the [node link](../README.md#the-link-between-servers). Ingress routes only HTTP.

Scale manually with `kubectl scale statefulset/petitions-node --replicas=N`. New pods receive shards and copies automatically. [Scale-down](#shutdown) removes the highest ordinal first. There are 18 shards and at most 18 owners.

The manifest sets `SCRATCH_COPIES=2`. See [copies](../README.md#copies-of-each-shard).

## Connections

- Budget `MAIN_POOL_MAX` (5) plus 3 separate lock connections to main per pod. `PUBLIC_POOL_MAX` (5) also uses main by default. Budget 13 per pod at peak scale, plus draining pods, backups and operators. Adjust `max_connections` or the pools before rollout.
- Each pod uses one local Valkey connection. Forwarded requests hold main transactions until the owner answers or times out. Peers pause calls after three failures.

## Read replica

Set `PUBLIC_DATABASE_URL` in the Secret. Follow the [standby and grant requirements](../README.md#read-replica). Main waits for every named standby to apply writes before acknowledgement.

## Shutdown

The 90-second termination grace period covers a 5-second `preStop` pause during endpoint removal, up to 60 seconds for [shard handover](../README.md#nodes-joining-and-leaving) after SIGTERM and `SHUTDOWN_GRACE_SECONDS=25` for shutdown. Readiness fails, HTTP stops, requests and the scheduler drain, connections close, then Valkey stops. Browsers retry interrupted acceptances.

With fewer remaining nodes than required copies, a pod may exit at the deadline with reduced redundancy. Claims survive scale-down and deletion (`Retain`).

## Network and credentials

With `TRUST_PROXY=1` the app accepts the last `X-Forwarded-For` address from private or loopback peers for per-replica rate limits, including IPv6 /48 limits. Behind a load balancer, set `externalTrafficPolicy: Local` on the ingress controller's Service or use the PROXY protocol. Otherwise all clients share one address and one limit. Scaling can reset minute and daily counts.

Pods disable service account tokens. The app reads the `petitions` Secret. The journal receives only `SCRATCH_VALKEY_PASSWORD`. The supplied NetworkPolicy covers ingress only. The node link authenticates calls without encrypting them.

The Ingress turns off access logs only. The controller's error log records client addresses and request lines. Set `error-log-level: crit` in its ConfigMap.

## The repair and discard commands

Run [reconciliation and discard](../README.md#after-restoring-main-or-losing-a-node-for-good) inside an app pod with link access and `SERVER_SECRET`. The image has [Node commands](../README.md#running-the-commands) only. Start with the read-only check.

```sh
kubectl exec petitions-node-0 -c app -- node apps/server/src/cli/scratch-reconcile-cli.ts
```

## Verify on the target storage

Use a disposable namespace and database with the intended StorageClass and placement.

1. With one pod, check `pnpm scratch:status` and `/readyz/intake`. Kubernetes uses `/healthz` for startup and liveness and `/readyz` for traffic. Neither detects a stopped journal: watch `/readyz/intake` on each pod and delete a pod that keeps failing it.
2. Scale to three pods with `SCRATCH_COPIES=3`. Check separate hosts, bound claims, three copies per shard and clearance of `scratch-copies-missing`.
3. Keep a pod unavailable for over 30 seconds and verify takeover and continued signing. Test a normal scale-down separately. Time departure, check registry status and verify claim retention. Allow for a drain timeout with only two remaining pods.
4. Run `pnpm bench:scratch` and `pnpm bench:scratch-signing` against disposable storage. Check throughput, local and forwarded latency, one and two extra copies, shutdown grace and the uniform response floor.

## Backups

Back up main, each journal volume and `SERVER_SECRET`. See [recovery](../README.md#initialization-and-recovery).
