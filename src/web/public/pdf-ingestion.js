export function createPdfUpload(file) {
  if (!file.size || file.size > 100 * 1024 * 1024) {
    throw new Error("اختر ملف PDF بحجم يصل إلى 100 ميبيبايت.");
  }
  return { file, createKey: crypto.randomUUID(), uploadKey: crypto.randomUUID(), finalizeKey: crypto.randomUUID() };
}

export async function uploadPdf({ file, createKey, uploadKey, finalizeKey }) {
  async function command(path, method, key, body, contentType) {
    const headers = { "idempotency-key": key };
    if (contentType) headers["content-type"] = contentType;
    const response = await fetch("/api/" + path, { method, headers, body });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error?.message ?? `تعذر رفع PDF (${response.status}).`);
    return result;
  }

  const bytes = await file.arrayBuffer();
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const session = await command("ingestion-sessions", "POST", createKey, JSON.stringify({
    originalName: file.name,
    declaredMediaType: "application/pdf",
    expectedSizeBytes: file.size,
    expectedSha256: Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join(""),
  }), "application/json");
  const path = `ingestion-requests/${session.id}`;
  await command(path + "/content", "PUT", uploadKey, bytes, "application/pdf");
  const accepted = await command(path + "/finalize", "POST", finalizeKey);
  if (accepted.status !== "Accepted" || !accepted.artifactId) {
    throw new Error("تعذر قبول ملف PDF. تحقق من سلامة الملف وأنه غير مشفّر.");
  }
  return accepted.artifactId;
}
