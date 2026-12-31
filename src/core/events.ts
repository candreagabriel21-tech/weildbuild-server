// WeildBuild server, typed internal event bus.
// Features never import each other to cause side effects; they publish an event and the
// interested feature (realtime pushes, admin audit, backups) subscribes. Every listener
// runs in isolation: one failing listener can neither break the others nor the publisher.

export interface ServerEvents {
  /** A relationship between two users changed (either side may be affected). */
  "social:changed": { a: string; b: string; kind: "request" | "cancel" | "accept" | "decline" | "remove" | "block" | "unblock" };
  /** A notification was created for a user. */
  "notification:created": { username: string; id: string };
  /** A game row changed. */
  "game:changed": { id: string; creator: string; change: "created" | "updated" | "deleted" };
  /** A user's profile changed (avatar, description...). */
  "user:updated": { username: string };
  /** An account was deleted or signed out everywhere; open sockets must be dropped. */
  "auth:revoked": { username: string; reason: "logout_all" | "deleted" | "banned" | "password_changed" };
  /** Admin moderation happened to a user. */
  "moderation": { action: "warn" | "ban" | "unban"; username: string; message?: string; reason?: string; until?: string };
  /** An announcement letter was sent. */
  "announcement": { usernames: "all" | string[]; title: string; message: string; from: string; category: string };
}

type Handler<K extends keyof ServerEvents> = (payload: ServerEvents[K]) => void | Promise<void>;

export class EventBus {
  private handlers = new Map<keyof ServerEvents, Set<Handler<keyof ServerEvents>>>();
  private log: (scope: string, msg: string, data?: Record<string, unknown>) => void;

  constructor(log: (scope: string, msg: string, data?: Record<string, unknown>) => void) {
    this.log = log;
  }

  on<K extends keyof ServerEvents>(event: K, handler: Handler<K>): () => void {
    let set = this.handlers.get(event);
    if (!set) {
      set = new Set();
      this.handlers.set(event, set);
    }
    set.add(handler as Handler<keyof ServerEvents>);
    return () => set!.delete(handler as Handler<keyof ServerEvents>);
  }

  /** Publish synchronously to every listener; async listeners are awaited (errors are logged, never thrown). */
  async emit<K extends keyof ServerEvents>(event: K, payload: ServerEvents[K]): Promise<void> {
    const set = this.handlers.get(event);
    if (!set) return;
    await Promise.all(
      Array.from(set).map(async (handler) => {
        try {
          await handler(payload);
        } catch (e) {
          this.log("events", `listener for ${String(event)} failed`, { error: e instanceof Error ? e : new Error(String(e)) });
        }
      })
    );
  }

  /** Number of listeners registered for an event (used by tests). */
  listenerCount(event: keyof ServerEvents): number {
    return this.handlers.get(event)?.size || 0;
  }
}
