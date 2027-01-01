/**
 * Token Analyzer — processes agent events to produce cost insights
 * and actionable recommendations for optimizing multi-agent workflows.
 */

import type { AgentEvent, Recommendation } from '@event-horizon/core';
import { copyJson, FifoLog, TrackedMap, type LogPatch, type MapPatch } from './changeLog.js';
import type { FileReadCache } from './fileReadCache.js';

// ── Types ──────────────────────────────────────────────────────────────────

/** Per-agent context window breakdown inspired by MemPalace's L0-L3 layers. */
export interface ContextLayerBreakdown {
  /** L0: System prompt / instruction files — estimated from first cache creation event. */
  systemPrompt: number;
  /** L1: Conversation history — accumulated input minus system prompt and tool results. */
  conversationHistory: number;
  /** L2: Tool results — tokens from tool.result events. */
  toolResults: number;
  /** L3: Cached tokens — cacheRead tokens (reused context, not consuming fresh window). */
  cachedTokens: number;
  /** Total context window used (systemPrompt + conversationHistory + toolResults). */
  totalUsed: number;
  /** Estimated context window size (configurable, default 200k for Claude). */
  contextWindowSize: number;
  /** Usage ratio: totalUsed / contextWindowSize. */
  usageRatio: number;
}

export interface CostInsights {
  /** cacheRead / (cacheRead + cacheCreation + input) — higher is better. */
  cacheHitRatio: number;
  /** Per-agent cache hit ratio. */
  cacheHitByAgent: Record<string, number>;

  /** Per-agent compaction frequency. */
  compactionFrequency: Record<string, { count: number; avgIntervalMs: number }>;
  /** Agents compacting more than once per 5 minutes. */
  highPressureAgents: string[];

  /** Files read by multiple agents. */
  duplicateReads: Array<{ file: string; agents: string[]; estimatedWasteTokens: number }>;

  /** Tasks that cost significantly more than average. */
  anomalies: Array<{ agentId: string; taskId: string; costUsd: number; avgCostUsd: number; ratio: number }>;

  /** Model efficiency: success rate and avg cost per model. */
  modelEfficiency: Record<string, { successRate: number; avgCost: number; attempts: number }>;

  /** Agents whose cache ratio is measured by Claude Code (statusLine) rather than estimated from tokens. */
  measuredCacheAgents?: string[];
  /** Prompt-cache miss causes reported by Claude Code, per agent (e.g. tools_changed). */
  cacheMissCauses?: Record<string, Record<string, number>>;
  /** Context window usage reported by Claude Code, per agent. */
  contextUsage?: Record<string, { usedPercentage: number; windowSize: number }>;
}

/** Prompt-cache and context figures Claude Code measures itself (statusLine input). */
export interface MeasuredCacheStats {
  hitRatio?: number;
  missCauses?: Record<string, number>;
  contextUsedPercentage?: number;
  contextWindowSize?: number;
}

// ── Internal tracking ──────────────────────────────────────────────────────

interface AgentTokens {
  input: number;
  output: number;
  cacheRead: number;
  cacheCreation: number;
  costUsd: number;
}

interface CompactionRecord {
  timestamps: number[];
}

interface FileReadRecord {
  readers: Set<string>;
  count: number;
}

interface TaskCostRecord {
  agentId: string;
  taskId: string;
  costUsd: number;
}

const TOKENS_PER_FILE_READ = 500;
// Read-tool names across every supported CLI (lowercased): Claude Code `Read`,
// OpenCode `read`, Copilot `read_file`, plus search tools that surface a path.
const READ_TOOL_NAMES = new Set(['read', 'read_file', 'readfile', 'grep', 'glob']);
const HIGH_PRESSURE_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes
const ANOMALY_RATIO_THRESHOLD = 3; // 3x average = anomaly
const DEFAULT_CONTEXT_WINDOW = 200_000; // 200k tokens for Claude

interface ContextLayerTracking {
  systemPromptEstimate: number;   // estimated from first cache creation
  toolResultTokens: number;        // accumulated from tool.result events
  hasSeenFirstCacheCreation: boolean;
  totalInputSeen: number;          // latest cumulative input token count
}

type StoredFileRead = { readers: string[]; count: number };

const storeFileRead = ([file, { readers, count }]: [string, FileReadRecord]): [string, StoredFileRead] =>
  [file, { readers: [...readers], count }];

const loadFileRead = ([file, { readers, count }]: [string, StoredFileRead]): [string, FileReadRecord] =>
  [file, { readers: new Set(readers), count }];

export interface TokenAnalyzerState {
  agentTokens: Array<[string, AgentTokens]>;
  compactions: Array<[string, CompactionRecord]>;
  fileReads: Array<[string, StoredFileRead]>;
  taskCosts: TaskCostRecord[];
  contextTracking: Array<[string, ContextLayerTracking]>;
  contextWindowSize: number;
  measured: Array<[string, MeasuredCacheStats]>;
}

export interface TokenAnalyzerPatch {
  agentTokens: MapPatch<AgentTokens>;
  compactions: MapPatch<CompactionRecord>;
  fileReads: MapPatch<StoredFileRead>;
  taskCosts: LogPatch<TaskCostRecord>;
  contextTracking: MapPatch<ContextLayerTracking>;
  contextWindowSize: number;
  measured: MapPatch<MeasuredCacheStats>;
}

// ── Analyzer ───────────────────────────────────────────────────────────────

export class TokenAnalyzer {
  private agentTokens = new TrackedMap<AgentTokens>();
  private compactions = new TrackedMap<CompactionRecord>();
  private fileReads = new TrackedMap<FileReadRecord>();
  private taskCosts = new FifoLog<TaskCostRecord>(Number.MAX_SAFE_INTEGER);
  private contextTracking = new TrackedMap<ContextLayerTracking>();
  private contextWindowSize = DEFAULT_CONTEXT_WINDOW;
  private drainedContextWindowSize = DEFAULT_CONTEXT_WINDOW;
  private fileReadCache?: FileReadCache;
  private measured = new TrackedMap<MeasuredCacheStats>();
  /** Set by every write while an event is processed, so that onChange fires once per event. */
  private changed = false;
  private changeListeners: Array<() => void> = [];

  /** Register a callback fired after every change to the collected figures. */
  onChange(listener: () => void): void {
    this.changeListeners.push(listener);
  }

  private notifyChange(): void {
    for (const fn of this.changeListeners) {
      try { fn(); } catch { /* ignore listener errors */ }
    }
  }

  /** Everything collected so far as JSON-safe data. The file-read cache is not part of it. */
  serialize(): TokenAnalyzerState {
    return copyJson({
      agentTokens: [...this.agentTokens],
      compactions: [...this.compactions],
      fileReads: [...this.fileReads].map(storeFileRead),
      taskCosts: [...this.taskCosts.items],
      contextTracking: [...this.contextTracking],
      contextWindowSize: this.contextWindowSize,
      measured: [...this.measured],
    });
  }

  /** Replace everything collected so far. Does not fire onChange and leaves nothing for drainPatch. */
  restore(data: Partial<TokenAnalyzerState> | null | undefined): void {
    const state = copyJson(data ?? {});
    this.agentTokens.load(state.agentTokens ?? []);
    this.compactions.load(state.compactions ?? []);
    this.fileReads.load((state.fileReads ?? []).map(loadFileRead));
    this.taskCosts.load(state.taskCosts ?? []);
    this.contextTracking.load(state.contextTracking ?? []);
    this.contextWindowSize = state.contextWindowSize ?? DEFAULT_CONTEXT_WINDOW;
    this.drainedContextWindowSize = this.contextWindowSize;
    this.measured.load(state.measured ?? []);
  }

  /** What changed since the last call or restore, or null. */
  drainPatch(): TokenAnalyzerPatch | null {
    const tracked = [this.agentTokens, this.compactions, this.fileReads, this.taskCosts, this.contextTracking, this.measured];
    if (!tracked.some((t) => t.hasChanges()) && this.contextWindowSize === this.drainedContextWindowSize) return null;
    this.drainedContextWindowSize = this.contextWindowSize;
    const fileReads = this.fileReads.drain();
    return copyJson({
      agentTokens: this.agentTokens.drain(),
      compactions: this.compactions.drain(),
      fileReads: { remove: fileReads.remove, set: fileReads.set.map(storeFileRead) },
      taskCosts: this.taskCosts.drain(),
      contextTracking: this.contextTracking.drain(),
      contextWindowSize: this.contextWindowSize,
      measured: this.measured.drain(),
    });
  }

  /** Apply a patch from another window. Does not fire onChange and is not drained again. */
  applyPatch(data: TokenAnalyzerPatch): void {
    const patch = copyJson(data);
    this.agentTokens.applyPatch(patch.agentTokens);
    this.compactions.applyPatch(patch.compactions);
    this.fileReads.applyPatch({ remove: patch.fileReads.remove, set: patch.fileReads.set.map(loadFileRead) });
    this.taskCosts.applyPatch(patch.taskCosts);
    this.contextTracking.applyPatch(patch.contextTracking);
    if (this.contextWindowSize === this.drainedContextWindowSize) this.drainedContextWindowSize = patch.contextWindowSize;
    this.contextWindowSize = patch.contextWindowSize;
    this.measured.applyPatch(patch.measured);
  }

  /** Attach a shared file-read cache so duplicate-read waste reflects real token sizes. */
  setFileReadCache(cache: FileReadCache): void {
    this.fileReadCache = cache;
  }

  /** Record cache/context figures Claude Code measured for an agent (latest wins). */
  recordMeasuredCache(agentId: string, stats: MeasuredCacheStats): void {
    const before = this.measured.get(agentId);
    const after = { ...before, ...stats };
    if (stats.missCauses) after.missCauses = { ...stats.missCauses };
    if (before && JSON.stringify(before) === JSON.stringify(after)) return;
    this.measured.set(agentId, after);
    this.notifyChange();
  }

  /** Process an incoming agent event. */
  onEvent(event: AgentEvent): void {
    this.changed = false;
    this.processEvent(event);
    if (this.changed) this.notifyChange();
  }

  private processEvent(event: AgentEvent): void {
    const { agentId, type, payload, timestamp } = event;

    // Track token usage from any event with token data
    if (payload) {
      const tokens = this.getOrCreateAgentTokens(agentId);
      const setTokens = (key: keyof AgentTokens, value: number) => this.assign(this.agentTokens, agentId, key, value);
      // Prefer cumulative fields when present (attached on task.complete / agent.idle).
      // Otherwise accumulate the per-turn delta from the transcript watcher.
      if (typeof payload.inputTokens === 'number') {
        setTokens('input', payload.inputTokens as number);
      } else if (typeof payload.inputTokensDelta === 'number') {
        setTokens('input', tokens.input + (payload.inputTokensDelta as number));
      }
      if (typeof payload.outputTokens === 'number') {
        setTokens('output', payload.outputTokens as number);
      } else if (typeof payload.outputTokensDelta === 'number') {
        setTokens('output', tokens.output + (payload.outputTokensDelta as number));
      }
      if (typeof payload.cacheReadTokensDelta === 'number') setTokens('cacheRead', tokens.cacheRead + (payload.cacheReadTokensDelta as number));
      if (typeof payload.cacheCreationTokensDelta === 'number') setTokens('cacheCreation', tokens.cacheCreation + (payload.cacheCreationTokensDelta as number));
      if (typeof payload.costUsd === 'number') setTokens('costUsd', payload.costUsd as number);

      // ── Context layer tracking ──
      const ctx = this.getOrCreateContextTracking(agentId);
      // Estimate system prompt from first cache creation (system prompt gets cached on first request)
      if (typeof payload.cacheCreationTokensDelta === 'number' && !ctx.hasSeenFirstCacheCreation) {
        this.assign(this.contextTracking, agentId, 'systemPromptEstimate', payload.cacheCreationTokensDelta as number);
        this.assign(this.contextTracking, agentId, 'hasSeenFirstCacheCreation', true);
      }
      // Track cumulative input tokens (prefer absolute; fall back to accumulating delta)
      if (typeof payload.inputTokens === 'number') {
        this.assign(this.contextTracking, agentId, 'totalInputSeen', payload.inputTokens as number);
      } else if (typeof payload.inputTokensDelta === 'number') {
        this.assign(this.contextTracking, agentId, 'totalInputSeen', ctx.totalInputSeen + (payload.inputTokensDelta as number));
      }
    }

    // Track tool result tokens for context layer breakdown
    if (type === 'tool.result' && payload && typeof payload.outputTokens === 'number') {
      const ctx = this.getOrCreateContextTracking(agentId);
      this.assign(this.contextTracking, agentId, 'toolResultTokens', ctx.toolResultTokens + (payload.outputTokens as number));
    }

    // Track file reads from tool.call / tool.result events across every agent.
    // Tool names differ by CLI: Claude Code `Read`, OpenCode `read`, Copilot
    // `read_file`. Path field is `toolName`/`filePath` for Claude & OpenCode,
    // and reads may arrive as `tool.result` too — support all shapes.
    if ((type === 'tool.call' || type === 'tool.result') && payload && (payload.toolName ?? payload.tool)) {
      const tool = String(payload.toolName ?? payload.tool).toLowerCase();
      if (READ_TOOL_NAMES.has(tool)) {
        const file = String(payload.filePath ?? payload.file_path ?? payload.path ?? '');
        if (file) {
          this.recordFileRead(file, agentId);
        }
      }
    }

    // Track file reads from file.read events (Cursor `beforeReadFile`,
    // OpenCode `file.watcher.updated`). These connectors set `filePath`, not
    // `file` — accept every path field so Cursor/OpenCode reads register too.
    if (type === 'file.read') {
      const file = String(payload?.filePath ?? payload?.file_path ?? payload?.path ?? payload?.file ?? '');
      if (file) {
        this.recordFileRead(file, agentId);
      }
    }

    // Track compaction events
    if (type === 'task.progress' && payload?.compaction === true) {
      this.recordCompaction(agentId, timestamp);
      // Compaction resets conversation history (context was truncated)
      this.getOrCreateContextTracking(agentId);
      this.assign(this.contextTracking, agentId, 'toolResultTokens', 0);
    }
    // Also catch PostCompact-style events
    if (payload?.hook === 'PostCompact' || payload?.event === 'post_compact') {
      this.recordCompaction(agentId, timestamp);
      this.getOrCreateContextTracking(agentId);
      this.assign(this.contextTracking, agentId, 'toolResultTokens', 0);
    }

    // Track task completion costs
    if (type === 'task.complete' && typeof payload?.costUsd === 'number' && payload?.taskId) {
      this.taskCosts.push({
        agentId,
        taskId: String(payload.taskId),
        costUsd: payload.costUsd as number,
      });
      this.changed = true;
    }
  }

  /** Compute current cost insights. */
  getInsights(): CostInsights {
    return {
      cacheHitRatio: this.computeGlobalCacheRatio(),
      cacheHitByAgent: this.computePerAgentCacheRatios(),
      compactionFrequency: this.computeCompactionFrequency(),
      highPressureAgents: this.computeHighPressureAgents(),
      duplicateReads: this.computeDuplicateReads(),
      anomalies: this.computeAnomalies(),
      modelEfficiency: {},  // Populated externally from ModelTierManager
      measuredCacheAgents: [...this.measured.entries()].filter(([, m]) => typeof m.hitRatio === 'number').map(([id]) => id),
      cacheMissCauses: Object.fromEntries([...this.measured.entries()].filter(([, m]) => m.missCauses).map(([id, m]) => [id, m.missCauses!])),
      contextUsage: Object.fromEntries([...this.measured.entries()]
        .filter(([, m]) => typeof m.contextUsedPercentage === 'number')
        .map(([id, m]) => [id, { usedPercentage: m.contextUsedPercentage!, windowSize: m.contextWindowSize ?? this.contextWindowSize }])),
    };
  }

  /**
   * Recommendations with a concrete action each. Ids are deterministic so the
   * UI can key on them across refreshes.
   */
  getRecommendations(): Recommendation[] {
    const recs: Recommendation[] = [];
    const insights = this.getInsights();

    // Duplicate read recommendations
    for (const dup of insights.duplicateReads) {
      if (dup.agents.length >= 3) {
        const suffix = this.fileReadCache
          ? ' — the shared-read cache serves repeat reads, so add key patterns to shared knowledge too'
          : ' — consider adding key patterns to shared knowledge';
        recs.push({
          id: `dup:${dup.file}`,
          kind: 'duplicate-read',
          severity: 'info',
          text: `${dup.agents.length} agents read ${dup.file}${suffix}`,
          action: { kind: 'add-to-knowledge', filePath: dup.file },
        });
      }
    }

    // Low cache hit rate
    for (const [agentId, ratio] of Object.entries(insights.cacheHitByAgent)) {
      if (ratio < 0.12 && this.getAgentTokenTotal(agentId) > 1000) {
        recs.push({
          id: `cache:${agentId}`,
          kind: 'low-cache-hit',
          severity: 'info',
          text: `Agent ${agentId} has ${Math.round(ratio * 100)}% cache hit rate — it may be re-reading files unnecessarily`,
          action: { kind: 'focus-agent', agentId },
        });
      }
    }

    // High compaction pressure
    for (const agentId of insights.highPressureAgents) {
      const freq = insights.compactionFrequency[agentId];
      if (freq) {
        const intervalMin = Math.round(freq.avgIntervalMs / 60_000);
        recs.push({
          id: `compaction:${agentId}`,
          kind: 'compaction-pressure',
          severity: 'warn',
          text: `Agent ${agentId} compacted ${freq.count} times (avg every ${intervalMin}min) — consider splitting the task`,
          action: { kind: 'focus-agent', agentId },
        });
      }
    }

    // Cost anomalies
    for (const anomaly of insights.anomalies) {
      recs.push({
        id: `anomaly:${anomaly.taskId}`,
        kind: 'cost-anomaly',
        severity: 'warn',
        text: `Task ${anomaly.taskId} cost $${anomaly.costUsd.toFixed(2)} (${anomaly.ratio.toFixed(1)}x average) — review for waste`,
        action: { kind: 'open-task', taskId: anomaly.taskId },
      });
    }

    return recs;
  }

  /** Set the estimated context window size (tokens). */
  setContextWindowSize(size: number): void {
    if (size === this.contextWindowSize) return;
    this.contextWindowSize = size;
    this.notifyChange();
  }

  /** Get per-agent context layer breakdown (inspired by MemPalace's L0-L3 stack). */
  getContextLayers(): Record<string, ContextLayerBreakdown> {
    const result: Record<string, ContextLayerBreakdown> = {};
    for (const [agentId, ctx] of this.contextTracking) {
      const tokens = this.agentTokens.get(agentId);
      const systemPrompt = ctx.systemPromptEstimate;
      const toolResults = ctx.toolResultTokens;
      const cachedTokens = tokens?.cacheRead ?? 0;
      // Conversation = total input - system prompt - tool results (clamped to 0)
      const conversationHistory = Math.max(0, ctx.totalInputSeen - systemPrompt - toolResults);
      const totalUsed = systemPrompt + conversationHistory + toolResults;
      // Skip agents with no token data — otherwise panel shows 0% / 0k for every agent forever
      if (totalUsed === 0 && cachedTokens === 0) continue;
      const usageRatio = this.contextWindowSize > 0 ? Math.min(1, totalUsed / this.contextWindowSize) : 0;

      result[agentId] = {
        systemPrompt,
        conversationHistory,
        toolResults,
        cachedTokens,
        totalUsed,
        contextWindowSize: this.contextWindowSize,
        usageRatio,
      };
    }
    return result;
  }

  // ── Private helpers ────────────────────────────────────────────────────

  /** Set one field of an existing record. */
  private assign<T extends object, K extends keyof T>(map: TrackedMap<T>, id: string, key: K, value: T[K]): void {
    const record = map.get(id)!;
    if (record[key] === value) return;
    record[key] = value;
    map.touch(id);
    this.changed = true;
  }

  private getOrCreateContextTracking(agentId: string): ContextLayerTracking {
    let ctx = this.contextTracking.get(agentId);
    if (!ctx) {
      ctx = { systemPromptEstimate: 0, toolResultTokens: 0, hasSeenFirstCacheCreation: false, totalInputSeen: 0 };
      this.contextTracking.set(agentId, ctx);
      this.changed = true;
    }
    return ctx;
  }

  private getOrCreateAgentTokens(agentId: string): AgentTokens {
    let tokens = this.agentTokens.get(agentId);
    if (!tokens) {
      tokens = { input: 0, output: 0, cacheRead: 0, cacheCreation: 0, costUsd: 0 };
      this.agentTokens.set(agentId, tokens);
      this.changed = true;
    }
    return tokens;
  }

  private getAgentTokenTotal(agentId: string): number {
    const t = this.agentTokens.get(agentId);
    if (!t) return 0;
    return t.input + t.cacheRead + t.cacheCreation;
  }

  private recordFileRead(file: string, agentId: string): void {
    const normalized = file.replace(/\\/g, '/').toLowerCase();
    let record = this.fileReads.get(normalized);
    if (!record) {
      record = { readers: new Set(), count: 0 };
      this.fileReads.set(normalized, record);
    }
    record.readers.add(agentId);
    record.count++;
    this.fileReads.touch(normalized);
    this.changed = true;
  }

  private recordCompaction(agentId: string, timestamp: number): void {
    let record = this.compactions.get(agentId);
    if (!record) {
      record = { timestamps: [] };
      this.compactions.set(agentId, record);
    }
    record.timestamps.push(timestamp);
    this.compactions.touch(agentId);
    this.changed = true;
  }

  private computeGlobalCacheRatio(): number {
    let totalCacheRead = 0;
    let totalInput = 0;
    let totalCacheCreation = 0;
    for (const t of this.agentTokens.values()) {
      totalCacheRead += t.cacheRead;
      totalInput += t.input;
      totalCacheCreation += t.cacheCreation;
    }
    const total = totalCacheRead + totalCacheCreation + totalInput;
    return total > 0 ? totalCacheRead / total : 0;
  }

  private computePerAgentCacheRatios(): Record<string, number> {
    const result: Record<string, number> = {};
    // A ratio Claude Code measured beats one estimated from token counts.
    for (const [agentId, m] of this.measured) {
      if (typeof m.hitRatio === 'number') result[agentId] = m.hitRatio;
    }
    for (const [agentId, t] of this.agentTokens) {
      const total = t.cacheRead + t.cacheCreation + t.input;
      // Skip agents with no actual token activity — otherwise the Costs panel
      // shows 0% forever for every agent that only fired non-token events.
      if (total === 0 || agentId in result) continue;
      result[agentId] = t.cacheRead / total;
    }
    return result;
  }

  private computeCompactionFrequency(): Record<string, { count: number; avgIntervalMs: number }> {
    const result: Record<string, { count: number; avgIntervalMs: number }> = {};
    for (const [agentId, record] of this.compactions) {
      const count = record.timestamps.length;
      let avgIntervalMs = 0;
      if (count > 1) {
        const sorted = [...record.timestamps].sort((a, b) => a - b);
        let totalInterval = 0;
        for (let i = 1; i < sorted.length; i++) {
          totalInterval += sorted[i] - sorted[i - 1];
        }
        avgIntervalMs = totalInterval / (count - 1);
      }
      result[agentId] = { count, avgIntervalMs };
    }
    return result;
  }

  private computeHighPressureAgents(): string[] {
    const result: string[] = [];
    for (const [agentId, record] of this.compactions) {
      if (record.timestamps.length < 2) continue;
      const sorted = [...record.timestamps].sort((a, b) => a - b);
      let totalInterval = 0;
      for (let i = 1; i < sorted.length; i++) {
        totalInterval += sorted[i] - sorted[i - 1];
      }
      const avgInterval = totalInterval / (sorted.length - 1);
      if (avgInterval < HIGH_PRESSURE_INTERVAL_MS) {
        result.push(agentId);
      }
    }
    return result;
  }

  private computeDuplicateReads(): Array<{ file: string; agents: string[]; estimatedWasteTokens: number }> {
    const duplicates: Array<{ file: string; agents: string[]; estimatedWasteTokens: number }> = [];
    for (const [file, record] of this.fileReads) {
      if (record.readers.size > 1) {
        const agents = Array.from(record.readers);
        // Waste = (total reads - 1) * tokens per read (first read is not waste).
        // Prefer the cache's real token estimate for the file when available;
        // fall back to the flat per-read estimate for uncached files.
        const wasteReads = record.count - 1;
        const cached = this.fileReadCache?.get(file);
        const estimatedWasteTokens = cached
          ? cached.tokenEstimate * wasteReads
          : wasteReads * TOKENS_PER_FILE_READ;
        duplicates.push({
          file,
          agents,
          estimatedWasteTokens,
        });
      }
    }
    // Sort by estimated waste descending
    duplicates.sort((a, b) => b.estimatedWasteTokens - a.estimatedWasteTokens);
    return duplicates;
  }

  private computeAnomalies(): Array<{ agentId: string; taskId: string; costUsd: number; avgCostUsd: number; ratio: number }> {
    const taskCosts = this.taskCosts.items;
    if (taskCosts.length < 2) return [];
    const totalCost = taskCosts.reduce((sum, t) => sum + t.costUsd, 0);
    const avgCost = totalCost / taskCosts.length;
    if (avgCost <= 0) return [];

    return taskCosts
      .filter((t) => t.costUsd > avgCost * ANOMALY_RATIO_THRESHOLD)
      .map((t) => ({
        agentId: t.agentId,
        taskId: t.taskId,
        costUsd: t.costUsd,
        avgCostUsd: avgCost,
        ratio: t.costUsd / avgCost,
      }))
      .sort((a, b) => b.ratio - a.ratio);
  }
}
