// example.js — offline, dependency-free demonstration of Transient Cordon-Fence
// Pinning. Run:  node example.js
//
// Four scenarios, each printing what the fence did and asserting the invariant:
//   A. Baseline WITHOUT the fence → Multi-Attach deadlock (the bug).
//   B. WITH the fence → replacement lands on the holder → Running.
//   C. Ownership-aware: a peer node pre-cordoned by someone else is skipped and
//      left cordoned after cleanup (we never touch what we did not set).
//   D. Real failure → rollback happens WHILE the fence is up; timeout path
//      releases safely because the pod is already node-bound.
//
// A deterministic injected clock makes the whole thing run in milliseconds.

import { FakeCluster } from './cluster-stub.js';
import {
  deployWithCordonFence,
  pinToVolumeHolder,
  uncordonPinned,
  consoleLogger,
  ROLLOUT,
} from './core.js';

// Deterministic clock: advance time by one full timeout per sleep so waits
// resolve immediately without real timers.
function fastClock() {
  let t = 0;
  return { nowMs: () => t, sleep: async () => { t += 1000; } };
}
// A clock that never reaches the deadline within the poll budget → TIMEOUT.
function stalledClock() {
  let t = 0;
  return { nowMs: () => t, sleep: async () => { t += 10; } };
}

function assert(cond, msg) {
  if (!cond) {
    console.error(`  x ASSERT FAILED: ${msg}`);
    process.exitCode = 1;
  } else {
    console.log(`  ok ${msg}`);
  }
}

const NODES = ['moc-a', 'moc-b', 'moc-c'];
const HOLDER = 'moc-b';

console.log('\n=== A. Baseline: Recreate WITHOUT the fence -> Multi-Attach ===');
{
  const c = new FakeCluster({ gatewayNodes: NODES, holder: HOLDER });
  const pod = c.setImageRecreate('rev-2'); // no cordon → scheduler picks first node
  console.log(`  replacement scheduled onto: ${pod.spec.nodeName} (holder is ${HOLDER})`);
  console.log(`  pod phase: ${pod.status.phase}  waitingReason: ${pod.status.waitingReason}`);
  assert(pod.spec.nodeName !== HOLDER, 'scheduler placed the pod on a NON-holder node');
  assert(pod.status.waitingReason === 'Multi-Attach', 'RWO Multi-Attach deadlock reproduced (the 503 bug)');
}

console.log('\n=== B. WITH the fence -> replacement can only land on the holder ===');
{
  const c = new FakeCluster({ gatewayNodes: NODES, holder: HOLDER });
  const result = await deployWithCordonFence(c, { newTemplate: 'rev-2', logger: consoleLogger, clock: fastClock() });
  assert(result.boundNode === HOLDER, 'replacement bound to the holder node');
  assert(result.rollout === ROLLOUT.COMPLETE, 'rollout completed (pod Running)');
  // All cordons this run made were reversed on exit.
  const stillCordoned = NODES.filter((n) => c.isUnschedulable(n));
  assert(stillCordoned.length === 0, 'fence fully released on exit (no node left cordoned)');
}

console.log('\n=== C. Ownership-aware: a peer pre-cordoned by someone else ===');
{
  // moc-c was already cordoned by an unrelated operator (e.g. a node drain).
  const c = new FakeCluster({ gatewayNodes: NODES, holder: HOLDER, preCordoned: ['moc-c'] });
  const ledger = pinToVolumeHolder(c, { logger: consoleLogger });
  assert(ledger.cordoned.includes('moc-a'), 'we cordoned the schedulable peer (moc-a)');
  assert(ledger.skipped.includes('moc-c'), 'we SKIPPED the already-cordoned peer (moc-c)');
  assert(!ledger.cordoned.includes('moc-c'), 'moc-c is NOT in our ownership ledger');
  uncordonPinned(c, ledger, { logger: consoleLogger });
  assert(!c.isUnschedulable('moc-a'), 'our cordon on moc-a was reversed');
  assert(c.isUnschedulable('moc-c'), 'the pre-existing cordon on moc-c was LEFT UNTOUCHED');
}

console.log('\n=== D1. Real failure -> rollback WHILE fence is up ===');
{
  const c = new FakeCluster({ gatewayNodes: NODES, holder: HOLDER });
  const result = await deployWithCordonFence(c, { newTemplate: 'rev-2', forceFailure: true, logger: consoleLogger, clock: fastClock() });
  assert(result.rollout === ROLLOUT.REAL_FAILURE, 'real failure signal detected');
  assert(result.rolledBack === true, 'rollback pod came up on the holder (fence held → no Multi-Attach)');
  const stillCordoned = NODES.filter((n) => c.isUnschedulable(n));
  assert(stillCordoned.length === 0, 'fence released only AFTER rollback completed');
}

console.log('\n=== D2. Timeout with no failure -> release is safe (pod is node-bound) ===');
{
  const c = new FakeCluster({ gatewayNodes: NODES, holder: HOLDER });
  // Make the pod never become Ready so we hit the timeout branch, but it is
  // still BOUND to the holder the instant set-image ran.
  const orig = c.setImageRecreate.bind(c);
  c.setImageRecreate = (t) => { const p = orig(t); if (t === 'rev-2') { p.status.phase = 'ContainerCreating'; p.status.ready = false; p.status.waitingReason = null; } return p; };
  const result = await deployWithCordonFence(c, { newTemplate: 'rev-2', logger: consoleLogger, clock: stalledClock() });
  assert(result.rollout === ROLLOUT.TIMEOUT_NO_FAILURE, 'timeout reported with NO false failure');
  assert(result.rolledBack === false, 'did NOT roll back on mere silence (no false-rollback)');
  assert(result.boundNode === HOLDER, 'the still-pulling pod was already BOUND to the holder');
  assert(!c.isUnschedulable('moc-a') && !c.isUnschedulable('moc-c'), 'releasing the fence on timeout is safe — bound pod cannot migrate');
}

console.log('\nAll scenarios done.');
