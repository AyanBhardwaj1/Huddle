import type { Metadata, Viewport } from "next";
import "@/components/phone/phone.css";
import "./math.css";

export const metadata: Metadata = {
  title: "Huddle · The math",
  description: "Play with the math behind Huddle's micromarkets: linked legs on one market maker, scoring rates that learn from the game, and bet sizing that knows the price moves.",
};
export const viewport: Viewport = { themeColor: "#000000", colorScheme: "dark" };

export default function MathLayout({ children }: { children: React.ReactNode }) {
  return children;
}
