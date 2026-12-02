import { ui } from "./locale.js";
import { uploadPdf } from "./pdf-ingestion.js";

export async function ensureSession() {
  const res = await fetch("/api/owner/sessions", {
    method: "POST",
    cache: "no-store",
    headers: { "idempotency-key": crypto.randomUUID() },
  });
  if (!res.ok) throw new Error("Owner session unavailable");
}

export async function reviewRequest(path, options = {}) {
  const response = await fetch(`/api/${path}`, { cache: "no-store", ...options });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(body.error?.message ?? `HTTP ${response.status}`);
    error.status = response.status;
    error.code = body.error?.code;
    throw error;
  }
  return body;
}

const capability = "OcrScannedPdf";
export async function comparisonManifest(file, attempt, onUpload) {
  const catalog = await reviewRequest(`provider-catalog?capability=${capability}`);
  const variants = [
    ["surya-2-gguf", "Surya · جودة عالية"],
    ["paddleocr-local-fast", "Paddle · سريع"],
  ].map(([adapter, name]) => {
    const revision = catalog.providers
      .filter(provider => provider.administrativeState === "Enabled")
      .flatMap(provider => provider.revisions)
      .find(item => item.state === "Active" && item.bindings.some(binding => binding.adapter.id === adapter));
    if (!revision) throw new Error(ui("المحرك {0} غير متاح حاليًا.", ui(name)));
    return { variantId: adapter, name, capability, providerRevisionId: revision.id };
  });
  onUpload();
  const artifactId = await uploadPdf(attempt);
  return {
    schemaVersion: "experiment-manifest-v1",
    name: file.name,
    evaluationTarget: capability,
    catalogSnapshotId: catalog.catalogSnapshot.id,
    seed: crypto.randomUUID(),
    repetitionCount: 1,
    inputSet: { revision: "web-upload-v1", cases: [{ caseId: "uploaded-pdf", name: file.name, inputArtifactId: artifactId }] },
    variants,
    evaluationContract: {
      contractRevision: "web-ocr-comparison-v1",
      evaluationMethod: "automated",
      eligibilityGates: [{ gateId: "execution-succeeded", name: "نجاح التنفيذ", predicate: "execution_succeeded" }],
      metrics: [{ metricId: "durationMilliseconds", name: "زمن القراءة", direction: "lower_is_better", unit: "ms", aggregationMethod: "median" }],
    },
    selectionPolicy: {
      policyRevision: "web-ocr-comparison-v1",
      noImplicitOverallScore: true,
      rankedObjectives: [{ metricId: "durationMilliseconds", direction: "minimize" }],
    },
    resourceProtocol: { protocolRevision: "local-sequential-v1", concurrencyLimit: 1, mode: "warm" },
    budget: { maxTrials: variants.length },
    reusePolicy: { allowResultCacheReuse: false, exactFingerprintOnly: true },
  };
}

// Manifest labels participate in the experiment fingerprint. Translate the
// built-in comparison vocabulary at display time and keep custom names literal.
export function comparisonLabel(manifest, name) {
  if (manifest.evaluationContract?.contractRevision !== "web-ocr-comparison-v1") return name;
  return ["Surya · جودة عالية", "Paddle · سريع", "نجاح التنفيذ", "زمن القراءة"].includes(name) ? ui(name) : name;
}

const downloadLabels = {
  searchablePdf: [ui("PDF قابل للبحث"), "pdf"],
  documentIr: [ui("بنية المستند"), "json"],
  markdown: ["Markdown", "md"],
  media: [ui("ملف الوسائط")],
  transcript: [ui("التفريغ النصي"), "txt"],
  scoringView: [ui("النص المهيّأ للتقييم"), "txt"],
};

const mediaExtensions = {
  "audio/wav": "wav", "audio/mpeg": "mp3", "audio/ogg": "ogg", "audio/mp4": "m4a",
  "audio/flac": "flac", "audio/webm": "webm", "video/mp4": "mp4", "video/webm": "webm",
  "video/ogg": "ogv", "video/x-matroska": "mkv",
};

export function makeDownloadControls(outputs) {
  const controls = document.createElement("div");
  controls.className = "card-downloads";
  const status = document.createElement("p");
  status.setAttribute("role", "status");
  status.hidden = true;
  for (const output of outputs) {
    const [label, extension] = downloadLabels[output.port] ?? [output.port];
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = ui("نزّل {0}", label);
    button.addEventListener("click", async () => {
      button.disabled = true;
      status.hidden = false;
      status.textContent = ui("جارٍ تجهيز التنزيل…");
      try {
        await ensureSession();
        const path = `artifacts/${encodeURIComponent(output.artifactId)}`;
        const { contentDescriptor } = await reviewRequest(path);
        const grant = await reviewRequest(path + "/download-grants", {
          method: "POST",
          headers: { "content-type": "application/json", "idempotency-key": crypto.randomUUID() },
          body: JSON.stringify({ representation: "original", maximumBytes: contentDescriptor.sizeBytes }),
        });
        const response = await fetch(`/api/downloads/${encodeURIComponent(grant.id)}`, {
          headers: { "x-download-token": grant.token }, cache: "no-store",
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const bytes = await response.arrayBuffer();
        const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
        const hash = Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
        if (bytes.byteLength !== contentDescriptor.sizeBytes || hash !== contentDescriptor.sha256) {
          throw new Error(ui("تعذر التحقق من سلامة الملف."));
        }
        const url = URL.createObjectURL(new Blob([bytes], { type: contentDescriptor.mediaType }));
        const link = document.createElement("a");
        link.href = url;
        link.download = `${output.port}-${output.artifactId}.${extension ?? mediaExtensions[contentDescriptor.mediaType] ?? "bin"}`;
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        status.textContent = ui("تم التحقق من الملف وبدأ التنزيل.");
      } catch (error) {
        status.textContent = ui("تعذر التنزيل. {0}", error.message);
      } finally {
        button.disabled = false;
      }
    });
    controls.append(button);
  }
  controls.append(status);
  return controls;
}
