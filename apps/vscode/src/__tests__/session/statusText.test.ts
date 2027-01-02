import { describe, it, expect } from 'vitest';
import { sessionStatusText } from '../../session/statusText';

describe('sessionStatusText', () => {
  describe('normal states', () => {
    it('says nothing about sharing with one window', () => {
      expect(sessionStatusText({ role: 'host', windowCount: 1 })).toEqual({ tooltip: '', notify: false });
    });

    it('says how many other windows share the session, as host', () => {
      expect(sessionStatusText({ role: 'host', windowCount: 2 })).toEqual({
        tooltip: 'Shared with 1 other window. This window hosts the session.',
        notify: false,
      });
      expect(sessionStatusText({ role: 'host', windowCount: 3 })).toEqual({
        tooltip: 'Shared with 2 other windows. This window hosts the session.',
        notify: false,
      });
    });

    it('says how many other windows share the session, as replica', () => {
      expect(sessionStatusText({ role: 'replica', windowCount: 2 })).toEqual({
        tooltip: 'Shared with 1 other window. Another window hosts the session.',
        notify: false,
      });
      expect(sessionStatusText({ role: 'replica', windowCount: 6 })).toEqual({
        tooltip: 'Shared with 5 other windows. Another window hosts the session.',
        notify: false,
      });
    });

    it('shows a connecting window without a notice', () => {
      expect(sessionStatusText({ role: 'starting', windowCount: 1 })).toEqual({
        tooltip: 'Connecting to the shared session.',
        notify: false,
      });
    });

    it('shows a reconnecting window without a notice', () => {
      expect(sessionStatusText({ role: 'starting', windowCount: 2, editorName: 'Cursor' })).toEqual({
        tooltip: 'Reconnecting to the shared session.',
        notify: false,
      });
    });

    it('gives no notice for a normal takeover from replica to host', () => {
      const states = [
        { role: 'replica' as const, windowCount: 2 },
        { role: 'starting' as const, windowCount: 2, editorName: 'Code' },
        { role: 'starting' as const, windowCount: 2 },
        { role: 'host' as const, windowCount: 2 },
      ];
      for (const state of states) expect(sessionStatusText(state).notify).toBe(false);
    });
  });

  describe('problems', () => {
    it('shows a host that does not answer, with its editor', () => {
      expect(sessionStatusText({ role: 'replica', windowCount: 2, unresponsive: true, editorName: 'Cursor' })).toEqual({
        tooltip: 'Event Horizon: the host window in Cursor does not answer. Reload it or close it.',
        notify: true,
      });
    });

    it('shows a host that does not answer without a known editor', () => {
      expect(sessionStatusText({ role: 'replica', windowCount: 2, unresponsive: true })).toEqual({
        tooltip: 'Event Horizon: the host window does not answer. Reload it or close it.',
        notify: true,
      });
    });

    it('shows a window with an older version', () => {
      expect(sessionStatusText({ role: 'blocked', windowCount: 1, reason: 'old-version' })).toEqual({
        tooltip: 'Event Horizon: a window with an older version uses port 28765. Reload all windows.',
        notify: true,
      });
    });

    it('offers Reload Window when this window is outdated', () => {
      expect(sessionStatusText({ role: 'blocked', windowCount: 1, reason: 'outdated', editorName: 'VS Code' })).toEqual({
        tooltip: 'Event Horizon: this window runs an older version than the others. Update Event Horizon here and reload this window.',
        notify: true,
        action: 'reload',
      });
    });

    it('names the editor with an older version', () => {
      expect(sessionStatusText({ role: 'blocked', windowCount: 1, reason: 'incompatible-version', editorName: 'VS Code' })).toEqual({
        tooltip: 'Event Horizon: VS Code runs an older version. Update Event Horizon there and reload its windows.',
        notify: true,
      });
    });

    it('names another editor when the editor of an incompatible host is unknown', () => {
      expect(sessionStatusText({ role: 'blocked', windowCount: 1, reason: 'incompatible-version' })).toEqual({
        tooltip: 'Event Horizon: another editor runs an older version. Update Event Horizon there and reload its windows.',
        notify: true,
      });
    });

    it('shows a window that does not answer, with its editor', () => {
      expect(sessionStatusText({ role: 'blocked', windowCount: 1, reason: 'unresponsive', editorName: 'Cursor' })).toEqual({
        tooltip: 'Event Horizon: the window in Cursor on port 28765 does not answer. This window does not receive agent events.',
        notify: true,
      });
    });

    it('shows a program or window that does not answer without a known editor', () => {
      expect(sessionStatusText({ role: 'blocked', windowCount: 1, reason: 'unresponsive' })).toEqual({
        tooltip: 'Event Horizon: the window or program on port 28765 does not answer. This window does not receive agent events.',
        notify: true,
      });
    });

    it('shows a connection error with its detail', () => {
      expect(sessionStatusText({
        role: 'blocked',
        windowCount: 1,
        reason: 'error',
        detail: 'The connection to the host window keeps failing',
      })).toEqual({
        tooltip: 'Event Horizon: could not connect to the shared session on port 28765. The connection to the host window keeps failing',
        notify: true,
      });
    });

    it('shows a connection error without detail', () => {
      expect(sessionStatusText({ role: 'blocked', windowCount: 1, reason: 'error' })).toEqual({
        tooltip: 'Event Horizon: could not connect to the shared session on port 28765.',
        notify: true,
      });
    });

    it('shows another program on the port', () => {
      expect(sessionStatusText({ role: 'blocked', windowCount: 1, reason: 'other-program' })).toEqual({
        tooltip: 'Event Horizon: port 28765 is used by another window or program. This window does not receive agent events.',
        notify: true,
      });
    });

    it('shows the other-program text for a blocked window without a reason', () => {
      expect(sessionStatusText({ role: 'blocked', windowCount: 1 })).toEqual({
        tooltip: 'Event Horizon: port 28765 is used by another window or program. This window does not receive agent events.',
        notify: true,
      });
    });
  });
});
