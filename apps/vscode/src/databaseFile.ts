import * as path from 'path';
import { writeGuarded, writeGuardedSync } from './session/stateStore';

export interface SavedDatabase {
  /** Writes queued rows. */
  flush(): void;
  isDirty(): boolean;
  save(): Uint8Array;
  sizeBytes(): number;
}

/** The file of one sql.js database, which every save writes as a whole. */
export class DatabaseFile {
  private running = false;
  private again = false;
  private closed = false;
  /** Raised when a running save must not count any more, because it is out of date or in the wrong folder. */
  private version = 0;
  /** An export clears the dirty mark of the database, even when writing it then fails. */
  private failed = false;

  constructor(
    private file: string,
    private readonly db: SavedDatabase,
    private readonly isHost: () => boolean,
    /** Called before each export. What it returns is called once that export is in the file. */
    private readonly beginSave: () => () => void = () => () => {},
  ) {}

  /** Saves one after another, so an older copy never replaces a newer one. */
  save(): void {
    if (this.closed) return;
    if (this.running) {
      this.again = true;
      return;
    }
    this.db.flush();
    if (!this.needsSave()) return;
    this.running = true;
    void this.write().then(() => {
      this.running = false;
      if (!this.again) return;
      this.again = false;
      this.save();
    });
  }

  moveTo(dir: string): void {
    this.version++;
    this.file = path.join(dir, path.basename(this.file));
  }

  /** Saves before it returns. A save that still runs in the background ends without effect. */
  saveNow(): void {
    this.version++;
    this.db.flush();
    if (!this.needsSave() && !this.running) return;
    const saved = this.beginSave();
    this.failed = true;
    if (!writeGuardedSync(this.file, this.db.save(), this.isHost)) return;
    this.failed = false;
    saved();
  }

  /** What a save would write now; 0 when everything is saved. */
  unsavedBytes(): number {
    this.db.flush();
    return this.needsSave() || this.running ? this.db.sizeBytes() : 0;
  }

  /** With `save`, the last save. */
  close(save: boolean): void {
    this.closed = true;
    if (save) this.saveNow();
    else this.version++;
  }

  private needsSave(): boolean {
    return this.failed || this.db.isDirty();
  }

  private async write(): Promise<void> {
    const { version } = this;
    const isCurrent = (): boolean => version === this.version;
    const saved = this.beginSave();
    try {
      const written = await writeGuarded(this.file, this.db.save(), () => isCurrent() && this.isHost());
      this.failed = !written || !isCurrent(); // then the next save tries again
      if (!this.failed) saved();
    } catch (err) {
      this.failed = true;
      console.warn('[Event Horizon] Could not save a database:', err);
    }
  }
}
