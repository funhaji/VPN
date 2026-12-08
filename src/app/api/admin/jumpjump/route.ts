import { NextRequest } from "next/server";
import { isAuthorized, limitRequest } from "@/lib/auth";
import { readBoundedBody } from "@/lib/bounded-body";
import { jumpJumpEnabled, setJumpJumpEnabled, isJumpJumpServer } from "@/lib/jumpjump-settings";
import { compilePublicationCatalog } from "@/lib/server-catalog";
import { getAccessPolicy } from "@/lib/access-policy";
import { createAdapter, publicationStatus, publishCatalog } from "../../../../../server-worker/src/storage.mjs";

export const runtime = "nodejs";
const headers = { "Cache-Control": "no-store" };

async function publishJumpJumpChange() {
  const status = await publicationStatus(process.env);
  const previous = status.generation > 0 ? await createAdapter(process.env).publication() : null;
  const enabled = await jumpJumpEnabled();
  if (previous) {
    // Publish only the provider switch. Preserve normal servers and policy,
    // remove old centrally fetched credentials even when enabling discovery.
    const servers = previous.snapshot.servers.filter((server: Parameters<typeof isJumpJumpServer>[0]) => !isJumpJumpServer(server));
    await publishCatalog({ servers, allServersRemoved: servers.length === 0, jumpJumpEnabled: enabled,
      lanternEnabled: previous.snapshot.lanternEnabled !== false }, previous.policy, status.generation, process.env);
    return;
  }
  let catalog;
  try { catalog = await compilePublicationCatalog(); }
  catch (error) {
    if (!(error instanceof Error) || error.message !== "Empty catalog is not authorized") throw error;
    catalog = await compilePublicationCatalog(true);
  }
  await publishCatalog(catalog, await getAccessPolicy(), status.generation, process.env);
}

export async function GET(request: NextRequest) {
  if (!isAuthorized(request)) return Response.json({ error: "Unauthorized" }, { status: 401, headers });
  try { return Response.json({ enabled: await jumpJumpEnabled(), discovery: "device" }, { headers }); }
  catch { return Response.json({ error: "JumpJump settings unavailable" }, { status: 503, headers }); }
}

export async function PATCH(request: NextRequest) {
  if (!limitRequest(request) || !isAuthorized(request)) return Response.json({ error: "Unauthorized or rate limited" }, { status: 403, headers });
  if (request.headers.get("origin") !== request.nextUrl.origin) return Response.json({ error: "Origin mismatch" }, { status: 403, headers });
  try {
    const body = JSON.parse(await readBoundedBody(request, 1024));
    if (typeof body.enabled !== "boolean") throw new Error();
    await setJumpJumpEnabled(body.enabled);
    await publishJumpJumpChange();
    return Response.json({ enabled: body.enabled, published: true }, { headers });
  } catch { return Response.json({ error: "JumpJump change could not be published. Retry to update clients; the last published setting remains active until publication succeeds." }, { status: 503, headers }); }
}

export async function POST(request: NextRequest) {
  if (!isAuthorized(request)) return Response.json({ error: "Unauthorized" }, { status: 401, headers });
  return Response.json({ error: "JumpJump discovery now runs on each Android device. Server-side fetching and importing are disabled." }, { status: 410, headers });
}
