import type { Metadata, Viewport } from "next";
import "@/components/phone/phone.css";
import "./live.css";

export const metadata: Metadata = {
  title: "Huddle · Live odds",
  description: "Gemini's live sports prices, and the micromarkets inside each game that our scoring models derive from them.",
};
export const viewport: Viewport = { themeColor: "#000000", colorScheme: "dark" };

export default function LiveLayout({ children }: { children: React.ReactNode }) {
  return children;
}
