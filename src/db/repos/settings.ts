// WeildBuild server, server_settings table (admin-editable platform settings, one row).
// Empty strings mean "not set" and fall back to the environment / built-in defaults.

import type { Db } from "../client";
import type { TaggedCache } from "../cache";
import { loadConfig } from "../../core/config";
import { cleanText } from "../../shared/safety";
import { SETTINGS_ROW_ID } from "../../shared/constants";

export interface EffectiveSettings {
  latestVersion: string;
  minVersion: string;
  maintenanceMode: boolean;
  downloads: { windows: string; macos: string; linux: string; android: string; web: string };
}

const KEYS: Record<string, string> = {
  client_latest_version: "client_latest_version",
  client_min_version: "client_min_version",
  download_windows: "download_windows",
  download_macos: "download_macos",
  download_linux: "download_linux",
  download_android: "download_android",
  download_web: "download_web",
  maintenance_mode: "maintenance_mode",
};

export class SettingsRepo {
  constructor(private readonly db: Db, private readonly cache: TaggedCache) {}

  private tag(): string {
    return "settings:global";
  }

  private async raw(): Promise<Record<string, unknown>> {
    return this.cache.wrap(this.tag(), [this.tag()], async () => {
      const r = await this.db.query("SELECT * FROM server_settings WHERE id = $1", [SETTINGS_ROW_ID]);
      return (r.rows[0] || {}) as Record<string, unknown>;
    }, 60_000);
  }

  async effective(): Promise<EffectiveSettings> {
    const cfg = loadConfig();
    const s = await this.raw();
    const str = (k: string): string => (typeof s[k] === "string" && (s[k] as string).length > 0 ? (s[k] as string) : "");
    return {
      latestVersion: str(KEYS.client_latest_version) || cfg.version,
      minVersion: str(KEYS.client_min_version),
      maintenanceMode: s[KEYS.maintenance_mode] === true,
      downloads: {
        windows: str(KEYS.download_windows),
        macos: str(KEYS.download_macos),
        linux: str(KEYS.download_linux),
        android: str(KEYS.download_android),
        web: str(KEYS.download_web) || cfg.clientDownloadUrl,
      },
    };
  }

  /** Admin update. Only known keys are written; unknown keys are ignored. Returns the new effective settings. */
  async update(patch: Record<string, unknown>, updatedBy: string): Promise<EffectiveSettings> {
    const sets: string[] = [];
    const params: unknown[] = [];
    let i = 0;
    for (const [key, column] of Object.entries(KEYS)) {
      if (!(key in patch)) continue;
      i += 1;
      const v = patch[key];
      sets.push(`"${column}" = $${i}`);
      params.push(key === "maintenance_mode" ? v === true : cleanText(v, 300));
    }
    if (sets.length === 0) return this.effective();
    const byIndex = i + 1;
    const idIndex = i + 2;
    params.push(updatedBy);
    params.push(SETTINGS_ROW_ID);
    await this.db.query(
      `INSERT INTO server_settings (id, updated_by, updated_at) VALUES ($${idIndex}, $${byIndex}, now())
       ON CONFLICT (id) DO UPDATE SET ${sets.join(", ")}, updated_by = $${byIndex}, updated_at = now()`,
      params
    );
    this.cache.invalidate(this.tag());
    return this.effective();
  }
}
