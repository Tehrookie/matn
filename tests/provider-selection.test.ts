import assert from "node:assert/strict";
import test from "node:test";

import {
  selectProvider,
  type ProviderCandidate,
} from "../src/providers/selection.js";

const candidates: ProviderCandidate[] = [
  {
    providerId: "local-default",
    providerRevisionId: "local-default-r1",
    bindingId: "local-default-binding",
    selectionRole: "Provider",
    revisionState: "Active",
    capability: "InspectPdf",
    contractRevision: "inspect-pdf-v1",
    mediaTypes: ["application/pdf"],
    administrativeState: "Enabled",
    health: "Healthy",
    capacityAvailable: true,
    resourcesAvailable: true,
    authorized: true,
    disclosureAllowed: true,
  },
  {
    providerId: "challenger",
    providerRevisionId: "challenger-r1",
    bindingId: "challenger-binding",
    selectionRole: "Challenger",
    revisionState: "Active",
    capability: "InspectPdf",
    contractRevision: "inspect-pdf-v1",
    mediaTypes: ["application/pdf"],
    administrativeState: "Enabled",
    health: "Healthy",
    capacityAvailable: true,
    resourcesAvailable: true,
    authorized: true,
    disclosureAllowed: true,
  },
];

test("Provider selection applies Run Override before Profile, Owner, and Platform defaults", () => {
  const selected = selectProvider({
    capability: "InspectPdf",
    contractRevision: "inspect-pdf-v1",
    mediaType: "application/pdf",
    candidates,
    runOverrideProviderRevisionId: "challenger-r1",
    profileDefaultProviderRevisionId: "local-default-r1",
    ownerDefaultProviderRevisionId: "local-default-r1",
    platformDefaultProviderRevisionId: "local-default-r1",
  });

  assert.equal(selected.providerRevisionId, "challenger-r1");
  assert.equal(selected.reason, "Run Override");
  assert.deepEqual(selected.exclusions, [{
    providerRevisionId: "local-default-r1",
    code: "lower_precedence",
    message: "A higher-precedence Run Override selected another Provider revision.",
  }]);
});

test("an ineligible explicit override fails closed and never falls back to a default", () => {
  assert.throws(() => selectProvider({
    capability: "InspectPdf",
    contractRevision: "inspect-pdf-v1",
    mediaType: "application/pdf",
    candidates: candidates.map((candidate) => candidate.providerRevisionId === "challenger-r1"
      ? { ...candidate, health: "Unavailable" }
      : candidate),
    runOverrideProviderRevisionId: "challenger-r1",
    platformDefaultProviderRevisionId: "local-default-r1",
  }), (error: unknown) => {
    assert.equal((error as { code?: string }).code, "provider_selection_unavailable");
    assert.deepEqual((error as { exclusions?: unknown }).exclusions, [
      {
        providerRevisionId: "local-default-r1",
        code: "lower_precedence",
        message: "A higher-precedence Run Override selected another Provider revision.",
      },
      {
        providerRevisionId: "challenger-r1",
        code: "provider_health_unavailable",
        message: "The Provider health does not permit new Operation Runs.",
      },
    ]);
    return true;
  });
});

test("Result Cache reuse does not require external-disclosure approval", () => {
  const selected = selectProvider({
    capability: "InspectPdf",
    contractRevision: "inspect-pdf-v1",
    mediaType: "application/pdf",
    candidates: [{ ...candidates[0]!, disclosureAllowed: false }],
    platformDefaultProviderRevisionId: "local-default-r1",
    purpose: "ResultReuse",
  });

  assert.equal(selected.providerRevisionId, "local-default-r1");
  assert.deepEqual(selected.exclusions, []);
});

test("a missing explicit override explains that the requested Provider revision is absent", () => {
  assert.throws(() => selectProvider({
    capability: "InspectPdf",
    contractRevision: "inspect-pdf-v1",
    mediaType: "application/pdf",
    candidates,
    runOverrideProviderRevisionId: "missing-r1",
    platformDefaultProviderRevisionId: "local-default-r1",
  }), (error: unknown) => {
    assert.equal((error as { code?: string }).code, "provider_selection_unavailable");
    assert.deepEqual((error as { exclusions?: unknown }).exclusions, [
      {
        providerRevisionId: "missing-r1",
        code: "provider_revision_not_found",
        message: "The explicitly selected Provider Revision is not present in the current Catalog Snapshot.",
      },
      {
        providerRevisionId: "local-default-r1",
        code: "lower_precedence",
        message: "A higher-precedence Run Override selected another Provider revision.",
      },
      {
        providerRevisionId: "challenger-r1",
        code: "lower_precedence",
        message: "A higher-precedence Run Override selected another Provider revision.",
      },
    ]);
    return true;
  });
});

test("selection explains every contract, input, state, capacity, resource, authorization, and disclosure exclusion", () => {
  const eligible = candidates[0]!;
  const comparableProvider = { ...candidates[1]!, selectionRole: "Provider" as const };
  const excluded: ProviderCandidate[] = [
    { ...comparableProvider, providerRevisionId: "contract", contractRevision: "inspect-pdf-v2" },
    { ...comparableProvider, providerRevisionId: "input", mediaTypes: ["image/png"] },
    { ...comparableProvider, providerRevisionId: "disabled", administrativeState: "Disabled" },
    { ...comparableProvider, providerRevisionId: "retired", revisionState: "Retired" },
    { ...comparableProvider, providerRevisionId: "health", health: "Unknown" },
    { ...comparableProvider, providerRevisionId: "capacity", capacityAvailable: false },
    { ...comparableProvider, providerRevisionId: "resources", resourcesAvailable: false },
    { ...comparableProvider, providerRevisionId: "authorization", authorized: false },
    { ...comparableProvider, providerRevisionId: "disclosure", disclosureAllowed: false },
  ];
  const selected = selectProvider({
    capability: "InspectPdf",
    contractRevision: "inspect-pdf-v1",
    mediaType: "application/pdf",
    candidates: [eligible, ...excluded],
    platformDefaultProviderRevisionId: eligible.providerRevisionId,
  });

  assert.deepEqual(selected.exclusions.map(({ code }) => code), [
    "contract_incompatible",
    "input_incompatible",
    "provider_disabled",
    "provider_revision_inactive",
    "provider_health_unavailable",
    "capacity_unavailable",
    "resources_unavailable",
    "not_authorized",
    "disclosure_not_allowed",
  ]);
});

test("Profile Default precedes Owner Default, which precedes Platform Default", () => {
  const profile = selectProvider({
    capability: "InspectPdf",
    contractRevision: "inspect-pdf-v1",
    mediaType: "application/pdf",
    candidates,
    profileDefaultProviderRevisionId: "local-default-r1",
    ownerDefaultProviderRevisionId: "local-default-r1",
    platformDefaultProviderRevisionId: "local-default-r1",
  });
  assert.equal(profile.reason, "Profile Default");
  assert.equal(profile.providerRevisionId, "local-default-r1");

  const owner = selectProvider({
    capability: "InspectPdf",
    contractRevision: "inspect-pdf-v1",
    mediaType: "application/pdf",
    candidates,
    ownerDefaultProviderRevisionId: "local-default-r1",
    platformDefaultProviderRevisionId: "local-default-r1",
  });
  assert.equal(owner.reason, "Owner Default");
  assert.equal(owner.providerRevisionId, "local-default-r1");
});

test("a Challenger is selected only by an explicit Run Override", () => {
  const challenger = candidates[1]!;
  assert.throws(() => selectProvider({
    capability: "InspectPdf",
    contractRevision: "inspect-pdf-v1",
    mediaType: "application/pdf",
    candidates: [challenger],
    profileDefaultProviderRevisionId: challenger.providerRevisionId,
    platformDefaultProviderRevisionId: challenger.providerRevisionId,
  }), (error: unknown) => {
    assert.equal((error as { code?: string }).code, "provider_selection_unavailable");
    assert.deepEqual((error as { exclusions?: unknown }).exclusions, [{
      providerRevisionId: challenger.providerRevisionId,
      code: "challenger_requires_explicit_selection",
      message: "A Challenger is selectable only through a Run Override or Experiment.",
    }]);
    return true;
  });

  assert.equal(selectProvider({
    capability: "InspectPdf",
    contractRevision: "inspect-pdf-v1",
    mediaType: "application/pdf",
    candidates: [challenger],
    runOverrideProviderRevisionId: challenger.providerRevisionId,
    platformDefaultProviderRevisionId: challenger.providerRevisionId,
  }).providerRevisionId, challenger.providerRevisionId);
});

test("ExtractDigitalPdf selects PP-StructureV3 Challenger only through an explicit Run Override", () => {
  const defaultCandidate: ProviderCandidate = {
    providerId: "01990000-0000-7000-8000-000000000020",
    providerRevisionId: "local-digital-pdf-v1",
    bindingId: "01990000-0000-7000-8000-000000000022",
    selectionRole: "Provider",
    revisionState: "Active",
    capability: "ExtractDigitalPdf",
    contractRevision: "extract-digital-pdf-v1",
    mediaTypes: ["application/pdf"],
    administrativeState: "Enabled",
    health: "Healthy",
    capacityAvailable: true,
    resourcesAvailable: true,
    authorized: true,
    disclosureAllowed: true,
  };
  const challengerCandidate: ProviderCandidate = {
    providerId: "01990000-0000-7000-8000-000000000060",
    providerRevisionId: "local-pp-structurev3-layout-v1",
    bindingId: "01990000-0000-7000-8000-000000000062",
    selectionRole: "Challenger",
    revisionState: "Active",
    capability: "ExtractDigitalPdf",
    contractRevision: "extract-digital-pdf-v1",
    mediaTypes: ["application/pdf"],
    administrativeState: "Enabled",
    health: "Healthy",
    capacityAvailable: true,
    resourcesAvailable: true,
    authorized: true,
    disclosureAllowed: true,
  };
  const candidatesList = [defaultCandidate, challengerCandidate];

  const selectedDefault = selectProvider({
    capability: "ExtractDigitalPdf",
    contractRevision: "extract-digital-pdf-v1",
    mediaType: "application/pdf",
    candidates: candidatesList,
    platformDefaultProviderRevisionId: defaultCandidate.providerRevisionId,
  });
  assert.equal(selectedDefault.providerRevisionId, defaultCandidate.providerRevisionId);
  assert.equal(selectedDefault.reason, "Platform Default");

  assert.throws(() => selectProvider({
    capability: "ExtractDigitalPdf",
    contractRevision: "extract-digital-pdf-v1",
    mediaType: "application/pdf",
    candidates: [challengerCandidate],
    platformDefaultProviderRevisionId: challengerCandidate.providerRevisionId,
  }), (error: unknown) => {
    assert.equal((error as { code?: string }).code, "provider_selection_unavailable");
    return true;
  });

  const selectedChallenger = selectProvider({
    capability: "ExtractDigitalPdf",
    contractRevision: "extract-digital-pdf-v1",
    mediaType: "application/pdf",
    candidates: candidatesList,
    runOverrideProviderRevisionId: challengerCandidate.providerRevisionId,
    platformDefaultProviderRevisionId: defaultCandidate.providerRevisionId,
  });
  assert.equal(selectedChallenger.providerRevisionId, challengerCandidate.providerRevisionId);
  assert.equal(selectedChallenger.reason, "Run Override");
});
