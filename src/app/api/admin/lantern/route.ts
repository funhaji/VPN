import { NextRequest } from "next/server";
import { isAuthorized, limitRequest } from "@/lib/auth";
import { readBoundedBody } from "@/lib/bounded-body";
import { lanternEnabled, setLanternEnabled, isLanternServer } from "@/lib/lantern-settings";
import { jumpJumpEnabled } from "@/lib/jumpjump-settings";
import { compilePublicationCatalog } from "@/lib/server-catalog";
import { getAccessPolicy } from "@/lib/access-policy";
import { createAdapter, publicationStatus, publishCatalog } from "../../../../../server-worker/src/storage.mjs";

export const runtime = "nodejs";
const headers = { "Cache-Control": "no-store" };
export async function GET(request: NextRequest) {
  if (!isAuthorized(request)) return Response.json({ error: "Unauthorized" }, { status: 401, headers });
  try { return Response.json({ enabled: await lanternEnabled(), discovery: "device" }, { headers }); }
  catch { return Response.json({ error: "Lantern settings unavailable" }, { status: 503, headers }); }
}
export async function PATCH(request: NextRequest) {
  if (!limitRequest(request) || !isAuthorized(request)) return Response.json({ error: "Unauthorized or rate limited" }, { status: 403, headers });
  if (request.headers.get("origin") !== request.nextUrl.origin) return Response.json({ error: "Origin mismatch" }, { status: 403, headers });
  try {
    const body = JSON.parse(await readBoundedBody(request, 1024));
    if (typeof body.enabled !== "boolean") throw new Error("Invalid switch");
    await setLanternEnabled(body.enabled);
    const status = await publicationStatus(process.env);
    const previous = status.generation > 0 ? await createAdapter(process.env).publication() : null;
    if (previous) {
      const servers = previous.snapshot.servers.filter((server: Parameters<typeof isLanternServer>[0]) => !isLanternServer(server));
      await publishCatalog({ servers, allServersRemoved: servers.length === 0,
        jumpJumpEnabled: previous.snapshot.jumpJumpEnabled === true, lanternEnabled: body.enabled }, previous.policy, status.generation, process.env);
    } else {
      // A provider-only catalog is valid even with no centrally stored rows.
      let catalog;
      try { catalog = await compilePublicationCatalog(); }
      catch (error) {
        if (!(error instanceof Error) || error.message !== "Empty catalog is not authorized") throw error;
        catalog = await compilePublicationCatalog(true);
      }
      await publishCatalog({ ...catalog, jumpJumpEnabled: await jumpJumpEnabled() }, await getAccessPolicy(), status.generation, process.env);
    }
    return Response.json({ enabled: body.enabled, published: true }, { headers });
  } catch { return Response.json({ error: "Lantern change could not be published. Retry to update clients; the last published setting remains active until publication succeeds." }, { status: 503, headers }); }
}
