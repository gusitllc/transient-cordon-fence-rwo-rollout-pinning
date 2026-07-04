# Open-Source Application Mapping

This note shows how the reference mechanism maps onto a small, self-contained open-source tool and sketches how it would attach to a real deployment on a managed Kubernetes service (e.g. AKS). Nothing here depends on the proprietary Luca Express codebase; it is a clean-room description.

## The tool: `cordon-fence`

A single-purpose deploy wrapper — installable as a CLI or importable as a library — that erects a transient volume-holder fence around a Recreate rollout. It has three public entry points, mirroring `src/core.js`:

- `discoverHolder(client)` → the live holder node name (`spec.nodeName` of a running Deployment pod, selected with `app=<name>,pod-template-hash`).
- `pinToVolumeHolder(client, opts)` → cordons non-holder pool nodes, returns an ownership ledger `{ holder, cordoned[], skipped[] }`.
- `deployWithCordonFence(client, opts)` → the full discover → fence → set-image → cold-pull-tolerant-wait → conditional-rollback → exit-safe-release choreography, with a `try/finally` standing in for the shell `trap`.

In the reference, `client` is an injectable interface with a handful of read/write methods (`runningGatewayPods`, `gatewayPoolNodes`, `isUnschedulable`, `cordon`, `uncordon`, `setImageRecreate`, `pods`). The in-memory `FakeCluster` implements it for offline demonstration and tests. A production adapter would implement the same interface over a real cluster.

## Real-cluster adapter

Two viable adapters, both keeping the core logic untouched:

**(1) `kubectl` shell-out adapter.** Each interface method maps to one `kubectl` call, exactly as the production shell does:

| Interface method | `kubectl` equivalent |
|---|---|
| `runningGatewayPods()` | `kubectl get pods -l app=<name>,pod-template-hash --field-selector=status.phase=Running -o jsonpath=…` |
| `gatewayPoolNodes()` | `kubectl get nodes -l <pool-selector> -o jsonpath='{.items[*].metadata.name}'` |
| `isUnschedulable(n)` | `kubectl get node <n> -o jsonpath='{.spec.unschedulable}'` |
| `cordon(n)` / `uncordon(n)` | `kubectl cordon <n>` / `kubectl uncordon <n>` |
| `setImageRecreate(t)` | `kubectl set image deployment/<name> …` (Deployment strategy is Recreate) |
| pod status polling | `kubectl get deploy … -o jsonpath` for replica counts; `kubectl get pods … -o jsonpath` for waiting reasons |

**(2) Kubernetes client-library adapter.** The same methods over the official client (CoreV1 `listNamespacedPod`, `listNode`, `patchNode` to set `spec.unschedulable`, AppsV1 `patchNamespacedDeployment` for the image). This is preferable for a long-running controller because it avoids process spawns and can watch instead of poll.

## AKS / managed-Kubernetes deployment sketch

A minimal deployment on AKS (or any managed cluster) looks like:

1. **Workload prerequisite.** The target Deployment uses `strategy.type: Recreate` and mounts an RWO PVC; its pods carry a stable `app` label (and, being a Deployment, the automatic `pod-template-hash`). A node pool is labeled for the workload (e.g. `workload=gateway`), sized ≥ 2 nodes so the fence is meaningful.

2. **Where the tool runs.** Either (a) as a step in the deploy pipeline (CI runner or an operator's shell) that shells out via the `kubectl` adapter, with credentials from the pipeline's short-lived cluster identity; or (b) as an in-cluster controller Deployment with a ServiceAccount bound to a Role granting `get`/`list` on pods and deployments and `get`/`patch` on nodes (cordon requires node patch). Least-privilege: no secret access, no cross-namespace scope beyond the workload's namespace and cluster-scoped node read/patch.

3. **Invocation.** `cordon-fence deploy --deployment <name> --namespace <ns> --pool-selector workload=gateway --image <repo>:<tag>`. The tool discovers the holder, fences the pool, sets the image, waits with a pull-sized timeout, conditionally rolls back, and releases on exit.

4. **Tuning.** Rollout deadline, poll cadence, and rollback deadline are flags/env (the reference marks the empirically-tuned production values as withheld). On AKS with large images and cold nodes, the deadline should exceed the observed cold-pull time; a companion image-prepull DaemonSet warms the image before fencing so the pull happens while the old pod still serves.

5. **Observability.** The tool emits the ledger (`cordoned`/`skipped`), the discovered holder, and the classified outcome, so an operator can see exactly which nodes were fenced and confirm all were released.

## Testing

The bundled `example.js` is the acceptance suite: it runs four scenarios (baseline Multi-Attach, fenced success, ownership-aware skip, real-failure-rollback and timeout-safe-release) with runtime assertions, entirely offline and dependency-free (`node example.js`). A real adapter is validated by pointing the same scenarios at a kind/minikube cluster with an RWO volume and a two-node pool.