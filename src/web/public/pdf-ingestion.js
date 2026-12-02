import { ui } from "./locale.js";
export function createUpload(file, mediaType) {
  if (!file.size || file.size > 100 * 1024 * 1024) {
    throw new Error(ui("اختر ملفًا بحجم يصل إلى 100 ميبيبايت."));
  }
  return { file, mediaType, createKey: crypto.randomUUID(), uploadKey: crypto.randomUUID(), finalizeKey: crypto.randomUUID() };
}

export async function uploadArtifact({ file, mediaType, createKey, uploadKey, finalizeKey }) {
  async function command(path, method, key, body, contentType) {
    const headers = { "idempotency-key": key };
    if (contentType) headers["content-type"] = contentType;
    const response = await fetch("/api/" + path, { method, headers, body });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error?.message ?? ui("تعذر رفع الملف ({0}).", response.status));
    return result;
  }

  const bytes = await file.arrayBuffer();
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const session = await command("ingestion-sessions", "POST", createKey, JSON.stringify({
    originalName: file.name,
    declaredMediaType: mediaType,
    expectedSizeBytes: file.size,
    expectedSha256: Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join(""),
  }), "application/json");
  const path = `ingestion-requests/${session.id}`;
  await command(path + "/content", "PUT", uploadKey, bytes, mediaType);
  const accepted = await command(path + "/finalize", "POST", finalizeKey);
  if (accepted.status !== "Accepted" || !accepted.artifactId) {
    const code = accepted.rejectionCode ?? accepted.error?.code;
    throw new Error(code ? ui("تعذر قبول الملف ({0}).", code) : ui("تعذر قبول الملف. تحقق من سلامته ونوعه."));
  }
  return accepted.artifactId;
}

export function createPdfUpload(file) {
  return createUpload(file, "application/pdf");
}

export const uploadPdf = uploadArtifact;
