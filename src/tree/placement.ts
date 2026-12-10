import {
  MEDIA, OVERLAY, QUALITIES, QUALITY_PROFILES, ROOM_LIMITS,
  type CommonMs, type PeerId, type PeerMetrics, type Quality, type TreeAssignment, type TreeVersion,
} from '../contracts';
import { comparePeers, numberIn, peerId, peerList, record, uint } from '../host/validation';

export const bitrate = (quality: Quality): number => QUALITY_PROFILES[quality].videoBitrate + MEDIA.audioBitrate;

const WEAK_RTT_MS = 250;

export interface Viewer {
  readonly id: PeerId;
  readonly metrics: PeerMetrics | null;
  readonly delayed: boolean;
}

interface Node {
  readonly id: PeerId;
  readonly depth: number;
  readonly parent: PeerId | null;
  readonly canRelay: boolean;
}

type Forest = Record<Quality, Map<PeerId, Node>>;
const emptyForest = (): Forest => ({ '1080p': new Map(), '720p': new Map(), '480p': new Map() });
interface Load { readonly children: number; readonly bps: number }
const NO_LOAD: Load = { children: 0, bps: 0 };

interface Placement {
  readonly holder: PeerId;
  readonly quality: readonly Quality[];
  readonly viewers: readonly Viewer[];
  readonly version: number;
  readonly epoch: number;
  readonly now: CommonMs;
  readonly succession: readonly PeerId[];
  readonly previous: TreeVersion | null;
}

function rtt(metrics: PeerMetrics | null | undefined, to: PeerId): number {
  return metrics && Object.hasOwn(metrics.rttMs, to) ? metrics.rttMs[to] ?? Infinity : Infinity;
}

/** 2: reserve with a live capture (takes over without a click). 1: declared reserve. 0: everyone else. */
function reserveTier(viewer: Viewer): number {
  return viewer.metrics?.captureReady === true ? 2 : viewer.metrics?.reserveReady === true ? 1 : 0;
}

function compareMetric(a: Viewer, b: Viewer, holder: PeerId): number {
  return (b.metrics?.uploadBps ?? 0) - (a.metrics?.uploadBps ?? 0) ||
    reserveTier(b) - reserveTier(a) ||
    (a.metrics?.joinedAt ?? Infinity) - (b.metrics?.joinedAt ?? Infinity) ||
    rtt(a.metrics, holder) - rtt(b.metrics, holder) || comparePeers(a.id, b.id);
}

export function rankSuccessors(viewers: readonly Viewer[]): PeerId[] {
  // A reserve that would need a click must never sit ahead of one that takes over transmitting at once.
  return [...viewers].sort((a, b) =>
    reserveTier(b) - reserveTier(a) ||
    (b.metrics?.uploadBps ?? 0) - (a.metrics?.uploadBps ?? 0) ||
    Number(a.delayed) - Number(b.delayed) ||
    (a.metrics?.missedFragments ?? 0) - (b.metrics?.missedFragments ?? 0) ||
    (a.metrics?.joinedAt ?? Infinity) - (b.metrics?.joinedAt ?? Infinity) || comparePeers(a.id, b.id),
  ).map(viewer => viewer.id);
}

function rootBudget(placement: Placement): number {
  const estimate = placement.viewers.find(viewer => viewer.id === placement.holder)?.metrics?.uploadBps;
  // Up to four direct links until the origin has an estimate. Unmeasured viewers stay leaves.
  return estimate == null ? OVERLAY.maxChildren * Math.max(0, ...placement.quality.map(bitrate))
    : estimate * OVERLAY.uploadShare;
}

function construct(placement: Placement, keep: TreeVersion | null, slots: Record<Quality, number>): Forest {
  const { holder, viewers } = placement;
  const available = new Map<PeerId, number>();
  const children = new Map<PeerId, number>();
  const rootChildren: Record<Quality, number> = { '1080p': 0, '720p': 0, '480p': 0 };
  const demand: Record<Quality, Viewer[]> = { '1080p': [], '720p': [], '480p': [] };
  const forest = emptyForest();
  const qualities = [...placement.quality].sort((a, b) => bitrate(a) - bitrate(b));
  for (const viewer of viewers) {
    const q = viewer.metrics?.quality;
    if (viewer.id !== holder) {
      const selected = q && qualities.includes(q) ? q : qualities[0];
      if (selected) demand[selected].push(viewer);
    }
    available.set(viewer.id, (viewer.metrics?.uploadBps ?? 0) * OVERLAY.uploadShare);
  }

  function canLink(parent: Node, quality: Quality): boolean {
    if (parent.id === holder) return rootChildren[quality] < slots[quality];
    return parent.canRelay && (children.get(parent.id) ?? 0) < OVERLAY.maxChildren &&
      (available.get(parent.id) ?? 0) >= bitrate(quality);
  }

  function canRelay(viewer: Viewer, quality: Quality, parent: PeerId): boolean {
    const rate = bitrate(quality);
    const delay = rtt(viewer.metrics, parent);
    const download = viewer.metrics?.downloadBps;
    const weak = (Number.isFinite(delay) && delay >= WEAK_RTT_MS) || (download != null && download < rate * OVERLAY.uploadShare);
    return !viewer.delayed && !weak && (available.get(viewer.id) ?? 0) >= rate;
  }

  function attach(quality: Quality, viewer: Viewer, parent: Node): void {
    const rate = bitrate(quality);
    const remaining = available.get(parent.id) ?? 0;
    forest[quality].set(viewer.id, {
      id: viewer.id, depth: parent.depth + 1, parent: parent.id,
      canRelay: canRelay(viewer, quality, parent.id),
    });
    if (parent.id === holder) rootChildren[quality]++;
    else {
      available.set(parent.id, remaining - rate);
      children.set(parent.id, (children.get(parent.id) ?? 0) + 1);
    }
  }

  for (const quality of qualities) {
    const root: Node = { id: holder, depth: 0, parent: null, canRelay: true };
    forest[quality].set(holder, root);
    const requested = demand[quality].sort((a, b) =>
      Number(canRelay(b, quality, holder)) - Number(canRelay(a, quality, holder)) ||
      compareMetric(a, b, holder));
    const oldRootChildren = new Set(keep?.trees[quality]?.filter(node => node.parent === holder).map(node => node.peer));
    const seed = requested.find(viewer => oldRootChildren.has(viewer.id)) ?? requested[0];
    if (seed && canLink(root, quality)) attach(quality, seed, root);
  }

  for (const quality of qualities) {
    const nodes = forest[quality];
    const old = keep?.trees[quality] ?? [];
    const byPeer = new Map(demand[quality].map(viewer => [viewer.id, viewer]));
    for (const edge of [...old].sort((a, b) => a.depth - b.depth)) {
      const child = byPeer.get(edge.peer);
      const parent = nodes.get(edge.parent);
      if (child && !nodes.has(child.id) && parent && canLink(parent, quality)) attach(quality, child, parent);
    }
  }

  for (const quality of qualities) {
    const nodes = forest[quality];
    for (const viewer of demand[quality]) {
      if (nodes.has(viewer.id)) continue;
      const parent = [...nodes.values()].filter(node => canLink(node, quality)).sort((a, b) => a.depth - b.depth ||
        rtt(viewer.metrics, a.id) - rtt(viewer.metrics, b.id) ||
        (available.get(b.id) ?? 0) - (available.get(a.id) ?? 0) || comparePeers(a.id, b.id))[0];
      if (parent) attach(quality, viewer, parent);
    }
  }
  return forest;
}

function score(forest: Forest, previous: TreeVersion | null) {
  const nodes = QUALITIES.flatMap(quality => [...forest[quality].values()]);
  const retained = QUALITIES.reduce((sum, quality) => sum +
    (previous?.trees[quality]?.filter(edge => forest[quality].get(edge.peer)?.parent === edge.parent).length ?? 0), 0);
  return {
    count: nodes.length, maxDepth: Math.max(0, ...nodes.map(node => node.depth)), retained,
    totalDepth: nodes.reduce((sum, node) => sum + node.depth, 0),
  };
}

function bestForest(placement: Placement, previous: TreeVersion | null): Forest {
  const budget = rootBudget(placement);
  const availableQualities = [...placement.quality].sort((a, b) => bitrate(a) - bitrate(b));
  const demand: Record<Quality, number> = { '1080p': 0, '720p': 0, '480p': 0 };
  for (const { id, metrics } of placement.viewers) {
    if (id === placement.holder) continue;
    const q = metrics?.quality;
    const selected = q && availableQualities.includes(q) ? q : availableQualities[0];
    if (selected) demand[selected]++;
  }
  const requested = QUALITIES.filter(quality => demand[quality] > 0);
  const seedAll = requested.length <= OVERLAY.maxChildren && budget >= requested.reduce((sum, quality) => sum + bitrate(quality), 0);
  const slots: Record<Quality, number> = { '1080p': 0, '720p': 0, '480p': 0 };
  let best = emptyForest();
  let bestScore = score(best, previous);
  // Search root allocations; branches of one quality cannot relay another quality.
  function allocate(index: number, freeSlots: number, freeBps: number): void {
    const quality = requested[index];
    if (quality !== undefined) {
      const rate = bitrate(quality);
      const limit = Math.min(demand[quality], freeSlots, Math.floor(freeBps / rate));
      for (let count = Number(seedAll); count <= limit; count++) {
        slots[quality] = count;
        allocate(index + 1, freeSlots - count, freeBps - count * rate);
      }
      return;
    }
    const candidate = construct(placement, previous, slots);
    const current = score(candidate, previous);
    const improvement = current.count - bestScore.count || bestScore.maxDepth - current.maxDepth ||
      current.retained - bestScore.retained || bestScore.totalDepth - current.totalDepth;
    if (improvement > 0) {
      best = candidate;
      bestScore = current;
    }
  }
  allocate(0, OVERLAY.maxChildren, budget);
  return best;
}

function inBranch(nodes: Map<PeerId, Node>, node: Node, ancestor: PeerId): boolean {
  let parent: Node | undefined = node;
  while (parent) {
    if (parent.id === ancestor) return true;
    parent = parent.parent ? nodes.get(parent.parent) : undefined;
  }
  return false;
}

function reserveParents(placement: Placement, forest: Forest, viewers: Map<PeerId, Viewer>) {
  const primary = new Map<PeerId, Load>();
  for (const quality of placement.quality) for (const { parent } of forest[quality].values()) {
    if (!parent) continue;
    const load = primary.get(parent) ?? NO_LOAD;
    primary.set(parent, { children: load.children + 1, bps: load.bps + bitrate(quality) });
  }
  // Reservations share capacity for children that would all need a new parent in the same failure.
  const byFailure = new Map<PeerId, Map<PeerId, Load>>();
  return (failed: PeerId, quality: Quality, candidates: readonly Node[]): PeerId | null => {
    const reserved = byFailure.get(failed) ?? new Map<PeerId, Load>();
    const rate = bitrate(quality);
    let emergency: PeerId | null = null;
    let parent: PeerId | null = null;
    for (const candidate of candidates) {
      const id = candidate.id;
      const load = primary.get(id) ?? NO_LOAD;
      const extra = reserved.get(id) ?? NO_LOAD;
      const released = Number(forest[quality].get(failed)?.parent === id);
      const children = load.children + extra.children - released;
      const usedBps = load.bps + extra.bps - released * rate;
      const capacity = id === placement.holder ? rootBudget(placement) :
        (viewers.get(id)?.metrics?.uploadBps ?? 0) * OVERLAY.uploadShare;
      if (children < OVERLAY.maxChildren && usedBps + rate <= capacity) {
        parent = id;
        break;
      }
      if (emergency === null && children <= OVERLAY.maxChildren && usedBps <= capacity) emergency = id;
    }
    parent ??= emergency;
    if (parent) {
      const extra = reserved.get(parent) ?? NO_LOAD;
      reserved.set(parent, { children: extra.children + 1, bps: extra.bps + rate });
      byFailure.set(failed, reserved);
    }
    return parent;
  };
}

export function placeTrees(placement: Placement): TreeVersion {
  const fresh = bestForest(placement, null);
  let chosen = fresh;
  if (placement.previous) {
    const stable = bestForest(placement, placement.previous);
    const current = score(stable, placement.previous);
    const proposed = score(fresh, placement.previous);
    if (proposed.count < current.count || (proposed.count === current.count &&
      current.maxDepth - proposed.maxDepth < OVERLAY.rebuildMinDepthGain)) chosen = stable;
  }
  const viewerById = new Map(placement.viewers.map(viewer => [viewer.id, viewer]));
  const backup = reserveParents(placement, chosen, viewerById);
  const trees: Partial<Record<Quality, TreeAssignment[]>> = {};
  for (const quality of placement.quality) {
    const nodes = chosen[quality];
    trees[quality] = [];
    for (const node of nodes.values()) {
      if (!node.parent) continue;
      const parentId = node.parent;
      const metrics = viewerById.get(node.id)?.metrics;
      const partners = [...nodes.values()].filter(other => other.id !== parentId && !inBranch(nodes, other, node.id))
        .sort((a, b) => a.depth - b.depth || rtt(metrics, a.id) - rtt(metrics, b.id) || comparePeers(a.id, b.id));
      const backups = partners.filter(other => other.depth < node.depth && other.canRelay &&
        !inBranch(nodes, other, parentId));
      // A shallower backup can't depend on the child or on the failing parent. The mesh can carry repair
      // from any assigned partner, including a leaf that already holds the requested chunk.
      trees[quality].push({
        peer: node.id, parent: parentId, depth: node.depth, backup: backup(parentId, quality, backups),
        partners: partners.slice(0, OVERLAY.repairPartners).map(partner => partner.id),
      });
    }
  }
  return { epoch: placement.epoch, version: placement.version, createdAt: placement.now, succession: placement.succession, trees };
}

export function validTree(value: TreeVersion, holder: PeerId, members: readonly PeerId[]): boolean {
  if (!record(value) || !uint(value.epoch, 1) || !uint(value.version, 1) || !numberIn(value.createdAt, 1) ||
    !record(value.trees) || !peerList(value.succession) || value.succession.includes(holder) ||
    !value.succession.every(id => members.includes(id))) return false;
  const assigned = new Set<PeerId>([holder]);
  for (const quality of QUALITIES) {
    const tree = value.trees[quality];
    if (tree === undefined) continue;
    if (!Array.isArray(tree) || tree.length >= ROOM_LIMITS.maxPeers) return false;
    const edges = new Map<PeerId, TreeAssignment>();
    for (const edge of tree as readonly TreeAssignment[]) {
      if (!record(edge) || !peerId(edge.peer) || assigned.has(edge.peer) || !members.includes(edge.peer) ||
        !peerId(edge.parent) || !uint(edge.depth, 1, ROOM_LIMITS.maxPeers - 1) ||
        (edge.backup !== null && !peerId(edge.backup)) || !peerList(edge.partners, OVERLAY.repairPartners)) return false;
      assigned.add(edge.peer);
      edges.set(edge.peer, edge);
    }
    const depth = (peer: PeerId): number => peer === holder ? 0 : edges.get(peer)?.depth ?? Infinity;
    for (const edge of edges.values()) {
      if (edge.depth !== depth(edge.parent) + 1) return false;
      if (edge.backup !== null && (edge.backup === edge.parent || depth(edge.backup) >= edge.depth)) return false;
      for (const partner of edge.partners) {
        if (depth(partner) === Infinity) return false;
        let parent = partner;
        while (parent !== holder) {
          if (parent === edge.peer) return false;
          const next = edges.get(parent)?.parent;
          if (!next || depth(next) >= depth(parent)) return false;
          parent = next;
        }
      }
    }
  }
  return true;
}
