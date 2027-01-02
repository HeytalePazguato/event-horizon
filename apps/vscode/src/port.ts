/**
 * The one port of Event Horizon. This file has no imports: the OpenCode plugin
 * bundle includes it and runs outside VS Code.
 */
export const EH_PORT = 28765;

/** Earlier versions moved up to five ports higher when the port was busy. */
const EARLIER_PORTS = Array.from({ length: 6 }, (_, i) => EH_PORT + i).join('|');

/** True if `text` calls an Event Horizon route, on this port or one an earlier version used. */
export function pointsAtEh(text: string, route: string): boolean {
  return new RegExp(`127\\.0\\.0\\.1:(${EARLIER_PORTS})/${route}(?![\\w-])`).test(text);
}

let portBusy = false;

export function setPortBusy(busy: boolean): void {
  portBusy = busy;
}

/** Called before hook files are written: the token and hooks belong to the window that owns the port. */
export function assertPortNotBusy(): void {
  if (portBusy) {
    throw new Error(`Port ${EH_PORT} is used by another window or program, so this window does not change hook files.`);
  }
}
