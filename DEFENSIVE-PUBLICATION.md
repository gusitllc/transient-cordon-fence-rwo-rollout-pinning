# Transient Cordon-Fence Pinning of Recreate Rollouts to the ReadWriteOnce-Volume-Holder Node

### A deploy-time, reversible admission fence derived from live volume-attachment state that makes a Multi-Attach deadlock structurally impossible during a Recreate rollout of a single-attach-volume workload

| | |
|---|---|
| **Document type** | Technical Defensive Publication (public prior art) |
| **Title** | Transient Cordon-Fence Pinning of Recreate Rollouts to the ReadWriteOnce-Volume-Holder Node |
| **Author** | Gustavo Assuncao, PhD |
| **Publisher** | Gus IT LLC (Florida, USA) |
| **Publication date** | 2026-07-03 |
| **Version** | 1.0 |
| **Classification** | Public |
| **License** | AGPL-3.0-or-later + commercial (dual-licensed; commercial terms from Gus IT LLC, contact gus@gusit.de) |
| **Deposit channel** | Public Git repository + defensive-publication archive (timestamped) |
| **Field** | Deploy / continuous-delivery orchestration; stateful-workload scheduling |

## Abstract

This document establishes public, dated prior art over a deployment-orchestration mechanism that eliminates the ReadWriteOnce (RWO) "Multi-Attach" deadlock during a Recreate-strategy rollout of a Kubernetes workload that mounts a single-attach persistent volume. At deploy time, the mechanism **discovers the volume-holder node** from the running pod's `spec.nodeName`, then **cordons every other node in the workload's scheduling pool for the rollout window only**, so the replacement pod can schedule onto exactly one node — the holder — making Multi-Attach structurally impossible rather than merely unlikely. Bookkeeping is **ownership-aware**: only nodes this run cordoned are recorded in a ledger; nodes already cordoned by others are skipped and left untouched; and an exit trap reverses **only self-cordoned nodes**, firing on success, real failure, rollback, timeout, or operator interrupt. The fence is **deliberately held through failure rollback** because the rollback pod mounts the same volume, and is **safely released after `set-image` even on a timeout** because a pod, once scheduled, is bound to its node and cannot migrate. This disclosure provides an enabling description, four figures, a data model, a worked example, a prior-art delta, one independent claim with sixteen dependent claims, and a clean-room, dependency-free, offline-runnable Node.js reference implementation. It is published so that the described mechanism and its obvious variants remain free for public practice and cannot be exclusively appropriated by a later patent.

---

## 1. Executive Summary

### 1.1 Thesis

A large class of production workloads mounts a **ReadWriteOnce (RWO)** persistent volume — a volume that the storage layer will attach to **at most one node at a time**. Databases, single-writer caches, upload/overlay directories, and gateway state directories are common examples. Such workloads are frequently deployed with the **Recreate** update strategy (terminate the old pod, then create the new one) precisely because two pods must never hold the RWO volume simultaneously.

Recreate plus RWO hides a sharp edge. When the old pod is torn down, the volume attachment is free to move. The scheduler, seeing an empty slot, may place the **replacement pod on a different node** than the one to which the volume is still (or was last) attached. The storage layer then refuses the second attachment; the replacement pod is stuck in `ContainerCreating` with a **`Multi-Attach error`** and never starts. For a public-facing service this is a hard outage: the old pod is gone and the new pod cannot come up. The standard human recovery is to notice the wedged pod, identify the node that holds the volume, cordon the wrong node(s), delete and reschedule the pod so it lands on the right node, then uncordon. This is slow, manual, and error-prone under incident pressure.

**The mechanism disclosed here converts that manual recovery into a deterministic, deploy-time, reversible pre-condition.** Before the rollout is triggered, it reads the live volume-holder node directly from the running pod's `spec.nodeName`, and **cordons every other node in the workload's scheduling pool**. With only one schedulable node in the pool — the holder — the Recreate replacement pod has exactly one place it can land. Multi-Attach becomes **impossible by construction**, not improbable. The moment the rollout window closes (by any exit path), the fence is reversed.

### 1.2 What makes it different

The novelty is the use of **`cordon` as a transient, reversible admission fence that is derived at deploy time from live volume-attachment state**, together with the exit-safe choreography around it. Existing answers are *static* and change the workload's steady state: pinning the pod with `nodeAffinity`/`nodeSelector` to a fixed node (brittle, defeats rescheduling, wrong when the volume later moves), or migrating the volume to ReadWriteMany (a storage-class change with cost, consistency, and blast-radius implications). No mainstream deploy tool implements the specific **discover → fence → deploy → conditionally-release** choreography, and none couples it with (a) ownership-aware cordon bookkeeping that never disturbs foreign cordons, (b) a fence deliberately held across rollback, and (c) an encoded proof that releasing the fence after `set-image` is safe because a scheduled pod is node-bound.

### 1.3 Contributions

1. **Live-state fence derivation.** The scheduling constraint is computed from authoritative runtime state (`spec.nodeName` of the running pod) at the instant of deploy, not from static manifest configuration.
2. **Transient reversible admission fence via `cordon`.** The fence exists only for the rollout window and is reversed on every exit path, so the pool returns to its normal multi-node scheduling posture immediately after.
3. **Ownership-aware cordon ledger.** A per-run ledger records only nodes this run cordoned; nodes already unschedulable are skipped and never reversed, so the mechanism composes safely with concurrent drains, other deploys, and unrelated operator actions without a shared global lock.
4. **Fence-through-rollback invariant.** The fence is held while an automatic rollback runs, because the rollback pod mounts the same RWO volume and would itself Multi-Attach if any other node were open.
5. **Encoded safe-release proof.** The mechanism releases the fence after `set-image` even on a timeout, justified by the invariant that a scheduled pod is bound to its node and un-cordoning other nodes cannot migrate it.
6. **Cold-pull-tolerant coupling.** The fence integrates with a rollout wait that distinguishes a slow image pull (progress) from a real failure signal, so the fence is neither released prematurely nor held indefinitely.

---

## 2. Problem and the Inadequacy of Prior Art

### 2.1 The failure mode in precise terms

Consider a Deployment `D` with `strategy.type = Recreate`, whose pod template mounts a PersistentVolumeClaim `V` with `accessMode = ReadWriteOnce`. Let the scheduling pool be the set of nodes `N` matching the workload's node selector (for example `workload=gateway`). At steady state, one pod `p_old` of `D` runs on node `h ∈ N`, and the storage layer holds a `VolumeAttachment` binding `V` to `h`.

A rollout (`set image`, config change, or template edit) proceeds under Recreate as:

1. Delete `p_old` on `h`. The pod terminates; the CSI/attach layer begins (but may not finish, and is not required to finish) detaching `V` from `h`.
2. Create replacement `p_new`. The scheduler filters and scores nodes in `N` and binds `p_new` to some node `h' ∈ N`.
3. Kubelet on `h'` requests attachment of `V`. If `h' ≠ h` and `V` is still attached to `h` (detach lag is common and can span minutes), the attach is rejected: **`Multi-Attach error for volume "V" — Volume is already exclusively attached to one node and can't be attached to another`**. `p_new` sits in `ContainerCreating` and never becomes `Ready`.

Because Recreate has already removed `p_old`, there is no serving pod. The service is down until an operator intervenes. The probability of hitting this is not small: any scheduler tie-break, node cordon/uncordon churn, resource pressure, or simple scoring difference can send `p_new` to `h' ≠ h`. On small pools (2–3 nodes) it is a coin-flip that recurs.

### 2.2 Why the standard answers are inadequate

**(a) Static `nodeAffinity` / `nodeSelector` to a fixed node.** Nailing the pod template to node `h` permanently prevents Multi-Attach only while the volume stays on `h`. But RWO volumes legitimately move: a node drain, a hardware failure, or a maintenance reboot detaches `V` and re-attaches it elsewhere. A hard affinity to a now-dead node makes the pod *unschedulable forever* — trading a transient outage for a permanent one. Static affinity also defeats the scheduler's job of rebalancing and requires a template edit (and a redeploy) whenever the volume moves. It is the wrong tool because the constraint is **temporal and situational**, not a property of the workload.

**(b) Migrate to ReadWriteMany (RWX).** Switching `V` to an RWX storage class allows multi-node attachment and sidesteps the deadlock. But RWX is a different storage substrate (NFS, CephFS, Azure Files, etc.) with different performance, consistency, cost, and operational characteristics. Many single-writer workloads are *correct only* under single-attach semantics; RWX would permit two writers and introduce data races the RWO choice was made to prevent. This is a heavyweight architecture change to solve a deploy-window scheduling problem.

**(c) Pod anti-churn / pre-stop detach hooks.** Adding a `preStop` hook or a longer termination grace period to encourage a clean detach reduces but does not eliminate the race; detach can still lag the new pod's scheduling. It also lengthens every rollout and does nothing to constrain *where* the replacement lands.

**(d) Manual recovery.** The de-facto answer in practice: an operator watches the wedged pod, finds the holder, cordons the wrong nodes, deletes/reschedules, and uncordons. This works, but it is reactive (the outage has already begun), manual, and unsafe under stress (it is easy to cordon or uncordon the wrong node, or to leave a node cordoned after the incident).

**(e) Deploy tools (Helm, Argo Rollouts, Flux, Spinnaker, `kubectl rollout`).** None of these tools, in their standard operation, reads the live volume-holder node and installs a transient scheduling fence around a Recreate rollout. They treat scheduling as the scheduler's concern and leave the RWO/Recreate interaction to the operator.

### 2.3 The gap this disclosure fills

What is missing across all of the above is a mechanism that (i) treats the anti-Multi-Attach constraint as **transient** — present only for the rollout window — and (ii) derives it from **live volume state** at deploy time rather than static configuration, and (iii) reverses it **safely and completely** afterward without disturbing unrelated cluster state. That is precisely the mechanism disclosed here.

---

## 3. The Mechanism in Detail

### 3.1 Overview of the choreography

The mechanism wraps a Recreate rollout in five ordered phases. Phases are ordered so that the fence exists *before* the replacement pod can be scheduled, and is reversed *after* the pod is irrevocably bound.

```mermaid
flowchart TD
    A[Deploy invoked with target version] --> B[Discover RWO-volume-holder node<br/>from running pod spec.nodeName]
    B --> C{Holder found?}
    C -- no --> C2[Warn: proceed WITHOUT a pin<br/>fence cannot be derived safely]
    C -- yes --> D[Enumerate scheduling-pool nodes]
    D --> E[For each non-holder node]
    E --> F{Already cordoned<br/>by someone else?}
    F -- yes --> G[Skip: leave as-is<br/>do NOT add to ledger]
    F -- no --> H[Cordon node<br/>record in ownership ledger]
    G --> I
    H --> I[Fence up: only the holder is schedulable]
    I --> J[set image — Recreate replacement pod]
    J --> K[Replacement bound to holder node<br/>Multi-Attach impossible]
    K --> L[Cold-pull-tolerant rollout wait]
    L --> M{Outcome}
    M -- complete --> N[Success]
    M -- real failure --> O[Rollback WHILE fence held]
    M -- timeout, no failure --> P[Leave pod; do NOT rollback]
    N --> Z[Exit trap: uncordon ONLY ledger nodes]
    O --> Z
    P --> Z
    C2 --> Z
    Z --> ZZ[Pool restored to normal scheduling]
```

### 3.2 Phase 1 — Discover the volume-holder node from live state

The holder is not read from configuration. It is read from the **running pod's own scheduling record**: the `spec.nodeName` of a `Running` pod of the Deployment. This field is authoritative — a pod's `spec.nodeName` is set by the scheduler at bind time and is exactly the node on which the pod (and therefore its mounted RWO volume) currently lives. Reading it answers "where is the volume right now?" without querying the storage layer.

Two selection subtleties matter for correctness:

- **Deployment-pod scoping.** The pod set must be restricted to the Deployment's *own* pods. In real clusters, other objects (for example a data-migration Job) may share the workload's `app` label. Selecting on `app=<name>` alone risks reading the `spec.nodeName` of a Job pod, which could point at the wrong node and *manufacture* the exact Multi-Attach the mechanism exists to prevent. The mechanism therefore additionally requires the presence of the `pod-template-hash` label — a label Kubernetes adds to every Deployment/ReplicaSet pod and never to Job pods. Requiring the bare key ("label exists") scopes the selection to Deployment pods regardless of how other manifests are authored.
- **Phase filtering.** Only `Running` pods are considered, so a terminating or pending pod does not mislead discovery.

If no running Deployment pod exists (a cold cluster, an already-down service), the holder cannot be derived. The mechanism then **declines to fence** and proceeds without a pin, emitting a warning — it never guesses a holder, because a wrong guess would cordon away the correct node.

```mermaid
sequenceDiagram
    participant Deploy as Deploy Orchestrator
    participant API as Cluster API
    participant Store as Storage Layer (RWO)
    Deploy->>API: list pods (app=gw, pod-template-hash exists, phase=Running)
    API-->>Deploy: items[0].spec.nodeName = h
    Note over Deploy: h is the live volume holder<br/>(where the RWO volume is attached now)
    Deploy->>API: list nodes (pool selector)
    API-->>Deploy: {h, n1, n2, ...}
    loop each non-holder node ni
        Deploy->>API: get ni.spec.unschedulable
        alt already unschedulable
            Note over Deploy: skip — foreign cordon, leave as-is
        else schedulable
            Deploy->>API: cordon ni
            Note over Deploy: append ni to ownership ledger
        end
    end
    Note over Deploy,Store: fence up — only h is schedulable
```

### 3.3 Phase 2 — Erect the transient fence with ownership-aware bookkeeping

For each node in the pool other than the holder, the mechanism cordons it (sets `spec.unschedulable = true`), which instructs the scheduler to place **no new pods** there while leaving existing pods running. The result is a pool with exactly one schedulable member: the holder.

The bookkeeping is the subtle, load-bearing part:

- **Ledger of self-cordoned nodes.** The mechanism maintains a per-run list of the nodes *it* cordoned. Only these will ever be reversed.
- **Skip foreign cordons.** Before cordoning, it checks each node's current `unschedulable` state. A node already cordoned (by a concurrent drain, another deploy, or an operator) is **left exactly as found and is not added to the ledger**. This is what lets the mechanism run without a global lock and without stepping on unrelated cluster operations: the node's own `unschedulable` bit is the only coordination state, and each actor owns only what it set.
- **No-op when the pool is already singular.** If the holder is the only pool node, nothing is cordoned and the ledger is empty.

This ownership discipline guarantees a crucial safety property: **the mechanism can never un-cordon a node it did not cordon.** If two deploys of different workloads run concurrently and both cordon node `n2` (because `n2` is a non-holder for both), each records `n2` in its own ledger and each reverses its own cordon; the node returns to schedulable only after both have released, and neither reverses a cordon it did not own beyond its own action. (In practice a node cordoned by A is seen as "already cordoned" by B and skipped, so only A owns it — the ledger discipline is exact.)

### 3.4 Phase 3 — Rollout under the fence

With the fence up, the rollout is triggered (`set image`, or an equivalent template update that Recreate honors). Recreate deletes the old pod and creates the replacement. Because the pool has exactly one schedulable node, the scheduler binds the replacement to the holder. **The instant that bind occurs, the replacement's `spec.nodeName` is the holder** — the pod is now node-bound. The RWO volume, already attached to (or detaching-then-reattaching on) the holder, attaches cleanly. Multi-Attach cannot occur because there is no other node the pod could have gone to.

### 3.5 Phase 4 — Cold-pull-tolerant wait and conditional rollback

The mechanism then waits for the rollout to converge. The wait is **cold-pull tolerant**: it polls Deployment/pod status and classifies the outcome into three cases, never treating slowness as failure.

- **Complete** — updated replicas == available replicas == desired. Success.
- **Real failure** — the new pod exhibits a *genuine* failure waiting-reason: `ImagePullBackOff`, `InvalidImageName`, `CreateContainerConfigError`, or `CrashLoopBackOff`. A pod that is merely `Pending`, `ContainerCreating`, or `Pulling` is **progress, not failure** — this distinction is essential on infrastructure where a large image cold-pulls for many minutes, and it prevents the well-known "false rollback on a long cold pull" antipattern.
- **Timeout with no failure signal** — the deadline elapsed but no real failure appeared; the pod is most likely still pulling. The mechanism does **not** roll back here.

```mermaid
stateDiagram-v2
    [*] --> Waiting
    Waiting --> Complete: updated==available==desired
    Waiting --> RealFailure: ImagePullBackOff / CrashLoopBackOff /\nInvalidImageName / CreateContainerConfigError
    Waiting --> TimeoutNoFailure: deadline elapsed,\nno failure reason
    Waiting --> Waiting: Pending / ContainerCreating / Pulling\n(progress — keep waiting)
    Complete --> Release
    RealFailure --> Rollback: fence STILL HELD
    Rollback --> Release
    TimeoutNoFailure --> Release: safe — pod already node-bound
    Release --> [*]
```

**Fence-through-rollback.** When a real failure is detected and automatic rollback is enabled, the rollback is performed **while the fence is still up**. This is deliberate: the rollback recreates a pod from the previous revision, and that pod mounts the *same* RWO volume. If the fence were released first, the rollback pod could schedule onto another node and Multi-Attach — reproducing the very deadlock inside the recovery path. Holding the fence guarantees the rollback pod also lands on the holder.

### 3.6 Phase 5 — Exit-safe conditional release

An exit trap (registered for normal exit, interrupt, and terminate signals) reverses **only the ledger's nodes**, on every exit path — success, real-failure-then-rollback, timeout, or operator Ctrl-C. Because it consults the ledger, it never disturbs foreign cordons, and because it runs from the trap it cannot be skipped by an early exit or a broken pipe. A companion watchdog (out of scope for this mechanism but complementary) provides a backstop for the separate maintenance-page concern.

**Why releasing after `set-image` is safe — the encoded proof.** On the timeout path the pod may still be `ContainerCreating` (pulling) when the fence is released. This is safe, and the mechanism documents *why*: `set-image` has already run, so the replacement pod is **already bound** to the holder node (`spec.nodeName = h`). Un-cordoning other nodes changes only *future* scheduling decisions; it **cannot migrate an already-bound pod**. A bound pod stays on its node until it is deleted. Therefore releasing the fence at exit cannot cause the still-pulling pod to move to a wrong node. The pin would only be needed again if the pod were later *deleted and rescheduled*, at which point the *next* deploy re-derives and re-erects the fence. Leaving nodes cordoned indefinitely past exit would be the strictly worse failure (it strands pool capacity), so conditional release on exit is correct.

This is the crux of the choreography's correctness: **the fence must exist across the scheduling decision, and only across it.** Before `set-image` the fence is mandatory (it constrains where the pod lands); after `set-image` the fence is optional for that pod (it is already bound) but must be reversed to restore the pool. The mechanism holds the fence exactly across the bind and releases it thereafter — with the single exception of holding it through a rollback, which introduces a *new* scheduling decision that must also be fenced.

---

## 4. Data Model

The mechanism is intentionally lightweight and holds almost all of its state in the running cluster; its only private state is the per-run ownership ledger. The relevant entities and fields:

| Entity | Field / attribute | Role in the mechanism |
|---|---|---|
| Deployment `D` | `metadata.generation`, `status.observedGeneration` | Rollout-progress reconciliation (has the controller observed the new spec). |
| Deployment `D` | `spec.replicas`, `status.updatedReplicas`, `status.availableReplicas` | Rollout-complete predicate: `updated == available == desired`. |
| Pod (Deployment-owned) | `metadata.labels[app]`, `metadata.labels[pod-template-hash]` | Selection scope; requiring `pod-template-hash` excludes Job pods sharing the `app` label. |
| Pod (Deployment-owned) | `status.phase` | Discovery filters to `Running` pods. |
| Pod (Deployment-owned) | `spec.nodeName` | **Live holder identity** — the node to which the RWO volume is attached. |
| Pod (new revision) | `status.containerStatuses[*].state.waiting.reason` | Real-failure classification (`ImagePullBackOff` / `CrashLoopBackOff` / `InvalidImageName` / `CreateContainerConfigError`). |
| Node | `metadata.labels` (pool selector, e.g. `workload=gateway`) | Enumerates the scheduling pool. |
| Node | `spec.unschedulable` | The cordon fence bit; read to skip foreign cordons, written to fence, cleared to release. |
| PersistentVolumeClaim `V` | `spec.accessModes = [ReadWriteOnce]` | The single-attach constraint that makes the fence necessary. |
| **Ownership ledger** (per-run, private) | `cordoned: string[]` | Nodes THIS run cordoned; the only nodes the exit trap will reverse. |
| **Ownership ledger** | `skipped: string[]` | Non-holder nodes found already cordoned; recorded for audit, never reversed. |
| **Ownership ledger** | `holder: string \| null` | The discovered holder; `null` means "no pin" (declined). |
| Tuning constants | rollout timeout, poll cadence, rollback timeout, maintenance TTL headroom | **[WITHHELD — trade secret]** empirically-tuned to the on-prem cold-pull profile. |

The state transitions of a single pool node under the mechanism:

```mermaid
stateDiagram-v2
    [*] --> Schedulable
    Schedulable --> SelfCordoned: this run cordons\n(append to ledger)
    Schedulable --> ForeignCordoned: observed already\nunschedulable (skip)
    SelfCordoned --> Schedulable: exit trap uncordons\n(ledger reversal)
    ForeignCordoned --> ForeignCordoned: left untouched\n(never in our ledger)
    Schedulable --> Holder: is the volume holder\n(never cordoned)
    Holder --> Holder: replacement pod binds here
```

---

## 5. Worked Example

Consider a three-node gateway pool `{moc-a, moc-b, moc-c}` labeled `workload=gateway`. A single gateway pod runs on **moc-b**, mounting an RWO volume `luca-gateway-data` currently attached to moc-b. A deploy of a new image revision is invoked.

**Baseline without the fence.** Recreate deletes the moc-b pod. The scheduler, filtering all three schedulable nodes, scores moc-a highest and binds the replacement there. Kubelet on moc-a requests the volume; the storage layer still holds it on moc-b (detach lag). Result: `Multi-Attach error`, pod stuck `ContainerCreating`, site 503. (The reference implementation reproduces this exactly: the replacement lands on `moc-a` with `waitingReason = Multi-Attach`.)

**With the fence.**
1. Discovery reads `items[0].spec.nodeName = moc-b`.
2. The pool is `{moc-a, moc-b, moc-c}`. moc-b is the holder → skipped. moc-a and moc-c are schedulable → cordoned; the ledger becomes `[moc-a, moc-c]`.
3. `set image` runs. Recreate deletes the moc-b pod and creates the replacement. The only schedulable pool node is moc-b, so the replacement binds to **moc-b**. The volume attaches cleanly. No Multi-Attach.
4. The wait polls; the pod reaches `Running`; the rollout is complete.
5. The exit trap uncordons `[moc-a, moc-c]`. The pool is back to three schedulable nodes.

**Ownership-aware variant.** Suppose moc-c was already cordoned for a maintenance reboot by an unrelated operator before the deploy. Discovery still yields moc-b. The mechanism cordons moc-a (ledger `[moc-a]`) and, seeing moc-c already `unschedulable`, **skips** it (recorded in `skipped`, not in the ledger). On exit it uncordons only moc-a; **moc-c remains cordoned**, exactly as the maintenance operator left it. The mechanism composed with a foreign operation without a lock and without corrupting its state.

**Real-failure variant.** The new image is broken and the pod on moc-b enters `CrashLoopBackOff`. The wait classifies this as a real failure. The mechanism rolls back to the previous revision **while moc-a and moc-c are still cordoned**, so the rollback pod also lands on moc-b and comes up cleanly. Only after the rollback completes does the exit trap uncordon moc-a and moc-c.

**Timeout variant.** The new image is enormous and cold-pulls for longer than the deadline. The pod is `ContainerCreating` (pulling) when the deadline elapses; no failure reason is present. The mechanism reports a timeout, **does not roll back** (silence is not failure; a rollback would itself deadlock on the volume), and the exit trap uncordons moc-a and moc-c. This is safe because `set image` already bound the still-pulling pod to moc-b; releasing the fence cannot move it. The pull completes later on moc-b.

---

## 6. Prior-Art Delta

The mechanism automates a *known manual recovery* (cordon-the-wrong-nodes-and-reschedule), so its novelty is moderate and lies in the specific composition and its correctness properties rather than in inventing cordon or RWO semantics. The delta against the closest prior approaches:

| Prior approach | What it does | What it lacks vs. this mechanism |
|---|---|---|
| Static `nodeAffinity`/`nodeSelector` to a fixed node | Permanently pins the pod to one node | Not transient; breaks when the volume legitimately moves; permanent unschedulability if the node dies; requires a template edit per move. This mechanism is derived from **live** state and exists only for the window. |
| Migrate RWO → RWX | Allows multi-node attach | Heavyweight storage change; permits multiple writers the RWO choice forbids; different perf/cost/consistency. This mechanism keeps single-attach semantics untouched. |
| `preStop` / longer grace to force clean detach | Reduces detach-lag race | Does not constrain *where* the replacement lands; only narrows the race window; lengthens every rollout. |
| Manual operator recovery | Cordon wrong nodes, delete/reschedule, uncordon | Reactive (outage already begun); manual; unsafe under stress; no ownership bookkeeping; easy to leave nodes cordoned. This mechanism is proactive, deterministic, and exit-safe. |
| Helm / Argo Rollouts / Flux / Spinnaker / `kubectl rollout` | Orchestrate rollouts | None reads the live volume-holder and installs a transient scheduling fence around a Recreate/RWO rollout; RWO/Recreate scheduling is left to the operator. |
| Descheduler / topology-spread constraints | Rebalance/spread pods | General placement policy; not a deploy-time, per-rollout, volume-holder-derived fence; not reversed at rollout end. |

**The honest novelty nub.** Every ingredient is individually known: `cordon` is a standard admission control; `spec.nodeName` is a standard field; RWO Multi-Attach is a documented failure; exit traps are standard shell hygiene. What is not found in prior art is the **specific choreography**: derive the fence from the live holder at deploy time → fence the complement of the holder for the rollout window only → run Recreate under the fence → hold the fence through rollback → release only self-owned cordons on every exit → and rely on the *scheduled-pod-is-node-bound* invariant to make post-`set-image` release provably safe. It is the assembly and its encoded correctness arguments — ownership-aware bookkeeping, fence-through-rollback, and safe-release-after-bind — that this document places into the public domain.

---

## 7. Claims

The following claims are written in patent style **for the purpose of defining the disclosed subject matter as prior art**, so that the mechanism and its obvious variants cannot later be exclusively claimed by another. No exclusive right is asserted; the material is published for free public practice under the stated license.

### Independent claim

**1.** A computer-implemented method of deploying an updated version of a containerized workload that mounts a single-attach persistent volume onto one node at a time, the method comprising: (a) prior to triggering a replace-strategy rollout, discovering a volume-holder node by reading a scheduling-assignment field of a running pod of the workload that indicates the node on which the pod is currently scheduled; (b) enumerating a scheduling pool of nodes eligible to host the workload; (c) for each pool node other than the volume-holder node, marking the node unschedulable so as to erect a transient admission fence under which the volume-holder node is the only schedulable member of the pool, while recording in an ownership ledger only those nodes marked unschedulable by the present method and leaving unchanged any node already marked unschedulable; (d) triggering the replace-strategy rollout such that a replacement pod is scheduled and bound to the volume-holder node, whereby a multi-attach conflict on the single-attach persistent volume is prevented by construction; and (e) upon termination of the rollout by any exit path, reversing the unschedulable marking for, and only for, the nodes recorded in the ownership ledger.

### Dependent claims

**2.** The method of claim 1, wherein the scheduling-assignment field is the `spec.nodeName` of the running pod, and the running pod is selected by requiring both a workload-identifying label and the presence of a controller-managed template-hash label so that pods created by an auxiliary controller sharing the workload-identifying label are excluded from discovery.

**3.** The method of claim 1, wherein discovery is restricted to pods in a running phase, and wherein, if no running pod of the workload exists, the method declines to erect the fence and proceeds without pinning rather than selecting a candidate holder node speculatively.

**4.** The method of claim 1, wherein erecting the transient fence comprises, for each candidate non-holder node, reading the node's current unschedulable state and, when the node is already unschedulable, skipping the node and omitting it from the ownership ledger, thereby composing with concurrent node drains or deployments without a shared lock.

**5.** The method of claim 1, wherein the reversing step is performed from an exit trap registered for normal termination, interrupt, and terminate signals, such that the fence is reversed regardless of whether the rollout succeeded, failed, timed out, or was interrupted by an operator.

**6.** The method of claim 1, further comprising, after triggering the rollout, waiting for rollout convergence by polling workload status and classifying an outcome as one of: complete, when updated, available, and desired replica counts are equal; real-failure, when a new pod presents a designated failure waiting-reason; and timeout-without-failure, when a deadline elapses with no such waiting-reason present.

**7.** The method of claim 6, wherein the designated failure waiting-reasons comprise image-pull-backoff, invalid-image-name, create-container-config-error, and crash-loop-backoff, and wherein pending, container-creating, and pulling states are treated as progress rather than failure.

**8.** The method of claim 6, wherein, upon a real-failure classification and with automatic rollback enabled, the method rolls back the workload to a prior revision while the transient fence remains in force, so that a rollback pod mounting the same single-attach persistent volume is scheduled and bound to the volume-holder node.

**9.** The method of claim 6, wherein, upon a timeout-without-failure classification, the method refrains from rolling back, and reverses the fence at exit notwithstanding that the replacement pod may not yet be ready, on the basis that the replacement pod is already bound to the volume-holder node and cannot migrate in response to reversing the unschedulable marking of other nodes.

**10.** The method of claim 1, wherein the volume-holder node is never marked unschedulable by the method, ensuring the volume-holder remains the sole schedulable pool member for the rollout window.

**11.** The method of claim 1, wherein the transient fence is derived exclusively from live cluster state observed at deploy time and requires no modification to the workload's pod template, node affinity, node selector, or storage access mode.

**12.** The method of claim 1, wherein the single-attach persistent volume is a ReadWriteOnce Kubernetes PersistentVolumeClaim, the replace strategy is the Recreate deployment strategy, and marking a node unschedulable is performed by cordoning the node.

**13.** The method of claim 1, further comprising warming the updated container image onto pool nodes before erecting the fence and before diverting user traffic, so that a subsequent cold image pull occurs while the workload is still serving and outside the fenced rollout window.

**14.** The method of claim 1, wherein the rollout is triggered by a set-image operation and the ownership ledger is a per-invocation list of node identifiers, the reversing step clearing the list after reversal so that no node is un-cordoned more than once.

**15.** The method of claim 1, wherein, when the scheduling pool contains only the volume-holder node, no node is marked unschedulable and the ownership ledger remains empty.

**16.** The method of claim 1, wherein one or more timing parameters governing the rollout wait, including a rollout deadline sized to exceed a cold image-pull duration, a poll cadence, and a rollback deadline, are configurable, and wherein a maintenance window governing user-facing traffic is sized to outlast the rollout deadline.

**17.** A non-transitory computer-readable medium storing instructions that, when executed, cause a system to perform the method of claim 1, and a system comprising a processor configured to perform the method of claim 1.

---

## Appendix A — Reference Implementation Notes

A clean-room, dependency-free, offline-runnable Node.js (ESM) reference implementation accompanies this disclosure. It comprises: an in-memory `FakeCluster` that models the three facts the mechanism relies on (RWO single-attach, cordon-blocks-new-pods, scheduled-pod-is-node-bound); a `core.js` implementing `discoverHolder`, `pinToVolumeHolder` (with the ownership ledger), `uncordonPinned`, a cold-pull-tolerant `waitForRollout`, and the `deployWithCordonFence` choreography with a `try/finally` analogue of the exit trap; and an `example.js` exercising four scenarios — baseline Multi-Attach, fenced success, ownership-aware skip, and real-failure-rollback plus timeout-safe-release — each with runtime assertions. No proprietary code, credentials, providers, or cluster access are used; all timing constants are inert illustrative values. Empirically-tuned production constants are withheld as `[WITHHELD — trade secret]`.

## Appendix B — Terminology

**RWO / ReadWriteOnce** — a volume access mode permitting attachment to at most one node at a time. **Multi-Attach** — the storage-layer error raised when a second node requests an RWO volume already attached elsewhere. **Recreate** — a deployment strategy that terminates all old pods before creating new ones. **Cordon** — marking a node unschedulable (`spec.unschedulable=true`) so the scheduler places no new pods there while running pods continue. **Volume-holder node** — the node to which the workload's RWO volume is currently attached, equal to the `spec.nodeName` of the running pod. **Ownership ledger** — the per-run record of nodes cordoned by the present invocation, the only nodes it will later un-cordon. **Cold pull** — the first-time download of a container image to a node, which for large images can take many minutes.

## Appendix C — Publication and Licensing

This document and the accompanying reference implementation are published by Gus IT LLC (Florida, USA) as a defensive publication to establish dated public prior art. They are dual-licensed under AGPL-3.0-or-later and a commercial license; commercial terms are available from Gus IT LLC (contact gus@gusit.de). The intent of publication is to keep the disclosed mechanism and its obvious variants free for public practice and to bar exclusive appropriation by a later-filed patent.

*Published 2026-07-03 by Gustavo Assuncao, PhD, on behalf of Gus IT LLC.*