import { NextResponse, type NextRequest } from "next/server";
import { isValidOmsToken } from "@/services/oms-integration.service";
import { applyEditorReceipt, parseEditorReceipt } from "@/services/oms-data-editor.service";

/**
 * POST /api/integrations/oms/data-editor-receipt
 *
 * The OMS super admin corrected a work order in the Data Editor (placed it beyond the vendor gate, or changed its
 * quantity). OMS reports the cumulative quantity counted back from the vendor; this records it on the DC as the
 * Security-inward + Store receipt, with audit/history saying it came from the OMS Data Editor and by whom. It never
 * calls OMS back. Server-to-server, shared secret in `x-oms-token`. Replaying an event_id answers
 * 200 {"ok":true,"duplicate":true}; a DC that cannot take it (cancelled, not dispatched, beyond Store, would go down,
 * too many extra pieces) answers 409 with the reason and changes nothing.
 * Body: { event_id, intent_id, dc_number, counted_qty, applied_by, reason, wo_number?, source?, applied_at? }
 */
export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  const expected = process.env.OMS_INTEGRATION_TOKEN;
  if (!expected) return NextResponse.json({ ok: false, error: "OMS integration not configured" }, { status: 503 });
  if (!isValidOmsToken(req.headers.get("x-oms-token"), expected)) {
    return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });
  }
  let json: unknown;
  try {
    json = await req.json();
  } catch {
    return NextResponse.json({ ok: false, error: "Body must be valid JSON." }, { status: 400 });
  }
  const parsed = parseEditorReceipt(json);
  if (!parsed.ok) return NextResponse.json({ ok: false, error: parsed.error }, { status: 400 });
  try {
    const r = await applyEditorReceipt(parsed.value);
    return NextResponse.json(r.body, { status: r.status });
  } catch {
    console.error("[oms-integration] failed to apply data-editor-receipt");
    return NextResponse.json({ ok: false, error: "Internal error" }, { status: 500 });
  }
}
