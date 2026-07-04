# Figures

This document collects the diagrams for the defensive publication *Transient Cordon-Fence Pinning of Recreate Rollouts to the ReadWriteOnce-Volume-Holder Node*. Each figure is authored in Mermaid so it renders directly on most Git hosting platforms.

## Figure 1 — End-to-end choreography

The five ordered phases: derive the fence from live state, erect it with ownership-aware bookkeeping, roll out under it, classify the outcome, and release only self-owned cordons on every exit path.

```mermaid
flowchart TD
    A[Deploy invoked] --> B[Discover holder from running pod spec.nodeName]
    B --> C{Holder found?}
    C -- no --> C2[Warn: proceed WITHOUT a pin]
    C -- yes --> D[Enumerate pool nodes]
    D --> E{Non-holder node<br/>already cordoned?}
    E -- yes --> G[Skip; not in ledger]
    E -- no --> H[Cordon; add to ledger]
    G --> I[Fence up: only holder schedulable]
    H --> I
    I --> J[set image — Recreate]
    J --> K[Replacement bound to holder]
    K --> L[Cold-pull-tolerant wait]
    L --> M{Outcome}
    M -- complete --> N[Success]
    M -- real failure --> O[Rollback WHILE fence held]
    M -- timeout no-failure --> P[Leave pod; no rollback]
    N --> Z[Exit trap: uncordon ONLY ledger nodes]
    O --> Z
    P --> Z
    C2 --> Z
```

**Caption.** The fence exists exactly across the scheduling bind. Before `set image` it is mandatory (it decides where the replacement lands); after `set image` the pod is node-bound, so the fence is reversed at exit — except that it is held through a rollback, which is itself a new scheduling decision that must be fenced.

## Figure 2 — Discovery and fencing sequence

How the orchestrator reads the live holder and cordons the complement of the holder, skipping foreign cordons.

```mermaid
sequenceDiagram
    participant Deploy as Orchestrator
    participant API as Cluster API
    Deploy->>API: pods where app=gw AND pod-template-hash exists AND phase=Running
    API-->>Deploy: items[0].spec.nodeName = h  (the live holder)
    Deploy->>API: nodes where pool-selector
    API-->>Deploy: {h, n1, n2}
    loop each non-holder ni
        Deploy->>API: get ni.spec.unschedulable
        alt already true
            Note over Deploy: foreign cordon — skip, not in ledger
        else false
            Deploy->>API: cordon ni
            Note over Deploy: ledger += ni
        end
    end
    Note over Deploy: only h is schedulable
```

**Caption.** Requiring the `pod-template-hash` label excludes auxiliary Job pods that share the workload's `app` label, so discovery never reads the wrong node's `spec.nodeName` and manufactures the very Multi-Attach the mechanism prevents.

## Figure 3 — Rollout outcome classification

The wait distinguishes progress (keep waiting) from a real failure (roll back under the fence) from a benign timeout (release safely, do not roll back).

```mermaid
stateDiagram-v2
    [*] --> Waiting
    Waiting --> Complete: updated==available==desired
    Waiting --> RealFailure: ImagePullBackOff / CrashLoopBackOff /\nInvalidImageName / CreateContainerConfigError
    Waiting --> TimeoutNoFailure: deadline elapsed, no failure reason
    Waiting --> Waiting: Pending / ContainerCreating / Pulling (progress)
    Complete --> Release
    RealFailure --> Rollback: fence STILL HELD
    Rollback --> Release
    TimeoutNoFailure --> Release: safe — pod already node-bound
    Release --> [*]
```

**Caption.** Treating a slow cold pull as progress rather than failure is what prevents the "false rollback on a long pull" antipattern; a rollback there would also deadlock the recovery pod on the same RWO volume.

## Figure 4 — Per-node cordon state under ownership-aware bookkeeping

A single pool node's lifecycle through one deploy. Only self-cordoned nodes are reversed; foreign cordons and the holder are never touched.

```mermaid
stateDiagram-v2
    [*] --> Schedulable
    Schedulable --> SelfCordoned: this run cordons (ledger += node)
    Schedulable --> ForeignCordoned: observed unschedulable (skip)
    Schedulable --> Holder: is the volume holder (never cordoned)
    SelfCordoned --> Schedulable: exit trap reverses (ledger)
    ForeignCordoned --> ForeignCordoned: left untouched
    Holder --> Holder: replacement binds here
```

**Caption.** The node's own `unschedulable` bit is the only coordination state; each actor owns exactly what it set. This lets the mechanism run without a global lock and compose with concurrent drains and deploys.

## Figure 5 — The safe-release invariant

Why releasing the fence after `set image` cannot move the pod.

```mermaid
flowchart LR
    S[set image runs] --> B[Scheduler binds replacement<br/>spec.nodeName = holder]
    B --> Bound[Pod is NODE-BOUND]
    Bound --> U[Un-cordon other nodes]
    U --> NoMove[Bound pod cannot migrate<br/>uncordon affects only FUTURE scheduling]
    NoMove --> Safe[Release at exit is safe<br/>even while still pulling]
```

**Caption.** Un-cordoning changes future scheduling decisions only. A pod already bound to a node stays there until deleted, so the fence is needed only across the bind — after which it must be reversed to restore pool capacity.