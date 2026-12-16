import { afterEach, describe, expect, test, vi } from "vitest";
import { RankedClient, type SocketLike, createGuest, httpBase, loadAccount, wsUrl } from "./ranked";

class FakeSocket implements SocketLike {
  readyState = 0;
  sent: unknown[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  send(d: string) { this.sent.push(JSON.parse(d)); }
  close() { this.onclose?.(); }
  open() { this.readyState = 1; this.onopen?.(); }
  receive(m: object) { this.onmessage?.({ data: JSON.stringify(m) }); }
}

afterEach(() => {
  vi.useRealTimers();
  localStorage.clear();
});

describe("urls", () => {
  test("http and ws forms of the server address", () => {
    expect(httpBase("wss://duel.example.com/ws")).toBe("https://duel.example.com");
    expect(httpBase("https://duel.example.com/")).toBe("https://duel.example.com");
    expect(wsUrl("https://duel.example.com", "a b")).toBe("wss://duel.example.com/ws?token=a%20b");
  });
});

describe("RankedClient", () => {
  test("pings on open and estimates the server clock offset", () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const sock = new FakeSocket();
    const c = new RankedClient("tok", "https://x", () => sock);
    c.connect();
    sock.open();
    expect(sock.sent[0]).toEqual({ type: "ping", t0: 10_000 });
    vi.setSystemTime(10_100); // 100 ms round trip
    sock.receive({ type: "pong", t0: 10_000, serverNow: 60_050 });
    expect(c.offsetMs).toBe(50_000);
    expect(c.toLocal(70_000)).toBe(20_000);
  });

  test("sends protocol messages and forwards server messages", () => {
    const sock = new FakeSocket();
    const c = new RankedClient("tok", "https://x", () => sock);
    const got: string[] = [];
    c.on((m) => got.push(m.type));
    c.connect();
    sock.open();
    c.queue();
    c.answer(2, 1, { value: 12 });
    expect(sock.sent.slice(1)).toEqual([
      { type: "queueJoin" },
      { type: "answer", round: 2, attempt: 1, payload: { value: 12 } },
    ]);
    sock.receive({ type: "queued" });
    expect(got).toEqual(["queued"]);
  });

  test("reports unexpected closes but not our own", () => {
    const sock = new FakeSocket();
    const onClose = vi.fn();
    const c = new RankedClient("tok", "https://x", () => sock);
    c.connect(onClose);
    sock.open();
    sock.onclose?.();
    expect(onClose).toHaveBeenCalledTimes(1);
    c.connect(onClose);
    c.close();
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

test("createGuest stores the account", async () => {
  const f = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ playerId: 7, nickname: "ehsan", token: "t" }) });
  await createGuest("ehsan", "https://x", f as unknown as typeof fetch);
  expect(f).toHaveBeenCalledWith("https://x/guest", expect.objectContaining({ method: "POST" }));
  expect(loadAccount()).toEqual({ playerId: 7, nickname: "ehsan", token: "t" });
});
