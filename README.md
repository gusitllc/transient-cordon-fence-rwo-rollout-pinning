# Transient Cordon-Fence Pinning of Recreate Rollouts to the RWO-Volume-Holder Node

**A defensive publication + clean-room reference implementation.**
Published by **Gus IT LLC** (Florida, USA) · Author **Gustavo Assuncao, PhD** · 2026-07-03

---

## What this is

This repository is a **defensive publication**: a public, dated, enabling technical disclosure whose purpose is to establish **prior art** over a specific deployment-orchestration mechanism, so that the mechanism and its obvious variants remain **free for everyone to practice** and cannot be exclusively appropriated by a later-filed patent.

The disclosed mechanism eliminates the **ReadWriteOnce (RWO) "Multi-Attach" deadlock** that can strike when a Kubernetes workload mounting a single-attach volume is rolled out with the **Recreate** strategy. When the old pod is torn down, the scheduler can place the replacement on a *different* node than the one holding the volume; the storage layer then refuses the second attachment and the new pod hangs forever in `ContainerCreating` — a hard outage.

**The fix, in one sentence:** at deploy time, discover the volume-holder node from the running pod's `spec.nodeName`, **cordon every other node in the pool for the rollout window only** so the replacement can schedule onto exactly one node — the holder — then reverse the cordons on exit. Multi-Attach becomes impossible by construction, not merely improbable.

## Why publish it

The mechanism automates a **known manual recovery** (cordon-the-wrong-nodes-and-reschedule) into a deterministic, reversible, deploy-time pre-condition. Its novelty is **moderate but real**, concentrated in the specific choreography and its correctness properties:

- **Live-state fence derivation** — the constraint comes from `spec.nodeName` at deploy time, not from static manifest config.
- **Transient reversible fence via `cordon`** — present only for the rollout window, reversed on every exit path.
- **Ownership-aware bookkeeping** — a per-run ledger reverses *only* nodes this run cordoned; nodes already cordoned by others are left untouched, so it composes with concurrent drains/deploys without a global lock.
- **Fence held through rollback** — the rollback pod mounts the same volume, so the fence must stay up during recovery.
- **Encoded safe-release proof** — releasing after `set-image` is safe because a scheduled pod is node-bound and cannot migrate.

We publish this so no one can patent it out from under the community. It is offered as prior art, with a clean-room reference implementation that makes the disclosure **enabling**.

## What's in here

| Path | Contents |
|---|---|
| `DEFENSIVE-PUBLICATION.md` | The full ~5,000-word disclosure: problem, mechanism, data model, worked example, prior-art delta, one independent + sixteen dependent claims, appendices. |
| `docs/FIGURES.md` | Five Mermaid diagrams with captions. |
| `docs/PRIOR-ART.md` | Real references, a delta table, and the honest novelty nub. |
| `docs/OPEN-SOURCE-APP.md` | How the reference maps to an open-source `cordon-fence` tool and an AKS deployment sketch. |
| `src/` | Clean-room, dependency-free, **offline-runnable** Node.js (ESM) reference implementation. |
| `src/README.md` | Illustrative-code notice and a files table. |

## Run the reference

No dependencies, no network, no credentials. Requires only Node.js ≥ 18.

```bash
cd src
node example.js
```

It runs four scenarios with runtime assertions:

1. **Baseline (no fence)** — reproduces the RWO Multi-Attach deadlock.
2. **Fenced deploy** — the replacement can only land on the holder → `Running`.
3. **Ownership-aware** — a peer node pre-cordoned by someone else is skipped and left cordoned after cleanup.
4. **Failure + timeout** — rollback happens *while the fence is up*; the timeout path releases safely because the pod is already node-bound.

## Scope and honesty

This is prior art, not a product pitch. The mechanism is a disciplined automation of a play operators already run by hand; the value is in doing it **proactively, deterministically, and exit-safely**. Empirically-tuned production constants (cold-pull rollout timeout, poll cadence, maintenance-window headroom) are **withheld** as trade secrets and appear in the reference as `[WITHHELD — trade secret]` placeholders; the mechanism is fully enabling without them.

## License

Dual-licensed: **AGPL-3.0-or-later** OR a **commercial license** from Gus IT LLC.

- Under AGPL-3.0-or-later you may use, study, modify, and redistribute this material, including over a network, provided you comply with the AGPL's source-availability obligations.
- For use under terms other than the AGPL (e.g. proprietary integration without AGPL obligations), a commercial license is available.

**Commercial licensing & inquiries:** Gus IT LLC — **gus@gusit.de**

## Citation

> Gustavo Assuncao. *Transient Cordon-Fence Pinning of Recreate Rollouts to the ReadWriteOnce-Volume-Holder Node.* Defensive Publication, Gus IT LLC, 2026-07-03. Version 1.0.

---

*Published as prior art to keep the described mechanism free for public practice. © 2026 Gus IT LLC. Dual-licensed AGPL-3.0-or-later + commercial.*