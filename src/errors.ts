/** Thrown for any malformed or over-limit input. Never thrown for "valid but unsupported". */
export class FormatError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(`${code}: ${message}`);
    this.name = "FormatError";
  }
}
