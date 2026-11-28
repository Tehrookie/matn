import type { CloudTranscribeDisclosurePlan } from "./service.js";
import { cloudTranscribeModel, type CloudTranscribeModel } from "./cloud-transcribe-models.js";
export const cloudTranscribeMaximumBytes = 32 * 1024 * 1024;
export const cloudModelRevision = (model: CloudTranscribeModel) => `provider-managed-api-v1:${model.id}`;
export const cloudDestination = (model: CloudTranscribeModel) => model.channel === "soniox"
  ? "https://api.soniox.com/v1" : "https://openrouter.ai/api/v1";
export function createCloudTranscribePlan(input: {
  operationRunId: string;
  nonce: string;
  providerRevision: string;
  modelId: string;
  sha256: string;
  sizeBytes: number;
}): CloudTranscribeDisclosurePlan {
  const model = cloudTranscribeModel(input.modelId);
  if (!Number.isSafeInteger(input.sizeBytes) || input.sizeBytes < 1 || input.sizeBytes > cloudTranscribeMaximumBytes) {
    throw new Error("cloud_transcription_input_too_large");
  }
  return { schemaVersion: "disclosure-plan-v1", operationRunId: input.operationRunId, nonce: input.nonce,
    purpose: "Audio transcription", providerRevision: input.providerRevision, destination: cloudDestination(model),
    region: model.channel === "soniox" ? "us" : "provider-managed",
    payload: { mediaType: "audio/wav", sha256: input.sha256, sizeBytes: input.sizeBytes },
    metadata: { modelId: model.id, apiVersion: "cloud-transcribe-rest-v1", contentType: "audio/wav", additionalFields: [] },
    estimatedMaximumCost: { currency: "USD", amount: 2, costModelRevision: "cloud-transcribe-conservative-estimate-v1",
      maximumAudioBytes: cloudTranscribeMaximumBytes } };
}
