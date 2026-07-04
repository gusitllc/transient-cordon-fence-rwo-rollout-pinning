// core.js — Transient Cordon-Fence Pinning of a Recreate rollout to the
// RWO-volume-holder node. Clean-room reference implementation of the mechanism
// disclosed in DEFENSIVE-PUBLICATION.md.
//
// The whole point: a Recreate rollout of a pod that mounts a ReadWriteOnce
// (single-attach) volume can schedule the replacement onto a DIFFERENT node
// than the one holding the volume, producing a Multi-Attach deadlock. Static
// answers (nodeAffinity nailing the pod to a fixed node, or migrating to a
// ReadWriteMany volume) are heavyweight and change the workload's steady state.
// This mechanism instead derives a TRANSIENT, REVERSIBLE admission fence at
// deploy time from the LIVE volume state:
//
//   discover holder → cordon every OTHER pool node → set image → wait
//        → conditionally release (always release self-cordoned nodes on exit)
//
// Design invariants encoded below:
//   * OWNERSHIP-AWARE bookkeeping: we record ONLY nodes THIS run cordoned. A
//     node someone else already cordoned is left exactly as found, and is never
//     un-cordoned by our cleanup. No shared global lock; the node's own
//     unschedulable bit is the coordination state.
//   * FENCE HELD THROUGH ROLLBACK: on a real failure we roll back WHILE the
//     fence is still up, because the rollback pod also mounts the RWO volume
//     and would itself Multi-Attach if another node were open.
//   * SAFE RELEASE AFTER set-image: once `setImage` has run, the replacement
//     pod is bound to the holder node. Un-cordoning other nodes cannot migrate
//     an already-bound pod, so releasing the fence on a timeout exit is safe.
//
// All timing/retry constants a production build would tune are marked
// WITHHELD and defaulted to inert, obviously-illustrative values here.

// [WITHHELD — trade secret] Empirically-tuned production values (cold-pull
// rollout timeout, poll cadence, rollback timeout, maintenance TTL headroom)
// are withheld from this public disclosure. The illustrative defaults below are
// deliberately tiny so the offline demo runs instantly.
export const TUNING = {
  rolloutTimeoutMs: 200, //   [WITHHELD] prod: pull-sized (tens of minutes)
  pollIntervalMs: 20, //      [WITHHELD] prod: seconds
  rollbackTimeoutMs: 100, //  [WITHHELD]
};

/**
 * Discover the RWO-volume-holder node from the running pod's spec.nodeName.
 * The holder is authoritative live state — it is wherever the volume is
 * attached right now, not a value from config.
 *
 * @param {import('./cluster-stub.js').FakeCluster} client
 * @returns {string|null} holder node name, or null if no running pod
 */
export function discoverHolder(client) {
  const running = client.runningGatewayPods();
  if (running.length === 0) return null;
  // items[0].spec.nodeName — same field the shell reads via jsonpath.
  return running[0].spec.nodeName;
}

/**
 * Cordon every gateway-pool node EXCEPT the holder, so a Recreate pod can only
 * land on the holder. Returns the ownership ledger of nodes THIS call cordoned.
 *
 * Ownership-aware: a node that is already unschedulable (cordoned by someone
 * else, or drained for maintenance) is skipped and NOT added to the ledger, so
 * cleanup will never un-cordon a node this run did not cordon.
 *
 * @returns {{holder:string|null, cordoned:string[], skipped:string[]}}
 */
export function pinToVolumeHolder(client, { logger = noopLogger } = {}) {
  const holder = discoverHolder(client);
  if (!holder) {
    logger.warn('cannot determine RWO holder (no running pod) — proceeding WITHOUT a pin');
    return { holder: null, cordoned: [], skipped: [] };
  }
  logger.info(`RWO-PVC holder node: ${holder}`);
  const cordoned = [];
  const skipped = [];
  for (const node of client.gatewayPoolNodes()) {
    if (node.name === holder) continue;
    if (client.isUnschedulable(node.name)) {
      // Left as-is — not ours to touch.
      logger.info(`${node.name}: already cordoned (leaving as-is)`);
      skipped.push(node.name);
      continue;
    }
    try {
      client.cordon(node.name);
      cordoned.push(node.name); // record ownership — we will reverse only these
      logger.info(`cordoned ${node.name} (will uncordon on exit)`);
    } catch (err) {
      logger.warn(`failed to cordon ${node.name}: ${err.message}`);
    }
  }
  if (cordoned.length === 0 && skipped.length === 0) {
    logger.info('only the holder is in the gateway pool — no cordon needed');
  }
  return { holder, cordoned, skipped };
}

/**
 * Reverse ONLY the nodes this run cordoned. Idempotent; safe to call from a
 * cleanup/finally path however the deploy exited.
 */
export function uncordonPinned(client, ledger, { logger = noopLogger } = {}) {
  if (!ledger || ledger.cordoned.length === 0) return;
  logger.info(`un-cordoning nodes pinned for this deploy: ${ledger.cordoned.join(' ')}`);
  for (const node of ledger.cordoned) {
    try {
      client.uncordon(node);
      logger.info(`uncordoned ${node}`);
    } catch (err) {
      logger.warn(`failed to uncordon ${node} — uncordon manually! (${err.message})`);
    }
  }
  ledger.cordoned = []; // consumed — never double-uncordon
}

// Rollout outcome codes — mirror the shell's wait_for_rollout return values.
export const ROLLOUT = Object.freeze({
  COMPLETE: 0, // updated == available == desired
  REAL_FAILURE: 1, // an image/config/crash failure signal on the new pod
  TIMEOUT_NO_FAILURE: 2, // deadline hit with NO failure signal (likely cold pull)
});

// Waiting reasons that are REAL failures (caller may roll back). A pod that is
// merely Pending / ContainerCreating / Pulling is progress, NOT failure — that
// distinction is what prevents the "false rollback on a long cold pull" bug.
const FAILURE_REASONS = new Set([
  'ImagePullBackOff',
  'InvalidImageName',
  'CreateContainerConfigError',
  'CrashLoopBackOff',
]);

/**
 * Poll the cluster until the new pod is Running, a real failure signal appears,
 * or the deadline elapses. Never treats silence/slow-pull as failure.
 *
 * @param {object} clock  { nowMs, sleep } injectable clock so the demo is
 *                         deterministic and offline-instant.
 */
export async function waitForRollout(client, template, { logger = noopLogger, nowMs = Date.now, sleep = realSleep } = {}) {
  const deadline = nowMs() + TUNING.rolloutTimeoutMs;
  for (;;) {
    const pod = [...client.pods.values()].find((p) => p.labels['pod-template-hash'] === template);
    if (pod && pod.status.phase === 'Running' && pod.status.ready) {
      logger.info('rollout complete');
      return ROLLOUT.COMPLETE;
    }
    if (pod && FAILURE_REASONS.has(pod.status.waitingReason)) {
      logger.info(`REAL FAILURE signal on new pod: ${pod.status.waitingReason}`);
      return ROLLOUT.REAL_FAILURE;
    }
    if (nowMs() >= deadline) {
      logger.info('TIMEOUT with no failure signal — NOT auto-rolling-back (a cold pull can exceed this)');
      return ROLLOUT.TIMEOUT_NO_FAILURE;
    }
    logger.info(`waiting… pod=${pod ? pod.status.phase : 'none'}${pod && pod.status.waitingReason ? '/' + pod.status.waitingReason : ''}`);
    await sleep(TUNING.pollIntervalMs);
  }
}

/**
 * The full deploy choreography. Returns a rich result object for assertions.
 *
 * The try/finally is the code-level analogue of the shell's
 * `trap cleanup EXIT INT TERM`: the fence is ALWAYS released for nodes this run
 * cordoned, no matter how we leave — success, failure, rollback, or timeout.
 *
 * @param {object} opts
 * @param {string} opts.newTemplate  new pod-template-hash (new image revision)
 * @param {boolean} [opts.forceFailure] make the new pod present a REAL failure
 */
export async function deployWithCordonFence(client, { newTemplate, forceFailure = false, logger = noopLogger, clock = {} } = {}) {
  let ledger = null;
  const result = { rollout: null, boundNode: null, rolledBack: false, releasedNodes: [] };
  try {
    // [1] Pin: derive the fence from live volume state.
    ledger = pinToVolumeHolder(client, { logger });

    // [2] set image (Recreate) WHILE the fence is up → replacement can only
    //     schedule onto the holder.
    const pod = client.setImageRecreate(newTemplate);
    if (forceFailure) {
      // Model a genuinely bad image: even on the holder it never comes up.
      pod.status.phase = 'ContainerCreating';
      pod.status.ready = false;
      pod.status.waitingReason = 'CrashLoopBackOff';
    }
    result.boundNode = pod.spec.nodeName; // already bound — key invariant

    // [3] cold-pull-tolerant wait.
    const rc = await waitForRollout(client, newTemplate, { logger, ...clock });
    result.rollout = rc;

    if (rc === ROLLOUT.REAL_FAILURE) {
      // [4] Roll back WHILE the fence is still up (rollback pod mounts the same
      //     RWO volume; releasing the fence first could Multi-Attach it).
      logger.info('rolling back (pinned to holder — no Multi-Attach)');
      const back = client.setImageRecreate('rev-1'); // previous good revision
      result.rolledBack = back.status.phase === 'Running';
    }
    // On TIMEOUT_NO_FAILURE we deliberately do NOT roll back: silence is not
    // failure, and a rollback would itself deadlock on the RWO PVC.
    return result;
  } finally {
    // [5] ALWAYS release the fence for nodes we cordoned. Safe even on timeout:
    //     set-image already ran, so the replacement pod is BOUND to the holder;
    //     un-cordoning other nodes cannot migrate an already-bound pod.
    if (ledger) {
      const before = [...ledger.cordoned];
      uncordonPinned(client, ledger, { logger });
      result.releasedNodes = before;
    }
  }
}

// ---- tiny injectable helpers (no deps) ----
export const noopLogger = { info() {}, warn() {} };
export const consoleLogger = {
  info: (m) => console.log(`  ${m}`),
  warn: (m) => console.log(`  WARNING: ${m}`),
};
const realSleep = (ms) => new Promise((r) => setTimeout(r, ms));
