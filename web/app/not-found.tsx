import Link from "next/link";
import "@/components/phone/phone.css";
import "./home.css";
import { Wordmark } from "@/components/huddle";

export const metadata = { title: "Huddle · Not found" };

/** 404: say what happened and offer the ways in (join, host, live odds). */
export default function NotFound() {
  return (
    <div className="ph-screen hm">
      <div className="hm-wrap nf">
        <header className="hm-top">
          <Link href="/" aria-label="Huddle home" className="nf-brand">
            <Wordmark lit={2} />
          </Link>
        </header>
        <main id="main" className="nf-main">
          <p className="nf-code hd-num">404</p>
          <h1 className="hd-q nf-h">That play isn’t on the board.</h1>
          <p className="nf-p">The page moved or never existed. If you were joining a party, check the four-letter code on the box or the host’s screen.</p>
          <nav className="nf-links" aria-label="Ways in">
            <Link className="hd-btn hd-btn-prime" href="/">Join with a code</Link>
            <Link className="hd-btn hd-btn-secondary" href="/host">Host a party</Link>
            <Link className="hd-btn hd-btn-quiet" href="/live">Live odds</Link>
          </nav>
        </main>
      </div>
    </div>
  );
}
