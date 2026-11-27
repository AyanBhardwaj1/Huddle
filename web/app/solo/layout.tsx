import type { Metadata, Viewport } from "next";
import "@/components/phone/phone.css";
import "./solo.css";

export const metadata: Metadata = {
  title: "Huddle · Solo",
  description: "Play a replayed real game on your phone against the market maker. No box, no friends needed.",
};
export const viewport: Viewport = { themeColor: "#000000", colorScheme: "dark" };

export default function SoloLayout({ children }: { children: React.ReactNode }) {
  return children;
}
