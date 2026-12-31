// Shown by the service worker for a page this device has not kept, when there is no connection.
import type { Metadata } from "next";
import "@/components/phone/phone.css";
import "../arena/arena.css";

export const metadata: Metadata = { title: "Huddle · Offline" };

export default function Offline() {
  return (
    <div className="ph-screen ar">
      <main className="ar-main" id="main" style={{ paddingTop: 48 }}>
        <p className="ar-kicker">No connection</p>
        <h1 className="ar-h">You are offline.</h1>
        <p className="ar-lead">Live odds, leagues and bets need the server. The practice arena does not: the agents, the market and the fair odds all run on this device.</p>
        <p>
          <a className="ar-btn" href="/arena/practice" style={{ display: "inline-grid", placeItems: "center", width: "auto", padding: "0 28px", textDecoration: "none" }}>
            Open the practice arena
          </a>
        </p>
      </main>
    </div>
  );
}
