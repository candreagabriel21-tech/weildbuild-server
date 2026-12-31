// WeildBuild server, friend relationships (columns on the users table).
// Every change is ONE atomic SQL statement using Postgres array functions, so two
// simultaneous clicks can never interleave a read-modify-write. Each method returns the
// fresh relationship state of BOTH users (what the API replies and what gets pushed).

import type { Db } from "../client";
import type { TaggedCache } from "../cache";
import { UsersRepo } from "./users";
import { errors } from "../../core/errors";
import { isGuestName } from "../../shared/safety";

export interface Relationship {
  friends: string[];
  friend_requests: string[]; // incoming
  sent_requests: string[]; // outgoing
  blocked_users: string[];
}

export interface FriendChange {
  kind: "request" | "cancel" | "accept" | "decline" | "remove" | "block" | "unblock";
  a: string;
  b: string;
  /** True when a pending request from the other side was accepted automatically (mutual request). */
  autoAccepted?: boolean;
  state: { a: Relationship; b: Relationship };
}

const COLS = "friends, friend_requests, sent_requests, blocked_users";

function rel(row: Record<string, unknown> | undefined): Relationship {
  return {
    friends: (row?.friends as string[]) || [],
    friend_requests: (row?.friend_requests as string[]) || [],
    sent_requests: (row?.sent_requests as string[]) || [],
    blocked_users: (row?.blocked_users as string[]) || [],
  };
}

export class FriendsRepo {
  constructor(private readonly db: Db, private readonly users: UsersRepo, private readonly cache: TaggedCache) {}

  private async relationshipOf(username: string): Promise<Relationship> {
    const r = await this.db.query(`SELECT ${COLS} FROM users WHERE username = $1`, [username]);
    return rel(r.rows[0]);
  }

  private async finish(kind: FriendChange["kind"], a: string, b: string, extra?: Partial<FriendChange>): Promise<FriendChange> {
    this.cache.invalidate(`users:${a}`, `users:${b}`);
    return { kind, a, b, ...extra, state: { a: await this.relationshipOf(a), b: await this.relationshipOf(b) } };
  }

  private async assertRealUser(username: string, message: string): Promise<void> {
    if (isGuestName(username)) throw errors.forbidden(message, "guest_restricted");
    const u = await this.users.get(username);
    if (!u) throw errors.notFound("Player not found.");
  }

  async request(from: string, to: string): Promise<FriendChange> {
    if (from === to) throw errors.badRequest("You can't send a friend request to yourself.");
    await this.assertRealUser(to, "Guests can't receive friend requests.");
    const target = await this.users.get(to);
    if ((target!.blocked_users as string[]).includes(from)) throw errors.forbidden("You can't send a friend request to this player.", "blocked");
    const rel = await this.relationshipOf(from);
    if (rel.friends.includes(to)) throw errors.badRequest("You are already friends.");
    if (rel.sent_requests.includes(to)) throw errors.badRequest("Friend request already sent.");
    if (rel.friend_requests.includes(to)) {
      // The other side asked first: accepting is the one honest answer.
      return this.accept(to, from, true);
    }
    const r = await this.db.query(
      `UPDATE users SET sent_requests = array_append(sent_requests, $2) WHERE username = $1 AND NOT ($2 = ANY(sent_requests)) RETURNING username`,
      [from, to]
    );
    if (!r.rows[0]) throw errors.badRequest("Friend request already sent.");
    await this.db.query(
      `UPDATE users SET friend_requests = array_append(friend_requests, $2) WHERE username = $1 AND NOT ($2 = ANY(friend_requests))`,
      [to, from]
    );
    return this.finish("request", from, to);
  }

  async cancel(from: string, to: string): Promise<FriendChange> {
    await this.db.tx([
      { sql: "UPDATE users SET sent_requests = array_remove(sent_requests, $2) WHERE username = $1", params: [from, to] },
      { sql: "UPDATE users SET friend_requests = array_remove(friend_requests, $2) WHERE username = $1", params: [to, from] },
    ]);
    return this.finish("cancel", from, to);
  }

  async accept(username: string, friend: string, auto = false): Promise<FriendChange> {
    const r = await this.db.tx([
      { sql: `UPDATE users SET friend_requests = array_remove(friend_requests, $2), sent_requests = array_remove(sent_requests, $2),
               friends = CASE WHEN $2 = ANY(friends) THEN friends ELSE array_append(friends, $2) END WHERE username = $1 RETURNING username`, params: [username, friend] },
      { sql: `UPDATE users SET friend_requests = array_remove(friend_requests, $2), sent_requests = array_remove(sent_requests, $2),
               friends = CASE WHEN $2 = ANY(friends) THEN friends ELSE array_append(friends, $2) END WHERE username = $1 RETURNING username`, params: [friend, username] },
    ]);
    if (!r[0].rows[0] || !r[1].rows[0]) throw errors.notFound("Player not found.");
    return this.finish("accept", username, friend, auto ? { autoAccepted: true } : {});
  }

  async decline(username: string, friend: string): Promise<FriendChange> {
    await this.db.tx([
      { sql: "UPDATE users SET friend_requests = array_remove(friend_requests, $2) WHERE username = $1", params: [username, friend] },
      { sql: "UPDATE users SET sent_requests = array_remove(sent_requests, $2) WHERE username = $1", params: [friend, username] },
    ]);
    return this.finish("decline", username, friend);
  }

  async remove(username: string, friend: string): Promise<FriendChange> {
    await this.db.tx([
      { sql: "UPDATE users SET friends = array_remove(friends, $2) WHERE username = $1", params: [username, friend] },
      { sql: "UPDATE users SET friends = array_remove(friends, $2) WHERE username = $1", params: [friend, username] },
    ]);
    return this.finish("remove", username, friend);
  }

  async block(username: string, target: string): Promise<FriendChange> {
    if (username === target) throw errors.badRequest("You can't block yourself.");
    await this.assertRealUser(target, "Player not found.");
    await this.db.tx([
      { sql: `UPDATE users SET blocked_users = array_append(blocked_users, $2), friends = array_remove(friends, $2),
               friend_requests = array_remove(friend_requests, $2), sent_requests = array_remove(sent_requests, $2)
               WHERE username = $1 AND NOT ($2 = ANY(blocked_users))`, params: [username, target] },
      { sql: `UPDATE users SET friends = array_remove(friends, $2), friend_requests = array_remove(friend_requests, $2), sent_requests = array_remove(sent_requests, $2)
               WHERE username = $1`, params: [target, username] },
    ]);
    return this.finish("block", username, target);
  }

  async unblock(username: string, target: string): Promise<FriendChange> {
    await this.db.query("UPDATE users SET blocked_users = array_remove(blocked_users, $2) WHERE username = $1", [username, target]);
    return this.finish("unblock", username, target);
  }
}
