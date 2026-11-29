import { NextResponse } from "next/server";
import { getCachedRoutingRules } from "@/lib/public-cache";

export const dynamic = "force-dynamic";

type RoutingPayload = { ip: string[]; domain: string[]; process: string[] };
let lastGood: RoutingPayload | null = null;

const ROUTING_HEADERS: Record<string, string> = {
  "Cache-Control": "public, max-age=0, s-maxage=15, stale-while-revalidate=30",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
};

export async function GET() {
  try {
    const data: RoutingPayload = { ip: [], domain: [], process: [] };
    for (const r of await getCachedRoutingRules()) {
      if (r.type === "ip" || r.type === "domain" || r.type === "process") data[r.type].push(r.value);
    }
    lastGood = data;
    return NextResponse.json(data, { headers: ROUTING_HEADERS });
  } catch {
    if (lastGood) return NextResponse.json(lastGood, { headers: ROUTING_HEADERS });
    return NextResponse.json({ ip: [], domain: [], process: [] }, { headers: { "Access-Control-Allow-Origin": "*" } });
  }
}
