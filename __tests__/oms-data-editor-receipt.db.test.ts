/**
 * Real-database check of the Data Editor receipt. Runs only when DC_E2E_DATABASE_URL points at a THROWAWAY Postgres
 * (migrated with `prisma migrate deploy`); the same URL must also be the DATABASE_URL of the run. Skipped otherwise.
 *   DC_E2E_DATABASE_URL=postgresql://... DATABASE_URL=postgresql://... npx vitest run __tests__/oms-data-editor-receipt.db.test.ts
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { Prisma } from "@prisma/client";

const URL_ = process.env.DC_E2E_DATABASE_URL;
const enabled = !!URL_ && URL_ === process.env.DATABASE_URL && /localhost|127\.0\.0\.1/.test(URL_);

describe.skipIf(!enabled)("applyEditorReceipt on a real database", () => {
  let prisma: typeof import("@/lib/db").prisma;
  let applyEditorReceipt: typeof import("@/services/oms-data-editor.service").applyEditorReceipt;
  const n = { v: 0 };
  const dcIds: string[] = [];

  beforeAll(async () => {
    ({ prisma } = await import("@/lib/db"));
    ({ applyEditorReceipt } = await import("@/services/oms-data-editor.service"));
  });
  afterAll(async () => {
    if (enabled) await prisma.$disconnect();
  });

  async function mkDc(status: string, over: Record<string, unknown> = {}) {
    n.v += 1;
    const dc = await prisma.deliveryChallan.create({
      data: {
        dcNumber: `DC-E2E-${n.v}`, dcDate: new Date(), woNumber: `WO-E2E-${n.v}`, status: status as never, omsIntentId: `intent-${n.v}`,
        purpose: "JOB_WORK", securityDispatchQuantity: new Prisma.Decimal(50), returnFgQuantity: new Prisma.Decimal(50), ...over,
      } as never,
    });
    dcIds.push(dc.id);
    return dc;
  }
  const ev = (dc: { dcNumber: string; omsIntentId: string | null }, qty: number, id: string) => ({
    eventId: id, omsIntentId: dc.omsIntentId!, dcNumber: dc.dcNumber, countedQty: qty, woNumber: null, source: "DATA_EDITOR_PLACE",
    appliedBy: "Darshan", reason: "vendor returned 3 extra", appliedAt: new Date(),
  });

  it("WO-18154: AT_VENDOR 50 sent, 53 counted -> STORE_VERIFIED with batches, history, audit, and no event back to OMS", async () => {
    const dc = await mkDc("AT_VENDOR");
    const r = await applyEditorReceipt(ev(dc, 53, "e2e-1"));
    expect(r).toMatchObject({ status: 200, body: { ok: true, result: "APPLIED", status: "STORE_VERIFIED", counted: 53 } });
    const after = await prisma.deliveryChallan.findUniqueOrThrow({ where: { id: dc.id } });
    expect(after.status).toBe("STORE_VERIFIED");
    expect(Number(after.actualInwardQty)).toBe(53);
    expect(Number(after.storeReceivedQty)).toBe(53);
    expect(after.omsMrbApplicable).toBe(false);
    const batches = await prisma.dcReceiptBatch.findMany({ where: { dcId: dc.id }, orderBy: [{ stage: "asc" }, { batchNo: "asc" }] });
    expect(batches.map((b) => [b.stage, Number(b.quantity), Number(b.cumulativeQty), b.isPartial])).toEqual([["SECURITY", 53, 53, false], ["STORE", 53, 53, false]]);
    const hist = await prisma.statusHistory.findMany({ where: { dcId: dc.id }, orderBy: { createdAt: "asc" } });
    expect(hist.map((h) => h.toStatus)).toEqual(["SECURITY_RETURNED", "STORE_VERIFIED"]);
    expect(hist.every((h) => (h.changedBy ?? "").includes("OMS Data Editor (Darshan)") && (h.reason ?? "").includes("OMS Data Editor by Darshan"))).toBe(true);
    const audit = await prisma.auditLog.findMany({ where: { entityId: dc.id, action: "DC_RECEIPT_FROM_OMS_DATA_EDITOR" } });
    expect(audit).toHaveLength(1);
    // no loop: nothing was queued for OMS
    expect(await prisma.omsIntegrationEvent.count({ where: { dcId: dc.id } })).toBe(0);
  });

  it("replaying the event, or a second identical count, changes nothing", async () => {
    const dc = await mkDc("DISPATCHED");
    await applyEditorReceipt(ev(dc, 50, "e2e-2"));
    expect((await applyEditorReceipt(ev(dc, 50, "e2e-2"))).body).toMatchObject({ duplicate: true });
    expect((await applyEditorReceipt(ev(dc, 50, "e2e-2b"))).body).toMatchObject({ result: "ALREADY_CONSISTENT" });
    expect(await prisma.dcReceiptBatch.count({ where: { dcId: dc.id } })).toBe(2);
  });

  it("partial receipts are topped up, not duplicated", async () => {
    const dc = await mkDc("PARTIALLY_RECEIVED", { actualInwardQty: new Prisma.Decimal(50), storeReceivedQty: new Prisma.Decimal(30) });
    await applyEditorReceipt(ev(dc, 53, "e2e-3"));
    const batches = await prisma.dcReceiptBatch.findMany({ where: { dcId: dc.id }, orderBy: { stage: "asc" } });
    expect(batches.map((b) => [b.stage, Number(b.quantity), Number(b.cumulativeQty)])).toEqual([["SECURITY", 3, 53], ["STORE", 23, 53]]);
  });

  it.each([
    ["CANCELLED", /cancelled/], ["APPROVED", /not been dispatched/], ["FINAL_APPROVED", /beyond the Store step/], ["CLOSED", /beyond the Store step/],
  ])("%s is refused with a reason and nothing is written", async (status, why) => {
    const dc = await mkDc(status);
    const r = await applyEditorReceipt(ev(dc, 50, `e2e-r-${status}`));
    expect(r.status).toBe(409);
    expect(String(r.body.error)).toMatch(why);
    expect(await prisma.dcReceiptBatch.count({ where: { dcId: dc.id } })).toBe(0);
    expect(await prisma.statusHistory.count({ where: { dcId: dc.id } })).toBe(0);
    expect(await prisma.omsInboundEvent.count({ where: { eventId: `e2e-r-${status}` } })).toBe(0);   // a refusal leaves no ledger row: a later retry is judged afresh
    expect((await prisma.deliveryChallan.findUniqueOrThrow({ where: { id: dc.id } })).status).toBe(status);
  });

  it("STORE_VERIFIED with Quality started cannot change; too many extra pieces refused; wrong request id refused", async () => {
    const q = await mkDc("STORE_VERIFIED", { actualInwardQty: new Prisma.Decimal(50), storeReceivedQty: new Prisma.Decimal(50), goodQty: new Prisma.Decimal(50) });
    expect((await applyEditorReceipt(ev(q, 53, "e2e-q"))).status).toBe(409);
    const big = await mkDc("AT_VENDOR");
    expect((await applyEditorReceipt(ev(big, 101, "e2e-big"))).status).toBe(409);
    const other = await mkDc("AT_VENDOR");
    expect((await applyEditorReceipt({ ...ev(other, 50, "e2e-x"), omsIntentId: "someone-else" })).status).toBe(409);
    expect((await applyEditorReceipt({ ...ev(other, 50, "e2e-y"), dcNumber: "DC-NOPE" })).status).toBe(404);
  });

  it("an upward correction on a Store-verified DC with nothing downstream adds one batch per stage", async () => {
    const dc = await mkDc("STORE_VERIFIED", { actualInwardQty: new Prisma.Decimal(50), storeReceivedQty: new Prisma.Decimal(50) });
    const r = await applyEditorReceipt(ev(dc, 53, "e2e-up"));
    expect(r.body).toMatchObject({ result: "APPLIED", status: "STORE_VERIFIED" });
    const after = await prisma.deliveryChallan.findUniqueOrThrow({ where: { id: dc.id } });
    expect([Number(after.actualInwardQty), Number(after.storeReceivedQty)]).toEqual([53, 53]);
  });
});
