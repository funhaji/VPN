import { NextRequest, NextResponse } from "next/server";
import { queryDeviceRead, recordClientHeartbeat } from "@/lib/db";
import { limitRequest } from "@/lib/auth";
import { premiumProxyIp } from "@/lib/premium-proxy";
import { directLocation } from "@/lib/direct-location";

export const dynamic = "force-dynamic";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: corsHeaders,
  });
}

export async function POST(request: NextRequest) {
  const proxyIp = premiumProxyIp(request);
  // Keep per-visitor registration limits instead of grouping all gateway users.
  const rateRequest = proxyIp ? { headers: new Headers({ "x-forwarded-for": proxyIp }) } as NextRequest : request;
  if (!limitRequest(rateRequest)) {
    return NextResponse.json({ error: "Too many requests" }, { status: 429, headers: corsHeaders });
  }

  try {
    const body = (await request.json().catch(() => ({}))) as {
      deviceId?: string;
      platform?: string;
      appVersion?: string;
      osVersion?: string;
      model?: string;
      confirmRegistration?: boolean;
      directLocation?: boolean;
    };

    if (!body || typeof body !== "object") {
      return NextResponse.json({ error: "Invalid payload" }, { status: 400, headers: corsHeaders });
    }

    const deviceId = typeof body.deviceId === "string" ? body.deviceId.trim() : "";
    const platform = typeof body.platform === "string" ? body.platform.trim().toLowerCase() : "";

    if (!deviceId || !platform) {
      return NextResponse.json({ error: "deviceId and platform are required" }, { status: 400, headers: corsHeaders });
    }

    const location = body.directLocation === true ? directLocation(request) ?? undefined : undefined;
    const recorded = await recordClientHeartbeat({
      deviceId,
      platform,
      appVersion: typeof body.appVersion === "string" ? body.appVersion : "1.2.1",
      osVersion: typeof body.osVersion === "string" ? body.osVersion : "",
      model: typeof body.model === "string" ? body.model : "",
      directLocation: location,
    });

    if (body.confirmRegistration === true) {
      const [registered] = await queryDeviceRead`SELECT 1 FROM client_devices WHERE device_id = ${deviceId} AND platform = ${platform} LIMIT 1`;
      if (!registered) return NextResponse.json({ error: "Device registration unavailable" }, { status: 503, headers: corsHeaders });
    }
    return NextResponse.json({ ok: true, ...(body.directLocation === true ? { directLocationSaved: Boolean(location && recorded) } : {}) }, { headers: corsHeaders });
  } catch (err) {
    console.warn("Heartbeat skipped due to database status:", err instanceof Error ? err.message : String(err));
    return NextResponse.json({ error: "Device registration unavailable" }, { status: 503, headers: corsHeaders });
  }
}
