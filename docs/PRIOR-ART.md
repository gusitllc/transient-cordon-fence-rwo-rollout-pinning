# Prior Art

This mechanism automates a **known manual recovery** for a **documented failure mode**, so its novelty is moderate and specific. This note names the real, publicly documented art it builds on, states the delta precisely, and isolates the honest novelty nub.

## Documented building blocks (all public, all pre-existing)

1. **Kubernetes RWO access mode and the Multi-Attach error.** The Kubernetes documentation defines `ReadWriteOnce` as "the volume can be mounted as read-write by a single node," and the kubelet/attach-detach controller raises `Multi-Attach error for volume … Volume is already exclusively attached to one node and can't be attached to another` when a second node requests it. This is the failure the mechanism prevents. (Kubernetes docs: *Persistent Volumes*; *Storage / Volume Attach/Detach*.)

2. **The Recreate deployment strategy.** Kubernetes documents `strategy.type: Recreate` as terminating all existing pods before creating new ones — the correct strategy for single-writer RWO workloads, and the one that creates the "old pod gone, new pod can't attach" window. (Kubernetes docs: *Deployments — Strategy*.)

3. **`kubectl cordon` / node `spec.unschedulable`.** Cordoning marks a node unschedulable so the scheduler places no new pods there while running pods continue. This is a standard operational primitive, most commonly used before `kubectl drain`. (Kubernetes docs: *Safely Drain a Node*; `kubectl cordon` reference.)

4. **`spec.nodeName` as the bind record.** A pod's `spec.nodeName` is set by the scheduler at bind time and identifies the node hosting the pod (and thus its mounted volume). (Kubernetes API reference: `PodSpec.nodeName`.)

5. **Known manual recovery.** Community issue threads and operator runbooks (e.g., Kubernetes issues discussing RWO Multi-Attach on rolling/Recreate updates, and cloud-provider CSI troubleshooting guides) describe the manual fix: identify the holder node, cordon the others, delete/reschedule the pod onto the holder, uncordon. The mechanism here is the automation of exactly this play.

6. **Static placement alternatives.** `nodeAffinity`/`nodeSelector` pinning and RWX migration are standard, documented answers to RWO scheduling problems. (Kubernetes docs: *Assigning Pods to Nodes*; *Access Modes*.)

7. **Deploy tooling.** Helm, Argo Rollouts, Flux, Spinnaker, and `kubectl rollout` are established rollout orchestrators. Their documentation shows none performs a live-holder-derived transient scheduling fence around a Recreate/RWO rollout.

## Delta table

| Dimension | Prior art | This mechanism |
|---|---|---|
| Constraint origin | Static manifest (affinity/selector) or storage-class change | **Live `spec.nodeName` read at deploy time** |
| Lifetime | Permanent (affinity) or manual/ad-hoc (recovery) | **Transient — the rollout window only** |
| Reversal | Manual uncordon (easily forgotten) | **Exit-trap reversal on every path (success/fail/timeout/interrupt)** |
| Concurrency safety | None; manual cordon can clobber foreign cordons | **Ownership ledger: skip foreign cordons, reverse only self-cordoned** |
| Failure path | Manual; rollback can re-deadlock | **Fence held through rollback (rollback pod also on holder)** |
| Timeout path | Manual; false rollback common | **Safe release justified by node-bound invariant; no false rollback** |
| Tooling coverage | Not implemented by Helm/Argo/Flux/Spinnaker | **Discover→fence→deploy→conditionally-release choreography** |

## The honest novelty nub

Every ingredient is individually well known and publicly documented — cordon, `spec.nodeName`, RWO Multi-Attach, Recreate, exit traps. The disclosed contribution is **not** any single primitive; it is the **specific, correctness-carrying composition**:

> Derive a scheduling fence from the *live* volume-holder at deploy time → cordon the complement of the holder for the rollout window only → run Recreate under the fence so the replacement can bind only to the holder → **hold the fence through an automatic rollback** because the rollback pod mounts the same volume → **release only self-owned cordons on every exit** → and rely on the *a-scheduled-pod-is-node-bound* invariant to prove that releasing after `set image` is safe even mid-pull.

The two properties that are genuinely absent from prior art are (a) **ownership-aware cordon bookkeeping** that lets the automation compose with concurrent drains/deploys without a global lock, and (b) the **encoded safe-release proof** tying fence lifetime precisely to the scheduling bind. This document publishes that composition and its arguments as prior art. Novelty is characterized as **moderate**: it is the disciplined automation and correctness framing of a known play, deliberately disclosed so it cannot be exclusively claimed by a later filing.