/** Texts that tell the user the state of the shared session in this window. */
import { EH_PORT } from '../port';
import type { BlockedReason, SessionRole } from './coordinator';

export interface SessionState {
  role: SessionRole;
  /** Open windows of the session, this one included. */
  windowCount: number;
  reason?: BlockedReason;
  /** Error text for the reason `error`. */
  detail?: string;
  /** Editor of the host, or of the window that blocks this one, where known. */
  editorName?: string;
  /** The joined host does not answer. */
  unresponsive?: boolean;
}

export interface SessionStatus {
  /** The status line, also the text of the notification when `notify` is set. Empty when there is nothing to say. */
  tooltip: string;
  /** A problem that the user hears about once, when it begins. */
  notify: boolean;
  action?: 'reload';
}

const RECEIVES_NOTHING = 'This window does not receive agent events.';

const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? '' : 's'}`;

function sharing(role: SessionRole, windowCount: number): string {
  const others = windowCount - 1;
  if (others < 1) return '';
  const host = role === 'host' ? 'This window hosts the session.' : 'Another window hosts the session.';
  return `Shared with ${plural(others, 'other window')}. ${host}`;
}

function problem(tooltip: string): SessionStatus {
  return { tooltip, notify: true };
}

function blocked({ reason, detail, editorName }: SessionState): SessionStatus {
  switch (reason) {
    case 'old-version':
      return problem(`Event Horizon: a window with an older version uses port ${EH_PORT}. Reload all windows.`);
    case 'outdated':
      return { ...problem('Event Horizon: this window runs an older version than the others. Update Event Horizon here and reload this window.'), action: 'reload' };
    case 'incompatible-version':
      return problem(`Event Horizon: ${editorName ?? 'another editor'} runs an older version. Update Event Horizon there and reload its windows.`);
    case 'unresponsive':
      return problem(`Event Horizon: the ${editorName ? `window in ${editorName}` : 'window or program'} on port ${EH_PORT} does not answer. ${RECEIVES_NOTHING}`);
    case 'error':
      return problem(`Event Horizon: could not connect to the shared session on port ${EH_PORT}. ${detail ?? ''}`.trim());
    default:
      return problem(`Event Horizon: port ${EH_PORT} is used by another window or program. ${RECEIVES_NOTHING}`);
  }
}

export function sessionStatusText(state: SessionState): SessionStatus {
  switch (state.role) {
    case 'starting':
      // A host name is kept only while this window reconnects to its host.
      return { tooltip: state.editorName ? 'Reconnecting to the shared session.' : 'Connecting to the shared session.', notify: false };
    case 'host':
      return { tooltip: sharing(state.role, state.windowCount), notify: false };
    case 'replica':
      if (state.unresponsive) {
        const where = state.editorName ? ` in ${state.editorName}` : '';
        return problem(`Event Horizon: the host window${where} does not answer. Reload it or close it.`);
      }
      return { tooltip: sharing(state.role, state.windowCount), notify: false };
    case 'blocked':
      return blocked(state);
  }
}
