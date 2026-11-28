import { createHmac, timingSafeEqual } from "node:crypto";
import type { DisclosurePlan, OperationRunView } from "../execution/service.js";

export interface DisclosureDecisionTicket {
  ticketId: string;
  action: "approve" | "reject";
  operationRunId: string;
  planId?: string | undefined;
  workflowRunId?: string | undefined;
  nonce: string;
  expectedVersion: number;
  ownerUserId: number;
  ownerSessionTokenHash: string;
  createdAt: number;
  expiresAt: number;
  signature: string;
  consumed: boolean;
  decisionUpdateId?: number | undefined;
}

export type DisclosureAuditOutcome =
  | "pending"
  | "allowed"
  | "rejected"
  | "expired"
  | "tampered"
  | "replay_conflict"
  | "version_conflict"
  | "unauthorized"
  | "failed";

export interface DisclosureAuditRecord {
  id: string;
  occurredAt: number;
  operationRunId: string;
  planId?: string | undefined;
  action: "approve" | "reject";
  outcome: DisclosureAuditOutcome;
  ownerUserId?: number | undefined;
  chatId?: number | undefined;
  clientInstanceId?: string | undefined;
  reason?: string | undefined;
}

export function computeDecisionSignature(
  secret: string,
  ticket: {
    ticketId: string;
    action: "approve" | "reject";
    operationRunId: string;
    planId?: string | undefined;
    nonce: string;
    expectedVersion: number;
    ownerUserId: number;
    ownerSessionTokenHash: string;
    expiresAt: number;
  },
): string {
  const payload = `${ticket.ticketId}:${ticket.action}:${ticket.operationRunId}:${ticket.planId ?? ""}:${ticket.nonce}:${ticket.expectedVersion}:${ticket.ownerUserId}:${ticket.ownerSessionTokenHash}:${ticket.expiresAt}`;
  return createHmac("sha256", secret).update(payload).digest("base64url").slice(0, 22);
}

export function verifyDecisionSignature(
  secret: string,
  ticket: DisclosureDecisionTicket,
  sig: string,
): boolean {
  const expected = computeDecisionSignature(secret, ticket);
  if (!/^[A-Za-z0-9_-]{22}$/.test(sig)) return false;
  return timingSafeEqual(Buffer.from(expected), Buffer.from(sig));
}

export function encodeDisclosureCallback(
  action: "approve" | "reject",
  ticketId: string,
  sig: string,
): string {
  const actCode = action === "approve" ? "a" : "r";
  return `disc:${actCode}:${ticketId}:${sig}`;
}

export function decodeDisclosureCallback(
  data: string,
): { action: "approve" | "reject"; ticketId: string; sig: string } | null {
  const parts = data.split(":");
  if (parts.length !== 4 || parts[0] !== "disc") return null;
  const actCode = parts[1];
  const ticketId = parts[2];
  const sig = parts[3];
  if (!actCode || !ticketId || !sig) return null;
  if (actCode !== "a" && actCode !== "r") return null;
  return {
    action: actCode === "a" ? "approve" : "reject",
    ticketId,
    sig,
  };
}

export function formatDisclosureCard(
  plan: DisclosurePlan,
  run?: OperationRunView | null | undefined,
  workflowRunId?: string | null | undefined,
): string {
  const extraFields = plan.metadata.additionalFields?.length
    ? plan.metadata.additionalFields.join("، ")
    : "لا توجد";

  const lines: string[] = [
    "📋 *طلب موافقة إفصاح خارجي (Strict Mode)*",
    "",
    `• *الغرض:* ${plan.purpose}`,
    `• *المزوّد:* \`${plan.providerRevision}\``,
    `• *الوجهة:* \`${plan.destination}\` (${plan.region})`,
    `• *وصف الحمولة:* \`${plan.payload.mediaType}\`, ${plan.payload.sizeBytes.toLocaleString()} بايت`,
    `• *SHA-256:* \`${plan.payload.sha256}\``,
    `• *المعرفات:* Artifact: \`${run?.inputArtifactId ?? "غير محدد"}\` | Operation: \`${run?.id ?? "غير محدد"}\`${workflowRunId ? ` | Workflow: \`${workflowRunId}\`` : ""}`,
    `• *Metadata:* model: \`${plan.metadata.modelId}\`, API: \`${plan.metadata.apiVersion}\`, type: \`${plan.metadata.contentType}\`; إضافية: ${extraFields}`,
    `• *التكلفة المتوقعة:* ${plan.estimatedMaximumCost.amount} ${plan.estimatedMaximumCost.currency} (حتى ${"maximumPages" in plan.estimatedMaximumCost ? `${plan.estimatedMaximumCost.maximumPages} صفحة` : `${plan.estimatedMaximumCost.maximumAudioBytes} بايت صوت؛ تقدير وليس سقف فوترة مضمونًا`}، نموذج \`${plan.estimatedMaximumCost.costModelRevision}\`)`,
    "",
    "⚠️ *تنبيه أمني:* يتطلب هذا الإجراء إرسال البيانات الموضحة أعلاه إلى الوجهة المحددة خارج المنصة المحلية. لن يتم إنشاء أي Job أو إرسال أي بايتات قبل موافقتك الصريحة.",
  ];
  return lines.join("\n");
}
