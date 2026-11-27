// GET /api/kiosk/state?kiosk=1  -> the screen the kiosk should draw (polled about once a second).
import { baseUrl, handle, json } from "@/lib/http";
import { kioskScreen } from "@/lib/kiosk";
import { normKiosk } from "@/lib/lobby";
import { warmLiveBoard } from "@/lib/liveBoard";
import { after } from "next/server";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  return handle(async () => {
    const kiosk = normKiosk(new URL(req.url).searchParams.get("kiosk"));
    const screen = await kioskScreen(kiosk, baseUrl(req));
    // "Live pick" on screen: keep the live board warm so the tap answers inside the box's 6 s timeout.
    if (screen.calls?.some((c) => c.id === "moment:live_pick") || screen.buttons.some((b) => b.id === "moment:live_pick") || screen.oddsNote?.startsWith("Games in progress")) {
      try {
        after(() => warmLiveBoard());
      } catch {
        /* outside a request (tests) */
      }
    }
    return json(screen);
  });
}
