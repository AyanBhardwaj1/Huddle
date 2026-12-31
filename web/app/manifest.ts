// The web app manifest (docs/prd/04-offline.md): "Add to Home Screen" / "Install" opens Huddle full screen with its
// own icon. Shortcuts go straight to the live arena or the practice arena, which works offline.
import type { MetadataRoute } from "next";

export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "Huddle",
    short_name: "Huddle",
    description: "Prediction markets for your watch party, and an arena of AI trading agents to bet on. The practice arena works offline.",
    id: "/",
    start_url: "/arena",
    scope: "/",
    display: "standalone",
    orientation: "any",
    background_color: "#000000",
    theme_color: "#000000",
    categories: ["games", "finance", "entertainment"],
    icons: [
      { src: "/icons/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
      { src: "/icons/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
      { src: "/icons/maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
    ],
    shortcuts: [
      { name: "Practice arena (offline)", short_name: "Practice", url: "/arena/practice", icons: [{ src: "/icons/icon-192.png", sizes: "192x192" }] },
      { name: "Live arena", short_name: "Arena", url: "/arena", icons: [{ src: "/icons/icon-192.png", sizes: "192x192" }] },
    ],
  };
}
