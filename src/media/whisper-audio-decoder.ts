export const whisperAudioDecoderAsset = { id: "pyav", revision: "18.1.0" } as const;

export function whisperAudioDecoder(adapterId: string): typeof whisperAudioDecoderAsset | undefined {
  return adapterId === "faster-whisper-large-v3"
    ? whisperAudioDecoderAsset : undefined;
}
