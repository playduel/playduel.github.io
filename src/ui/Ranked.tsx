import { useEffect, useMemo, useRef, useState } from "react";
import { sfx } from "../audio/sfx";
import { getGame } from "../games/registry";
import {
  type GuestAccount,
  type LeaderboardEntry,
  type Opponent,
  RankedClient,
  type Score,
  type ServerMessage,
  createGuest,
  fetchLeaderboard,
  forgetAccount,
  loadAccount,
  rankedEnabled,
} from "../net/ranked";
import { CountdownNumber } from "./arena";
import { GamePlayer } from "./GamePlayer";
import { loadName } from "./hooks";
import { Screen } from "./Menu";
import { QuitButton } from "./QuitButton";
import { navigate } from "./router";

type RoundStart = Extract<ServerMessage, { type: "roundStart" }>;
type RoundResult = Extract<ServerMessage, { type: "roundResult" }>;
type MatchOver = Extract<ServerMessage, { type: "matchOver" }>;

type View =
  | { kind: "connecting" }
  | { kind: "lobby"; searching: boolean }
  | { kind: "match"; opponent: Opponent; wins: Score; round: RoundStart | null; result: RoundResult | null; done: boolean; away: boolean }
  | { kind: "over"; opponent: Opponent; over: MatchOver }
  | { kind: "lost" };

/** #/ranked: matchmaking with strangers, refereed by the ranked server. */
export function Ranked() {
  const [account, setAccount] = useState<GuestAccount | null>(loadAccount);
  if (!rankedEnabled()) {
    return (
      <Screen title="Ranked">
        <p className="muted">Ranked play isn't connected on this site yet. Friend duels work as usual.</p>
      </Screen>
    );
  }
  if (!account) return <SignUp onDone={setAccount} />;
  return <RankedSession account={account} onReset={() => { forgetAccount(); setAccount(null); }} />;
}

function SignUp({ onDone }: { onDone: (a: GuestAccount) => void }) {
  const [nick, setNick] = useState(() => loadName().replace(/[^A-Za-z0-9_]/g, "").slice(0, 16));
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      onDone(await createGuest(nick));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't reach the server.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <Screen title="Ranked">
      <form className="ranked-signup" onSubmit={submit}>
        <p>Pick a name for the ranked leaderboard. No email or password: this device keeps your account.</p>
        <input value={nick} onChange={(e) => setNick(e.target.value)} pattern="[A-Za-z0-9_]{3,16}" required maxLength={16}
          placeholder="3-16 letters, digits or _" data-testid="ranked-name" autoComplete="nickname" spellCheck={false} />
        <button className="key" disabled={busy} data-testid="ranked-signup">{busy ? "Creating…" : "Start"}</button>
        {error && <p className="muted" role="alert">{error}</p>}
      </form>
    </Screen>
  );
}

function RankedSession({ account, onReset }: { account: GuestAccount; onReset: () => void }) {
  const [view, setView] = useState<View>({ kind: "connecting" });
  const [rating, setRating] = useState<number | null>(null);
  const client = useMemo(() => new RankedClient(account.token), [account.token]);
  const opponentRef = useRef<Opponent | null>(null);

  useEffect(() => {
    const off = client.on((m) => {
      switch (m.type) {
        case "welcome":
          setRating(m.rating);
          setView((v) => (v.kind === "connecting" || v.kind === "lost" ? { kind: "lobby", searching: false } : v));
          break;
        case "queued":
          setView({ kind: "lobby", searching: true });
          break;
        case "unqueued":
          setView({ kind: "lobby", searching: false });
          break;
        case "matchFound":
          sfx("go");
          opponentRef.current = m.opponent;
          setRating(m.rating);
          setView({ kind: "match", opponent: m.opponent, wins: m.wins, round: null, result: null, done: false, away: false });
          client.ready();
          break;
        case "roundStart":
          setView((v) => (v.kind === "match" ? { ...v, round: m, result: null, done: false } : v));
          break;
        case "roundResult":
          setView((v) => (v.kind === "match" ? { ...v, wins: m.wins, result: m } : v));
          break;
        case "opponentDisconnected":
          setView((v) => (v.kind === "match" ? { ...v, away: true } : v));
          break;
        case "opponentReconnected":
          setView((v) => (v.kind === "match" ? { ...v, away: false } : v));
          break;
        case "matchOver":
          sfx(m.winner === "you" ? "correct" : "wrong");
          setRating(m.newRating);
          setView({ kind: "over", opponent: opponentRef.current!, over: m });
          break;
        case "error":
          if (m.code === "match_abandoned") setView({ kind: "lobby", searching: false });
          break;
      }
    });
    client.connect(() => setView({ kind: "lost" }));
    return () => {
      off();
      client.close();
    };
  }, [client]);

  if (view.kind === "connecting") return <Screen title="Ranked"><p className="waiting">Connecting</p></Screen>;
  if (view.kind === "lost") {
    return (
      <Screen title="Ranked">
        <p className="muted">Lost the connection to the ranked server. If you were in a match, rejoin within 30 seconds to keep playing.</p>
        <button className="key" onClick={() => { setView({ kind: "connecting" }); client.connect(() => setView({ kind: "lost" })); }}>Reconnect</button>
      </Screen>
    );
  }
  if (view.kind === "match") return <RankedMatch view={view} client={client} me={account.nickname} onUpdate={setView} />;

  return (
    <Screen title="Ranked">
      <div className="ranked-lobby">
        <p className="board__big" data-testid="ranked-rating">{rating ?? "…"}</p>
        <p className="muted">{account.nickname}'s rating</p>
        {view.kind === "over" && <OverSummary over={view.over} opponent={view.opponent} />}
        {view.kind === "lobby" && view.searching ? (
          <>
            <p className="waiting" data-testid="ranked-searching">Finding an opponent near your rating</p>
            <button className="key" onClick={() => client.leaveQueue()}>Cancel</button>
          </>
        ) : (
          <button className="key key--go" onClick={() => client.queue()} data-testid="ranked-find">
            {view.kind === "over" ? "Play again" : "Find match"}
          </button>
        )}
        <p>
          <button className="linkish" onClick={() => navigate("/ranked/leaderboard")}>Ranked leaderboard</button>
          {" · "}
          <button className="linkish" onClick={() => { if (confirm("Forget this ranked account on this device?")) onReset(); }}>Switch account</button>
        </p>
      </div>
    </Screen>
  );
}

function OverSummary({ over, opponent }: { over: MatchOver; opponent: Opponent }) {
  const won = over.winner === "you";
  return (
    <div className={`ranked-over ${won ? "is-win" : "is-loss"}`} data-testid="ranked-over">
      <h2>{won ? "You win" : "You lose"}{over.reason === "forfeit" ? " (forfeit)" : ""}</h2>
      <p>vs {opponent.nickname} ({opponent.rating})</p>
      <p className="board__big">{over.ratingChange >= 0 ? "+" : ""}{over.ratingChange}</p>
    </div>
  );
}

function RankedMatch({ view, client, me, onUpdate }: {
  view: Extract<View, { kind: "match" }>;
  client: RankedClient;
  me: string;
  onUpdate: React.Dispatch<React.SetStateAction<View>>;
}) {
  const { round, result, opponent, wins } = view;
  const now = useNow(100);
  const header = (
    <header className="ranked-head">
      <span>{me} <b>{wins.you}</b></span>
      <span className="muted">Ranked</span>
      <span><b>{wins.opponent}</b> {opponent.nickname} ({opponent.rating})</span>
      <button className="key" onClick={() => { if (confirm("Leave the match? It counts as a loss.")) client.quit(); }}>Quit</button>
    </header>
  );

  let body: React.ReactNode = <p className="waiting">Waiting for {opponent.nickname}</p>;
  if (result) {
    const game = getGame(result.gameId);
    body = (
      <div className="ranked-result" data-testid="ranked-round-result">
        <h2>{result.winner === null ? "Tie: replaying" : result.winner === "you" ? "Round won" : "Round lost"}</h2>
        <p>{game.name}: you {game.formatScore(result.scores.you)} · {opponent.nickname} {game.formatScore(result.scores.opponent)}</p>
      </div>
    );
  } else if (round) {
    const startLocal = client.toLocal(round.startAt);
    if (now < startLocal) {
      body = <CountdownNumber msLeft={startLocal - now} />;
    } else if (!view.done) {
      // Same full-screen arena/stage wrapper as Practice and friend matches:
      // the games size themselves from it (Target Tap's play area has no
      // height of its own on wide screens).
      return (
        <div className="arena arena--solo">
          <main className="stage">
            <GamePlayer
              key={`${round.round}/${round.attempt}`}
              game={getGame(round.gameId)}
              seed={round.seed}
              onAction={(a) => client.answer(round.round, round.attempt, a)}
              onFinish={() => onUpdate((v) => (v.kind === "match" ? { ...v, done: true } : v))}
              quit={<QuitButton warning="Leaving a ranked match counts as a loss." onQuit={() => client.quit()} />}
              versus={
                <div className="ranked-versus">
                  <span>{me} <b>{wins.you}</b></span>
                  <span><b>{wins.opponent}</b> {opponent.nickname}</span>
                  {view.away && <span className="muted" role="status">{opponent.nickname} disconnected</span>}
                </div>
              }
            />
          </main>
        </div>
      );
    }
  }

  return (
    <div className="ranked-match">
      {header}
      {view.away && <p className="muted" role="status">{opponent.nickname} disconnected. They have 30 seconds to come back.</p>}
      {body}
    </div>
  );
}

function useNow(everyMs: number) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(id);
  }, [everyMs]);
  return now;
}

/** #/ranked/leaderboard */
export function RankedLeaderboard() {
  const [rows, setRows] = useState<LeaderboardEntry[] | null>(null);
  const [error, setError] = useState(false);
  const me = loadAccount()?.playerId;
  useEffect(() => {
    if (!rankedEnabled()) return;
    fetchLeaderboard(50).then(setRows, () => setError(true));
  }, []);
  return (
    <Screen title="Ranked leaderboard" back="/ranked">
      {!rankedEnabled() && <p className="muted">Ranked play isn't connected on this site yet.</p>}
      {error && <p className="muted">Couldn't reach the ranked server.</p>}
      {rankedEnabled() && !rows && !error && <p className="waiting">Loading</p>}
      {rows && rows.length === 0 && <p className="muted">No ranked matches yet. Be the first.</p>}
      {rows && rows.length > 0 && (
        <ol className="ranks" data-testid="ranked-leaderboard">
          {rows.map((r) => (
            <li key={r.id} className={r.id === me ? "is-me" : ""}>
              <span className="ranks__pos">{r.rank}</span>
              <span className="ranks__name">{r.nickname}</span>
              <span className="ranks__score">{r.rating}</span>
              <span className="muted"> {r.wins}-{r.games - r.wins}</span>
            </li>
          ))}
        </ol>
      )}
    </Screen>
  );
}
