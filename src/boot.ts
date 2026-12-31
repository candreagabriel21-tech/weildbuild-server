// WeildBuild server, first-run housekeeping.
// Runs in the background after the port is bound so health checks never wait for it:
//   - the item catalog is seeded when the table is empty
//   - an admin account is created when ADMIN_USERNAME / ADMIN_PASSWORD are set and missing
//     (the password is never overwritten on later starts)

import { loadConfig } from "./core/config";
import { createLogger } from "./core/logger";
import { hashPassword, newSalt } from "./features/auth";
import type { Services } from "./services";

const log = createLogger("boot");

export async function seedAtBoot(services: Services): Promise<void> {
  const added = await services.items.seed();
  if (added > 0) log.info("item catalog seeded", { items: added });

  const cfg = loadConfig();
  if (cfg.adminUsername && cfg.adminPassword) {
    const existing = await services.users.get(cfg.adminUsername);
    if (!existing) {
      const salt = newSalt();
      const user = await services.users.create(cfg.adminUsername, hashPassword(cfg.adminPassword, salt), salt);
      await services.users.update(user.username, { admin_role: "top_admin" });
      log.info("admin account created", { username: user.username });
    }
  }
}
