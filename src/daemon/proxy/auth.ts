import type { Store } from "../store.ts";
import { randomToken, sha256 } from "../../shared/http.ts";

const PAIRING_TTL_MS = 15 * 60_000;
const TICKET_TTL_MS = 5 * 60_000;
/** Link tokens are refreshed long before this; one older is dropped. */
const LINK_TOKEN_KEEP_MS = 90 * 24 * 60 * 60_000;
/** Proxy tokens outlive any machine sleep; revoke them with `tender revoke`. */
export const CLIENT_TOKEN_TTL_SECS = 10 * 365 * 24 * 60 * 60;

interface Ticket {
  machineId: string;
  use: "rpc" | "media" | "any";
  expiresAt: number;
}

/**
 * The proxy is its own auth server towards T3 Code: one-time pairing codes, long-lived client
 * tokens (stored hashed) and short-lived WebSocket tickets (memory only).
 */
export class ProxyAuth {
  private readonly store: Store;
  private readonly tickets = new Map<string, Ticket>();

  constructor(store: Store) {
    this.store = store;
  }

  createPairingCode(machineId: string): { code: string; expiresAt: number } {
    const code = randomToken(18);
    const expiresAt = Date.now() + PAIRING_TTL_MS;
    this.store.db.prepare("DELETE FROM pairing_codes WHERE expires_at < ?").run(Date.now());
    this.store.db.prepare("INSERT INTO pairing_codes (code_hash, machine_id, expires_at) VALUES (?, ?, ?)").run(sha256(code), machineId, expiresAt);
    return { code, expiresAt };
  }

  /** Spends a pairing code for `machineId` and issues a client token, or `null`. */
  redeemPairingCode(machineId: string, code: string, label: string): string | null {
    const hash = sha256(code);
    const row = this.store.db.prepare("SELECT machine_id AS machineId, expires_at AS expiresAt FROM pairing_codes WHERE code_hash = ?").get(hash) as
      | { machineId: string; expiresAt: number }
      | undefined;
    if (!row || row.machineId !== machineId || row.expiresAt < Date.now()) return null;
    this.store.db.prepare("DELETE FROM pairing_codes WHERE code_hash = ?").run(hash);
    const token = randomToken();
    this.store.db
      .prepare("INSERT INTO client_tokens (token_hash, machine_id, label, created_at) VALUES (?, ?, ?, ?)")
      .run(sha256(token), machineId, label.slice(0, 120), Date.now());
    return token;
  }

  /** Whether `token` is a live client token for `machineId`. */
  checkToken(machineId: string, token: string | undefined): boolean {
    if (!token) return false;
    const row = this.store.db.prepare("SELECT machine_id AS machineId FROM client_tokens WHERE token_hash = ?").get(sha256(token)) as
      | { machineId: string }
      | undefined;
    if (!row || row.machineId !== machineId) return false;
    this.store.db.prepare("UPDATE client_tokens SET last_used_at = ? WHERE token_hash = ?").run(Date.now(), sha256(token));
    return true;
  }

  clients(machineId: string) {
    return (
      this.store.db
        .prepare("SELECT substr(token_hash, 1, 12) AS id, label, created_at AS createdAt, last_used_at AS lastUsedAt FROM client_tokens WHERE machine_id = ? ORDER BY created_at")
        .all(machineId) as { id: string; label: string; createdAt: number; lastUsedAt: number | null }[]
    ).map((c) => ({ ...c, createdAt: new Date(c.createdAt).toISOString(), lastUsedAt: c.lastUsedAt ? new Date(c.lastUsedAt).toISOString() : null }));
  }

  /** Revokes a client by the id prefix `clients()` shows; returns how many went. */
  revoke(machineId: string, id: string): number {
    if (!/^[0-9a-f]{6,64}$/.test(id)) return 0;
    return Number(this.store.db.prepare("DELETE FROM client_tokens WHERE machine_id = ? AND token_hash LIKE ?").run(machineId, `${id}%`).changes);
  }

  /** Records a token the machine issued to a linking T3 server; old ones are dropped. */
  rememberLinkToken(machineId: string, token: string) {
    this.store.db.prepare("DELETE FROM link_tokens WHERE created_at < ?").run(Date.now() - LINK_TOKEN_KEEP_MS);
    this.store.db
      .prepare("INSERT INTO link_tokens (token_hash, machine_id, created_at) VALUES (?, ?, ?) ON CONFLICT(token_hash) DO NOTHING")
      .run(sha256(token), machineId, Date.now());
  }

  /** Whether `token` is one the machine issued to a linking T3 server. */
  checkLinkToken(machineId: string, token: string | undefined): boolean {
    if (!token) return false;
    const row = this.store.db.prepare("SELECT machine_id AS machineId FROM link_tokens WHERE token_hash = ?").get(sha256(token)) as
      | { machineId: string }
      | undefined;
    return row?.machineId === machineId;
  }

  mintTicket(machineId: string, use: Ticket["use"]): { ticket: string; expiresAt: string } {
    const now = Date.now();
    for (const [k, t] of this.tickets) if (t.expiresAt < now) this.tickets.delete(k);
    const ticket = randomToken(24);
    const expiresAt = now + TICKET_TTL_MS;
    this.tickets.set(ticket, { machineId, use, expiresAt });
    return { ticket, expiresAt: new Date(expiresAt).toISOString() };
  }

  /** Media tickets serve every request of a stream for their 5 minutes; rpc tickets are spent. */
  checkTicket(machineId: string, ticket: string | null, use: "rpc" | "media"): boolean {
    if (!ticket) return false;
    const t = this.tickets.get(ticket);
    if (!t || t.machineId !== machineId || t.expiresAt < Date.now()) return false;
    if (t.use !== "any" && t.use !== use) return false;
    if (use === "rpc") this.tickets.delete(ticket);
    return true;
  }
}
