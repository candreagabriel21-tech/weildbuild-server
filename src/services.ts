// WeildBuild server, service container.
// Built once in main.ts and handed to every feature. Nothing below imports a feature, so
// features can be tested in isolation with an in-memory database and a fake pusher.

import type { Db } from "./db/client";
import { TaggedCache } from "./db/cache";
import { UsersRepo } from "./db/repos/users";
import { SessionsRepo } from "./db/repos/sessions";
import { GamesRepo } from "./db/repos/games";
import { ItemsRepo } from "./db/repos/items";
import { NotificationsRepo } from "./db/repos/notifications";
import { SettingsRepo } from "./db/repos/settings";
import { FriendsRepo } from "./db/repos/friends";
import { EventBus } from "./core/events";
import { createLogger } from "./core/logger";
import type { Storage } from "./bridge/storage";
import type { RoomManager } from "./features/gamehost/rooms";

/** What a feature needs to push something to online users. Implemented by the realtime module. */
export interface Pusher {
  /** Deliver an event to every open socket of one user (several tabs = several sockets). Returns how many received it. */
  toUser(username: string, event: string, payload: unknown): number;
  /** Deliver an event to every connected socket. Returns how many received it. */
  toAll(event: string, payload: unknown): number;
  /** Is the user online right now? */
  isOnline(username: string): boolean;
  /** Force-disconnect every socket of a user (ban, account deleted). */
  disconnectUser(username: string): number;
  /** Number of connected sockets. */
  socketCount(): number;
}

export interface Services {
  db: Db;
  cache: TaggedCache;
  events: EventBus;
  storage: Storage;
  users: UsersRepo;
  sessions: SessionsRepo;
  games: GamesRepo;
  items: ItemsRepo;
  notifications: NotificationsRepo;
  settings: SettingsRepo;
  friends: FriendsRepo;
  rooms: RoomManager;
  push: Pusher;
  /** Writes a backup on the computer when the bridge is used (undefined = the server dumps directly). */
  backupJob?: (reason: "manual" | "scheduled") => Promise<unknown>;
}

export function buildServices(input: { db: Db; storage: Storage; rooms: RoomManager; push: Pusher }): Services {
  const cache = new TaggedCache();
  const events = new EventBus((scope, msg, data) => createLogger(scope).error(msg, data));
  const users = new UsersRepo(input.db, cache);
  return {
    db: input.db,
    cache,
    events,
    storage: input.storage,
    users,
    sessions: new SessionsRepo(input.db, cache),
    games: new GamesRepo(input.db, cache),
    items: new ItemsRepo(input.db, cache),
    notifications: new NotificationsRepo(input.db),
    settings: new SettingsRepo(input.db, cache),
    friends: new FriendsRepo(input.db, users, cache),
    rooms: input.rooms,
    push: input.push,
  };
}
