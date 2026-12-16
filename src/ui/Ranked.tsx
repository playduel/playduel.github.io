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
import { winsNeeded, type BestOf } from "../core/match";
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
  | { kind: "match"; opponent: Opponent; bestOf: number; wins: Score; history: RoundResult[]; round: RoundStart | null; result: RoundResult | null; done: boolean; away: boolean }
  | { kind: "over"; opponent: Opponent; over: MatchOver; wins: Score; history: RoundResult[] }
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
        <button className="trigger" disabled={busy} data-testid="ranked-signup">{busy ? "Creating…" : "Start"}</button>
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
  // The last match's score and rounds, kept for the result screen after matchOver.
  const lastMatch = useRef<{ wins: Score; history: RoundResult[] }>({ wins: { you: 0, opponent: 0 }, history: [] });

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
          lastMatch.current = { wins: m.wins, history: [] };
          setView({ kind: "match", opponent: m.opponent, bestOf: m.bestOf, wins: m.wins, history: [], round: null, result: null, done: false, away: false });
          client.ready();
          break;
        case "roundStart":
          setView((v) => (v.kind === "match" ? { ...v, round: m, result: null, done: false } : v));
          break;
        case "roundResult":
          {
            // Kept outside the state updater: matchOver can arrive in the same tick,
            // before React has run any queued updater. A tie replay replaces its round.
            const history = [...lastMatch.current.history.filter((r) => r.round !== m.round), m];
            lastMatch.current = { wins: m.wins, history };
            setView((v) => (v.kind === "match" ? { ...v, wins: m.wins, history, result: m } : v));
          }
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
          setView({ kind: "over", opponent: opponentRef.current!, over: m, ...lastMatch.current });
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
  if (view.kind === "over") {
    return (
      <RankedOver
        view={view}
        me={account.nickname}
        rating={rating}
        onAgain={() => client.queue()}
      />
    );
  }

  return (
    <Screen title="Ranked">
      <div className="ranked-lobby">
        <div className="ranked-card">
          <span className="ranked-card__label">{account.nickname}</span>
          <p className="board__big" data-testid="ranked-rating">{rating ?? "…"}</p>
          <span className="ranked-card__label">rating</span>
        </div>
        {view.searching ? (
          <>
            <p className="waiting" data-testid="ranked-searching">Finding an opponent near your rating</p>
            <button className="key key--wide" onClick={() => client.leaveQueue()}>Cancel</button>
          </>
        ) : (
          <button className="trigger trigger--huge" onClick={() => client.queue()} data-testid="ranked-find">Find match</button>
        )}
        <p className="muted">Best of 3 against someone near your rating. Win to climb, lose and you drop.</p>
        <div className="ranked-links">
          <button className="key" onClick={() => navigate("/ranked/leaderboard")}>Leaderboard</button>
          <button className="key" onClick={() => { if (confirm("Forget this ranked account on this device?")) onReset(); }}>Switch account</button>
        </div>
      </div>
    </Screen>
  );
}

/** Match over: the result, the rating change and every round, then straight back in. */
function RankedOver({ view, me, rating, onAgain }: {
  view: Extract<View, { kind: "over" }>;
  me: string;
  rating: number | null;
  onAgain: () => void;
}) {
  const { over, opponent, wins, history } = view;
  const won = over.winner === "you";
  const [searching, setSearching] = useState(false);
  return (
    <div className="arena arena--solo">
      <main className="stage">
        <div className={`over ranked-over ${won ? "is-win" : "is-loss"}`} data-testid="ranked-over">
          <p className="ranked-over__tag">{over.reason === "forfeit" ? (won ? "Opponent left" : "You left") : "Full time · Ranked"}</p>
          <h1 className={`over__title over__title--${won ? "p1" : "p2"}`}>{won ? "You win!" : "You lose"}</h1>
          <div className="ranked-final" aria-label={`${me} ${wins.you}, ${opponent.nickname} ${wins.opponent}`}>
            <span className="ranked-final__name">{me}</span>
            <span className="ranked-final__score">{wins.you}<i>–</i>{wins.opponent}</span>
            <span className="ranked-final__name">{opponent.nickname}</span>
          </div>
          <div className="ranked-card ranked-card--row">
            <p className="board__big" data-testid="ranked-rating">{rating ?? over.newRating}</p>
            <span className={`ranked-delta ${over.ratingChange >= 0 ? "is-up" : "is-down"}`}>{over.ratingChange >= 0 ? "+" : ""}{over.ratingChange}</span>
            <span className="ranked-card__label">rating</span>
          </div>
          {history.length > 0 && (
            <ol className="ranked-rounds" aria-label="Rounds">
              {history.map((r) => (
                <li key={r.round} className={r.winner === "you" ? "is-win" : r.winner === "opponent" ? "is-loss" : "is-tie"}>
                  <b>{r.winner === "you" ? "W" : r.winner === "opponent" ? "L" : "–"}</b>
                  <span>{getGame(r.gameId).name}</span>
                </li>
              ))}
            </ol>
          )}
          {searching ? (
            <p className="waiting" data-testid="ranked-searching">Finding an opponent</p>
          ) : (
            <button className="trigger trigger--huge" onClick={() => { setSearching(true); onAgain(); }} data-testid="ranked-find">Play again</button>
          )}
          <div className="ranked-links">
            <button className="key" onClick={() => navigate("/ranked/leaderboard")}>Leaderboard</button>
            <button className="key" onClick={() => navigate("/")}>Home</button>
          </div>
        </div>
      </main>
    </div>
  );
}

/** Scorebug for ranked matches: the same HUD friend matches use. */
function RankedHud({ me, opponent, wins, bestOf, meta, quit }: {
  me: string;
  opponent: Opponent;
  wins: Score;
  bestOf: number;
  meta: string;
  quit?: React.ReactNode;
}) {
  const need = winsNeeded(bestOf as BestOf);
  const side = (cls: "p1" | "p2", name: string, sub: string, n: number) => (
    <div className={`hud__side hud__side--${cls}`}>
      <div className="hud__name">
        <span>{name}</span>
        {cls === "p1" && <span className="hud__you">you</span>}
        <span className="hud__title">{sub}</span>
      </div>
      <div className="pips" aria-label={`${n} of ${need} round wins`}>
        {Array.from({ length: need }, (_, i) => <span key={i} className={i < n ? "pip pip--on" : "pip"} />)}
      </div>
    </div>
  );
  const knot = 50 + ((wins.you - wins.opponent) / need) * 50;
  return (
    <header className="hud" data-testid="scoreboard">
      {side("p1", me, "Ranked", wins.you)}
      {side("p2", opponent.nickname, `Rating ${opponent.rating}`, wins.opponent)}
      <div className="hud__tools">
        {quit}
        <div className="hud__meta" data-testid="hud-meta">{meta}</div>
      </div>
      <div className="tug" aria-hidden="true">
        <div className="tug__p1" style={{ width: `${knot}%` }} />
        <div className="tug__knot" style={{ left: `${knot}%` }} />
      </div>
    </header>
  );
}

function RankedMatch({ view, client, me, onUpdate }: {
  view: Extract<View, { kind: "match" }>;
  client: RankedClient;
  me: string;
  onUpdate: React.Dispatch<React.SetStateAction<View>>;
}) {
  const { round, result, opponent, wins, bestOf } = view;
  const now = useNow(100);
  const need = winsNeeded(bestOf as BestOf);
  const quit = <QuitButton warning="Leaving a ranked match counts as a loss." onQuit={() => client.quit()} />;
  const roundNo = result?.round ?? round?.round ?? 1;
  const meta = `Round ${roundNo} · first to ${need}`;

  let body: React.ReactNode = <p className="waiting">Waiting for {opponent.nickname}</p>;
  if (result) {
    const game = getGame(result.gameId);
    const verdict = result.winner === null ? "Tie: replaying" : result.winner === "you" ? "Round won" : "Round lost";
    body = (
      <div className={`ranked-result ${result.winner === "you" ? "is-win" : result.winner ? "is-loss" : "is-tie"}`} data-testid="ranked-round-result">
        <p className="intro__round">{game.name}</p>
        <h2 className="intro__name">{verdict}</h2>
        <div className="ranked-result__scores">
          <span><small>{me}</small><b>{game.formatScore(result.scores.you)}</b></span>
          <span><small>{opponent.nickname}</small><b>{game.formatScore(result.scores.opponent)}</b></span>
        </div>
      </div>
    );
  } else if (round) {
    const startLocal = client.toLocal(round.startAt);
    if (now < startLocal) {
      const game = getGame(round.gameId);
      body = startLocal - now > 3000
        ? (
          <div className="intro">
            <p className="intro__round">Round {round.round}{round.attempt > 0 ? ", tie replay" : ""}</p>
            <h2 className="intro__name">{game.name}</h2>
            <p className="intro__text">{game.instructions}</p>
            <p className="intro__rule">{game.better === "lower" ? "Lowest wins" : "Highest wins"}</p>
          </div>
        )
        : <CountdownNumber msLeft={startLocal - now} />;
    } else if (!view.done) {
      // Same full-screen arena/stage wrapper as Practice and friend matches:
      // the games size themselves from it (Target Tap's play area has no
      // height of its own on wide screens).
      body = (
        <GamePlayer
          key={`${round.round}/${round.attempt}`}
          game={getGame(round.gameId)}
          seed={round.seed}
          onAction={(a) => client.answer(round.round, round.attempt, a)}
          onFinish={() => onUpdate((v) => (v.kind === "match" ? { ...v, done: true } : v))}
        />
      );
    } else {
      body = <p className="waiting">Waiting for {opponent.nickname} to finish</p>;
    }
  }

  return (
    <div className="arena arena--solo ranked-match">
      <RankedHud me={me} opponent={opponent} wins={wins} bestOf={bestOf} meta={meta} quit={quit} />
      {view.away && <div className="alert" role="status">{opponent.nickname} disconnected. They have 30 seconds to come back.</div>}
      <main className="stage">{body}</main>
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
              <span className="ranks__record muted">{r.wins}-{r.games - r.wins}</span>
            </li>
          ))}
        </ol>
      )}
    </Screen>
  );
}
