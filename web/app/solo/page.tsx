"use client";
// Solo: one phone, no box, no friends. Pick a replayed real game and play it against the market maker: the page
// sets up a private web box (the same kiosk API the hardware uses), joins you with demo money, starts the game and
// opens your phone view. The replay asks its own questions on the big plays; the box's controls stay one tap away
// at /host (this browser keeps the box id).
import { useEffect, useState } from "react";
import { api, saveToken, type KioskScreen } from "@/components/client";
import { Icon, Wordmark } from "@/components/huddle";
import { cx } from "@/components/phone/ui";

const BOX_KEY = "huddle:host-box";

function newBoxId(): string {
  const a = new Uint8Array(12);
  crypto.getRandomValues(a);
  return `web-${Array.from(a, (b) => "abcdefghijklmnopqrstuvwxyz0123456789"[b % 36]).join("")}`;
}

type Card = NonNullable<KioskScreen["cards"]>[number] & { league?: string; date?: string; color?: string; kind?: string; gemini?: boolean };

export default function SoloPage() {
  const [cards, setCards] = useState<Card[] | null>(null);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [step, setStep] = useState("");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    // A throwaway box id just to read the game list (the select screen); nothing is created by a read.
    api<KioskScreen>(`/api/kiosk/state?kiosk=${newBoxId()}`)
      .then((s) => setCards(((s.cards ?? []) as Card[]).filter((c) => c.enabled && c.kind === "replay")))
      .catch((e) => setError((e as Error).message));
  }, []);

  async function play(c: Card) {
    if (busy) return;
    setBusy(c.id);
    setError(null);
    const box = newBoxId();
    const touch = (id: string) => api<KioskScreen>("/api/kiosk/touch", { body: { kiosk: box, id } });
    try {
      setStep("Setting up your table…");
      const s = await touch(c.id);
      const code = s.code;
      if (!code) throw new Error("The game did not start. Try again.");
      await touch("mode:market");
      setStep("Getting your chips…");
      const me = await api<{ token: string }>(`/api/lobby/${code}/join`, { body: { name: name.trim() || "You" } });
      saveToken(code, null, me.token);
      await api(`/api/lobby/${code}/deposit`, { body: { cents: 2000 }, token: me.token });
      setStep("Kickoff…");
      await touch("start");
      try {
        localStorage.setItem(BOX_KEY, box);
      } catch {
        /* the host controls just will not find this box */
      }
      window.location.href = `/l/${code}`;
    } catch (e) {
      setError((e as Error).message);
      setBusy(null);
      setStep("");
    }
  }

  return (
    <div className="ph-screen so">
      <header className="so-top">
        <a href="/" className="so-brand" aria-label="Huddle home">
          <Wordmark lit={1} />
        </a>
        <span className="so-role">Solo</span>
      </header>
      <main id="main" className="so-main">
        <h1 className="hd-q so-h">Just you and the market.</h1>
        <p className="so-lead">
          Pick a real game. It replays in about seven minutes, questions open on the big plays, and you trade against the market maker with $20 of demo chips. Beat the model, beat the room of one.
        </p>
        <div className="so-name">
          <label htmlFor="so-name" className="ph-label">
            Your name
          </label>
          <input
            id="so-name"
            name="nickname"
            className="hd-field"
            value={name}
            onChange={(e) => setName(e.target.value.slice(0, 20))}
            placeholder="You…"
            autoComplete="nickname"
            spellCheck={false}
            maxLength={20}
          />
        </div>
        <p className="so-status" role="status" aria-live="polite">
          {error ? (
            <span className="so-err">
              <Icon name="warn" size={16} /> {error}
            </span>
          ) : (
            step
          )}
        </p>
        {!cards ? (
          <p className="ph-hint">Loading games…</p>
        ) : (
          <ul className="so-games" aria-label="Games to play">
            {cards.map((c) => (
              <li key={c.id}>
                <button type="button" className={cx("so-game hd-press", busy === c.id && "busy")} style={{ ["--team" as string]: c.color ?? "var(--k-green)" }} disabled={!!busy} onClick={() => play(c)}>
                  <span className="so-game-meta">
                    {c.league && <span>{c.league}</span>}
                    {c.date && <span>{c.date}</span>}
                  </span>
                  <span className="so-game-title">{c.title}</span>
                  <span className="so-game-sub">{busy === c.id ? step || "Starting…" : c.sub}</span>
                  <span className="so-play" aria-hidden="true">
                    <Icon name="play" size={16} /> Play
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
        <p className="ph-hint so-foot">
          Watching with friends instead? <a href="/host">Host a party</a>. Want the math? <a href="/math">Play with the market maker</a>.
        </p>
      </main>
    </div>
  );
}
