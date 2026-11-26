import { createHash } from "node:crypto";

/** 稳定的 sha256 hex（小写），pi-adapter 内部的摘要助手。 */
export function shasum(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}
