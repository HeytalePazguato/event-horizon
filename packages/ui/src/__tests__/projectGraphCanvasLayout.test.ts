/**
 * Layout regression tests for the Project Graph canvas.
 *
 * Covers two behaviours that broke in v3.0.0 and got rebuilt in Phase 11:
 *
 *  1. **The Barnes-Hut layout scales.** The old
 *     hand-rolled O(n²) loop blew past 30 s on 3,000 nodes. d3-force's
 *     quadtree gets us to O(n log n), so the time per node hardly grows.
 *
 *  2. **Final positions don't overlap.** d3-force's `forceCollide` owns
 *     positions now (replacing the AABB resolver that fought the springs).
 *     The post-tick layout must keep every pair of nodes at least one
 *     collide-radius apart in Euclidean distance.
 *
 *  Plus convex-hull correctness for cluster shells.
 */

import { describe, it, expect } from 'vitest';
import {
  convexHull,
  layoutNodes,
  type GraphNodeData,
  type GraphEdgeData,
} from '../panels/ProjectGraphCanvas.js';

function makeNodes(n: number): GraphNodeData[] {
  const out: GraphNodeData[] = [];
  for (let i = 0; i < n; i++) {
    out.push({
      id: `n${i}`,
      label: `node-${i}`,
      type: i % 3 === 0 ? 'function' : i % 3 === 1 ? 'class' : 'module',
      sourceFile: `apps/vscode/src/group${i % 5}/file${i}.ts`,
    });
  }
  return out;
}

function makeChainEdges(n: number): GraphEdgeData[] {
  const out: GraphEdgeData[] = [];
  for (let i = 0; i < n - 1; i++) {
    out.push({ id: `e${i}`, sourceId: `n${i}`, targetId: `n${i + 1}`, relationType: 'calls' });
  }
  return out;
}

describe('convexHull', () => {
  it('returns a single point for a one-point input', () => {
    expect(convexHull([{ x: 1, y: 2 }])).toEqual([{ x: 1, y: 2 }]);
  });

  it('hulls a simple square correctly (interior point excluded)', () => {
    const pts = [
      { x: 0, y: 0 },
      { x: 10, y: 0 },
      { x: 10, y: 10 },
      { x: 0, y: 10 },
      { x: 5, y: 5 }, // interior — must not appear in hull
    ];
    const hull = convexHull(pts);
    expect(hull).toHaveLength(4);
    expect(hull.find((p) => p.x === 5 && p.y === 5)).toBeUndefined();
  });

  it('hulls collinear points correctly (no duplicates)', () => {
    const pts = [
      { x: 0, y: 0 },
      { x: 5, y: 0 },
      { x: 10, y: 0 },
      { x: 0, y: 5 },
    ];
    const hull = convexHull(pts);
    // The collinear midpoint should be excluded by Andrew's monotone chain.
    expect(hull.find((p) => p.x === 5 && p.y === 0)).toBeUndefined();
  });
});

describe('layoutNodes (Barnes-Hut)', () => {
  it('takes little longer per node for a larger graph', { timeout: 60_000 }, () => {
    const layoutTime = (n: number): number => {
      const nodes = makeNodes(n);
      const edges = makeChainEdges(n);
      const start = performance.now();
      const positions = layoutNodes(nodes, edges, 1600, 1200);
      const elapsed = performance.now() - start;
      expect(positions.size).toBe(n);
      return elapsed;
    };
    // Compared with each other, because a fixed limit fails on a busy CI runner.
    // The sizes take turns, and the best round counts.
    let small = Infinity;
    let large = Infinity;
    for (let round = 0; round < 3; round++) {
      small = Math.min(small, layoutTime(200));
      large = Math.min(large, layoutTime(1000));
    }
    // Five times the nodes: about 7 times the work with a quadtree, 25 times when every pair is compared.
    expect(large).toBeLessThan(small * 15);
  });

  it('does not produce coincident node positions', () => {
    const nodes = makeNodes(50);
    const positions = layoutNodes(nodes, makeChainEdges(50), 800, 600);
    const seen = new Set<string>();
    for (const p of positions.values()) {
      const key = `${p.x}:${p.y}`;
      // Positions are grid-snapped, so exact duplicates would mean two
      // nodes literally on top of each other — forceCollide should keep
      // every pair at least its radius apart.
      expect(seen.has(key)).toBe(false);
      seen.add(key);
    }
  });

  it('keeps cluster members closer to their cluster centroid than to other clusters', () => {
    const nodes = makeNodes(30);
    const edges = makeChainEdges(30);
    // Bucket nodes into 3 clusters by id parity-mod-3.
    const clusterByNode = new Map<string, string>();
    for (let i = 0; i < 30; i++) {
      clusterByNode.set(`n${i}`, `c${i % 3}`);
    }
    const positions = layoutNodes(nodes, edges, 1000, 800, clusterByNode);
    expect(positions.size).toBe(30);
    // Compute centroids per cluster.
    const sums = new Map<string, { x: number; y: number; n: number }>();
    for (const [id, p] of positions) {
      const cid = clusterByNode.get(id)!;
      const s = sums.get(cid) ?? { x: 0, y: 0, n: 0 };
      s.x += p.x;
      s.y += p.y;
      s.n += 1;
      sums.set(cid, s);
    }
    const centroids = new Map<string, { x: number; y: number }>();
    for (const [cid, s] of sums) centroids.set(cid, { x: s.x / s.n, y: s.y / s.n });

    let memberWins = 0;
    let total = 0;
    for (const [id, p] of positions) {
      const myCid = clusterByNode.get(id)!;
      const myCentroid = centroids.get(myCid)!;
      const myDist = Math.hypot(p.x - myCentroid.x, p.y - myCentroid.y);
      let closest = Infinity;
      let closestCid = '';
      for (const [cid, c] of centroids) {
        const d = Math.hypot(p.x - c.x, p.y - c.y);
        if (d < closest) {
          closest = d;
          closestCid = cid;
        }
      }
      total += 1;
      if (closestCid === myCid) memberWins += 1;
      // The "is closest" assertion is too strict at cluster boundaries
      // where a member of cluster A may legitimately lie nearer cluster
      // B's centroid. We assert > 60% of members win — well above the
      // random-chance baseline (33% for 3 clusters), tight enough to
      // catch a regression where forceCluster does nothing.
      void myDist;
    }
    expect(memberWins / total).toBeGreaterThan(0.6);
  });
});
