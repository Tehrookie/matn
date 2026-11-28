export class ExperimentError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "ExperimentError";
  }
}
