/**
 * OMS "Data Editor receipt" (OMS -> DC Software).
 *
 * The OMS super admin can fix a work order in OMS's Data Editor: place it beyond a vendor gate (the pieces that were at
 * the vendor are, by the admin's word, back) or correct its quantity (e.g. 50 sent, vendor returned 53). OMS then tells
 * this system, so nobody has to repeat the correction on the DC. The message carries the CUMULATIVE quantity counted
 * back from the vendor. It is applied here by the same steps Security and Store would have taken, in one transaction:
 *
 *   DISPATCHED / AT_VENDOR / SECURITY_PARTIALLY_RETURNED  -> Security inward batch (to the counted total) -> SECURITY_RETURNED
 *   SECURITY_RETURNED / PARTIALLY_RECEIVED                -> Store batch (to the counted total)         -> STORE_VERIFIED
 *   STORE_VERIFIED                                        -> already consistent (no-op), or an upward correction while
 *                                                            nothing downstream (Quality, approval, payment, close) exists
 *
 * Everything after Store (Quality, Manager final approval, payment, close) is untouched: no financial or approval
 * control is skipped or pre-empted. Refused (409, nothing changed) when the DC is cancelled / not dispatched yet /
 * already beyond Store / would have to go down / has more extra pieces than were sent. It never sends anything back
 * to OMS (no "returns" event), so there is no loop. Replaying an event_id is a no-op.
 */
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { writeAudit } from "@/server/audit";
import { receiptBatchData } from "@/server/dcs/receipt-batches";

export const OMS_EDITOR_EVENT_TYPE = "data-editor-receipt";

export interface ParsedEditorReceipt {
  eventId: string;
  omsIntentId: string;
  dcNumber: string;
  countedQty: number;
  woNumber: string | null;
  source: string;
  appliedBy: string;
  reason: string;
  appliedAt: Date;
}

function str(v: unknown, max = 200): string | null {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  return s ? s.slice(0, max) : null;
}

export function parseEditorReceipt(body: unknown): { ok: true; value: ParsedEditorReceipt } | { ok: false; error: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, error: "Body must be a JSON object." };
  const b = body as Record<string, unknown>;
  const eventId = str(b.event_id, 100);
  const omsIntentId = str(b.intent_id, 100);
  const dcNumber = str(b.dc_number, 100);
  if (!eventId) return { ok: false, error: "event_id is required." };
  if (!omsIntentId) return { ok: false, error: "intent_id is required." };
  if (!dcNumber) return { ok: false, error: "dc_number is required." };
  const n = typeof b.counted_qty === "number" || typeof b.counted_qty === "string" ? Number(b.counted_qty) : NaN;
  if (!Number.isInteger(n) || n < 1 || n > 10_000_000) return { ok: false, error: "counted_qty must be a whole number, 1 or more." };
  const appliedBy = str(b.applied_by, 200);
  if (!appliedBy) return { ok: false, error: "applied_by is required." };
  const reason = str(b.reason, 500);
  if (!reason || reason.length < 3) return { ok: false, error: "A reason (at least 3 characters) is required." };
  let appliedAt = new Date();
  if (b.applied_at !== undefined && b.applied_at !== null) {
    const d = new Date(String(b.applied_at));
    if (Number.isNaN(d.getTime())) return { ok: false, error: "applied_at is not a valid date." };
    appliedAt = d;
  }
  return {
    ok: true,
    value: { eventId, omsIntentId, dcNumber, countedQty: n, woNumber: str(b.wo_number, 100), source: str(b.source, 60) ?? "DATA_EDITOR", appliedBy, reason, appliedAt },
  };
}

const label = (s: string) => s.replace(/_/g, " ").toLowerCase();

/** Statuses where Security has not finished the gate-in yet. */
const BEFORE_SECURITY = ["DISPATCHED", "AT_VENDOR", "SECURITY_PARTIALLY_RETURNED"];
/** Statuses where the pieces are through the gate and Store has not finished. */
const BEFORE_STORE = ["SECURITY_RETURNED", "PARTIALLY_RECEIVED"];
const NOT_DISPATCHED = ["DRAFT", "PENDING_APPROVAL", "APPROVED", "SENT_BACK", "OUTWARD_CREATED"];

type DcFacts = {
  status: string;
  movementType?: string | null;
  securityDispatchQuantity: unknown;
  actualInwardQty: unknown;
  storeReceivedQty: unknown;
  // downstream markers: any of these set means Quality / approval / payment / close already happened
  goodQty?: unknown; inspectionDate?: unknown; finalApprovedAt?: unknown; paymentDate?: unknown; closedAt?: unknown;
  omsMrbApplicable?: unknown; omsScmApprovedAt?: unknown;
};

export type EditorPlan =
  | { kind: "refuse"; reason: string }
  | { kind: "noop" }
  | { kind: "apply"; secBatch: number; storeBatch: number; secCum: number; storeCum: number; sent: number; fromStatus: string };

const num = (v: unknown) => (v === null || v === undefined ? 0 : Number(v));

/** What to do with this DC for a counted total. Pure: no database access. */
export function planEditorReceipt(dc: DcFacts, counted: number): EditorPlan {
  if (dc.movementType && dc.movementType !== "MATERIAL") {
    return { kind: "refuse", reason: "This is not a material DC; its receipt is confirmed by the custodian in DC Software." };
  }
  if (dc.status === "CANCELLED" || dc.status === "REJECTED") {
    return { kind: "refuse", reason: `DC is ${label(dc.status)}, so no receipt can be recorded on it.` };
  }
  if (NOT_DISPATCHED.includes(dc.status)) {
    return { kind: "refuse", reason: `DC has not been dispatched yet (status ${label(dc.status)}); nothing can be received. Cancel the DC in DC Software if the pieces never left.` };
  }
  const known = [...BEFORE_SECURITY, ...BEFORE_STORE, "STORE_VERIFIED"];
  if (!known.includes(dc.status)) {
    return { kind: "refuse", reason: `DC is already ${label(dc.status)}, which is beyond the Store step; its quantity can no longer be changed from OMS. Correct it in DC Software.` };
  }
  const sent = num(dc.securityDispatchQuantity);
  if (sent <= 0) return { kind: "refuse", reason: "The DC has no dispatched quantity recorded, so the count cannot be checked." };
  if (counted - sent > sent) {
    return { kind: "refuse", reason: `Counted ${counted} is ${counted - sent} more than the ${sent} sent; extra pieces are accepted only up to the quantity sent. Check the count.` };
  }
  const secCum = num(dc.actualInwardQty);
  const storeCum = num(dc.storeReceivedQty);
  if (counted < secCum || counted < storeCum) {
    return { kind: "refuse", reason: `DC already has ${Math.max(secCum, storeCum)} pieces recorded as received, more than the ${counted} OMS reports. A recorded receipt is never reduced automatically.` };
  }
  if (dc.status === "STORE_VERIFIED") {
    if (counted === storeCum && counted === secCum) return { kind: "noop" };
    const downstream = ["goodQty", "inspectionDate", "finalApprovedAt", "paymentDate", "closedAt"].filter(
      (f) => (dc as Record<string, unknown>)[f] !== null && (dc as Record<string, unknown>)[f] !== undefined,
    );
    if (downstream.length) {
      return { kind: "refuse", reason: "Store has verified this DC and Quality / approval has already started; its quantity can no longer be changed from OMS." };
    }
  }
  const secBatch = Math.max(counted - secCum, 0);
  const storeBatch = Math.max(counted - storeCum, 0);
  return { kind: "apply", secBatch, storeBatch, secCum, storeCum, sent, fromStatus: dc.status };
}

export interface InboundResult { status: number; body: Record<string, unknown> }
const DUPLICATE: InboundResult = { status: 200, body: { ok: true, duplicate: true } };
const conflict = (error: string): InboundResult => ({ status: 409, body: { ok: false, error } });
const isUniqueViolation = (e: unknown) => e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002";

class Refused extends Error {}

export async function applyEditorReceipt(p: ParsedEditorReceipt): Promise<InboundResult> {
  if (await prisma.omsInboundEvent.findUnique({ where: { eventId: p.eventId } })) return DUPLICATE;
  const found = await prisma.deliveryChallan.findUnique({ where: { dcNumber: p.dcNumber }, select: { id: true, omsIntentId: true } });
  if (!found) return { status: 404, body: { ok: false, error: `DC ${p.dcNumber} was not found.` } };
  if (found.omsIntentId !== p.omsIntentId) return conflict(`DC ${p.dcNumber} does not belong to OMS request ${p.omsIntentId}.`);

  const actor = `OMS Data Editor (${p.appliedBy})`;
  try {
    const out = await prisma.$transaction(async (tx) => {
      // Serialise with Security / Store entries on the same DC; everything below sees one consistent state.
      await tx.$queryRaw`SELECT id FROM "DeliveryChallan" WHERE id = ${found.id} FOR UPDATE`;
      const dc = await tx.deliveryChallan.findUniqueOrThrow({ where: { id: found.id } });
      const plan = planEditorReceipt(dc, p.countedQty);
      if (plan.kind === "refuse") throw new Refused(plan.reason);
      const ledger = () => tx.omsInboundEvent.create({ data: { eventId: p.eventId, eventType: OMS_EDITOR_EVENT_TYPE, omsIntentId: p.omsIntentId, dcNumber: dc.dcNumber } });
      if (plan.kind === "noop") {
        await ledger();
        return { result: "ALREADY_CONSISTENT" as const, status: dc.status, counted: p.countedQty };
      }

      const counted = p.countedQty;
      const now = new Date();
      const tag = `[applied from the OMS Data Editor by ${p.appliedBy}; reason: ${p.reason}]`;
      let status = dc.status as string;
      const data: Prisma.DeliveryChallanUncheckedUpdateInput = {};

      if (plan.secBatch > 0 || BEFORE_SECURITY.includes(dc.status)) {
        const count = await tx.dcReceiptBatch.count({ where: { dcId: dc.id, stage: "SECURITY" } });
        if (plan.secBatch > 0) {
          await tx.dcReceiptBatch.create({
            data: receiptBatchData({
              dcId: dc.id, stage: "SECURITY", existingCount: count, quantity: plan.secBatch, cumulativeQty: counted, expectedQty: plan.sent,
              isPartial: false, statusAfter: BEFORE_SECURITY.includes(dc.status) ? "SECURITY_RETURNED" : dc.status, receivedDate: now,
              remarks: `From OMS Data Editor (${p.appliedBy}): ${p.reason}`, recordedBy: actor,
            }),
          });
        }
        Object.assign(data, {
          actualInwardQty: new Prisma.Decimal(counted), securityFgQuantity: new Prisma.Decimal(counted),
          inwardDate: dc.inwardDate ?? now, securityReturnDate: dc.securityReturnDate ?? now,
          securityEnteredBy: dc.securityEnteredBy ?? actor, securityEnteredAt: dc.securityEnteredAt ?? now,
        });
        if (BEFORE_SECURITY.includes(dc.status)) {
          await tx.statusHistory.create({
            data: { dcId: dc.id, fromStatus: status, toStatus: "SECURITY_RETURNED", changedBy: actor,
              reason: `Security inward recorded from OMS: ${counted} pieces counted (sent ${plan.sent}). ${tag}` },
          });
          status = "SECURITY_RETURNED";
        }
      }

      if (plan.storeBatch > 0 || status !== "STORE_VERIFIED") {
        const count = await tx.dcReceiptBatch.count({ where: { dcId: dc.id, stage: "STORE" } });
        if (plan.storeBatch > 0) {
          await tx.dcReceiptBatch.create({
            data: receiptBatchData({
              dcId: dc.id, stage: "STORE", existingCount: count, quantity: plan.storeBatch, cumulativeQty: counted, expectedQty: counted,
              isPartial: false, statusAfter: "STORE_VERIFIED", receivedDate: now,
              remarks: `From OMS Data Editor (${p.appliedBy}): ${p.reason}`, recordedBy: actor,
            }),
          });
        }
        Object.assign(data, {
          storeReceivedQty: new Prisma.Decimal(counted), storeVerifiedFgQuantity: new Prisma.Decimal(counted),
          storeReceivedDate: dc.storeReceivedDate ?? now, storeVerifiedBy: actor, storeVerifiedAt: now,
        });
        if (status !== "STORE_VERIFIED") {
          await tx.statusHistory.create({
            data: { dcId: dc.id, fromStatus: status, toStatus: "STORE_VERIFIED", changedBy: actor,
              reason: `Store receipt recorded from OMS: ${counted} pieces (total received ${counted}${counted > plan.sent ? `, ${counted - plan.sent} more than the ${plan.sent} sent` : ""}). ${tag}` },
          });
          status = "STORE_VERIFIED";
        } else {
          await tx.statusHistory.create({
            data: { dcId: dc.id, fromStatus: "STORE_VERIFIED", toStatus: "STORE_VERIFIED", changedBy: actor,
              reason: `Store quantity corrected from ${plan.storeCum} to ${counted} from OMS. ${tag}` },
          });
        }
      }

      // OMS closed this dispatch itself (no MRB, approved by the admin there): Quality is entered manually here, as for
      // any DC without an MRB, and the OMS approval is recorded. Both only when OMS has not already said something else.
      if (dc.omsMrbApplicable === null || dc.omsMrbApplicable === undefined) {
        Object.assign(data, { omsMrbApplicable: false, omsMrbAppliedAt: now });
      }
      if (!dc.omsScmApprovedAt) Object.assign(data, { omsScmApprovedAt: now, omsScmApprovedBy: `${p.appliedBy} (OMS Data Editor)` });
      await tx.deliveryChallan.update({ where: { id: dc.id }, data: { ...data, status: status as never } });
      await ledger();
      await writeAudit(tx, {
        userId: null, action: "DC_RECEIPT_FROM_OMS_DATA_EDITOR", module: "DeliveryChallan", entityType: "DeliveryChallan", entityId: dc.id,
        oldValue: { status: dc.status, securityInward: plan.secCum, storeReceived: plan.storeCum },
        newValue: { status, securityInward: counted, storeReceived: counted, sent: plan.sent, appliedBy: p.appliedBy, source: p.source },
        reason: `Applied from the OMS Data Editor by ${p.appliedBy}: ${counted} pieces counted back for DC ${dc.dcNumber} (sent ${plan.sent}). ${p.reason}`,
      });
      return { result: "APPLIED" as const, status, counted };
    });
    return { status: 200, body: { ok: true, ...out } };
  } catch (e) {
    if (e instanceof Refused) return conflict(e.message);
    if (isUniqueViolation(e)) return DUPLICATE;
    throw e;
  }
  // Deliberately no emitOmsEvent(): OMS already knows, and an echo would loop.
}
