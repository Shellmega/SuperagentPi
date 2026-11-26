/**
 * 路径与文件名规则（D21）与发布用 rename（D22）。
 *
 * Windows 事实：NTFS 默认大小写不敏感、禁止 `:`、有保留名、长路径需注册表开关或 `\\?\` 前缀。
 * 本模块是唯一允许拼接落盘路径的地方；越界/保留名/非法字符一律 E_PATH_INVALID。
 */

import { constants as fsConstants, lstatSync, realpathSync } from "node:fs";
import { open, rename, rm } from "node:fs/promises";
import { isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { AppError } from "./errors.ts";
import type { Clock } from "./clock.ts";
import { newUlid } from "./ids.ts";

const DIGEST_RE = /^[0-9a-f]{64}$/;
const ULID_RE = /^[0-9a-hjkmnp-tv-z]{26}$/;
const INVALID_CHARS_RE = /[<>:"/\\|?*\u0000-\u001f]/;
const RESERVED_BASENAMES = new Set([
  "con",
  "prn",
  "aux",
  "nul",
  "com1",
  "com2",
  "com3",
  "com4",
  "com5",
  "com6",
  "com7",
  "com8",
  "com9",
  "lpt1",
  "lpt2",
  "lpt3",
  "lpt4",
  "lpt5",
  "lpt6",
  "lpt7",
  "lpt8",
  "lpt9",
]);

export interface PathRules {
  /** 显式覆盖长路径支持；未配置时保守启用扩展路径回退，不假设本机注册表值。 */
  readonly longPathsEnabled?: boolean;
}

export function longPathsEnabled(rules: PathRules = {}): boolean {
  if (rules.longPathsEnabled !== undefined) return rules.longPathsEnabled;
  const fromEnv = process.env.PI_SA_LONG_PATHS;
  if (fromEnv === "0") return false;
  if (fromEnv === "1") return true;
  return false;
}

export function isReservedBasename(name: string): boolean {
  const base = name.split(".")[0]?.toLowerCase() ?? "";
  return RESERVED_BASENAMES.has(base);
}

/** 单个路径段（目录名/文件名）的合法性：非空、非 . / ..、无非法字符、非保留名、不以空格/点结尾。 */
export function assertSafePathSegment(segment: string): void {
  if (segment.length === 0) {
    throw new AppError("E_PATH_INVALID", "empty path segment", { details: { segment } });
  }
  if (segment === "." || segment === "..") {
    throw new AppError("E_PATH_INVALID", `relative traversal segment is not allowed: ${segment}`, {
      details: { segment },
    });
  }
  if (INVALID_CHARS_RE.test(segment)) {
    throw new AppError("E_PATH_INVALID", `illegal character in path segment: ${segment}`, {
      details: { segment, reason: "illegal-character" },
    });
  }
  if (isReservedBasename(segment)) {
    throw new AppError("E_PATH_INVALID", `reserved Windows device name: ${segment}`, {
      details: { segment, reason: "reserved-name" },
    });
  }
  if (segment.endsWith(" ") || segment.endsWith(".")) {
    throw new AppError("E_PATH_INVALID", `path segment must not end with space or dot: ${segment}`, {
      details: { segment, reason: "trailing-space-or-dot" },
    });
  }
}

/**
 * 制品文件名：只允许小写 sha256 digest 或小写 ULID（D21）。
 * 逻辑 ID（形如 artifact:report:v3）不得作为文件名——`:` 被显式拒绝。
 */
export function assertArtifactFilename(name: string): void {
  if (name.includes(":")) {
    throw new AppError("E_PATH_INVALID", `logical id must not be used as a filename: ${name}`, {
      details: { name, reason: "logical-id-not-filename" },
    });
  }
  assertSafePathSegment(name);
  if (name !== name.toLowerCase()) {
    throw new AppError("E_PATH_INVALID", `artifact filename must be lowercase: ${name}`, {
      details: { name, reason: "case" },
    });
  }
  if (!DIGEST_RE.test(name) && !ULID_RE.test(name)) {
    throw new AppError("E_PATH_INVALID", `artifact filename must be a sha256 digest or ULID: ${name}`, {
      details: { name, reason: "shape" },
    });
  }
}

export function isArtifactFilename(name: string): boolean {
  try {
    assertArtifactFilename(name);
    return true;
  } catch {
    return false;
  }
}

/** 大小写折叠键：NTFS 不区分大小写，比较前必须折叠，避免两个 ID 互相覆盖。 */
export function caseFoldKey(name: string): string {
  return name.toLowerCase();
}

/** 拼出 `\\?\` 前缀（长路径回退）；已是前缀或相对路径时原样返回。 */
export function toExtendedPath(path: string): string {
  if (process.platform !== "win32") return path;
  if (path.startsWith("\\\\?\\")) return path;
  if (!isAbsolute(path)) return path;
  if (path.startsWith("\\\\")) return `\\\\?\\UNC\\${path.slice(2)}`;
  return `\\\\?\\${path}`;
}

/** 文件系统入口使用；未确认长路径支持时，240 字符起使用扩展路径。 */
export function resolveLongPath(path: string, rules: PathRules = {}): string {
  if (longPathsEnabled(rules)) return path;
  const absolute = resolve(path);
  return absolute.length >= 240 ? toExtendedPath(absolute) : path;
}

export function normalizeForCompare(path: string): string {
  // 扩展路径只是 I/O 表示；比较时还原，不能把前缀误判为目录重定向。
  const plain = path.startsWith("\\\\?\\UNC\\") ? `\\\\${path.slice(8)}` :
    path.startsWith("\\\\?\\") ? path.slice(4) : path;
  const absolute = resolve(plain);
  const normalized = absolute === parse(absolute).root ? absolute : absolute.replace(/[\\/]+$/, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

/**
 * 组件级文件系统访问。生产用 nodePathIo；测试可注入假实现，
 * 从而在没有创建重解析点权限的沙箱里也能验证拒绝逻辑。
 */
export interface PathComponentIo {
  lstat(path: string): { isSymbolicLink(): boolean };
  realpath(path: string): string;
}

export const nodePathIo: PathComponentIo = {
  lstat: (path) => lstatSync(path),
  realpath: (path) => realpathSync.native(path),
};

/**
 * 检查词法包含关系以及每个已存在的路径组件。W1 没有外部链接 manifest，故拒绝重解析路径。
 * 这是同账号开发配置下的检查，不是对抗并发恶意换链的 OS 隔离边界。
 */
export function assertInsideRoot(root: string, child: string, io: PathComponentIo = nodePathIo): void {
  const rootNorm = normalizeForCompare(root);
  const childNorm = normalizeForCompare(child);
  const rel = relative(rootNorm, childNorm);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new AppError("E_PATH_INVALID", `path escapes controlled root: ${child}`, { details: { root, child } });
  }
  const absolute = resolve(child);
  let current = parse(absolute).root;
  for (const part of absolute.slice(current.length).split(sep).filter(Boolean)) {
    current = join(current, part);
    try {
      const ioPath = resolveLongPath(current);
      const info = io.lstat(ioPath);
      if (info.isSymbolicLink() || normalizeForCompare(io.realpath(ioPath)) !== normalizeForCompare(current)) {
        throw new AppError("E_PATH_INVALID", `unregistered reparse/alias path: ${current}`, {
          details: { root, child, component: current, reason: "reparse-point" },
        });
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") break;
      throw error;
    }
  }
}

export function resolveInside(root: string, ...segments: string[]): string {
  for (const segment of segments) assertSafePathSegment(segment);
  const full = resolve(root, ...segments);
  assertInsideRoot(root, full);
  return full;
}

export interface RootClassification {
  readonly path: string;
  readonly onOneDrive: boolean;
  readonly onNetwork: boolean;
  readonly drive: string;
}

/** 运行根分类（W0 探针 6 / 停止条件）：OneDrive 同步目录与 UNC 网络盘都不可用。 */
export function classifyRoot(root: string): RootClassification {
  const absolute = resolve(root);
  const oneDriveEnv = process.env.OneDrive ?? process.env.OneDriveConsumer ?? process.env.OneDriveCommercial;
  const segments = absolute.split(/[\\/]+/).map((segment) => segment.toLowerCase());
  const onOneDrive =
    segments.includes("onedrive") ||
    (oneDriveEnv !== undefined && oneDriveEnv.length > 0 && normalizeForCompare(absolute).startsWith(normalizeForCompare(oneDriveEnv) + sep.toLowerCase()));
  const onNetwork = absolute.startsWith("\\\\");
  const drive = /^([a-zA-Z]:)/.exec(absolute)?.[1]?.toUpperCase() ?? (onNetwork ? "UNC" : "");
  return { path: absolute, onOneDrive, onNetwork, drive };
}

export interface RenameRetryOptions {
  /** 本次 I/O 的受控根；每次尝试都重新检查源与目标。 */
  readonly root: string;
  readonly clock: Clock;
  /** 每次失败后的等待毫秒数；默认 50/150/400（D22）。 */
  readonly delaysMs?: readonly number[];
  readonly attempts?: number;
}

export interface RenameRetryResult {
  readonly attempts: number;
  readonly waitedMs: number;
  readonly errors: readonly string[];
}

const RETRYABLE_RENAME_CODES = new Set(["EPERM", "EBUSY", "EACCES", "EMFILE", "ENFILE", "EAGAIN"]);

/**
 * D22：Windows 上目标被占用时 rename 返回 EPERM。有限重试；
 * 仍失败则抛 E_IO_TRANSIENT；配额、非法路径、环境错误分别分类，不借用额度码。
 */
export async function renameWithRetry(
  source: string,
  destination: string,
  options: RenameRetryOptions,
): Promise<RenameRetryResult> {
  const delays = options.delaysMs ?? [50, 150, 400];
  const maxAttempts = options.attempts ?? delays.length + 1;
  const errors: string[] = [];
  let waitedMs = 0;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    assertInsideRoot(options.root, source);
    assertInsideRoot(options.root, destination);
    try {
      await rename(resolveLongPath(source), resolveLongPath(destination));
      return { attempts: attempt, waitedMs, errors };
    } catch (cause) {
      const code = (cause as NodeJS.ErrnoException).code ?? "UNKNOWN";
      errors.push(code);
      if (!RETRYABLE_RENAME_CODES.has(code) || attempt === maxAttempts) {
        throw fileIoError(cause, { source, destination, attempts: attempt, errors });
      }
      const wait = delays[Math.min(attempt - 1, delays.length - 1)] ?? 0;
      waitedMs += wait;
      await options.clock.sleep(wait);
    }
  }
  /* c8 ignore next */
  throw new AppError("E_IO_TRANSIENT", "rename retry exhausted", {
    details: { source, destination, recoverable: true },
  });
}

/** 临时文件 → fsync → rename 覆盖（D22）。同一目录内建临时文件，避免跨卷 rename。 */
export async function publishFileAtomically(
  destination: string,
  data: Uint8Array,
  options: RenameRetryOptions,
): Promise<{ tempPath: string; rename: RenameRetryResult }> {
  assertInsideRoot(options.root, destination);
  const tempPath = `${destination}.tmp-${newUlid(options.clock)}`;
  assertInsideRoot(options.root, tempPath);
  let created = false;
  try {
    const handle = await open(resolveLongPath(tempPath), fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY);
    created = true;
    try {
      await handle.writeFile(data);
      await handle.sync();
    } finally {
      await handle.close();
    }
    const result = await renameWithRetry(tempPath, destination, options);
    return { tempPath, rename: result };
  } catch (cause) {
    // 仅清理本次创建的临时文件；不删除 EEXIST 指向的已有内容。
    if (created) {
      try { assertInsideRoot(options.root, tempPath); await removeQuietly(tempPath); } catch { /* 保留原始发布错误 */ }
    }
    throw cause instanceof AppError ? cause : fileIoError(cause, { destination, tempPath });
  }
}

/** 删除临时文件，失败不抛（清理路径）。 */
export async function removeQuietly(path: string): Promise<void> {
  try {
    await rm(resolveLongPath(path), { force: true });
  } catch {
    /* 清理失败不影响主流程 */
  }
}

/** Node 文件 I/O 错误的统一分类，供边界适配及回归测试复用。 */
export function fileIoError(cause: unknown, details: Record<string, unknown> = {}): AppError {
  const originalCode = cause && typeof cause === "object" && "code" in cause && typeof cause.code === "string" ? cause.code : "UNKNOWN";
  const transient = RETRYABLE_RENAME_CODES.has(originalCode);
  const code = transient ? "E_IO_TRANSIENT" :
    ["ENOSPC", "EDQUOT"].includes(originalCode) ? "E_QUOTA_EXCEEDED" :
    originalCode === "ENOENT" ? "E_NOT_FOUND" :
    ["ENAMETOOLONG", "EINVAL", "ENOTDIR"].includes(originalCode) ? "E_PATH_INVALID" :
    ["ENOSYS", "ENOTSUP", "EOPNOTSUPP", "ENODEV"].includes(originalCode) ? "E_ENV_UNSUPPORTED" : "E_INTERNAL";
  return new AppError(code, `file I/O failed: ${originalCode}`, {
    details: { ...details, originalCode, recoverable: transient }, cause,
  });
}

export { DIGEST_RE, ULID_RE, RESERVED_BASENAMES };
