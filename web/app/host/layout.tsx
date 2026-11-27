import type { Metadata, Viewport } from "next";
import "@/components/phone/phone.css";
import "./host.css";

export const metadata: Metadata = {
  title: "Huddle · Host",
  description: "Host a Huddle watch party from a phone or a laptop: pick a game, share the code, call the moments. No box needed.",
};
export const viewport: Viewport = { themeColor: "#000000", colorScheme: "dark" };

export default function HostLayout({ children }: { children: React.ReactNode }) {
  return children;
}
