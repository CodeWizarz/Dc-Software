import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import { parseEditorReceipt, planEditorReceipt } from "@/services/oms-data-editor.service";

const base = { movementType: "MATERIAL", securityDispatchQuantity: 50, actualInwardQty: null, storeReceivedQty: null };
const dc = (over: Record<string, unknown> = {}) => ({ status: "AT_VENDOR", ...base, ...over });

describe("parseEditorReceipt", () => {
  const ok = { event_id: "e1", intent_id: "i1", dc_number: "DC-1", counted_qty: 53, applied_by: "Darshan", reason: "vendor returned 3 extra" };
  it("accepts a complete message", () => {
    const r = parseEditorReceipt(ok);
    expect(r.ok && r.value.countedQty).toBe(53);
  });
  it.each([
    [{ ...ok, event_id: "" }, /event_id/], [{ ...ok, intent_id: undefined }, /intent_id/], [{ ...ok, dc_number: " " }, /dc_number/],
    [{ ...ok, counted_qty: 0 }, /counted_qty/], [{ ...ok, counted_qty: 2.5 }, /counted_qty/], [{ ...ok, counted_qty: "x" }, /counted_qty/],
    [{ ...ok, applied_by: "" }, /applied_by/], [{ ...ok, reason: "ab" }, /reason/], [{ ...ok, applied_at: "nope" }, /applied_at/], [[], /JSON object/],
  ])("rejects %j", (body, msg) => {
    const r = parseEditorReceipt(body);
    expect(!r.ok && r.error).toMatch(msg as RegExp);
  });
});

describe("planEditorReceipt (what DC Software will and will not do)", () => {
  it("WO-18154: 50 sent, vendor returned 53 -> security + store batches to 53, nothing skipped", () => {
    expect(planEditorReceipt(dc(), 53)).toMatchObject({ kind: "apply", secBatch: 53, storeBatch: 53, sent: 50, fromStatus: "AT_VENDOR" });
  });
  it.each(["DISPATCHED", "AT_VENDOR", "SECURITY_PARTIALLY_RETURNED"])("from %s", (status) => {
    expect(planEditorReceipt(dc({ status, actualInwardQty: status === "SECURITY_PARTIALLY_RETURNED" ? 20 : null }), 50).kind).toBe("apply");
  });
  it("tops up only what is missing when part of it was already received", () => {
    const p = planEditorReceipt(dc({ status: "PARTIALLY_RECEIVED", actualInwardQty: 50, storeReceivedQty: 30 }), 53);
    expect(p).toMatchObject({ kind: "apply", secBatch: 3, storeBatch: 23 });
  });
  it("already consistent = no-op; upward correction while nothing is downstream", () => {
    expect(planEditorReceipt(dc({ status: "STORE_VERIFIED", actualInwardQty: 53, storeReceivedQty: 53 }), 53).kind).toBe("noop");
    expect(planEditorReceipt(dc({ status: "STORE_VERIFIED", actualInwardQty: 50, storeReceivedQty: 50 }), 53)).toMatchObject({ kind: "apply", secBatch: 3, storeBatch: 3 });
  });
  it("refuses once Quality / approval / payment has started", () => {
    for (const f of ["goodQty", "inspectionDate", "finalApprovedAt", "paymentDate", "closedAt"]) {
      const p = planEditorReceipt(dc({ status: "STORE_VERIFIED", actualInwardQty: 50, storeReceivedQty: 50, [f]: 1 }), 53);
      expect(p.kind, f).toBe("refuse");
    }
  });
  it.each(["CANCELLED", "REJECTED", "QUALITY_COMPLETED", "FINAL_APPROVED", "APPROVED_FOR_PAYMENT", "CLOSED", "RECONCILED", "HOLD"])("refuses a DC that is %s", (status) => {
    expect(planEditorReceipt(dc({ status }), 50).kind).toBe("refuse");
  });
  it.each(["DRAFT", "PENDING_APPROVAL", "APPROVED"])("refuses a DC not dispatched yet (%s)", (status) => {
    const p = planEditorReceipt(dc({ status }), 50);
    expect(p.kind === "refuse" && p.reason).toMatch(/not been dispatched/);
  });
  it("extra pieces are allowed only up to the quantity sent", () => {
    expect(planEditorReceipt(dc(), 100).kind).toBe("apply");
    const p = planEditorReceipt(dc(), 101);
    expect(p.kind === "refuse" && p.reason).toMatch(/up to the quantity sent/);
  });
  it("never reduces a recorded receipt", () => {
    const p = planEditorReceipt(dc({ status: "PARTIALLY_RECEIVED", actualInwardQty: 50, storeReceivedQty: 30 }), 40 - 5 > 0 ? 45 : 0);
    expect(p.kind === "refuse" && p.reason).toMatch(/never reduced/);
  });
  it("refuses non-material DCs and DCs without a dispatched quantity", () => {
    expect(planEditorReceipt(dc({ movementType: "TOOL" }), 50).kind).toBe("refuse");
    expect(planEditorReceipt(dc({ securityDispatchQuantity: null }), 50).kind).toBe("refuse");
  });
});

// ---- route: auth, validation, response mapping (service mocked) ----
const svc = vi.hoisted(() => ({ applyEditorReceipt: vi.fn() }));
vi.mock("@/services/oms-data-editor.service", async (orig) => ({ ...(await orig<typeof import("@/services/oms-data-editor.service")>()), applyEditorReceipt: svc.applyEditorReceipt }));
import { POST } from "@/app/api/integrations/oms/data-editor-receipt/route";

const TOKEN = "test-oms-token-0123456789abcdef";
const call = (body: unknown, token: string | null = TOKEN) => {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token !== null) headers["x-oms-token"] = token;
  return POST(new NextRequest("http://localhost:3000/api/integrations/oms/data-editor-receipt", { method: "POST", headers, body: JSON.stringify(body) }));
};
const BODY = { event_id: "e1", intent_id: "i1", dc_number: "DC-1", counted_qty: 53, applied_by: "Darshan", reason: "vendor returned 3 extra" };

describe("POST /api/integrations/oms/data-editor-receipt", () => {
  const original = process.env.OMS_INTEGRATION_TOKEN;
  beforeEach(() => { process.env.OMS_INTEGRATION_TOKEN = TOKEN; vi.clearAllMocks(); });
  afterEach(() => { if (original === undefined) delete process.env.OMS_INTEGRATION_TOKEN; else process.env.OMS_INTEGRATION_TOKEN = original; });

  it("checks the shared secret", async () => {
    expect((await call(BODY, null)).status).toBe(401);
    expect((await call(BODY, "wrong")).status).toBe(401);
    delete process.env.OMS_INTEGRATION_TOKEN;
    expect((await call(BODY)).status).toBe(503);
    expect(svc.applyEditorReceipt).not.toHaveBeenCalled();
  });
  it("400 on a bad body", async () => {
    expect((await call({ ...BODY, counted_qty: -1 })).status).toBe(400);
  });
  it("passes the service answer through (200 applied, 409 refusal with reason)", async () => {
    svc.applyEditorReceipt.mockResolvedValueOnce({ status: 200, body: { ok: true, result: "APPLIED" } });
    const a = await call(BODY);
    expect(a.status).toBe(200);
    svc.applyEditorReceipt.mockResolvedValueOnce({ status: 409, body: { ok: false, error: "DC is cancelled" } });
    const b = await call(BODY);
    expect(b.status).toBe(409);
    expect((await b.json()).error).toBe("DC is cancelled");
  });
  it("500 without leaking details", async () => {
    svc.applyEditorReceipt.mockRejectedValueOnce(new Error("db password=secret"));
    const r = await call(BODY);
    expect(r.status).toBe(500);
    expect(JSON.stringify(await r.json())).not.toContain("secret");
  });
});
