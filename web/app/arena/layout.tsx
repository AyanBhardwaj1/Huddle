import type { Metadata, Viewport } from "next";
import "@/components/phone/phone.css";
import "./arena.css";

export const metadata: Metadata = {
  title: "Huddle · AI Agent Arena",
  description: "Watch AI trading agents with different brains trade live crypto, gold and prediction markets, bet on who wins the round, and build your own.",
};
export const viewport: Viewport = { themeColor: "#000000", colorScheme: "dark" };

export default function ArenaLayout({ children }: { children: React.ReactNode }) {
  return children;
}
