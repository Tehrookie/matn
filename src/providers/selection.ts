export type ProviderAdministrativeState = "Enabled" | "Disabled";
export type ProviderHealth = "Unknown" | "Healthy" | "Degraded" | "Unavailable";
export type ProviderSelectionReason =
  | "Run Override"
  | "Profile Default"
  | "Owner Default"
  | "Platform Default";

export interface ProviderCandidate {
  providerId: string;
  providerRevisionId: string;
  bindingId: string;
  selectionRole: "Provider" | "Challenger";
  revisionState: "Active" | "Retired" | "Revoked";
  capability: string;
  contractRevision: string;
  mediaTypes: string[];
  administrativeState: ProviderAdministrativeState;
  health: ProviderHealth;
  capacityAvailable: boolean;
  resourcesAvailable: boolean;
  authorized: boolean;
  disclosureAllowed: boolean;
}

export type ProviderExclusionCode =
  | "lower_precedence"
  | "provider_revision_not_found"
  | "challenger_requires_explicit_selection"
  | "contract_incompatible"
  | "input_incompatible"
  | "provider_disabled"
  | "provider_revision_inactive"
  | "provider_health_unavailable"
  | "capacity_unavailable"
  | "resources_unavailable"
  | "not_authorized"
  | "disclosure_not_allowed";

export interface ProviderExclusion {
  providerRevisionId: string;
  code: ProviderExclusionCode;
  message: string;
}

export interface ProviderSelection {
  providerId: string;
  providerRevisionId: string;
  bindingId: string;
  reason: ProviderSelectionReason;
  exclusions: ProviderExclusion[];
}

export class ProviderSelectionError extends Error {
  readonly code = "provider_selection_unavailable";

  constructor(readonly exclusions: ProviderExclusion[]) {
    super("No Provider satisfied the requested selection and eligibility constraints.");
  }
}

function preferredRevision(input: {
  runOverrideProviderRevisionId?: string;
  profileDefaultProviderRevisionId?: string;
  ownerDefaultProviderRevisionId?: string;
  platformDefaultProviderRevisionId: string;
}): { providerRevisionId: string; reason: ProviderSelectionReason } {
  if (input.runOverrideProviderRevisionId) {
    return { providerRevisionId: input.runOverrideProviderRevisionId, reason: "Run Override" };
  }
  if (input.profileDefaultProviderRevisionId) {
    return { providerRevisionId: input.profileDefaultProviderRevisionId, reason: "Profile Default" };
  }
  if (input.ownerDefaultProviderRevisionId) {
    return { providerRevisionId: input.ownerDefaultProviderRevisionId, reason: "Owner Default" };
  }
  return {
    providerRevisionId: input.platformDefaultProviderRevisionId,
    reason: "Platform Default",
  };
}

function exclusionFor(input: {
  candidate: ProviderCandidate;
  capability: string;
  contractRevision: string;
  mediaType: string;
  preferredProviderRevisionId: string;
  preferenceReason: ProviderSelectionReason;
  purpose: "Execution" | "ResultReuse";
}): ProviderExclusion | null {
  const { candidate } = input;
  const exclusion = (code: ProviderExclusionCode, message: string): ProviderExclusion => ({
    providerRevisionId: candidate.providerRevisionId,
    code,
    message,
  });
  if (candidate.capability !== input.capability || candidate.contractRevision !== input.contractRevision) {
    return exclusion("contract_incompatible", "The Capability binding does not match the requested Capability contract.");
  }
  if (!candidate.mediaTypes.includes(input.mediaType)) {
    return exclusion("input_incompatible", "The input does not satisfy the Capability Binding constraints.");
  }
  if (candidate.selectionRole === "Challenger" && input.preferenceReason !== "Run Override") {
    return exclusion(
      "challenger_requires_explicit_selection",
      "A Challenger is selectable only through a Run Override or Experiment.",
    );
  }
  if (candidate.administrativeState === "Disabled") {
    return exclusion("provider_disabled", "The Provider is administratively disabled.");
  }
  if (candidate.revisionState !== "Active") {
    return exclusion("provider_revision_inactive", "The Provider Revision is not active.");
  }
  if (!["Healthy", "Degraded"].includes(candidate.health)) {
    return exclusion("provider_health_unavailable", "The Provider health does not permit new Operation Runs.");
  }
  if (!candidate.capacityAvailable) {
    return exclusion("capacity_unavailable", "The Provider has no declared capacity.");
  }
  if (!candidate.resourcesAvailable) {
    return exclusion("resources_unavailable", "The required resources are unavailable.");
  }
  if (!candidate.authorized) {
    return exclusion("not_authorized", "The Client Identity is not authorized for this Provider.");
  }
  if (input.purpose === "Execution" && !candidate.disclosureAllowed) {
    return exclusion("disclosure_not_allowed", "External disclosure is not approved.");
  }
  if (candidate.providerRevisionId !== input.preferredProviderRevisionId) {
    return exclusion(
      "lower_precedence",
      "A higher-precedence " + input.preferenceReason + " selected another Provider revision.",
    );
  }
  return null;
}

export function selectProvider(input: {
  capability: string;
  contractRevision: string;
  mediaType: string;
  candidates: ProviderCandidate[];
  runOverrideProviderRevisionId?: string;
  profileDefaultProviderRevisionId?: string;
  ownerDefaultProviderRevisionId?: string;
  platformDefaultProviderRevisionId: string;
  purpose?: "Execution" | "ResultReuse";
}): ProviderSelection {
  const preferred = preferredRevision(input);
  const missingPreferred: ProviderExclusion[] = input.candidates.some(
    (candidate) => candidate.providerRevisionId === preferred.providerRevisionId,
  ) ? [] : [{
    providerRevisionId: preferred.providerRevisionId,
    code: "provider_revision_not_found",
    message: "The explicitly selected Provider Revision is not present in the current Catalog Snapshot.",
  }];
  const exclusions = [...missingPreferred, ...input.candidates.flatMap((candidate) => {
    const exclusion = exclusionFor({
      candidate,
      capability: input.capability,
      contractRevision: input.contractRevision,
      mediaType: input.mediaType,
      preferredProviderRevisionId: preferred.providerRevisionId,
      preferenceReason: preferred.reason,
      purpose: input.purpose ?? "Execution",
    });
    return exclusion ? [exclusion] : [];
  })];
  const selected = input.candidates.find((candidate) =>
    candidate.providerRevisionId === preferred.providerRevisionId
    && !exclusions.some((exclusion) => exclusion.providerRevisionId === candidate.providerRevisionId)
  );
  if (!selected) throw new ProviderSelectionError(exclusions);
  return {
    providerId: selected.providerId,
    providerRevisionId: selected.providerRevisionId,
    bindingId: selected.bindingId,
    reason: preferred.reason,
    exclusions,
  };
}
