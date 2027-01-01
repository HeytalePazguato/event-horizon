/**
 * Webview message handler — processes all messages from the extension host.
 * Extracted from index.tsx (Phase D — Webview Decomposition).
 */

import { useEffect, useRef, startTransition, type MutableRefObject } from 'react';
import type { ShipSpawn, SparkSpawn } from '@event-horizon/renderer';
import { useCommandCenterStore, clearAllBoostTimers } from '@event-horizon/ui';
import type { AgentState, AgentRuntimeState, AgentMetrics, Recommendation } from '@event-horizon/core';
import type { SkillInfo, MarketplaceSkillResult, PlanView, PlanSummary, RecommendationActionStatus, OpsTab } from '@event-horizon/ui';

/** Max visible ships between a given ordered (from→to) pair at once. */
const MAX_SHIPS_PER_PAIR = 2;

interface EventPayload {
  type: string;
  payload?: unknown;
}

export interface WebviewMessageDeps {
  vscodeApi: { postMessage: (msg: unknown) => void } | null;
  setAgents: React.Dispatch<React.SetStateAction<Array<{ id: string; name: string; agentType?: string; cwd?: string }>>>;
  setConnectedAgentTypes: React.Dispatch<React.SetStateAction<string[]>>;
  setAgentMap: React.Dispatch<React.SetStateAction<Record<string, AgentState>>>;
  setMetricsMap: React.Dispatch<React.SetStateAction<Record<string, AgentMetrics>>>;
  setShips: React.Dispatch<React.SetStateAction<ShipSpawn[]>>;
  setSparks: React.Dispatch<React.SetStateAction<SparkSpawn[]>>;
  setActiveSkillsView: React.Dispatch<React.SetStateAction<Record<string, { name: string; index: number }>>>;
  setMarketplaceSearchResults: React.Dispatch<React.SetStateAction<MarketplaceSkillResult[]>>;
  setMarketplaceSearchLoading: React.Dispatch<React.SetStateAction<boolean>>;
  setMarketplaceSearchSource: React.Dispatch<React.SetStateAction<string>>;
  setMarketplaceSearchError: React.Dispatch<React.SetStateAction<'timeout' | 'error' | null>>;
  agentMapRef: MutableRefObject<Record<string, AgentState>>;
  metricsMapRef: MutableRefObject<Record<string, AgentMetrics>>;
  agentLastSeenRef: MutableRefObject<Record<string, number>>;
  activeFilesRef: MutableRefObject<Map<string, Array<{ agentId: string; ts: number }>>>;
  recentSparkPairsRef: MutableRefObject<Map<string, number>>;
  activeSkillsRef: MutableRefObject<Map<string, string>>;
  invokedSkillNamesRef: MutableRefObject<Set<string>>;
  shipTimerIdsRef: MutableRefObject<Set<ReturnType<typeof setTimeout>>>;
  addLog: (log: { id: string; ts: string; agentId: string; agentName: string; type: string; skillName?: string }) => void;
  incrementTiered: (id: string) => void;
  setPlan: React.Dispatch<React.SetStateAction<PlanView>>;
  setPlans: React.Dispatch<React.SetStateAction<PlanSummary[]>>;
  setRoles: React.Dispatch<React.SetStateAction<Array<{ id: string; name: string; description: string; skills: string[]; instructions: string; builtIn: boolean }>>>;
  setRoleAssignments: React.Dispatch<React.SetStateAction<Array<{ roleId: string; agentType: string | null; agentId: string | null }>>>;
  setAgentProfiles: React.Dispatch<React.SetStateAction<Array<{ agentType: string; totalTasks: number; completedTasks: number; failedTasks: number; overallSuccessRate: number; avgDurationMs: number; avgCostUsd: number; byRole: Record<string, { total: number; completed: number; failed: number; avgDurationMs: number; avgCostUsd: number; avgTokens: number; successRate: number }>; lastUpdated: number }>>>;
  setKnowledgeWorkspace: React.Dispatch<React.SetStateAction<Array<{ key: string; value: string; scope: 'workspace' | 'plan'; author: string; authorId: string; createdAt: number; updatedAt: number }>>>;
  setKnowledgePlan: React.Dispatch<React.SetStateAction<Array<{ key: string; value: string; scope: 'workspace' | 'plan'; author: string; authorId: string; createdAt: number; updatedAt: number }>>>;
  setHeartbeatStatuses?: React.Dispatch<React.SetStateAction<Record<string, string>>>;
  setTraceSpans?: React.Dispatch<React.SetStateAction<Array<{ id: string; runId: string; spanType: string; name: string; agentId: string; parentSpanId?: string; startMs: number; endMs: number; durationMs: number; metadata: Record<string, unknown> }>>>;
  setTraceAggregate?: React.Dispatch<React.SetStateAction<Record<string, number>>>;
  setMcpServers?: React.Dispatch<React.SetStateAction<Record<string, Array<{ name: string; connected: boolean; toolCount: number }>>>>;
  setCompactingAgentIds?: React.Dispatch<React.SetStateAction<Record<string, boolean>>>;
  setSpawnBeams?: React.Dispatch<React.SetStateAction<Array<{ fromAgentId: string; toAgentId: string; color: number; startTime: number }>>>;
  setOrchestratorAgentIds?: React.Dispatch<React.SetStateAction<Record<string, boolean>>>;
  setOrchestratorMap?: React.Dispatch<React.SetStateAction<Record<string, string>>>;
  setAgentRoleMap?: React.Dispatch<React.SetStateAction<Record<string, string>>>;
  setCostInsights?: React.Dispatch<React.SetStateAction<unknown>>;
  setCostRecommendations?: React.Dispatch<React.SetStateAction<Recommendation[]>>;
  setRecommendationStatus?: React.Dispatch<React.SetStateAction<Record<string, RecommendationActionStatus>>>;
  setRequestedOpsTab?: React.Dispatch<React.SetStateAction<{ tab: OpsTab; at: number } | null>>;
  setContextLayers?: React.Dispatch<React.SetStateAction<Record<string, unknown> | null>>;
  setPersistedSearchResults?: React.Dispatch<React.SetStateAction<import('@event-horizon/ui').PersistedSearchResult[] | null>>;
  setTaskExecutionEvents?: React.Dispatch<React.SetStateAction<{ taskId: string; events: import('@event-horizon/ui').PersistedSearchResult[] } | null>>;
  setWormholes?: React.Dispatch<React.SetStateAction<Array<{ id: string; sourceAgentId: string; targetAgentId: string; strength: number }>>>;
  setGraphStats?: React.Dispatch<React.SetStateAction<{ nodeCount: number; edgeCount: number; fileCount: number; lastBuildAt?: number; workspaceOpen?: boolean } | null>>;
  setGraphBrowseResult?: React.Dispatch<React.SetStateAction<{ requestId: string; nodes: unknown[]; edges: unknown[]; total: number; page: number; pageSize: number } | null>>;
  setGraphNodeDetails?: React.Dispatch<React.SetStateAction<{ requestId: string; node: unknown | null; in: unknown[]; out: unknown[]; rationale: unknown[]; recentActivity: unknown[] } | null>>;
  setGraphBuildProgress?: React.Dispatch<React.SetStateAction<{ filesProcessed: number; filesTotal: number; nodesCreated: number; edgesCreated: number; phase: string } | null>>;
  /**
   * Called when the extension signals that the graph rebuilt in bulk.
   * The webview increments a counter that the browse-request useEffect
   * watches, forcing a fresh fetch of nodes/edges.
   */
  bumpGraphRefreshNonce?: () => void;
}

export function useWebviewMessages(deps: WebviewMessageDeps): void {
  const {
    vscodeApi,
    setAgents, setConnectedAgentTypes, setAgentMap, setMetricsMap,
    setShips, setSparks, setActiveSkillsView,
    setMarketplaceSearchResults, setMarketplaceSearchLoading, setMarketplaceSearchSource, setMarketplaceSearchError,
    agentMapRef, metricsMapRef, agentLastSeenRef,
    activeFilesRef, recentSparkPairsRef, activeSkillsRef, invokedSkillNamesRef,
    shipTimerIdsRef, addLog, incrementTiered,
  } = deps;

  // Refs to avoid stale closures — these are updated on every render in index.tsx
  const depsRef = useRef(deps);
  depsRef.current = deps;

  // Debounce refs for singularity stats: max 1 update/sec, skip if values unchanged
  const singularityDebounceTimerRef = useRef<number | null>(null);
  const lastSingularityStatsRef = useRef<{ totalTokens: number; totalCostUsd: number } | null>(null);
  // Ledger grand total from the host. Includes evicted agents, whose metrics this
  // webview drops on agent.terminate, so it is preferred over summing metrics.
  const hostCostTotalRef = useRef<number | null>(null);
  // Resolved cost that arrived before the agent's first event created its metrics entry.
  const pendingCostRef = useRef(new Map<string, { costUsd: number; estimated: boolean }>());

  useEffect(() => {
    const flushSingularityStats = () => {
      const currentMetrics = Object.values(metricsMapRef.current);
      let totalTokens = 0;
      let totalCost = 0;
      let hasTokenData = false;
      let hasCostData = false;
      for (const am of currentMetrics) {
        const input = am.inputTokens ?? -1;
        const output = am.outputTokens ?? -1;
        const cost = am.estimatedCostUsd ?? -1;
        if (input >= 0) { totalTokens += input; hasTokenData = true; }
        if (output >= 0) { totalTokens += output; hasTokenData = true; }
        if (cost >= 0) { totalCost += cost; hasCostData = true; }
      }
      if (!hasTokenData) totalTokens = -1;
      if (!hasCostData) totalCost = -1;
      if (hostCostTotalRef.current !== null && hostCostTotalRef.current > 0) totalCost = hostCostTotalRef.current;

      const newStats = { totalTokens, totalCostUsd: totalCost };
      const oldStats = lastSingularityStatsRef.current;
      if (!oldStats || oldStats.totalTokens !== newStats.totalTokens || oldStats.totalCostUsd !== newStats.totalCostUsd) {
        const s = useCommandCenterStore.getState();
        s.setSingularityStats({ ...s.singularityStats, ...newStats });
        lastSingularityStatsRef.current = newStats;
      }
      singularityDebounceTimerRef.current = null;
    };

    const processEvent = (msg: EventPayload) => {

      // ── Dispatch map for non-event messages ──
      if (msg?.type === 'toggle-view') {
        useCommandCenterStore.getState().toggleViewMode();
        return;
      }
      if (msg?.type === 'agent-cost') {
        const c = msg as unknown as { agentId?: string; costUsd?: number; estimated?: boolean };
        if (typeof c.agentId !== 'string' || typeof c.costUsd !== 'number') return;
        const agentId = c.agentId;
        const costUsd = c.costUsd;
        // Kept for when the agent's first event creates its metrics entry.
        pendingCostRef.current.set(agentId, { costUsd, estimated: c.estimated === true });
        setMetricsMap((prev) => {
          const m = prev[agentId];
          if (!m) return prev;
          return { ...prev, [agentId]: { ...m, estimatedCostUsd: costUsd, estimated: c.estimated === true } };
        });
        if (singularityDebounceTimerRef.current === null) {
          singularityDebounceTimerRef.current = setTimeout(flushSingularityStats, 1000) as unknown as number;
        }
        return;
      }
      if (msg?.type === 'cost-totals') {
        const totals = msg as unknown as { totalUsd?: number };
        if (typeof totals.totalUsd === 'number') hostCostTotalRef.current = totals.totalUsd;
        flushSingularityStats();
        return;
      }
      if (msg?.type === 'connected-agents') {
        setConnectedAgentTypes((msg as unknown as { agentTypes: string[] }).agentTypes ?? []);
        return;
      }
      if (msg?.type === 'init-state') {
        clearAllBoostTimers();
        const init = msg as unknown as { agents: AgentState[]; metrics: AgentMetrics[] };
        setAgents(init.agents.map((a) => ({ id: a.id, name: a.name, agentType: a.type, cwd: a.cwd })));
        setAgentMap(Object.fromEntries(init.agents.map((a) => [a.id, a])));
        setMetricsMap(Object.fromEntries(init.metrics.map((m) => [m.agentId, m])));
        return;
      }
      if (msg?.type === 'init-medals') {
        const data = msg as unknown as { unlockedAchievements: string[]; achievementTiers: Record<string, number>; achievementCounts: Record<string, number> };
        if (data.unlockedAchievements?.length > 0) {
          useCommandCenterStore.setState({
            unlockedAchievements: data.unlockedAchievements,
            achievementTiers: data.achievementTiers ?? {},
            achievementCounts: data.achievementCounts ?? {},
          });
        }
        // Mark medals hydrated so achievement triggers can now fire without duplicating already-earned toasts
        useCommandCenterStore.getState().markMedalsHydrated();
        return;
      }
      if (msg?.type === 'init-singularity') {
        const data = msg as unknown as { stats: Record<string, unknown> };
        if (data.stats) {
          const current = useCommandCenterStore.getState().singularityStats;
          useCommandCenterStore.getState().setSingularityStats({ ...current, ...data.stats } as typeof current);
        }
        return;
      }
      if (msg?.type === 'verify-approvals-update') {
        const data = msg as unknown as { approvals?: import('@event-horizon/ui').VerifyApproval[] };
        useCommandCenterStore.getState().setVerifyApprovals(data.approvals ?? []);
        return;
      }
      if (msg?.type === 'mcp-clients-update') {
        const data = msg as unknown as { clients?: import('@event-horizon/ui').McpClient[]; ask?: boolean };
        useCommandCenterStore.getState().setMcpClients(data.clients ?? [], data.ask !== false);
        return;
      }
      if (msg?.type === 'init-settings') {
        const data = msg as unknown as {
          settings?: import('@event-horizon/ui').VisualSettings;
          achievementsEnabled?: boolean;
          animationSpeed?: number;
          tourCompleted?: boolean;
          viewMode?: 'universe' | 'operations';
          fileLockingEnabled?: boolean;
          askBeforeVerify?: boolean;
          planShowAllColumns?: boolean;
          fontSize?: 'small' | 'default' | 'large';
        };
        const store = useCommandCenterStore.getState();
        if (data.settings) store.setVisualSettings(data.settings);
        if (data.achievementsEnabled !== undefined) store.setAchievementsEnabled(data.achievementsEnabled);
        if (data.animationSpeed !== undefined) store.setAnimationSpeed(data.animationSpeed);
        if (data.tourCompleted !== undefined) store.setTourCompleted(data.tourCompleted);
        if (data.viewMode) store.setViewMode(data.viewMode);
        if (data.fileLockingEnabled !== undefined) store.setFileLockingEnabled(data.fileLockingEnabled);
        if (data.askBeforeVerify !== undefined) store.setAskBeforeVerify(data.askBeforeVerify);
        if (data.planShowAllColumns !== undefined) store.setPlanShowAllColumns(data.planShowAllColumns);
        if (data.fontSize) store.setFontSize(data.fontSize);
        // Mark settings hydrated so the initial view can render without flash
        store.markSettingsHydrated();
        return;
      }
      if (msg?.type === 'plan-update') {
        const data = msg as unknown as { plan: PlanView };
        if (data.plan) depsRef.current.setPlan(data.plan);
        return;
      }
      if (msg?.type === 'plan-completed') {
        // Synthesis beams: all workers beam results back to orchestrator
        const data = msg as unknown as { orchestratorAgentId: string; workerAgentIds: string[] };
        if (data.orchestratorAgentId && data.workerAgentIds && depsRef.current.setSpawnBeams) {
          const now = Date.now(); // wall-clock; BeamSystem uses Date.now() too
          const beams = data.workerAgentIds.map((wId: string) => ({
            fromAgentId: wId,
            toAgentId: data.orchestratorAgentId,
            color: 0x40a060, // green for synthesis
            startTime: now,
            createdAtMs: now,
          }));
          depsRef.current.setSpawnBeams((prev) => [...prev, ...beams]);
        }
        return;
      }
      if (msg?.type === 'orchestrator-update') {
        const data = msg as unknown as {
          orchestratorAgentIds?: Record<string, boolean>;
          orchestratorMap?: Record<string, string>;
        };
        if (data.orchestratorAgentIds && depsRef.current.setOrchestratorAgentIds) {
          depsRef.current.setOrchestratorAgentIds(data.orchestratorAgentIds);
        }
        if (data.orchestratorMap && depsRef.current.setOrchestratorMap) {
          depsRef.current.setOrchestratorMap(data.orchestratorMap);
        }
        return;
      }
      if (msg?.type === 'plans-update') {
        const data = msg as unknown as { plans: PlanSummary[]; activePlan?: PlanView };
        if (data.plans) depsRef.current.setPlans(data.plans);
        if (data.activePlan) depsRef.current.setPlan(data.activePlan);
        return;
      }
      if (msg?.type === 'roles-update') {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const data = msg as any;
        if (data.roles) depsRef.current.setRoles(data.roles);
        if (data.assignments) depsRef.current.setRoleAssignments(data.assignments);
        if (data.profiles) depsRef.current.setAgentProfiles(data.profiles);
        if (data.agentRoleMap && depsRef.current.setAgentRoleMap) {
          depsRef.current.setAgentRoleMap(data.agentRoleMap);
        }
        return;
      }
      if (msg?.type === 'heartbeat-update') {
        const data = msg as unknown as { heartbeats: Record<string, string> };
        if (data.heartbeats && depsRef.current.setHeartbeatStatuses) {
          depsRef.current.setHeartbeatStatuses(data.heartbeats);
        }
        return;
      }
      if (msg?.type === 'knowledge-update') {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const data = msg as any;
        startTransition(() => {
          if (data.workspace) depsRef.current.setKnowledgeWorkspace(data.workspace);
          if (data.plan) depsRef.current.setKnowledgePlan(data.plan);
        });
        return;
      }
      if (msg?.type === 'traces-update') {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const data = msg as any;
        startTransition(() => {
          if (data.spans && depsRef.current.setTraceSpans) {
            depsRef.current.setTraceSpans(data.spans);
          }
          if (data.aggregate && depsRef.current.setTraceAggregate) {
            depsRef.current.setTraceAggregate(data.aggregate);
          }
        });
        return;
      }
      if (msg?.type === 'recommendation-action-result') {
        const r = msg as unknown as { id?: string; ok?: boolean; message?: string };
        if (typeof r.id === 'string' && r.id && depsRef.current.setRecommendationStatus) {
          const id = r.id;
          depsRef.current.setRecommendationStatus((prev) => ({ ...prev, [id]: { state: r.ok ? 'ok' : 'error', message: r.message ?? '' } }));
          // Success notes fade; errors stay until the next attempt.
          if (r.ok) {
            setTimeout(() => depsRef.current.setRecommendationStatus?.((prev) => {
              if (prev[id]?.state !== 'ok') return prev;
              const next = { ...prev }; delete next[id]; return next;
            }), 6_000);
          }
        }
        return;
      }
      if (msg?.type === 'focus-agent') {
        const agentId = (msg as unknown as { agentId?: string }).agentId;
        if (typeof agentId === 'string') {
          const store = useCommandCenterStore.getState();
          store.setSelectedAgent(agentId);
          store.setViewMode('universe');
          store.requestCenter();
        }
        return;
      }
      if (msg?.type === 'open-plan-task') {
        useCommandCenterStore.getState().setViewMode('operations');
        depsRef.current.setRequestedOpsTab?.({ tab: 'plan', at: Date.now() });
        return;
      }
      if (msg?.type === 'cost-insights-update') {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const data = msg as any;
        if (depsRef.current.setCostInsights) {
          depsRef.current.setCostInsights(data.insights ?? null);
        }
        if (depsRef.current.setCostRecommendations) {
          depsRef.current.setCostRecommendations(data.recommendations ?? []);
        }
        if (data.contextLayers && depsRef.current.setContextLayers) {
          depsRef.current.setContextLayers(data.contextLayers);
        }
        return;
      }
      if (msg?.type === 'search-results') {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const data = msg as any;
        if (depsRef.current.setPersistedSearchResults) {
          depsRef.current.setPersistedSearchResults(data.events ?? []);
        }
        return;
      }
      if (msg?.type === 'task-execution-events') {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const data = msg as any;
        if (depsRef.current.setTaskExecutionEvents) {
          depsRef.current.setTaskExecutionEvents({ taskId: data.taskId, events: data.events ?? [] });
        }
        return;
      }
      if (msg?.type === 'wormhole-update') {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const data = msg as any;
        const ws = (data.data?.wormholes ?? data.wormholes ?? []) as Array<{ id: string; sourceAgentId: string; targetAgentId: string; strength: number }>;
        if (depsRef.current.setWormholes) {
          // Preserve any wormholes whose id starts with "demo-" (seeded by the
          // demo simulation) so the periodic extension-host broadcast doesn't
          // wipe them. Replace only the non-demo entries with the broadcast.
          depsRef.current.setWormholes((prev) => {
            const demoOnly = prev.filter((w) => w.id.startsWith('demo-'));
            return [...demoOnly, ...ws];
          });
        }
        return;
      }
      if (msg?.type === 'graph-stats-update') {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const data = msg as any;
        depsRef.current.setGraphStats?.(data.stats ?? null);
        return;
      }
      if (msg?.type === 'graph-browse-result') {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const data = msg as any;
        depsRef.current.setGraphBrowseResult?.(data ?? null);
        return;
      }
      if (msg?.type === 'graph-node-details') {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const data = msg as any;
        depsRef.current.setGraphNodeDetails?.(data ?? null);
        return;
      }
      if (msg?.type === 'graph-build-progress') {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const data = msg as any;
        // `done: true` clears the build state so the UI exits "Building...".
        if (data && data.done) {
          depsRef.current.setGraphBuildProgress?.(null);
        } else {
          depsRef.current.setGraphBuildProgress?.(data ?? null);
        }
        return;
      }
      if (msg?.type === 'graph-data-changed') {
        // After /eh:optimize-context rebuilds the graph, bump the refresh
        // nonce so the browse-request useEffect re-fires with fresh state.
        depsRef.current.bumpGraphRefreshNonce?.();
        return;
      }
      if (msg?.type === 'mcp-servers-update') {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const data = msg as any;
        if (data.agentId && data.servers && depsRef.current.setMcpServers) {
          depsRef.current.setMcpServers((prev: Record<string, Array<{ name: string; connected: boolean; toolCount: number }>>) => ({
            ...prev,
            [data.agentId]: (data.servers as Array<{ name: string; status?: string; connected?: boolean; toolCount?: number }>).map((s: { name: string; status?: string; connected?: boolean; toolCount?: number }) => ({
              name: s.name,
              connected: s.connected ?? s.status === 'connected',
              toolCount: s.toolCount ?? 0,
            })),
          }));
        }
        return;
      }
      if (msg?.type === 'compaction-event') {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const data = msg as any;
        const agentId = data.agentId as string;
        const preTokens = data.preTokens as number | undefined;
        const postTokens = data.postTokens as number | undefined;

        // Add compaction log entry + timeline (non-urgent — wrapped in startTransition)
        const store = useCommandCenterStore.getState();
        const agentState = depsRef.current.agentMapRef.current[agentId];
        startTransition(() => {
          store.addLog({
            id: `compaction-${Date.now()}-${agentId}`,
            ts: new Date().toLocaleTimeString(),
            agentId,
            agentName: agentId.slice(0, 12),
            type: 'compaction',
          });
          store.addTimelineEntry({
            ts: Date.now(),
            agentId,
            agentName: agentState?.name ?? agentId,
            agentType: agentState?.type ?? 'unknown',
            kind: 'compaction',
            label: preTokens && postTokens
              ? `Context compacted: ${preTokens} -> ${postTokens} tokens`
              : 'Context compacted',
          });
        });

        // Trigger compaction visual on planet
        if (depsRef.current.setCompactingAgentIds) {
          depsRef.current.setCompactingAgentIds((prev: Record<string, boolean>) => ({ ...prev, [agentId]: true }));
          // Clear after animation duration (1.5s)
          setTimeout(() => {
            depsRef.current.setCompactingAgentIds?.((prev: Record<string, boolean>) => {
              const next = { ...prev };
              delete next[agentId];
              return next;
            });
          }, 1600);
        }
        return;
      }
      if (msg?.type === 'skills-update') {
        const data = msg as unknown as { skills: SkillInfo[] };
        const newSkills = data.skills ?? [];
        useCommandCenterStore.getState().setSkills(newSkills);
        useCommandCenterStore.getState().recalibrateTieredAchievement('plugin_collector', newSkills.length);
        return;
      }
      if (msg?.type === 'marketplace-search-results') {
        const data = msg as unknown as { results: MarketplaceSkillResult[]; source: string };
        setMarketplaceSearchResults(data.results ?? []);
        setMarketplaceSearchLoading(false);
        setMarketplaceSearchSource(data.source ?? '');
        return;
      }
      if (msg?.type === 'marketplace-search-error') {
        const data = msg as unknown as { reason?: string; source?: string };
        setMarketplaceSearchResults([]);
        setMarketplaceSearchLoading(false);
        setMarketplaceSearchError((data.reason === 'timeout' ? 'timeout' : 'error') as 'timeout' | 'error');
        setMarketplaceSearchSource(data.source ?? '');
        return;
      }

      // ── Historical event replay from persistence ──
      if (msg?.type === 'event-history') {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const data = msg as any;
        const events = (data.events ?? []) as Array<{
          agentId: string; agentName: string; agentType: string; type: string;
          timestamp: number; payload?: Record<string, unknown>;
        }>;
        const sessions = (data.sessions ?? []) as Array<{
          agentId: string; agentName?: string; agentType: string;
          sessionStart: number; sessionEnd?: number; cwd?: string;
        }>;

        // Replay historical agents from sessions — skip sessions that already ended.
        // A terminated session (sessionEnd set) represents a dead agent; replaying
        // it as a planet creates phantom agents that pile up across reloads.
        // Also skip sessions older than 10 minutes — workers that died without
        // sending agent.terminate leave sessionEnd=null forever, so they'd otherwise
        // resurrect on every reload.
        const sessionStaleCutoffMs = Date.now() - 10 * 60 * 1000;
        for (const session of sessions) {
          if (session.sessionEnd) continue;
          if (session.sessionStart < sessionStaleCutoffMs) continue;
          const existing = agentMapRef.current[session.agentId];
          if (!existing) {
            const state: AgentState = {
              id: session.agentId,
              name: session.agentName ?? session.agentId,
              type: session.agentType as AgentRuntimeState,
              state: 'idle',
              cwd: session.cwd,
            } as AgentState;
            setAgentMap((prev) => ({ ...prev, [session.agentId]: state }));
            setAgents((prev) => {
              if (prev.some((a) => a.id === session.agentId)) return prev;
              return [...prev, { id: session.agentId, name: session.agentName ?? session.agentId, agentType: session.agentType, cwd: session.cwd }];
            });
          }
        }

        // Replay historical log entries (non-urgent — wrapped in startTransition)
        startTransition(() => {
          for (const evt of [...events].reverse()) {
            addLog({
              id: `hist-${evt.timestamp}-${evt.agentId}`,
              ts: new Date(evt.timestamp).toLocaleTimeString(),
              agentId: evt.agentId,
              agentName: evt.agentName ?? evt.agentId,
              type: evt.type,
              skillName: evt.payload?.isSkill ? (evt.payload.skillName as string | undefined) : undefined,
            });
          }
        });
        return;
      }

      if (msg?.type !== 'event' || !msg.payload) return;

      // ── Agent event processing ──
      const raw = msg.payload as {
        agentId?: string;
        agentName?: string;
        agentType?: string;
        type?: string;
        payload?: Record<string, unknown>;
      };
      const agentId = raw.agentId ?? 'unknown';
      const agentName = raw.agentName ?? agentId;
      const agentType = raw.agentType ?? 'unknown';
      const type = raw.type ?? 'agent.spawn';

      const logSkillName = raw.payload?.isSkill ? (raw.payload.skillName as string | undefined) : undefined;
      startTransition(() => {
        addLog({ id: `${Date.now()}-${agentId}`, ts: new Date().toLocaleTimeString(), agentId, agentName, type, skillName: logSkillName });
      });

      // ── Singularity stats tracking ──
      const store = useCommandCenterStore.getState();
      if (!store.singularityStats.firstEventAt) store.incrementSingularityStat('firstEventAt');
      store.incrementSingularityStat('eventsWitnessed');
      if (type === 'agent.error') {
        store.incrementSingularityStat('errorsWitnessed');
        const errFilePath = raw.payload?.filePath as string | undefined;
        if (errFilePath) {
          const errNorm = errFilePath.replace(/\\/g, '/').toLowerCase();
          const errBase = errFilePath.split(/[/\\]/).pop() ?? errFilePath;
          const errCwd = agentMapRef.current[agentId]?.cwd;
          store.recordFileOp(errNorm, errBase, agentId, agentName, agentType, 'error', errCwd);
        }
      }

      // ── Timeline recording (non-urgent — wrapped in startTransition) ──
      const tlBase = { ts: Date.now(), agentId, agentName, agentType };
      startTransition(() => {
        if (type === 'agent.spawn') store.addTimelineEntry({ ...tlBase, kind: 'state', label: 'spawned' });
        else if (type === 'agent.terminate') store.addTimelineEntry({ ...tlBase, kind: 'state', label: 'terminated' });
        else if (type === 'agent.error') store.addTimelineEntry({ ...tlBase, kind: 'error', label: (raw.payload?.message as string)?.slice(0, 60) ?? 'error' });
        else if (type === 'tool.call') {
          const toolName = (raw.payload?.toolName as string) ?? 'unknown';
          store.addTimelineEntry({ ...tlBase, kind: 'tool', label: toolName });
        } else if (type === 'file.read' || type === 'file.write') {
          const fp = (raw.payload?.filePath as string) ?? '';
          const fn = fp.split(/[/\\]/).pop() ?? fp;
          store.addTimelineEntry({ ...tlBase, kind: 'file', label: `${type === 'file.write' ? 'W' : 'R'} ${fn}` });
        }
      });

      // Spawn beam: when an agent spawns with a spawner (orchestrator context), fire a beam
      if (type === 'agent.spawn' && raw.payload?.spawnedBy && depsRef.current.setSpawnBeams) {
        const spawnerId = raw.payload.spawnedBy as string;
        const AGENT_TYPE_BEAM_COLORS: Record<string, number> = {
          'claude-code': 0x88aaff,
          'copilot': 0xcc88ff,
          'opencode': 0x88ffaa,
          'cursor': 0x44ddcc,
        };
        const beamColor = AGENT_TYPE_BEAM_COLORS[agentType] ?? 0xffcc44;
        const now = Date.now(); // wall-clock; BeamSystem uses Date.now() too
        depsRef.current.setSpawnBeams((prev) => [...prev, {
          fromAgentId: spawnerId,
          toAgentId: agentId,
          color: beamColor,
          startTime: now,
          createdAtMs: now,
        }]);
      }

      // agent.terminate: clean up all state for this agent
      if (type === 'agent.terminate') {
        store.incrementSingularityStat('planetsSwallowed');
        setAgents((prev) => prev.filter((a) => a.id !== agentId));
        setAgentMap((prev) => { const n = { ...prev }; delete n[agentId]; return n; });
        setMetricsMap((prev) => { const n = { ...prev }; delete n[agentId]; return n; });
        delete agentLastSeenRef.current[agentId];
        activeSkillsRef.current.delete(agentId);
        setActiveSkillsView((prev) => { const next = { ...prev }; delete next[agentId]; return next; });
        return;
      }

      if (type === 'data.transfer') {
        const toAgentId = raw.payload?.toAgentId as string | undefined;
        if (toAgentId) {
          const shipId = `ship-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
          const payloadSize = (raw.payload?.payloadSize as number | undefined) ?? 1;
          setShips((prev) => {
            const pairCount = prev.filter((s) => s.fromAgentId === agentId && s.toAgentId === toAgentId).length;
            if (pairCount >= MAX_SHIPS_PER_PAIR) return prev;
            return [...prev, { id: shipId, fromAgentId: agentId, toAgentId, payloadSize, fromAgentType: agentType }];
          });
          store.incrementSingularityStat('shipsObserved');
          const timerId = setTimeout(() => {
            setShips((prev) => prev.filter((s) => s.id !== shipId));
            shipTimerIdsRef.current.delete(timerId);
          }, 20000);
          shipTimerIdsRef.current.add(timerId);
        }
        return;
      }

      // Upsert agent
      const eventCwd = raw.payload?.cwd as string | undefined;
      setAgents((prev) => {
        const existing = prev.find((a) => a.id === agentId);
        if (existing) {
          if (eventCwd && !existing.cwd) {
            return prev.map((a) => a.id === agentId ? { ...a, cwd: eventCwd } : a);
          }
          return prev;
        }
        store.incrementTieredAchievement('agent_connected');
        store.incrementSingularityStat('agentsSeen');
        return [...prev, { id: agentId, name: agentName, agentType, cwd: eventCwd }];
      });
      setAgentMap((prev) => {
        const prevAgent = prev[agentId];
        let state: AgentRuntimeState;
        if (type === 'agent.error') state = 'error';
        else if (type === 'agent.waiting') state = 'waiting';
        else if (type === 'task.start') state = 'thinking';
        else if (type === 'tool.call') state = 'thinking';
        else if (type === 'task.progress') state = 'thinking';
        else if (type === 'tool.result') state = 'thinking';
        else if (type === 'task.complete' || type === 'task.fail') state = 'idle';
        else if (type === 'agent.spawn') state = prevAgent?.state ?? 'idle';
        else state = prevAgent?.state ?? 'idle';
        const cwd = (raw.payload?.cwd as string | undefined) ?? prevAgent?.cwd;
        return {
          ...prev,
          [agentId]: { id: agentId, name: agentName, type: agentType, state, currentTaskId: (raw.payload?.taskId as string | null) ?? prevAgent?.currentTaskId ?? null, cwd },
        };
      });

      // Update metrics
      const isHighLoad = type === 'task.progress' || type === 'tool.call' || type === 'tool.result';
      const loadTarget = isHighLoad ? 0.7 : 0.3;
      const isSubagent = !!(raw.payload?.isSubagent);
      const isToolFailure = !!(raw.payload?.isToolFailure);
      const toolName = (raw.payload?.toolName as string) ?? undefined;
      agentLastSeenRef.current[agentId] = Date.now();
      setMetricsMap((prev) => {
        const m = prev[agentId];
        const isTaskStart = type === 'task.start' && !isSubagent;
        const isTaskEnd = (type === 'task.complete' || type === 'task.fail') && !isSubagent;
        const activeTasks = isTaskStart ? (m?.activeTasks ?? 0) + 1 : isTaskEnd ? Math.max(0, (m?.activeTasks ?? 0) - 1) : (m?.activeTasks ?? 0);
        const activeSubagents = (type === 'task.start' && isSubagent)
          ? (m?.activeSubagents ?? 0) + 1
          : ((type === 'task.complete' || type === 'task.fail') && isSubagent)
            ? Math.max(0, (m?.activeSubagents ?? 0) - 1)
            : (m?.activeSubagents ?? 0);
        const tb = { ...(m?.toolBreakdown ?? {}) };
        if (type === 'tool.call' && toolName) tb[toolName] = (tb[toolName] ?? 0) + 1;
        const inputTokens = typeof raw.payload?.inputTokens === 'number' ? raw.payload.inputTokens as number : (m?.inputTokens ?? -1);
        const outputTokens = typeof raw.payload?.outputTokens === 'number' ? raw.payload.outputTokens as number : (m?.outputTokens ?? -1);
        // Cost is resolved host-side (source precedence + ledger) and arrives as
        // 'agent-cost'; raw payload costUsd is per-source and would race it.
        const pendingCost = m ? undefined : pendingCostRef.current.get(agentId);
        const estimatedCostUsd = m?.estimatedCostUsd ?? pendingCost?.costUsd ?? -1;
        return {
          ...prev,
          [agentId]: {
            agentId, load: (m?.load ?? 0.3) * 0.9 + loadTarget * 0.1,
            toolCalls: (m?.toolCalls ?? 0) + (type === 'tool.call' ? 1 : 0),
            toolFailures: (m?.toolFailures ?? 0) + (isToolFailure ? 1 : 0),
            promptsSubmitted: (m?.promptsSubmitted ?? 0) + (isTaskStart ? 1 : 0),
            subagentSpawns: (m?.subagentSpawns ?? 0) + (type === 'task.start' && isSubagent ? 1 : 0),
            activeSubagents, activeTasks,
            errorCount: type === 'agent.error' ? (m?.errorCount ?? 0) + 1 : (m?.errorCount ?? 0),
            sessionStartedAt: m?.sessionStartedAt ?? Date.now(),
            toolBreakdown: tb, inputTokens, outputTokens, estimatedCostUsd, estimated: m?.estimated ?? pendingCost?.estimated ?? false, lastUpdated: Date.now(),
          },
        };
      });

      // Singularity token/cost totals — debounced to max 1/sec, skip if unchanged
      if (typeof raw.payload?.inputTokens === 'number' || typeof raw.payload?.outputTokens === 'number' || typeof raw.payload?.costUsd === 'number') {
        if (singularityDebounceTimerRef.current === null) {
          singularityDebounceTimerRef.current = setTimeout(flushSingularityStats, 1000) as unknown as number;
        }
      }

      // Active skill tracking
      if (raw.payload?.isSkill) {
        const skillName = raw.payload.skillName as string | undefined;
        if (type === 'tool.call' && skillName) {
          const currentSkills = useCommandCenterStore.getState().skills;
          const idx = currentSkills.findIndex((s) => s.name === skillName);
          if (idx >= 0) {
            activeSkillsRef.current.set(agentId, skillName);
            if (!invokedSkillNamesRef.current.has(skillName)) {
              invokedSkillNamesRef.current.add(skillName);
              incrementTiered('skill_master');
            }
            setActiveSkillsView((prev) => ({ ...prev, [agentId]: { name: skillName, index: idx } }));
            const matchedSkill = currentSkills[idx];
            if (matchedSkill?.context === 'fork' || raw.payload?.isSubagent) {
              const probeId = `skill-probe-${agentId}-${Date.now()}`;
              setShips((prev) => [...prev, { id: probeId, fromAgentId: agentId, toAgentId: agentId, payloadSize: 1, isSkillProbe: true }]);
              const probeTimerId = setTimeout(() => {
                setShips((prev) => prev.filter((s) => s.id !== probeId));
                shipTimerIdsRef.current.delete(probeTimerId);
              }, 15000);
              shipTimerIdsRef.current.add(probeTimerId);
            }
          }
        } else if (type === 'tool.result') {
          activeSkillsRef.current.delete(agentId);
          setActiveSkillsView((prev) => { const next = { ...prev }; delete next[agentId]; return next; });
        }
      }

      // File activity heatmap + collision lightning
      const filePath = raw.payload?.filePath as string | undefined;
      if (filePath && (type === 'tool.call' || type === 'tool.result' || type === 'file.write' || type === 'file.read')) {
        const normalized = filePath.replace(/\\/g, '/').toLowerCase();
        const fileBasename = filePath.split(/[/\\]/).pop() ?? filePath;
        const fileOp = (type === 'file.write' || type === 'tool.call') ? 'write' : 'read';
        const fileCwd = agentMapRef.current[agentId]?.cwd ?? eventCwd;
        useCommandCenterStore.getState().recordFileOp(normalized, fileBasename, agentId, agentName, agentType, fileOp, fileCwd);

        const collisionBasename = normalized.split('/').pop() ?? '';
        const IGNORED_FILES = ['claude.md', '.clauderc', '.cursorrules', '.copilot-instructions.md'];
        const isIgnored = IGNORED_FILES.includes(collisionBasename)
          || normalized.includes('/.claude/') || normalized.includes('/.opencode/');

        if (!isIgnored) {
          const now = Date.now();
          const FILE_WINDOW_MS = 10_000;
          let entries = activeFilesRef.current.get(normalized);
          if (!entries) { entries = []; activeFilesRef.current.set(normalized, entries); }
          const fresh = entries.filter((e) => now - e.ts < FILE_WINDOW_MS);
          fresh.push({ agentId, ts: now });
          activeFilesRef.current.set(normalized, fresh);

          const others = [...new Set(fresh.filter((e) => e.agentId !== agentId).map((e) => e.agentId))];
          for (const otherId of others) {
            const pairKey = [agentId, otherId].sort().join('::');
            const sparkId = `collision-${pairKey}`;
            const sparkLabel = filePath.split(/[/\\]/).pop() ?? filePath;
            setSparks((prev) => {
              const existing = prev.find((s) => s.id === sparkId);
              if (existing) return prev;
              return [...prev, { id: sparkId, agentIds: [agentId, otherId], filePath: sparkLabel }];
            });
            const existingTimer = recentSparkPairsRef.current.get(pairKey);
            if (existingTimer) { clearTimeout(existingTimer); shipTimerIdsRef.current.delete(existingTimer); }
            const timerId = setTimeout(() => {
              setSparks((prev) => prev.filter((s) => s.id !== sparkId));
              recentSparkPairsRef.current.delete(pairKey);
              shipTimerIdsRef.current.delete(timerId);
            }, FILE_WINDOW_MS);
            recentSparkPairsRef.current.set(pairKey, timerId as unknown as number);
            shipTimerIdsRef.current.add(timerId);
          }
        }
      }
    };

    const handler = (ev: MessageEvent<EventPayload>) => {
      const msg = ev.data;
      if (msg?.type === 'events-batch' && Array.isArray((msg as unknown as { events: unknown }).events)) {
        for (const batchedEvent of (msg as unknown as { events: unknown[] }).events) {
          processEvent({ type: 'event', payload: batchedEvent });
        }
        return;
      }
      processEvent(msg);
    };

    window.addEventListener('message', handler);
    vscodeApi?.postMessage({ type: 'ready' });
    vscodeApi?.postMessage({ type: 'request-roles' });
    return () => {
      window.removeEventListener('message', handler);
      // Flush any pending singularity stats update on cleanup
      if (singularityDebounceTimerRef.current !== null) {
        clearTimeout(singularityDebounceTimerRef.current);
        flushSingularityStats();
      }
    };
  }, [addLog]);
}
