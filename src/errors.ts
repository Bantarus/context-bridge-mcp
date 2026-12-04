// ─── Errors ──────────────────────────────────────────────────────────────────
//
// Bridge code throws BridgeError; each front end maps it to its own shape
// (an MCP error code, or a CLI exit code). Keeping the MCP SDK out of this
// module lets the CLI start without loading it.

export type ErrorKind = "invalid_params" | "internal" | "not_found";

/**
 * Stable codes for the cases a caller acts on, so it never has to match
 * message text (which may be reworded). Absent on other errors.
 */
export type ErrorCode =
  | "bad_root"            // no ecosystem root given
  | "malformed_ecosystem" // ecosystem.json can't be parsed
  | "bad_cursor"          // not a timeline cursor
  | "unknown_repo"        // no such registered repo
  | "not_found"           // no such message in that mailbox
  | "ambiguous";          // an id prefix matches several messages

export class BridgeError extends Error {
  constructor(
    readonly kind: ErrorKind,
    message: string,
    readonly code?: ErrorCode
  ) {
    super(message);
    this.name = "BridgeError";
  }
}

export const invalidParams = (message: string, code?: ErrorCode) => new BridgeError("invalid_params", message, code);
export const internalError = (message: string, code?: ErrorCode) => new BridgeError("internal", message, code);

/** The stable code of a bridge error, or null. Works across bundled copies (no instanceof). */
export function bridgeErrorCode(err: unknown): ErrorCode | null {
  const e = err as { name?: unknown; code?: unknown } | null;
  return e && e.name === "BridgeError" && typeof e.code === "string" ? (e.code as ErrorCode) : null;
}
