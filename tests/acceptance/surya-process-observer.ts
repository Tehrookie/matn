// Acceptance observer only; runtime probes are not active OCR tasks.
export function suryaInferenceSocket(argv: string[]): string | undefined {
  if (argv[0] !== "/opt/surya-runtime/backend/llama-server") return undefined;
  const host = argv.indexOf("--host");
  const socket = host >= 0 ? argv[host + 1] : undefined;
  return socket?.endsWith("/inference.sock") ? socket : undefined;
}
export function isSuryaInferenceProcess(argv: string[]): boolean {
  return Boolean(suryaInferenceSocket(argv))
    || (argv.some(arg => arg.endsWith("/surya_pdf.py")) && argv.includes("ocr"));
}
