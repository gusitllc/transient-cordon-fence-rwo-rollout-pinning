// cluster-stub.js — an in-memory, dependency-free fake Kubernetes cluster that
// models exactly the three facts the cordon-fence pinning mechanism relies on:
//
//   1. A ReadWriteOnce (RWO) volume can be Attached to at most ONE node at a
//      time. Scheduling a pod that mounts it onto a different node than the
//      current attachment yields a "Multi-Attach" error — the pod is stuck
//      ContainerCreating forever (the exact production 503 this defends
//      against).
//   2. `cordon` sets a node's .spec.unschedulable = true; the scheduler refuses
//      to place NEW pods there but does not evict pods already bound to it.
//   3. Once a pod is bound to a node (spec.nodeName set), it stays there.
//      Un-cordoning other nodes cannot migrate an already-bound pod. This is
//      the "a scheduled pod is node-bound" invariant that makes releasing the
//      fence after set-image safe even on a timeout.
//
// This is a clean-room teaching model. It is NOT kubectl and talks to no real
// cluster, credentials, or provider. The reference core.js drives it through a
// small injectable client interface so the same code could, in principle, be
// wired to a real `kubectl` shell-out — but here everything runs offline.

export class FakeCluster {
  /**
   * @param {object} opts
   * @param {string[]} opts.gatewayNodes   node names in the gateway pool
   * @param {string}   opts.holder         node currently holding the RWO PVC
   * @param {string[]} [opts.preCordoned]  nodes already cordoned by someone else
   */
  constructor({ gatewayNodes, holder, preCordoned = [] }) {
    if (!gatewayNodes.includes(holder)) {
      throw new Error(`holder ${holder} not in gateway pool`);
    }
    this.nodes = new Map(
      gatewayNodes.map((n) => [
        n,
        { name: n, unschedulable: preCordoned.includes(n), labels: { workload: 'gateway' } },
      ]),
    );
    // The RWO volume attachment. Exactly one node may hold it.
    this.pvcAttachedTo = holder;
    // Pods keyed by name. The initial running gateway pod is bound to holder.
    this.pods = new Map();
    this._podSeq = 0;
    this._spawnPod({ node: holder, phase: 'Running', ready: true, template: 'rev-1' });
    // Audit log of cordon/uncordon operations, for the demo to assert on.
    this.ops = [];
  }

  _spawnPod({ node, phase, ready, template }) {
    const name = `luca-gateway-${template}-${(this._podSeq++).toString(36)}`;
    const pod = {
      name,
      // "app=luca-gateway,pod-template-hash" — every Deployment pod carries a
      // pod-template-hash; Job pods do not. The selector below requires it so a
      // migrate-Job pod sharing app=luca-gateway can never be mistaken for the
      // volume holder (a real bug this guards against).
      labels: { app: 'luca-gateway', 'pod-template-hash': template },
      spec: { nodeName: node },
      status: { phase, ready, waitingReason: null },
    };
    this.pods.set(name, pod);
    return pod;
  }

  // ---- read surface (mirrors the jsonpath queries core.js issues) ----

  /** Running Deployment pods only (selector requires pod-template-hash). */
  runningGatewayPods() {
    return [...this.pods.values()].filter(
      (p) =>
        p.labels.app === 'luca-gateway' &&
        p.labels['pod-template-hash'] &&
        p.status.phase === 'Running',
    );
  }

  gatewayPoolNodes() {
    return [...this.nodes.values()].filter((n) => n.labels.workload === 'gateway');
  }

  isUnschedulable(nodeName) {
    const n = this.nodes.get(nodeName);
    return n ? !!n.unschedulable : false;
  }

  // ---- write surface (mirrors `kubectl cordon/uncordon` and `set image`) ----

  cordon(nodeName) {
    const n = this.nodes.get(nodeName);
    if (!n) throw new Error(`no such node ${nodeName}`);
    n.unschedulable = true;
    this.ops.push({ op: 'cordon', node: nodeName });
    return true;
  }

  uncordon(nodeName) {
    const n = this.nodes.get(nodeName);
    if (!n) throw new Error(`no such node ${nodeName}`);
    n.unschedulable = false;
    this.ops.push({ op: 'uncordon', node: nodeName });
    return true;
  }

  /**
   * Recreate rollout: delete the old pod, then create a replacement. The stub
   * scheduler places the replacement on the first schedulable gateway node. If
   * that node is NOT the RWO holder the pod goes ContainerCreating with a
   * Multi-Attach waiting reason and never becomes Running — modelling the
   * production deadlock. If it IS the holder the pod becomes Running.
   *
   * @param {string} template  new pod-template-hash (new image revision)
   * @returns {object} the replacement pod
   */
  setImageRecreate(template) {
    // Recreate strategy tears the old pod down first (this is why the RWO
    // attachment is free to move, and why the fence matters).
    for (const [name, p] of [...this.pods.entries()]) {
      if (p.labels.app === 'luca-gateway' && p.labels['pod-template-hash']) {
        this.pods.delete(name);
      }
    }
    // Scheduler: pick the first schedulable gateway node.
    const target = this.gatewayPoolNodes().find((n) => !n.unschedulable);
    if (!target) {
      // No schedulable node — pod is Pending/unscheduled.
      return this._spawnPod({ node: null, phase: 'Pending', ready: false, template });
    }
    const pod = this._spawnPod({ node: target.name, phase: 'ContainerCreating', ready: false, template });
    if (target.name === this.pvcAttachedTo) {
      // Holder node: the volume attaches, pod comes up.
      pod.status.phase = 'Running';
      pod.status.ready = true;
    } else {
      // Different node: RWO cannot Multi-Attach. Pod is wedged.
      pod.status.waitingReason = 'Multi-Attach';
    }
    return pod;
  }

  /** A pod, once bound to a node, cannot be migrated by any cordon change. */
  boundNodeOf(podName) {
    const p = this.pods.get(podName);
    return p ? p.spec.nodeName : null;
  }
}
