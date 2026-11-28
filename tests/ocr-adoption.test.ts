import assert from "node:assert/strict";
import { test } from "node:test";
import { estimatedMaximumCost, createAzureDisclosurePlan } from "../src/execution/azure-config.js";
import { selectProvider, ProviderSelectionError, type ProviderCandidate } from "../src/providers/selection.js";

const local: ProviderCandidate = { providerId: "surya", providerRevisionId: "local-quality", bindingId: "local",
  selectionRole: "Provider", revisionState: "Active", capability: "OcrScannedPdf", contractRevision: "ocr-scanned-pdf-v1",
  mediaTypes: ["application/pdf"], administrativeState: "Enabled", health: "Healthy", capacityAvailable: true,
  resourcesAvailable: true, authorized: true, disclosureAllowed: true };
const cloud: ProviderCandidate = { ...local, providerId: "azure", providerRevisionId: "cloud", bindingId: "cloud",
  disclosureAllowed: false, selectionRole: "Challenger" };

test("Local quality default never falls through to cloud when local resources are unavailable", () => {
  assert.throws(() => selectProvider({ capability: local.capability, contractRevision: local.contractRevision,
    mediaType: "application/pdf", platformDefaultProviderRevisionId: local.providerRevisionId,
    candidates: [{ ...local, resourcesAvailable: false }, cloud] }), ProviderSelectionError);
});
test("An explicit cloud choice still requires external disclosure approval", () => {
  assert.throws(() => selectProvider({ capability: local.capability, contractRevision: local.contractRevision,
    mediaType: "application/pdf", platformDefaultProviderRevisionId: local.providerRevisionId,
    runOverrideProviderRevisionId: cloud.providerRevisionId, candidates: [local, cloud] }), ProviderSelectionError);
});
test("Azure disclosure describes the paid service request bound", () => {
  assert.equal(estimatedMaximumCost(0.01), 20);
  const plan = createAzureDisclosurePlan({ operationRunId: "run", nonce: "nonce", providerRevision: "revision",
    modelId: "prebuilt-layout", sha256: "a".repeat(64), sizeBytes: 100,
    destination: { endpoint: "https://test.cognitiveservices.azure.com", region: "test", costPerPage: 0.01, costModelRevision: "paid-s0-v1" } });
  assert.equal(plan.estimatedMaximumCost.maximumPages, 2000);
  assert.equal(plan.estimatedMaximumCost.amount, 20);
});
