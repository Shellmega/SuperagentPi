/**
 * 文本归一化与编码（D19/D20）。
 *
 * 规则：进入 digest 的文本一律 UTF-8 无 BOM + LF；读盘一律显式 utf8（fatal），
 * 不依赖系统 code page（本机 936/GBK）。任何“看起来是乱码”的问题先怀疑解码方式。
 */

import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { AppError } from "./errors.ts";
import { resolveLongPath } from "./paths.ts";

const BOM = "\uFEFF";

/** 去掉开头 BOM，把 CRLF / 单独 CR 统一为 LF。幂等。 */
export function normalizeText(input: string): string {
  let text = input;
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  if (text.includes("\r")) text = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  return text;
}

export function sha256Hex(data: string | Uint8Array): string {
  const hash = createHash("sha256");
  hash.update(data);
  return hash.digest("hex");
}

/** 对归一化后的 UTF-8 字节求 digest：CRLF/BOM 不改变结果。 */
export function textDigest(input: string): string {
  return sha256Hex(Buffer.from(normalizeText(input), "utf8"));
}

export function utf8Bytes(input: string): Buffer {
  return Buffer.from(normalizeText(input), "utf8");
}

export function hasBom(bytes: Uint8Array): boolean {
  return bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
}

export function hasCrlf(bytes: Uint8Array): boolean {
  for (let i = 1; i < bytes.length; i += 1) {
    if (bytes[i - 1] === 0x0d && bytes[i] === 0x0a) return true;
  }
  return false;
}

export function hasNul(bytes: Uint8Array): boolean {
  for (const byte of bytes) if (byte === 0) return true;
  return false;
}

/** 严格 UTF-8 解码；非法字节 / NUL 一律 E_ENCODING_INVALID。 */
export function decodeUtf8Strict(bytes: Uint8Array, label = "text"): string {
  if (hasNul(bytes)) {
    throw new AppError("E_ENCODING_INVALID", `${label} contains NUL byte`, {
      details: { label, bytes: bytes.length },
    });
  }
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch (cause) {
    throw new AppError("E_ENCODING_INVALID", `${label} is not valid UTF-8`, {
      details: { label, bytes: bytes.length },
      cause,
    });
  }
}

export interface ReadTextResult {
  /** 原始解码文本（可能含 BOM/CRLF）。 */
  readonly text: string;
  /** 归一化后的文本（无 BOM、仅 LF）。 */
  readonly normalized: string;
  readonly digest: string;
  readonly bytes: number;
}

export async function readTextFile(path: string): Promise<ReadTextResult> {
  const raw = await readFile(resolveLongPath(path));
  const text = decodeUtf8Strict(raw, path);
  const normalized = normalizeText(text);
  return { text, normalized, digest: sha256Hex(Buffer.from(normalized, "utf8")), bytes: raw.length };
}

/** 证据/制品写盘：归一化后以 UTF-8 无 BOM 写入，只含 LF。 */
export async function writeTextFile(path: string, text: string): Promise<{ bytes: number; digest: string }> {
  const normalized = normalizeText(text);
  const bytes = Buffer.from(normalized, "utf8");
  await writeFile(resolveLongPath(path), bytes);
  return { bytes: bytes.length, digest: sha256Hex(bytes) };
}

/** 断言一份已写出的字节流符合 D19：无 BOM、无 CR。 */
export function assertCanonicalTextBytes(bytes: Uint8Array, label: string): void {
  if (hasBom(bytes)) {
    throw new AppError("E_ENCODING_INVALID", `${label} has UTF-8 BOM`, { details: { label } });
  }
  if (hasCrlf(bytes) || bytes.includes(0x0d)) {
    throw new AppError("E_ENCODING_INVALID", `${label} contains CR (expected LF only)`, {
      details: { label },
    });
  }
}

/** 稳定 JSON：用于幂等摘要与证据排序，键按字典序。 */
export function stableJson(value: unknown): string {
  return JSON.stringify(sortDeep(value));
}

function sortDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortDeep);
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = Object.create(null);
    for (const key of Object.keys(record).sort()) sorted[key] = sortDeep(record[key]);
    return sorted;
  }
  return value;
}

export function jsonDigest(value: unknown): string {
  return sha256Hex(stableJson(value));
}

/** 归一化文本的字节长度（与 Array.from 的码点数区分，供预算计量用）。 */
export function utf8ByteLength(input: string): number {
  return Buffer.byteLength(normalizeText(input), "utf8");
}

export { BOM };
