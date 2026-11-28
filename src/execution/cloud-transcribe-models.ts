/** Owner-selected cloud choices. These do not change the local Platform Default. */
export const cloudTranscribeModels = [
  { id: "microsoft/mai-transcribe-2", providerRevisionId: "019d0000-0000-7000-8000-000000000101", name: "MAI Transcribe 2", tag: "الافتراضي · أعلى جودة", note: "الخيار الأساسي للتفريغ السحابي", channel: "openrouter", format: "verbose_json" },
  { id: "mistralai/voxtral-small-transcribe-3-0", providerRevisionId: "019d0000-0000-7000-8000-000000000111", name: "Voxtral Small 3.0", tag: "بديل للجودة العالية", note: "بديل لـ MAI Transcribe 2", channel: "openrouter", format: "json" },
  { id: "elevenlabs/scribe-v2", providerRevisionId: "019d0000-0000-7000-8000-000000000121", name: "Scribe v2", tag: "بديل للجودة العالية", note: "بديل آخر لـ MAI Transcribe 2", channel: "openrouter", format: "verbose_json" },
  { id: "soniox/stt-async-v5", providerRevisionId: "019d0000-0000-7000-8000-000000000131", name: "Soniox async v5", tag: "قد يتفوّق في بعض الحالات", note: "يميل لكتابة المصطلحات الإنجليزية بالعربية", channel: "soniox", format: "json" },
  { id: "openai/gpt-transcribe", providerRevisionId: "019d0000-0000-7000-8000-000000000141", name: "GPT Transcribe", tag: "قد يتفوّق في بعض الحالات", note: "بديل لـ Soniox؛ يميل لكتابة المصطلحات الإنجليزية بالعربية", channel: "openrouter", format: "json" },
  { id: "openai/whisper-large-v3", providerRevisionId: "019d0000-0000-7000-8000-000000000151", name: "Whisper Large v3", tag: "اقتصادي · جودة أقل", note: "عندما تكون التكلفة أهم", channel: "openrouter", format: "verbose_json" },
] as const;
export type CloudTranscribeModel = typeof cloudTranscribeModels[number];
export const defaultCloudTranscribeModel = cloudTranscribeModels[0];
export const cloudTranscribeAdapterId = "cloud-transcribe";
export const cloudTranscribeAdapterRevision = "cloud-transcribe-adapter-v1";
export function cloudTranscribeModel(id: unknown): CloudTranscribeModel {
  const model = cloudTranscribeModels.find(model => model.id === id);
  if (!model)
    throw new Error("invalid_transcription_model");
  return model;
}
export function cloudModelForRevision(id: string): CloudTranscribeModel | undefined {
  return cloudTranscribeModels.find(model => model.providerRevisionId === id);
}
export function transcriptionOverride(input: {
  capability: string;
  transcription?: {
    mode: "local" | "cloud";
    modelId?: string;
  };
  profileRevisionId?: string;
  runOverride?: {
    providerRevisionId: string;
    settings: Record<string, unknown>;
  };
}): typeof input.runOverride {
  const choice = input.transcription;
  if (!choice)
    return input.runOverride;
  if (input.capability !== "Transcribe" || !["local", "cloud"].includes(choice.mode))
    throw new Error("invalid_transcription_selection");
  if (choice.mode === "local") {
    if (choice.modelId !== undefined || (input.runOverride && cloudModelForRevision(input.runOverride.providerRevisionId))) {
      throw new Error("invalid_transcription_selection");
    }
    return input.runOverride;
  }
  if (input.profileRevisionId || input.runOverride)
    throw new Error("invalid_transcription_selection");
  const model = choice.modelId === undefined ? defaultCloudTranscribeModel : cloudTranscribeModel(choice.modelId);
  return { providerRevisionId: model.providerRevisionId, settings: {} };
}
