/**
 * Knowledge Panel — shared knowledge entries grouped by scope.
 * Part of the Operations Dashboard (Phase 1).
 * @event-horizon/ui
 */

import type { FC, ReactNode } from 'react';
import React, { useState, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { colors, fonts, sizes } from '../styles/tokens.js';

// ── Types ──────────────────────────────────────────────────────────────────

export type KnowledgeTier = 'L0' | 'L1' | 'L2';

export type KnowledgeSource = 'auto' | 'user' | 'agent';

export interface KnowledgeEntry {
  key: string;
  value: string;
  scope: 'workspace' | 'plan';
  author: string;
  authorId: string;
  createdAt: number;
  updatedAt: number;
  validFrom?: number;
  validUntil?: number;
  /** MemPalace-inspired loading tier. Defaults: workspace = L1, plan = L2. L0 = critical identity. */
  tier?: KnowledgeTier;
  /** Origin: 'auto' = scanned from instruction files, 'user' = typed in UI, 'agent' = written via eh_write_shared. */
  source?: KnowledgeSource;
  /** Root folder of the project of the entry. */
  projectRoot?: string;
  /** Which agents get a workspace entry. Without it the entry has no project. */
  assignment?: 'project' | 'all' | 'unassigned';
}

// ── Projects ───────────────────────────────────────────────────────────────

/** In place of a project root: every agent gets the entry. */
const ALL_PROJECTS = 'all';
/** In place of a project root: no agent gets the entry. */
const UNASSIGNED = 'unassigned';
/** Filter value that shows every entry. */
export const EVERY_ENTRY = 'every';

export type KnowledgeAssignResult = 'assigned' | 'not-found' | 'key-exists';

/** The answer to a request to assign an entry. */
export interface KnowledgeAssignOutcome {
  key: string;
  target: string;
  result: KnowledgeAssignResult;
}

/** The project of a workspace entry: a root, `all` or `unassigned`. */
export function knowledgeProjectOf({ assignment, projectRoot }: Pick<KnowledgeEntry, 'assignment' | 'projectRoot'>): string {
  if (assignment === 'all') return ALL_PROJECTS;
  return assignment === 'project' && projectRoot ? projectRoot : UNASSIGNED;
}

/** The message that asks the host to move an entry from one project to another. */
export function knowledgeAssignMessage(key: string, target: string, from: string) {
  return { type: 'knowledge-assign' as const, key, target, from };
}

/** The same text for every spelling of a root. Windows paths ignore case. */
function rootKey(root: string): string {
  const path = root.replace(/\\/g, '/').replace(/(?<=.)\/+$/, '');
  return /^([a-z]:|\/\/)/i.test(path) ? path.toLowerCase() : path;
}

/** Folder names by root key, with as many parent folders as it takes to tell them apart. */
export function projectLabels(roots: string[]): Map<string, string> {
  const parts = new Map(roots.map((root) => [rootKey(root), root.split(/[\\/]+/).filter(Boolean)]));
  const tail = (key: string, length: number): string => parts.get(key)!.slice(-length).join('/');
  return new Map([...parts].map(([key, segments]) => {
    let length = 1;
    const isShared = () => [...parts.keys()].some((other) => other !== key && tail(other, length).toLowerCase() === tail(key, length).toLowerCase());
    while (length < segments.length && isShared()) length++;
    return [key, tail(key, length) || key];
  }));
}

/** The workspace entries that the filter shows. A project also shows what its agents get from all projects. */
export function entriesOfProject(entries: KnowledgeEntry[], filter: string): KnowledgeEntry[] {
  if (filter === EVERY_ENTRY) return entries;
  return entries.filter((entry) => {
    const project = knowledgeProjectOf(entry);
    if (filter === UNASSIGNED) return project === UNASSIGNED;
    return project === ALL_PROJECTS || (project !== UNASSIGNED && rootKey(project) === rootKey(filter));
  });
}

interface ProjectChoice {
  root: string;
  label: string;
}

function projectName(project: string, choices: ProjectChoice[]): string {
  if (project === ALL_PROJECTS) return 'All projects';
  if (project === UNASSIGNED) return 'No project';
  return choices.find((c) => rootKey(c.root) === rootKey(project))?.label ?? project;
}

// ── Tooltip ────────────────────────────────────────────────────────────────

const TOOLTIP_STYLE: React.CSSProperties = {
  position: 'fixed',
  top: 8,
  right: 12,
  width: 240,
  background: 'linear-gradient(180deg, #0d1e16 0%, #070f0a 100%)',
  border: '1px solid #2a5a3c',
  boxShadow: '0 4px 16px rgba(0,0,0,0.75)',
  padding: '8px 10px',
  fontFamily: 'Consolas, monospace',
  fontSize: 11,
  fontWeight: 400,
  fontStyle: 'normal',
  letterSpacing: 'normal',
  textTransform: 'none',
  textAlign: 'left',
  lineHeight: 1.5,
  color: '#6a9a78',
  overflowWrap: 'anywhere',
  zIndex: 9999,
  pointerEvents: 'none',
  clipPath: 'polygon(0 0, calc(100% - 10px) 0, 100% 10px, 100% 100%, 0 100%)',
};

/** Shows `text` at a fixed position while the pointer is over the children. */
const Tip: FC<{ text: string; children: ReactNode; style?: React.CSSProperties }> = ({ text, children, style }) => {
  const [shown, setShown] = useState(false);
  return (
    <span onMouseEnter={() => setShown(true)} onMouseLeave={() => setShown(false)} style={{ display: 'inline-flex', ...style }}>
      {children}
      {shown && createPortal(<div style={TOOLTIP_STYLE}>{text}</div>, document.body)}
    </span>
  );
};

const selectStyle: React.CSSProperties = {
  padding: '1px 4px',
  fontSize: sizes.text.sm,
  fontFamily: fonts.mono,
  background: colors.bg.primary,
  border: `1px solid ${colors.border.accent}`,
  borderRadius: sizes.radius.sm,
  color: colors.text.secondary,
  outline: 'none',
  cursor: 'pointer',
};

/** Moves a workspace entry to another project. Has no hooks, so tests can call it. */
export const AssignMenu: FC<{
  entry: KnowledgeEntry;
  projects: ProjectChoice[];
  onAssign: (key: string, target: string, from: string) => void;
}> = ({ entry, projects, onAssign }) => {
  const from = knowledgeProjectOf(entry);
  const targets = [...projects, { root: ALL_PROJECTS, label: 'All projects' }]
    .filter((t) => rootKey(t.root) !== rootKey(from));
  return (
    <select value="" onChange={(e) => { if (e.target.value) onAssign(entry.key, e.target.value, from); }} style={selectStyle}>
      <option value="">Assign to...</option>
      {targets.map((t) => <option key={t.root} value={t.root}>{t.label}</option>)}
    </select>
  );
};

// ── Tier metadata (MemPalace-inspired loading tiers) ───────────────────────

interface TierInfo {
  id: KnowledgeTier | 'L3';
  label: string;
  shortName: string;
  color: string;
  description: string;
  tokenBudget: string;
}

const TIER_INFO: Record<'L0' | 'L1' | 'L2' | 'L3', TierInfo> = {
  L0: {
    id: 'L0', label: 'L0 — Identity', shortName: 'L0',
    color: '#ff6688', tokenBudget: '~50-100 tok',
    description: 'Critical project identity. Loaded into every agent session. Keep tiny — what is this project, what tech stack, hard rules.',
  },
  L1: {
    id: 'L1', label: 'L1 — Essentials', shortName: 'L1',
    color: '#88aaff', tokenBudget: '~500-800 tok',
    description: 'Always-loaded essentials: build/test/lint commands, key directories, core conventions. The bulk of workspace knowledge.',
  },
  L2: {
    id: 'L2', label: 'L2 — On-Demand', shortName: 'L2',
    color: '#88ffaa', tokenBudget: 'loaded per topic',
    description: 'Plan-scoped knowledge. Loaded only when an agent reads from this plan. Task findings, debugging notes, decisions.',
  },
  L3: {
    id: 'L3', label: 'L3 — Deep Search', shortName: 'L3',
    color: '#ffaa44', tokenBudget: 'loaded on query',
    description: 'Persisted event history. Searched on demand via the eh_search_events MCP tool or the Activity → Logs search bar. The full audit trail.',
  },
};

function getEffectiveTier(entry: KnowledgeEntry): KnowledgeTier {
  if (entry.tier) return entry.tier;
  return entry.scope === 'workspace' ? 'L1' : 'L2';
}

export interface KnowledgePanelProps {
  workspace: KnowledgeEntry[];
  plan: KnowledgeEntry[];
  planName?: string;
  /** `project` is the root, `all` or `unassigned` of a workspace entry. Without it the host takes the one of the window. */
  onAdd: SaveEntry;
  onEdit: SaveEntry;
  onDelete: DeleteEntry;
  onAssign: (key: string, target: string, from: string) => void;
  /** Roots of the projects that are open in any window. */
  projects?: string[];
  /** Root of the project of this window. */
  currentProject?: string | null;
  assignOutcome?: KnowledgeAssignOutcome | null;
  onDismissAssignOutcome?: () => void;
}

type SaveEntry = (key: string, value: string, scope: 'workspace' | 'plan', validUntil?: number, tier?: KnowledgeTier, project?: string) => void;
type DeleteEntry = (key: string, scope: 'workspace' | 'plan', project?: string) => void;

// ── Expiration presets (MemPalace-inspired temporal validity) ──────────────

const EXPIRATION_PRESETS: Array<{ label: string; ms: number | null }> = [
  { label: 'Never', ms: null },
  { label: '1 hour', ms: 60 * 60 * 1000 },
  { label: '6 hours', ms: 6 * 60 * 60 * 1000 },
  { label: '24 hours', ms: 24 * 60 * 60 * 1000 },
  { label: '7 days', ms: 7 * 24 * 60 * 60 * 1000 },
  { label: '30 days', ms: 30 * 24 * 60 * 60 * 1000 },
];

function expirationFromPreset(label: string): number | undefined {
  const preset = EXPIRATION_PRESETS.find((p) => p.label === label);
  if (!preset || preset.ms === null) return undefined;
  return Date.now() + preset.ms;
}

// ── Helpers ────────────────────────────────────────────────────────────────

function relativeTime(ts: number): string {
  const diff = Math.max(0, Date.now() - ts);
  const seconds = Math.floor(diff / 1000);
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

const TRUNCATE_LENGTH = 200;

// ── Inline add form ────────────────────────────────────────────────────────

const AddForm: FC<{
  scope: 'workspace' | 'plan';
  /** Where a workspace entry goes, and its name. */
  project?: string;
  projectLabel?: string;
  onSave: SaveEntry;
  onCancel: () => void;
}> = ({ scope, project, projectLabel, onSave, onCancel }) => {
  const [key, setKey] = useState('');
  const [value, setValue] = useState('');
  const [expiration, setExpiration] = useState<string>('Never');
  // Workspace defaults to L1 (essentials). Plan is always L2 (no choice).
  const [tier, setTier] = useState<KnowledgeTier>(scope === 'workspace' ? 'L1' : 'L2');

  const handleSave = useCallback(() => {
    const k = key.trim();
    const v = value.trim();
    if (!k || !v) return;
    onSave(k, v, scope, expirationFromPreset(expiration), tier, project);
    setKey('');
    setValue('');
    setExpiration('Never');
    setTier(scope === 'workspace' ? 'L1' : 'L2');
    onCancel();
  }, [key, value, scope, project, expiration, tier, onSave, onCancel]);

  const inputStyle: React.CSSProperties = {
    width: '100%',
    padding: '3px 6px',
    fontSize: sizes.text.sm,
    fontFamily: fonts.mono,
    background: colors.bg.primary,
    border: `1px solid ${colors.border.accent}`,
    borderRadius: sizes.radius.sm,
    color: colors.text.primary,
    outline: 'none',
    boxSizing: 'border-box',
  };

  return (
    <div style={{
      padding: sizes.spacing.sm,
      background: colors.bg.secondary,
      border: `1px solid ${colors.border.accent}`,
      borderRadius: sizes.radius.sm,
      marginTop: sizes.spacing.xs,
      display: 'flex',
      flexDirection: 'column',
      gap: sizes.spacing.xs,
    }}>
      {scope === 'workspace' && (
        <div style={{ fontSize: sizes.text.sm, color: colors.text.dim }}>
          {projectLabel
            ? <>Adds to: <span style={{ color: colors.text.secondary }}>{projectLabel}</span></>
            : 'Adds without a project. No agent gets it until you assign it.'}
        </div>
      )}
      <input
        type="text"
        placeholder="Key"
        value={key}
        onChange={(e) => setKey(e.target.value)}
        style={inputStyle}
      />
      <textarea
        placeholder="Value"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        rows={3}
        style={{ ...inputStyle, resize: 'vertical' }}
      />
      {/* Tier picker — only meaningful for workspace (plan entries are always L2) */}
      {scope === 'workspace' && (
        <div style={{ display: 'flex', alignItems: 'center', gap: sizes.spacing.xs }}>
          <label style={{ fontSize: sizes.text.sm, color: colors.text.dim, fontFamily: fonts.mono, flexShrink: 0 }}>
            Tier:
          </label>
          <Tip text="L0 = critical identity (keep tiny). L1 = essentials. Both load into every agent session." style={{ flex: 1 }}>
            <select
              value={tier}
              onChange={(e) => setTier(e.target.value as KnowledgeTier)}
              style={{ ...inputStyle, width: 'auto', flex: 1, cursor: 'pointer' }}
            >
              <option value="L0">L0 — Identity (~50-100 tok, critical)</option>
              <option value="L1">L1 — Essentials (~500-800 tok, default)</option>
            </select>
          </Tip>
        </div>
      )}

      {/* Expiration — MemPalace temporal validity. Default "Never" preserves prior behavior. */}
      <div style={{ display: 'flex', alignItems: 'center', gap: sizes.spacing.xs }}>
        <label style={{ fontSize: sizes.text.sm, color: colors.text.dim, fontFamily: fonts.mono, flexShrink: 0 }}>
          Expires after:
        </label>
        <Tip text="When this entry should auto-expire. Expired entries are excluded from agent reads by default but still visible in the UI." style={{ flex: 1 }}>
          <select
            value={expiration}
            onChange={(e) => setExpiration(e.target.value)}
            style={{
              ...inputStyle,
              width: 'auto',
              flex: 1,
              cursor: 'pointer',
            }}
          >
            {EXPIRATION_PRESETS.map((p) => (
              <option key={p.label} value={p.label}>{p.label}</option>
            ))}
          </select>
        </Tip>
      </div>
      <div style={{ display: 'flex', gap: sizes.spacing.xs, justifyContent: 'flex-end' }}>
        <button
          type="button"
          onClick={onCancel}
          style={{
            padding: '2px 8px',
            fontSize: sizes.text.sm,
            fontFamily: fonts.mono,
            background: 'transparent',
            border: `1px solid ${colors.border.primary}`,
            borderRadius: sizes.radius.sm,
            color: colors.text.dim,
            cursor: 'pointer',
          }}
        >
          Cancel
        </button>
        <button
          type="button"
          onClick={handleSave}
          style={{
            padding: '2px 8px',
            fontSize: sizes.text.sm,
            fontFamily: fonts.mono,
            background: 'rgba(30,70,45,0.3)',
            border: `1px solid ${colors.border.active}`,
            borderRadius: sizes.radius.sm,
            color: colors.text.primary,
            cursor: 'pointer',
          }}
        >
          Save
        </button>
      </div>
    </div>
  );
};

// ── Entry row ──────────────────────────────────────────────────────────────

const EntryRow: FC<{
  entry: KnowledgeEntry;
  projects: ProjectChoice[];
  onEdit: SaveEntry;
  onDelete: DeleteEntry;
  onAssign: (key: string, target: string, from: string) => void;
}> = ({ entry, projects, onEdit, onDelete, onAssign }) => {
  const [expanded, setExpanded] = useState(false);
  const [editing, setEditing] = useState(false);
  const [editValue, setEditValue] = useState(entry.value);
  const [editExpiration, setEditExpiration] = useState<string>(
    entry.validUntil ? 'Keep current' : 'Never'
  );
  const [editTier, setEditTier] = useState<KnowledgeTier>(getEffectiveTier(entry));

  const isTruncated = entry.value.length > TRUNCATE_LENGTH;
  const displayValue = expanded || !isTruncated ? entry.value : entry.value.slice(0, TRUNCATE_LENGTH) + '...';
  const isExpired = entry.validUntil !== undefined && entry.validUntil < Date.now();
  const effectiveTier = getEffectiveTier(entry);
  const tierMeta = TIER_INFO[effectiveTier];
  // Plan entries belong to their plan.
  const project = entry.scope === 'workspace' ? knowledgeProjectOf(entry) : undefined;

  const handleSaveEdit = useCallback(() => {
    const v = editValue.trim();
    if (!v) return;
    // "Keep current" → preserve existing validUntil; preset → recompute; "Never" → undefined
    let validUntil: number | undefined;
    if (editExpiration === 'Keep current') validUntil = entry.validUntil;
    else validUntil = expirationFromPreset(editExpiration);
    onEdit(entry.key, v, entry.scope, validUntil, editTier, project);
    setEditing(false);
  }, [editValue, editExpiration, editTier, entry.key, entry.scope, entry.validUntil, project, onEdit]);

  // Quick-action: Extend an expired entry by 24h (resets its validUntil, preserves tier)
  const handleExtend = useCallback(() => {
    onEdit(entry.key, entry.value, entry.scope, Date.now() + 24 * 60 * 60 * 1000, entry.tier, project);
  }, [entry.key, entry.value, entry.scope, entry.tier, project, onEdit]);

  return (
    <div style={{
      padding: `${sizes.spacing.xs}px ${sizes.spacing.sm}px`,
      background: colors.bg.secondary,
      border: `1px solid ${colors.border.primary}`,
      borderRadius: sizes.radius.sm,
      fontSize: sizes.text.md,
      opacity: entry.validUntil && entry.validUntil < Date.now() ? 0.4 : 1,
    }}>
      {/* Header: key + actions */}
      <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: sizes.spacing.xs, fontSize: sizes.text.md }}>
        <span style={{
          color: entry.validUntil && entry.validUntil < Date.now() ? colors.text.dim : colors.text.primary,
          fontWeight: 600,
          textDecoration: entry.validUntil && entry.validUntil < Date.now() ? 'line-through' : 'none',
        }}>{entry.key}</span>
        {/* Tier badge — MemPalace loading tier */}
        <Tip text={`${tierMeta.label} (${tierMeta.tokenBudget}). ${tierMeta.description}`}>
          <span
            style={{
              fontSize: sizes.text.xs, fontWeight: 700,
              color: tierMeta.color,
              background: `${tierMeta.color}1f`,
              border: `1px solid ${tierMeta.color}66`,
              borderRadius: 3, padding: '0 4px',
              fontFamily: fonts.mono,
            }}
          >
            {tierMeta.shortName}
          </span>
        </Tip>
        {project !== undefined && (
          <Tip text={project === ALL_PROJECTS ? 'Agents of every project get this entry.'
            : project === UNASSIGNED ? 'No agent gets this entry until you assign it to a project.'
              : `Only agents of this project get this entry: ${project}`}
          >
            <span style={{
              fontSize: sizes.text.xs, fontWeight: 600,
              color: project === UNASSIGNED ? '#cc8833' : colors.text.secondary,
              border: `1px solid ${project === UNASSIGNED ? '#cc8833' : colors.border.primary}`,
              borderRadius: 3, padding: '0 4px',
            }}>
              {projectName(project, projects)}
            </span>
          </Tip>
        )}
        {/* Source pill — show "auto" for entries seeded from instruction files */}
        {entry.source === 'auto' && (
          <Tip text="Auto-discovered from a workspace instruction file (CLAUDE.md, AGENTS.md, .cursorrules, copilot-instructions.md, or .claude/rules/*.md). Edit the source file to update.">
            <span
              style={{
                fontSize: sizes.text.xs, fontWeight: 600, letterSpacing: '0.06em',
                color: colors.text.dim,
                background: 'rgba(255,255,255,0.05)',
                border: `1px dashed ${colors.border.primary}`,
                borderRadius: 3, padding: '0 4px',
                fontFamily: fonts.mono, textTransform: 'uppercase',
              }}
            >
              auto
            </span>
          </Tip>
        )}
        {entry.validUntil && entry.validUntil < Date.now() && (
          <span style={{
            fontSize: sizes.text.xs, color: '#cc4444', fontWeight: 600,
            padding: '0 4px', background: 'rgba(204,68,68,0.12)', borderRadius: 3,
          }}>EXPIRED</span>
        )}
        {entry.validUntil && entry.validUntil >= Date.now() && (
          <span style={{ fontSize: sizes.text.sm, color: '#cc8833' }}>
            expires {relativeTime(entry.validUntil).replace(' ago', '')}
          </span>
        )}
        <span style={{ color: colors.text.dim, fontSize: sizes.text.sm, marginLeft: 'auto', flexShrink: 0 }}>
          {entry.author} &middot; {relativeTime(entry.updatedAt)}
        </span>
        {isExpired && (
          <Tip text="Extend by 24 hours">
            <button
              type="button"
              onClick={handleExtend}
              style={{
                background: 'rgba(204,136,51,0.15)',
                border: '1px solid #cc8833',
                color: '#cc8833',
                cursor: 'pointer',
                padding: '0 6px',
                fontSize: sizes.text.sm,
                fontFamily: fonts.mono,
                borderRadius: 3,
              }}
            >
              +24h
            </button>
          </Tip>
        )}
        {/* An imported file would come back in its own project, so it stays there. */}
        {project !== undefined && entry.source !== 'auto' && (
          <Tip text="Choose which agents get this entry.">
            <AssignMenu entry={entry} projects={projects} onAssign={onAssign} />
          </Tip>
        )}
        <Tip text="Edit">
          <button
            type="button"
            onClick={() => { setEditing(!editing); setEditValue(entry.value); setEditExpiration(entry.validUntil ? 'Keep current' : 'Never'); }}
            style={{
              background: 'transparent',
              border: 'none',
              color: colors.text.dim,
              cursor: 'pointer',
              padding: '0 2px',
              fontSize: sizes.text.xs,
              fontFamily: fonts.mono,
            }}
          >
            &#9998;
          </button>
        </Tip>
        <Tip text="Delete">
          <button
            type="button"
            onClick={() => onDelete(entry.key, entry.scope, project)}
            style={{
              background: 'transparent',
              border: 'none',
              color: colors.text.dim,
              cursor: 'pointer',
              padding: '0 2px',
              fontSize: sizes.text.xs,
              fontFamily: fonts.mono,
            }}
          >
            &#10005;
          </button>
        </Tip>
      </div>

      {/* Value or edit form */}
      {editing ? (
        <div style={{ marginTop: sizes.spacing.xs, display: 'flex', flexDirection: 'column', gap: sizes.spacing.xs }}>
          <textarea
            value={editValue}
            onChange={(e) => setEditValue(e.target.value)}
            rows={3}
            style={{
              width: '100%',
              padding: '3px 6px',
              fontSize: sizes.text.sm,
              fontFamily: fonts.mono,
              background: colors.bg.primary,
              border: `1px solid ${colors.border.accent}`,
              borderRadius: sizes.radius.sm,
              color: colors.text.primary,
              outline: 'none',
              resize: 'vertical',
              boxSizing: 'border-box',
            }}
          />
          {/* Tier picker (workspace only — plan entries are always L2) */}
          {entry.scope === 'workspace' && (
            <div style={{ display: 'flex', alignItems: 'center', gap: sizes.spacing.xs }}>
              <label style={{ fontSize: sizes.text.sm, color: colors.text.dim, fontFamily: fonts.mono, flexShrink: 0 }}>
                Tier:
              </label>
              <select
                value={editTier}
                onChange={(e) => setEditTier(e.target.value as KnowledgeTier)}
                style={{
                  width: 'auto', flex: 1,
                  padding: '3px 6px',
                  fontSize: sizes.text.sm, fontFamily: fonts.mono,
                  background: colors.bg.primary,
                  border: `1px solid ${colors.border.accent}`,
                  borderRadius: sizes.radius.sm,
                  color: colors.text.primary, outline: 'none', cursor: 'pointer',
                }}
              >
                <option value="L0">L0 — Identity (~50-100 tok, critical)</option>
                <option value="L1">L1 — Essentials (~500-800 tok, default)</option>
              </select>
            </div>
          )}

          {/* Expiration — preserved by default (Keep current), can be reset to never or a preset */}
          <div style={{ display: 'flex', alignItems: 'center', gap: sizes.spacing.xs }}>
            <label style={{ fontSize: sizes.text.sm, color: colors.text.dim, fontFamily: fonts.mono, flexShrink: 0 }}>
              Expires after:
            </label>
            <select
              value={editExpiration}
              onChange={(e) => setEditExpiration(e.target.value)}
              style={{
                width: 'auto', flex: 1,
                padding: '3px 6px',
                fontSize: sizes.text.sm,
                fontFamily: fonts.mono,
                background: colors.bg.primary,
                border: `1px solid ${colors.border.accent}`,
                borderRadius: sizes.radius.sm,
                color: colors.text.primary,
                outline: 'none',
                cursor: 'pointer',
              }}
            >
              {entry.validUntil && <option value="Keep current">Keep current ({relativeTime(entry.validUntil).replace(' ago', '')} {entry.validUntil < Date.now() ? 'ago — expired' : 'left'})</option>}
              {EXPIRATION_PRESETS.map((p) => (
                <option key={p.label} value={p.label}>{p.label}</option>
              ))}
            </select>
          </div>
          <div style={{ display: 'flex', gap: sizes.spacing.xs, justifyContent: 'flex-end' }}>
            <button
              type="button"
              onClick={() => setEditing(false)}
              style={{
                padding: '2px 8px',
                fontSize: sizes.text.sm,
                fontFamily: fonts.mono,
                background: 'transparent',
                border: `1px solid ${colors.border.primary}`,
                borderRadius: sizes.radius.sm,
                color: colors.text.dim,
                cursor: 'pointer',
              }}
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={handleSaveEdit}
              style={{
                padding: '2px 8px',
                fontSize: sizes.text.sm,
                fontFamily: fonts.mono,
                background: 'rgba(30,70,45,0.3)',
                border: `1px solid ${colors.border.active}`,
                borderRadius: sizes.radius.sm,
                color: colors.text.primary,
                cursor: 'pointer',
              }}
            >
              Save
            </button>
          </div>
        </div>
      ) : (
        <div
          style={{
            marginTop: 2,
            color: colors.text.secondary,
            fontSize: sizes.text.sm,
            lineHeight: 1.4,
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-word',
            cursor: isTruncated ? 'pointer' : 'default',
          }}
          onClick={isTruncated ? () => setExpanded(!expanded) : undefined}
        >
          {displayValue}
        </div>
      )}
    </div>
  );
};

// ── Section (collapsible) ──────────────────────────────────────────────────

const Section: FC<{
  title: string;
  description?: string;
  tierBadges?: KnowledgeTier[];
  scope: 'workspace' | 'plan';
  entries: KnowledgeEntry[];
  /** When true, renders a sub-header per tier (L0, L1, Untiered) with entries grouped beneath it. */
  groupByTier?: boolean;
  projects: ProjectChoice[];
  /** Where a new workspace entry goes. */
  addTo?: string;
  onAdd: SaveEntry;
  onEdit: SaveEntry;
  onDelete: DeleteEntry;
  onAssign: (key: string, target: string, from: string) => void;
}> = ({ title, description, tierBadges, scope, entries, groupByTier, projects, addTo, onAdd, onEdit, onDelete, onAssign }) => {
  const [collapsed, setCollapsed] = useState(false);
  const [showAddForm, setShowAddForm] = useState(false);

  // The same key can exist in several projects.
  const row = (entry: KnowledgeEntry) => (
    <EntryRow
      key={JSON.stringify([rootKey(knowledgeProjectOf(entry)), entry.key])}
      entry={entry} projects={projects} onEdit={onEdit} onDelete={onDelete} onAssign={onAssign}
    />
  );

  return (
    <div style={{ marginBottom: sizes.spacing.md }}>
      {/* Section header */}
      <div style={{
        display: 'flex',
        alignItems: 'center',
        gap: sizes.spacing.xs,
        marginBottom: sizes.spacing.xs,
        cursor: 'pointer',
      }}>
        <span
          onClick={() => setCollapsed(!collapsed)}
          style={{
            fontSize: sizes.text.xs,
            color: colors.text.dim,
            userSelect: 'none',
            width: 12,
            textAlign: 'center',
          }}
        >
          {collapsed ? '\u25B6' : '\u25BC'}
        </span>
        <span
          onClick={() => setCollapsed(!collapsed)}
          style={{
            fontSize: sizes.text.md,
            color: colors.text.primary,
            fontWeight: 600,
            letterSpacing: '0.04em',
          }}
        >
          {title}
        </span>
        {tierBadges?.map((t) => {
          const tm = TIER_INFO[t];
          return (
            <Tip key={t} text={`${tm.label} (${tm.tokenBudget}). ${tm.description}`}>
              <span
                style={{
                  fontSize: sizes.text.xs, fontWeight: 700,
                  color: tm.color, background: `${tm.color}1f`,
                  border: `1px solid ${tm.color}66`,
                  borderRadius: 3, padding: '0 4px',
                  fontFamily: fonts.mono,
                }}
              >
                {tm.shortName}
              </span>
            </Tip>
          );
        })}
        <span style={{
          fontSize: sizes.text.sm,
          color: colors.text.dim,
          marginLeft: 4,
        }}>
          ({entries.length})
        </span>
        <button
          type="button"
          onClick={() => { setShowAddForm(!showAddForm); setCollapsed(false); }}
          style={{
            marginLeft: 'auto',
            padding: '1px 6px',
            fontSize: sizes.text.sm,
            fontFamily: fonts.mono,
            background: 'transparent',
            border: `1px solid ${colors.border.accent}`,
            borderRadius: sizes.radius.sm,
            color: colors.text.secondary,
            cursor: 'pointer',
          }}
        >
          + Add
        </button>
      </div>

      {/* Section description (visible when not collapsed) */}
      {description && !collapsed && (
        <div style={{
          fontSize: sizes.text.sm, color: colors.text.dim,
          marginBottom: sizes.spacing.xs, marginLeft: 18,
          fontStyle: 'italic', lineHeight: 1.4,
        }}>
          {description}
        </div>
      )}

      {/* Add form */}
      {showAddForm && (
        <AddForm
          scope={scope}
          project={addTo}
          projectLabel={addTo === undefined ? undefined : projectName(addTo, projects)}
          onSave={onAdd}
          onCancel={() => setShowAddForm(false)}
        />
      )}

      {/* Entries */}
      {!collapsed && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: sizes.spacing.xs }}>
          {groupByTier && entries.length > 0 ? (
            (['L0', 'L1', 'L2'] as const).map((t) => {
              const bucket = entries.filter((e) => getEffectiveTier(e) === t);
              if (bucket.length === 0) return null;
              const tm = TIER_INFO[t];
              return (
                <div key={t} style={{ display: 'flex', flexDirection: 'column', gap: sizes.spacing.xs }}>
                  <div style={{
                    display: 'flex', alignItems: 'center', gap: 6,
                    marginTop: sizes.spacing.xs,
                    fontSize: sizes.text.xs,
                    color: colors.text.dim,
                    letterSpacing: '0.06em',
                    textTransform: 'uppercase',
                  }}>
                    <span style={{
                      color: tm.color, background: `${tm.color}1f`,
                      border: `1px solid ${tm.color}66`,
                      borderRadius: 3, padding: '0 4px',
                      fontFamily: fonts.mono, fontWeight: 700,
                    }}>
                      {tm.shortName}
                    </span>
                    <span>{tm.label.replace(/^L\d\s*—\s*/, '')}</span>
                    <span style={{ opacity: 0.7 }}>({bucket.length})</span>
                  </div>
                  {bucket.map(row)}
                </div>
              );
            })
          ) : (
            entries.map(row)
          )}
          {entries.length === 0 && !showAddForm && (
            <div style={{ fontSize: sizes.text.sm, color: colors.text.dim, padding: sizes.spacing.xs }}>
              No entries yet.
            </div>
          )}
        </div>
      )}
    </div>
  );
};

// ── Main component ─────────────────────────────────────────────────────────

export const KnowledgePanel: FC<KnowledgePanelProps> = ({
  workspace, plan, planName, onAdd, onEdit, onDelete, onAssign, projects = [], currentProject = null, assignOutcome, onDismissAssignOutcome,
}) => {
  /** Null until the user chooses, so the project of the window is selected when it arrives. */
  const [chosen, setChosen] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [showExpired, setShowExpired] = useState(false);
  const [showInfo, setShowInfo] = useState(false);

  const filterEntries = useCallback((entries: KnowledgeEntry[]): KnowledgeEntry[] => {
    const now = Date.now();
    let result = entries;
    // Temporal filter — by default hide expired entries (they're still in the data, just hidden)
    if (!showExpired) {
      result = result.filter((e) => !e.validUntil || e.validUntil > now);
    }
    const q = search.trim().toLowerCase();
    if (!q) return result;
    // Exact scope match
    if (q === 'workspace' || q === 'plan') {
      return result.filter((e) => e.scope === q);
    }
    return result.filter((e) =>
      e.key.toLowerCase().includes(q) ||
      e.author.toLowerCase().includes(q) ||
      e.value.toLowerCase().includes(q)
    );
  }, [search, showExpired]);

  // Open projects and those that have entries, that of this window first.
  const roots = new Map<string, string>();
  for (const root of [currentProject, ...projects, ...workspace.map(knowledgeProjectOf)]) {
    if (root && root !== ALL_PROJECTS && root !== UNASSIGNED && !roots.has(rootKey(root))) roots.set(rootKey(root), root);
  }
  const labels = projectLabels([...roots.values()]);
  const currentKey = currentProject ? rootKey(currentProject) : null;
  const choices: ProjectChoice[] = [...roots]
    .map(([key, root]) => ({ root, label: labels.get(key)! }))
    .sort((a, b) => Number(rootKey(b.root) === currentKey) - Number(rootKey(a.root) === currentKey) || a.label.localeCompare(b.label));

  const unassigned = workspace.filter((e) => knowledgeProjectOf(e) === UNASSIGNED).length;
  const current = currentKey === null ? undefined : roots.get(currentKey);
  // A choice can disappear: its window closes, or its last entry is moved.
  const isOffered = chosen === EVERY_ENTRY || (chosen === UNASSIGNED ? unassigned > 0 : chosen !== null && roots.has(rootKey(chosen)));
  const filter = isOffered ? chosen! : current ?? EVERY_ENTRY;
  const addTo = filter === EVERY_ENTRY || filter === UNASSIGNED ? current : filter;
  const ofProject = entriesOfProject(workspace, filter);

  const filteredWorkspace = filterEntries(ofProject);
  const filteredPlan = filterEntries(plan);

  // Stats — total / active / expired / expiring soon (next 24h)
  const allEntries = [...ofProject, ...plan];
  const now = Date.now();
  const stats = {
    total: allEntries.length,
    expired: allEntries.filter((e) => e.validUntil !== undefined && e.validUntil < now).length,
    expiringSoon: allEntries.filter((e) => e.validUntil !== undefined && e.validUntil >= now && e.validUntil < now + 24 * 60 * 60 * 1000).length,
    permanent: allEntries.filter((e) => !e.validUntil).length,
  };
  const active = stats.total - stats.expired;

  return (
    <div style={{
      padding: sizes.spacing.lg,
      fontFamily: fonts.mono,
      display: 'flex',
      flexDirection: 'column',
      height: '100%',
      boxSizing: 'border-box',
      overflowY: 'auto',
    }}>
      {/* Info banner — explains the 4-tier knowledge loading model (collapsible, default closed) */}
      <div style={{ marginBottom: sizes.spacing.sm, flexShrink: 0 }}>
        <button
          type="button"
          onClick={() => setShowInfo((v) => !v)}
          style={{
            background: 'transparent', border: 'none',
            color: colors.text.dim, cursor: 'pointer',
            padding: 0, fontFamily: fonts.mono, fontSize: sizes.text.md,
            display: 'flex', alignItems: 'center', gap: 4,
          }}
        >
          <span style={{ fontSize: 9, transform: showInfo ? 'rotate(90deg)' : 'none', transition: 'transform 0.15s', display: 'inline-block' }}>{'\u25B6'}</span>
          <span>ⓘ How knowledge loads into agents (L0–L3)</span>
        </button>
        {showInfo && (
          <div style={{
            marginTop: sizes.spacing.xs, padding: sizes.spacing.sm,
            background: colors.bg.secondary,
            border: `1px solid ${colors.border.primary}`,
            borderRadius: sizes.radius.sm,
            fontSize: sizes.text.md, color: colors.text.secondary,
            lineHeight: 1.5,
          }}>
            <div style={{ marginBottom: sizes.spacing.xs }}>
              Event Horizon uses a 4-tier loading model for knowledge. Each tier costs different tokens depending on when it loads into an agent session:
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'auto auto 1fr', gap: '4px 10px', alignItems: 'baseline' }}>
              {(['L0', 'L1', 'L2', 'L3'] as const).map((id) => {
                const t = TIER_INFO[id];
                return (
                  <React.Fragment key={id}>
                    <span style={{
                      fontSize: sizes.text.xs, fontWeight: 700,
                      color: t.color, background: `${t.color}1f`,
                      border: `1px solid ${t.color}66`,
                      borderRadius: 3, padding: '0 4px',
                      fontFamily: fonts.mono, textAlign: 'center',
                    }}>{t.shortName}</span>
                    <span style={{ color: colors.text.dim, whiteSpace: 'nowrap' }}>{t.tokenBudget}</span>
                    <span>{t.description}</span>
                  </React.Fragment>
                );
              })}
            </div>
            <div style={{ marginTop: sizes.spacing.sm, color: colors.text.dim }}>
              <strong style={{ color: colors.text.secondary }}>Mapping:</strong> Workspace entries default to L1 (mark critical ones as L0). Plan entries are L2. L3 is the persisted event history — search it via <strong>Activity → Logs</strong> or the <code>eh_search_events</code> MCP tool.
            </div>
            <div style={{ marginTop: sizes.spacing.xs, color: colors.text.dim }}>
              <strong style={{ color: colors.text.secondary }}>Goal:</strong> keep L0+L1 small (under ~1000 tokens combined) so agent wake-up cost is low. Use L2/L3 for everything else.
            </div>
          </div>
        )}
      </div>

      {/* Stats header — knowledge entry counts grouped by temporal validity */}
      <div style={{
        display: 'flex', alignItems: 'center', gap: sizes.spacing.md, flexWrap: 'wrap',
        marginBottom: sizes.spacing.sm, flexShrink: 0,
        fontSize: sizes.text.sm, fontFamily: fonts.mono,
      }}>
        <span style={{ color: colors.text.dim, fontWeight: 600 }}>Entries:</span>
        <Tip text="Entries that are not expired">
          <span style={{ color: colors.text.dim }}>
            <span style={{ color: colors.text.primary, fontWeight: 600 }}>{active}</span> active
          </span>
        </Tip>
        {stats.permanent > 0 && (
          <Tip text="Entries with no expiration set">
            <span style={{ color: colors.text.dim }}>
              <span style={{ color: colors.text.secondary }}>{stats.permanent}</span> never expire
            </span>
          </Tip>
        )}
        {stats.expiringSoon > 0 && (
          <Tip text="Entries that will expire within the next 24 hours">
            <span style={{ color: '#cc8833' }}>
              <span style={{ fontWeight: 600 }}>{stats.expiringSoon}</span> expiring within 24h
            </span>
          </Tip>
        )}
        {stats.expired > 0 && (
          <Tip text="Expired entries. Agents do not get them by default.">
            <span style={{ color: '#cc4444' }}>
              <span style={{ fontWeight: 600 }}>{stats.expired}</span> expired
            </span>
          </Tip>
        )}
        <Tip
          text="When off, expired entries are hidden in this view (matches what agents see by default via eh_read_shared). Toggle on to inspect the full audit trail including stale entries."
          style={{ marginLeft: 'auto' }}
        >
          <label style={{ display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer', color: colors.text.dim }}>
            <input
              type="checkbox"
              checked={showExpired}
              onChange={(e) => setShowExpired(e.target.checked)}
              style={{ cursor: 'pointer' }}
            />
            Show expired entries
          </label>
        </Tip>
      </div>

      {/* Project filter */}
      <div style={{ display: 'flex', alignItems: 'center', gap: sizes.spacing.xs, marginBottom: sizes.spacing.sm, flexShrink: 0, fontSize: sizes.text.sm }}>
        <span style={{ color: colors.text.dim, fontWeight: 600 }}>Project:</span>
        <Tip text="A project shows its own entries and those for all projects. Plan entries are always shown.">
          <select value={filter} onChange={(e) => setChosen(e.target.value)} style={selectStyle}>
            {choices.map((c) => (
              <option key={c.root} value={c.root}>{rootKey(c.root) === currentKey ? `${c.label} (this window)` : c.label}</option>
            ))}
            {unassigned > 0 && <option value={UNASSIGNED}>No project ({unassigned})</option>}
            <option value={EVERY_ENTRY}>Show everything</option>
          </select>
        </Tip>
      </div>

      {unassigned > 0 && (
        <div style={{ display: 'flex', alignItems: 'center', gap: sizes.spacing.sm, marginBottom: sizes.spacing.sm, flexShrink: 0, fontSize: sizes.text.sm, color: '#cc8833' }}>
          <span>
            {unassigned === 1
              ? '1 entry has no project. No agent gets it until you assign it.'
              : `${unassigned} entries have no project. No agent gets them until you assign them.`}
          </span>
          {filter !== UNASSIGNED && (
            <button type="button" onClick={() => setChosen(UNASSIGNED)} style={{ ...selectStyle, color: '#cc8833', borderColor: '#cc8833' }}>
              Show
            </button>
          )}
        </div>
      )}

      {assignOutcome && (
        <div style={{ display: 'flex', alignItems: 'center', gap: sizes.spacing.sm, marginBottom: sizes.spacing.sm, flexShrink: 0, fontSize: sizes.text.sm, color: assignOutcome.result === 'assigned' ? colors.text.secondary : '#cc4444' }}>
          <span>
            {assignOutcome.result === 'assigned' && `"${assignOutcome.key}" moved to ${projectName(assignOutcome.target, choices)}.`}
            {assignOutcome.result === 'not-found' && `"${assignOutcome.key}" was not moved. It no longer exists where it was.`}
            {assignOutcome.result === 'key-exists' && `"${assignOutcome.key}" was not moved. ${projectName(assignOutcome.target, choices)} already has an entry with this key. Delete one of the two first.`}
          </span>
          <button type="button" onClick={onDismissAssignOutcome} style={selectStyle}>OK</button>
        </div>
      )}

      {/* Search input */}
      <div style={{ marginBottom: sizes.spacing.md, flexShrink: 0 }}>
        <input
          type="text"
          placeholder="Search by key, author, value, or scope..."
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          style={{
            width: '100%',
            padding: '5px 8px',
            fontSize: sizes.text.sm,
            fontFamily: fonts.mono,
            background: colors.bg.primary,
            border: `1px solid ${colors.border.primary}`,
            borderRadius: sizes.radius.sm,
            color: colors.text.primary,
            outline: 'none',
            boxSizing: 'border-box',
          }}
          onFocus={(e) => { (e.target as HTMLInputElement).style.borderColor = colors.border.accent; }}
          onBlur={(e) => { (e.target as HTMLInputElement).style.borderColor = colors.border.primary; }}
        />
      </div>
      <Section
        title="Workspace — always loaded"
        tierBadges={['L0', 'L1']}
        description="Persistent facts loaded into every agent session — tech stack, project conventions, key paths. Keep this small (~10-30 entries) since every spawned agent pays the token cost upfront. Mark critical entries as L0; default L1 for essentials."
        scope="workspace"
        entries={filteredWorkspace}
        groupByTier
        projects={choices}
        addTo={addTo}
        onAdd={onAdd}
        onEdit={onEdit}
        onDelete={onDelete}
        onAssign={onAssign}
      />
      <Section
        title={`Plan: ${planName ?? 'none'} — on demand`}
        tierBadges={['L2']}
        description="Scoped to the active plan — task findings, debugging notes, decisions discovered during execution. Loaded only when an agent reads from this plan. Set expirations for facts that won't matter once the plan completes."
        scope="plan"
        entries={filteredPlan}
        projects={choices}
        onAdd={onAdd}
        onEdit={onEdit}
        onDelete={onDelete}
        onAssign={onAssign}
      />
      {/* L3 explainer card — directs users to event search instead of duplicating it here */}
      <div style={{
        marginTop: sizes.spacing.md,
        padding: sizes.spacing.sm,
        background: colors.bg.secondary,
        border: `1px dashed ${TIER_INFO.L3.color}66`,
        borderRadius: sizes.radius.sm,
        fontSize: sizes.text.sm, color: colors.text.dim,
        display: 'flex', alignItems: 'center', gap: sizes.spacing.sm,
      }}>
        <span style={{
          fontSize: sizes.text.xs, fontWeight: 700,
          color: TIER_INFO.L3.color, background: `${TIER_INFO.L3.color}1f`,
          border: `1px solid ${TIER_INFO.L3.color}66`,
          borderRadius: 3, padding: '0 4px',
          fontFamily: fonts.mono, flexShrink: 0,
        }}>L3</span>
        <span>
          <strong style={{ color: colors.text.secondary }}>Deep Search</strong> — full persisted event history is not stored in the Knowledge tab. Use <strong style={{ color: colors.text.secondary }}>Activity → Logs</strong> (press Enter in the search bar to query the DB) or the <code>eh_search_events</code> MCP tool to query historical agent activity.
        </span>
      </div>
    </div>
  );
};
