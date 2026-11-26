/**
 * ID 生成（D21：落盘标识只用小写 ULID / sha256 digest）。
 * 时间来源必须是注入的 Clock；随机来源可注入，便于测试固定序列。
 */

import { randomBytes as nodeRandomBytes } from "node:crypto";
import type { Clock } from "./clock.ts";

const CROCKFORD = "0123456789abcdefghjkmnpqrstvwxyz";
const ULID_RE = /^[0-9a-hjkmnp-tv-z]{26}$/;
const DIGEST_RE = /^[0-9a-f]{64}$/;
const TIME_CHARS = 10;
const RANDOM_CHARS = 16;

export type RandomSource = (size: number) => Uint8Array;

function encodeTime(epochMs: number, length: number): string {
  if (!Number.isInteger(epochMs) || epochMs < 0) throw new RangeError("epochMs must be a non-negative integer");
  let value = epochMs;
  const out = new Array<string>(length);
  for (let i = length - 1; i >= 0; i -= 1) {
    out[i] = CROCKFORD[value % 32];
    value = Math.floor(value / 32);
  }
  if (value !== 0) throw new RangeError("ULID time does not fit in 10 chars");
  return out.join("");
}

function encodeRandom(bytes: Uint8Array, length: number): string {
  let out = "";
  for (let i = 0; i < length; i += 1) out += CROCKFORD[bytes[i] % 32];
  return out;
}

export function newUlid(clock: Clock, random: RandomSource = nodeRandomBytes): string {
  const time = encodeTime(clock.now(), TIME_CHARS);
  const randomPart = encodeRandom(random(RANDOM_CHARS), RANDOM_CHARS);
  return `${time}${randomPart}`.toLowerCase();
}

export function isUlid(value: string): boolean {
  return ULID_RE.test(value);
}

export function isDigest(value: string): boolean {
  return DIGEST_RE.test(value);
}

/** 确定性随机源，只在测试里用；生产默认走 crypto.randomBytes。 */
export function seededRandom(seed = 1): RandomSource {
  let state = seed >>> 0;
  return (size: number): Uint8Array => {
    const out = new Uint8Array(size);
    for (let i = 0; i < size; i += 1) {
      state ^= state << 13;
      state >>>= 0;
      state ^= state >>> 17;
      state ^= state << 5;
      state >>>= 0;
      out[i] = state & 0xff;
    }
    return out;
  };
}
