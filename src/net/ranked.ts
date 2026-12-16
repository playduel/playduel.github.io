/**
 * Ranked play against strangers, refereed by duel-server.
 *
 * Why this is NOT another Transport implementation: Transport is built around
 * rooms (host(roomId) / join(roomId)), and in a friend match the host's browser
 * runs the match. In ranked, the server runs the match and pairs players by
 * rating, so there's no room code and no host. Forcing it behind the room
 * interface would mean faking both. Instead this is a small client for the
 * server's own JSON protocol.
 */
import type { RankedAction } from "../games/types";

const DEFAULT_URL = import.meta.env.VITE_RANKED_URL as string | undefined;

export const rankedEnabled = (url = DEFAULT_URL) => Boolean(url);

export interface Opponent {
  id: number;
  nickname: string;
  rating: number;
}

export type ServerMessage =
  | { type: "welcome"; playerId: number; nickname: string; rating: number }
  | { type: "queued" }
  | { type: "unqueued" }
  | { type: "matchFound"; matchId: string; opponent: Opponent; rating: number; bestOf: number; wins: Score }
  | { type: "roundStart"; round: number; attempt: number; gameId: string; seed: number; startAt: number; serverNow: number; durationMs: number }
  | { type: "answerAck"; round: number; attempt: number; accepted: boolean; reason: string | null; score: number | null }
  | { type: "roundResult"; round: number; attempt: number; gameId: string; scores: Score; winner: "you" | "opponent" | null; wins: Score }
  | { type: "matchOver"; winner: "you" | "opponent"; reason: "wins" | "forfeit"; ratingChange: number; newRating: number }
  | { type: "opponentDisconnected"; graceMs: number }
  | { type: "opponentReconnected" }
  | { type: "error"; code: string; message: string }
  | { type: "pong"; t0: number; serverNow: number };

export interface Score {
  you: number;
  opponent: number;
}

export interface GuestAccount {
  playerId: number;
  nickname: string;
  token: string;
}

const ACCOUNT_KEY = "duel:ranked:account";

export function loadAccount(): GuestAccount | null {
  try {
    return JSON.parse(localStorage.getItem(ACCOUNT_KEY) ?? "null") as GuestAccount | null;
  } catch {
    return null;
  }
}

export function forgetAccount() {
  localStorage.removeItem(ACCOUNT_KEY);
}

/** Creates a guest account (once per device) and keeps its token. */
export async function createGuest(nickname: string, url = DEFAULT_URL, f: typeof fetch = fetch): Promise<GuestAccount> {
  const res = await f(`${httpBase(url!)}/guest`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ nickname }),
  });
  const body = (await res.json()) as { playerId?: number; nickname?: string; token?: string; message?: string; error?: string };
  if (!res.ok || !body.token) {
    throw new Error(body.error === "rate_limited" ? "Too many new accounts from this network. Try again later." : body.message ?? "Couldn't create an account.");
  }
  const account = { playerId: body.playerId!, nickname: body.nickname!, token: body.token };
  localStorage.setItem(ACCOUNT_KEY, JSON.stringify(account));
  return account;
}

export interface LeaderboardEntry {
  rank: number;
  id: number;
  nickname: string;
  rating: number;
  games: number;
  wins: number;
}

export async function fetchLeaderboard(limit = 50, url = DEFAULT_URL, f: typeof fetch = fetch): Promise<LeaderboardEntry[]> {
  const res = await f(`${httpBase(url!)}/leaderboard?limit=${limit}`);
  if (!res.ok) throw new Error(`leaderboard ${res.status}`);
  return (await res.json()) as LeaderboardEntry[];
}

/** "wss://x/ws" -> "https://x"; "https://x" stays. */
export function httpBase(url: string): string {
  return url.replace(/^ws(s?):/, "http$1:").replace(/\/ws\/?$/, "").replace(/\/$/, "");
}

export function wsUrl(url: string, token: string): string {
  return `${httpBase(url).replace(/^http/, "ws")}/ws?token=${encodeURIComponent(token)}`;
}

/** Minimal WebSocket shape, so tests can pass a fake. */
export interface SocketLike {
  readyState: number;
  send(data: string): void;
  close(): void;
  onopen: (() => void) | null;
  onmessage: ((e: { data: string }) => void) | null;
  onclose: (() => void) | null;
}

const PING_EVERY_MS = 5_000;

/**
 * One connection to the ranked server. Sends pings (the server's heartbeat
 * drops silent sockets) and estimates the offset between our clock and the
 * server's, so a round starts at the same moment on both players' screens.
 */
export class RankedClient {
  /** serverTime ≈ Date.now() + offsetMs */
  offsetMs = 0;
  private socket: SocketLike | null = null;
  private listeners = new Set<(m: ServerMessage) => void>();
  private pinger: ReturnType<typeof setInterval> | null = null;
  private closedByUs = false;

  constructor(
    private readonly token: string,
    private readonly url = DEFAULT_URL!,
    private readonly open: (url: string) => SocketLike = (u) => new WebSocket(u) as unknown as SocketLike,
  ) {}

  connect(onClose?: () => void) {
    this.closedByUs = false;
    const s = this.open(wsUrl(this.url, this.token));
    this.socket = s;
    s.onopen = () => {
      this.ping();
      this.pinger = setInterval(() => this.ping(), PING_EVERY_MS);
    };
    s.onmessage = (e) => {
      let m: ServerMessage;
      try {
        m = JSON.parse(e.data) as ServerMessage;
      } catch {
        return;
      }
      if (m.type === "pong") {
        const now = Date.now();
        const rtt = now - m.t0;
        // The server read its clock about halfway through the round trip.
        this.offsetMs = m.serverNow - (m.t0 + rtt / 2);
      }
      for (const l of this.listeners) l(m);
    };
    s.onclose = () => {
      if (this.pinger) clearInterval(this.pinger);
      if (!this.closedByUs) onClose?.();
    };
  }

  on(cb: (m: ServerMessage) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  /** Convert a server timestamp to our Date.now() clock. */
  toLocal(serverTime: number): number {
    return serverTime - this.offsetMs;
  }

  queue() { this.send({ type: "queueJoin" }); }
  leaveQueue() { this.send({ type: "queueLeave" }); }
  ready() { this.send({ type: "ready" }); }
  quit() { this.send({ type: "quit" }); }

  answer(round: number, attempt: number, payload: RankedAction) {
    this.send({ type: "answer", round, attempt, payload });
  }

  close() {
    this.closedByUs = true;
    if (this.pinger) clearInterval(this.pinger);
    this.socket?.close();
  }

  private ping() {
    this.send({ type: "ping", t0: Date.now() });
  }

  private send(msg: object) {
    if (this.socket?.readyState === 1) this.socket.send(JSON.stringify(msg));
  }
}
