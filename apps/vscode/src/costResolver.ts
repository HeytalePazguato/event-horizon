/**
 * CostResolver — holds cost per agent per source and resolves by precedence
 * (otel > statusline > agent-reported > transcript-estimated), carrying provenance
 * with every figure. Replaces last-writer-wins, which is an arrival-order race once a
 * second source exists.
 *
 * `agent-reported` is cost the agent runtime itself computed and exposed (OpenCode's
 * per-message cost via the session backfill). It is measured, not estimated.
 */

import { copyJson, TrackedMap, type MapPatch } from './changeLog.js';

export type CostSource = 'otel' | 'statusline' | 'agent-reported' | 'transcript-estimated';

/** Highest precedence first. */
export const COST_SOURCE_PRECEDENCE: readonly CostSource[] = ['otel', 'statusline', 'agent-reported', 'transcript-estimated'];

export interface CostMeta {
  model?: string;
  unpriced?: boolean;
}

export interface ResolvedCost {
  costUsd: number;
  source: CostSource;
  estimated: boolean;
}

export interface LiveCost {
  costUsd: number;
  meta?: CostMeta;
}

/** Per agent, the latest sample of each source. */
export type CostResolverState = Array<[string, Array<[CostSource, LiveCost]>]>;

export type CostResolverPatch = MapPatch<Array<[CostSource, LiveCost]>>;

export class CostResolver {
  /** A change replaces the agent's inner map, so that the outer one sees it. */
  private readonly entries = new TrackedMap<Map<CostSource, LiveCost>>();

  submit(agentId: string, source: CostSource, costUsd: number, meta?: CostMeta): void {
    if (!Number.isFinite(costUsd) || costUsd < 0) return;
    const perSource = this.entries.get(agentId);
    const next = { costUsd, meta };
    if (JSON.stringify(perSource?.get(source)) === JSON.stringify(next)) return;
    this.entries.set(agentId, new Map(perSource).set(source, next));
  }

  /** The latest sample one source reported for an agent. */
  get(agentId: string, source: CostSource): LiveCost | undefined {
    return this.entries.get(agentId)?.get(source);
  }

  serialize(): CostResolverState {
    return copyJson([...this.entries].map(([agentId, perSource]): CostResolverState[number] => [agentId, [...perSource]]));
  }

  /** Replace all figures and leave nothing for drainPatch. */
  restore(data: CostResolverState | null | undefined): void {
    this.entries.load(copyJson(data ?? []).map(([agentId, perSource]) => [agentId, new Map(perSource)]));
  }

  drainPatch(): CostResolverPatch | null {
    if (!this.entries.hasChanges()) return null;
    const { remove, set } = this.entries.drain();
    return copyJson({
      remove,
      set: set.map(([agentId, perSource]): CostResolverPatch['set'][number] => [agentId, [...perSource]]),
    });
  }

  applyPatch(data: CostResolverPatch): void {
    const { remove, set } = copyJson(data);
    this.entries.applyPatch({ remove, set: set.map(([agentId, perSource]) => [agentId, new Map(perSource)]) });
  }

  resolve(agentId: string): ResolvedCost | null {
    const perSource = this.entries.get(agentId);
    if (!perSource) return null;
    for (const source of COST_SOURCE_PRECEDENCE) {
      const entry = perSource.get(source);
      if (entry) {
        return {
          costUsd: entry.costUsd,
          source,
          estimated: source === 'transcript-estimated' || entry.meta?.unpriced === true,
        };
      }
    }
    return null;
  }

  clear(agentId: string): void {
    this.entries.delete(agentId);
  }
}
