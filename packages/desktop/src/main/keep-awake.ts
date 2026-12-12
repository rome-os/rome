import type { PowerSaveBlocker } from "electron";
import type { DeviceStatus } from "./cloud/device-host";

/**
 * Long enough to ride out a network outage. Releasing sooner would let the
 * computer sleep, and a sleeping computer never reconnects on its own.
 */
export const DISCONNECTED_GRACE_MS = 30 * 60_000;

/**
 * Keeps the display on while Rome may use this computer and the user chose
 * Keep display on, which also keeps the system out of idle sleep. With that
 * choice off it holds nothing, and the display and the system sleep as macOS
 * says. Closing the lid or choosing Sleep still sleeps it.
 */
export class KeepAwake {
  private id: number | null = null;
  private grace: ReturnType<typeof setTimeout> | undefined;
  /** The grace ran out, so only a new connection takes the hold again. */
  private expired = false;
  private last: Pick<DeviceStatus, "state"> = { state: "off" };

  constructor(
    private readonly blocker: Pick<PowerSaveBlocker, "start" | "stop">,
    /** The Keep display on choice, read on every status. */
    private readonly displayOn: () => boolean,
    private readonly graceMs = DISCONNECTED_GRACE_MS,
  ) {}

  /**
   * Holds while the device is connected. A device that is connecting or
   * offline keeps the hold for up to the grace period, counted from when it
   * stopped being connected. An off or disabled device, or Keep display on
   * turned off, releases at once.
   */
  sync(status: Pick<DeviceStatus, "state">): void {
    this.last = status;
    if (!this.displayOn()) {
      this.release();
    } else if (status.state === "connected") {
      this.clearGrace();
      this.expired = false;
      this.hold();
    } else if (status.state === "connecting" || status.state === "offline") {
      if (this.expired) return;
      this.hold();
      this.grace ??= setTimeout(() => {
        this.grace = undefined;
        this.expired = true;
        this.drop();
      }, this.graceMs);
    } else {
      this.release();
    }
  }

  /** Applies a changed Keep display on choice to the last status. */
  refresh(): void {
    this.sync(this.last);
  }

  /** Releases at once, and the next status starts over. */
  release(): void {
    this.clearGrace();
    this.expired = false;
    this.drop();
  }

  private hold(): void {
    this.id ??= this.blocker.start("prevent-display-sleep");
  }

  private drop(): void {
    if (this.id === null) return;
    this.blocker.stop(this.id);
    this.id = null;
  }

  private clearGrace(): void {
    clearTimeout(this.grace);
    this.grace = undefined;
  }
}
