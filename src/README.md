# Reference Implementation — Clean-Room, Illustrative

**This directory is a teaching reference, not production code.** It exists to make the accompanying defensive publication (`../DEFENSIVE-PUBLICATION.md`) **enabling** — i.e. detailed enough that a skilled practitioner could build the disclosed mechanism — while containing **no proprietary code, no credentials, no provider SDKs, and no real cluster access**.

## Clean-room notice

- Written from the published mechanism description, not copied from any production system.
- **Dependency-free**: no `npm install`, no third-party packages. Standard Node.js (ESM) only.
- **Offline-runnable**: talks to an in-memory `FakeCluster`, never to a real Kubernetes API, `kubectl`, cloud provider, or network.
- **No secrets**: there are no keys, tokens, passwords, hostnames, or account identifiers anywhere in this directory. All names (`moc-a`, `luca-gateway-data`) are illustrative.
- **Injectable seams**: the cluster client, clock, and logger are all injected, so the same `core.js` could in principle be wired to a real `kubectl` or client-library adapter (see `../docs/OPEN-SOURCE-APP.md`) without changing the logic.
- **Withheld constants**: empirically-tuned production timing values are marked `[WITHHELD — trade secret]` and defaulted to tiny illustrative numbers so the demo runs instantly.

## Run it

Requires Node.js ≥ 18. No install step.

```bash
node example.js
```

You should see four scenarios, each printing what the fence did and asserting the invariant (baseline Multi-Attach, fenced success, ownership-aware skip, failure-rollback + timeout-safe-release).

## Files

| File | Role |
|---|---|
| `cluster-stub.js` | In-memory `FakeCluster` modelling the three facts the mechanism relies on: RWO single-attach (Multi-Attach on the wrong node), cordon blocks *new* pods only, and a scheduled pod is node-bound. Provides the injectable read/write client surface. |
| `core.js` | The mechanism: `discoverHolder`, `pinToVolumeHolder` (ownership ledger), `uncordonPinned`, cold-pull-tolerant `waitForRollout`, and the `deployWithCordonFence` choreography with a `try/finally` analogue of the shell exit trap. |
| `example.js` | Offline demo + acceptance assertions across four scenarios. Deterministic injected clock; runs in milliseconds. |

## Mapping to the disclosure

`discoverHolder` ↔ Phase 1 (live-state discovery); `pinToVolumeHolder` ↔ Phase 2 (transient fence + ownership ledger); `setImageRecreate` under the fence ↔ Phase 3; `waitForRollout` ↔ Phase 4 (cold-pull-tolerant classification); the `try/finally` + `uncordonPinned` ↔ Phase 5 (exit-safe conditional release). See `../DEFENSIVE-PUBLICATION.md` §3.

*Dual-licensed AGPL-3.0-or-later + commercial. © 2026 Gus IT LLC. Contact: gus@gusit.de.*