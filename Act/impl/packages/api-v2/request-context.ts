/**
 * API v2 request context (D5) — the per-request, immutable actor/Space authority.
 *
 * The loopback API never keeps a "current actor". One HTTP request resolves exactly one credential
 * from **trusted configuration** (never from request JSON, never from the body's `actor` field),
 * freezes that actor + its Space grants, and builds a `TrustedPorts` set for that request alone.
 * Every repository method then reads the actor from that port set, so two concurrent requests with
 * different credentials cannot observe each other's identity. The long-lived executor
 * (`ControlHost`) keeps its own port set and is never mutated by a request.
 *
 * Transport trust (Host / Origin allowlists) is also decided here: both are fixed in the running
 * configuration, never learned from the request.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { AppError } from '../contracts/errors.ts';
import type {
  AuthenticatedActor, AuthorizationProof, AuthorizeInput, ProducerInput, TrustedPorts,
} from '../contracts/sql/e010-repository.ts';

export const API_REQUEST_CONTEXT_SCHEMA = 'pisa.api-request-context.v1';

/** `'*'` means every business action the repository consults; otherwise an exact action list. */
export const ALL_SPACE_ACTIONS = '*';
export type SpaceAction = string;

export interface SpaceGrant {
  readonly spaceId: string;
  /** Trusted authorization scope version ("portal facts") this credential was issued at. */
  readonly scopeVersion: number;
  /** Actions allowed in the Space. Omitted or `'*'` means every repository action. */
  readonly actions?: readonly SpaceAction[] | typeof ALL_SPACE_ACTIONS;
}

export interface ApiCredential {
  /** Non-secret label that may appear in the audit journal and evidence. */
  readonly credentialId: string;
  /** Raw bearer token from trusted configuration. Never logged, never returned, never serialized. */
  readonly token: string;
  /** Trusted actor this credential maps to. Request JSON cannot contribute to it. */
  readonly actorId: string;
  readonly grants: readonly SpaceGrant[];
}

export interface ApiActorConfig {
  readonly credentials: readonly ApiCredential[];
}

export interface ApiTransportTrustConfig {
  /** Exact `Host` header values or bare loopback host names (bare = any port). */
  readonly allowedHosts: readonly string[];
  /** Exact `Origin` values allowed when the header is present. */
  readonly allowedOrigins?: readonly string[];
  /** Explicit decision for a request with no `Origin` header (non-browser local client). */
  readonly allowMissingOrigin: boolean;
}

export interface ApiContextConfig extends ApiActorConfig, ApiTransportTrustConfig {}

export interface RequestContext {
  readonly schemaVersion: typeof API_REQUEST_CONTEXT_SCHEMA;
  /** Transport correlation id (not the `input.v2` requestId). */
  readonly requestId: string;
  readonly actor: AuthenticatedActor;
  readonly credentialId: string;
  readonly grants: readonly SpaceGrant[];
  readonly receivedAt: string;
}

export interface TransportTrust {
  /** Normalized `Origin` header, or null when the client sent none. */
  readonly origin: string | null;
  readonly host: string;
}

const HOST_HEADER_RE = /^[a-z0-9.[\]:-]+$/i;
const LOOPBACK_HOSTNAMES: ReadonlySet<string> = new Set(['127.0.0.1', '::1', 'localhost']);
const MAX_TOKEN_CHARS = 512;
const MAX_ACTOR_CHARS = 128;
const MAX_SPACE_CHARS = 128;
const MAX_LABEL_CHARS = 96;

/** SHA-256 of the token: used for constant-time comparison and never for display. */
export function tokenDigest(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** Non-secret fingerprint for operator diagnostics (irreversible, truncated digest). */
export function credentialFingerprint(token: string): string {
  return `sha256:${tokenDigest(token).slice(0, 12)}`;
}

function digestBytes(digest: string): Buffer {
  return Buffer.from(digest, 'hex');
}

function sameDigest(left: string, right: string): boolean {
  const a = digestBytes(left);
  const b = digestBytes(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function boundedString(value: unknown, label: string, max: number): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > max) {
    throw new AppError('E_ENV_UNSUPPORTED', `api config: ${label} must be a non-empty bounded string`, {
      details: { reason: 'api-config', field: label },
    });
  }
  return value;
}

function assertSafeCount(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new AppError('E_ENV_UNSUPPORTED', `api config: ${label} must be a non-negative safe integer`, {
      details: { reason: 'api-config', field: label },
    });
  }
  return value;
}

/** Hostname of a `Host`/`Origin` authority, handling `[::1]:port` and bare IPv4. */
export function hostnameOf(authority: string): string {
  const value = authority.trim().toLowerCase();
  if (value.startsWith('[')) {
    const end = value.indexOf(']');
    return end === -1 ? value : value.slice(0, end + 1);
  }
  const colon = value.lastIndexOf(':');
  return colon === -1 ? value : value.slice(0, colon);
}

function isLoopbackHostname(hostname: string): boolean {
  if (LOOPBACK_HOSTNAMES.has(hostname)) return true;
  return /^127(\.\d{1,3}){3}$/.test(hostname);
}

function normalizeHostEntry(entry: unknown): string {
  const value = boundedString(entry, 'allowedHosts[]', 255).trim().toLowerCase();
  if (!HOST_HEADER_RE.test(value)) {
    throw new AppError('E_ENV_UNSUPPORTED', 'api config: allowedHosts entry has unsupported characters', {
      details: { reason: 'api-config', field: 'allowedHosts' },
    });
  }
  if (!isLoopbackHostname(hostnameOf(value))) {
    throw new AppError('E_ENV_UNSUPPORTED', 'api config: allowedHosts entries must be loopback only', {
      details: { reason: 'api-config', field: 'allowedHosts', value },
    });
  }
  return value;
}

function normalizeOriginEntry(entry: unknown): string {
  const raw = boundedString(entry, 'allowedOrigins[]', 255).trim();
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new AppError('E_ENV_UNSUPPORTED', 'api config: allowedOrigins entry is not a URL', {
      details: { reason: 'api-config', field: 'allowedOrigins' },
    });
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new AppError('E_ENV_UNSUPPORTED', 'api config: allowedOrigins entry must be http(s)', {
      details: { reason: 'api-config', field: 'allowedOrigins' },
    });
  }
  if (!isLoopbackHostname(parsed.hostname.toLowerCase())) {
    throw new AppError('E_ENV_UNSUPPORTED', 'api config: allowedOrigins entries must be loopback only', {
      details: { reason: 'api-config', field: 'allowedOrigins', value: raw },
    });
  }
  if (parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '' || parsed.username !== '' || parsed.password !== '') {
    throw new AppError('E_ENV_UNSUPPORTED', 'api config: allowedOrigins entry must be a bare origin', {
      details: { reason: 'api-config', field: 'allowedOrigins' },
    });
  }
  return parsed.origin.toLowerCase();
}

/**
 * Fail closed on a malformed credential/transport configuration before the socket is bound.
 * Duplicate credential ids or duplicate tokens are rejected: a token that maps to two actors
 * would make the actor depend on lookup order.
 */
export function assertApiContextConfig(config: ApiContextConfig): void {
  if (config === null || typeof config !== 'object') {
    throw new AppError('E_ENV_UNSUPPORTED', 'api config: missing', { details: { reason: 'api-config' } });
  }
  if (typeof config.allowMissingOrigin !== 'boolean') {
    throw new AppError('E_ENV_UNSUPPORTED', 'api config: allowMissingOrigin must be an explicit boolean', {
      details: { reason: 'api-config', field: 'allowMissingOrigin' },
    });
  }
  if (!Array.isArray(config.allowedHosts) || config.allowedHosts.length === 0) {
    throw new AppError('E_ENV_UNSUPPORTED', 'api config: allowedHosts must be a non-empty list', {
      details: { reason: 'api-config', field: 'allowedHosts' },
    });
  }
  const hosts = new Set<string>();
  for (const entry of config.allowedHosts) hosts.add(normalizeHostEntry(entry));
  const origins = new Set<string>();
  for (const entry of config.allowedOrigins ?? []) {
    const origin = normalizeOriginEntry(entry);
    if (origins.has(origin)) {
      throw new AppError('E_ENV_UNSUPPORTED', 'api config: duplicate allowedOrigins entry', {
        details: { reason: 'api-config', field: 'allowedOrigins', origin },
      });
    }
    origins.add(origin);
  }
  if (!Array.isArray(config.credentials) || config.credentials.length === 0) {
    throw new AppError('E_ENV_UNSUPPORTED', 'api config: at least one credential is required', {
      details: { reason: 'api-config', field: 'credentials' },
    });
  }
  const ids = new Set<string>();
  const tokens = new Set<string>();
  for (const credential of config.credentials) {
    const credentialId = boundedString(credential.credentialId, 'credentials[].credentialId', MAX_LABEL_CHARS);
    if (ids.has(credentialId)) {
      throw new AppError('E_ENV_UNSUPPORTED', 'api config: duplicate credentialId', {
        details: { reason: 'api-config', field: 'credentials', credentialId },
      });
    }
    ids.add(credentialId);
    const token = boundedString(credential.token, 'credentials[].token', MAX_TOKEN_CHARS);
    if (token.trim() !== token || /\s/.test(token)) {
      throw new AppError('E_ENV_UNSUPPORTED', 'api config: credential tokens must not contain whitespace', {
        details: { reason: 'api-config', field: 'credentials', credentialId },
      });
    }
    const digest = tokenDigest(token);
    if (tokens.has(digest)) {
      throw new AppError('E_ENV_UNSUPPORTED', 'api config: duplicate credential token', {
        details: { reason: 'api-config', field: 'credentials', credentialId },
      });
    }
    tokens.add(digest);
    boundedString(credential.actorId, 'credentials[].actorId', MAX_ACTOR_CHARS);
    if (!Array.isArray(credential.grants) || credential.grants.length === 0) {
      throw new AppError('E_ENV_UNSUPPORTED', 'api config: each credential needs at least one Space grant', {
        details: { reason: 'api-config', field: 'credentials', credentialId },
      });
    }
    const spaces = new Set<string>();
    for (const grant of credential.grants) {
      const spaceId = boundedString(grant.spaceId, 'grants[].spaceId', MAX_SPACE_CHARS);
      if (spaces.has(spaceId)) {
        throw new AppError('E_ENV_UNSUPPORTED', 'api config: duplicate Space grant on one credential', {
          details: { reason: 'api-config', field: 'grants', credentialId, spaceId },
        });
      }
      spaces.add(spaceId);
      assertSafeCount(grant.scopeVersion, 'grants[].scopeVersion');
      if (grant.actions !== undefined && grant.actions !== ALL_SPACE_ACTIONS) {
        if (!Array.isArray(grant.actions) || grant.actions.length === 0) {
          throw new AppError('E_ENV_UNSUPPORTED', 'api config: grant actions must be "*" or a non-empty list', {
            details: { reason: 'api-config', field: 'grants', credentialId, spaceId },
          });
        }
        const seen = new Set<string>();
        for (const action of grant.actions) {
          const value = boundedString(action, 'grants[].actions[]', MAX_LABEL_CHARS);
          if (seen.has(value)) {
            throw new AppError('E_ENV_UNSUPPORTED', 'api config: duplicate grant action', {
              details: { reason: 'api-config', field: 'grants', credentialId, spaceId, action: value },
            });
          }
          seen.add(value);
        }
      }
    }
  }
}

/**
 * Decide Host/Origin trust for one request. Both are fixed in the running configuration; a
 * request can only fail this check, never widen it.
 */
export function checkTransportTrust(
  config: ApiTransportTrustConfig,
  headers: { readonly host?: string | undefined; readonly origin?: string | undefined },
): TransportTrust {
  const hostHeader = typeof headers.host === 'string' ? headers.host.trim().toLowerCase() : '';
  if (hostHeader === '') {
    throw new AppError('E_FORBIDDEN', 'Host header is required', { details: { reason: 'host-missing' } });
  }
  const exact = hostHeader;
  const bare = hostnameOf(hostHeader);
  const allowed = config.allowedHosts.some(entry => {
    const normalized = entry.trim().toLowerCase();
    return normalized === exact || normalized === bare;
  });
  if (!allowed) {
    throw new AppError('E_FORBIDDEN', 'Host header is not in the allowlist', {
      details: { reason: 'host', host: exact },
    });
  }
  const originHeader = typeof headers.origin === 'string' ? headers.origin.trim() : '';
  if (originHeader === '') {
    if (config.allowMissingOrigin !== true) {
      throw new AppError('E_FORBIDDEN', 'Origin header is required by this configuration', {
        details: { reason: 'origin-missing' },
      });
    }
    return { origin: null, host: exact };
  }
  const allowedOrigins = config.allowedOrigins ?? [];
  const match = allowedOrigins.find(entry => entry.trim().toLowerCase() === originHeader.toLowerCase());
  if (match === undefined) {
    throw new AppError('E_FORBIDDEN', 'Origin is not in the allowlist', {
      details: { reason: 'origin', origin: originHeader },
    });
  }
  return { origin: originHeader.toLowerCase(), host: exact };
}

/** Parse `Authorization: Bearer <token>`; the scheme is exact, no fallback auth is accepted. */
export function parseBearerToken(header: string | undefined): string {
  if (typeof header !== 'string' || header.trim() === '') {
    throw new AppError('E_UNAUTHENTICATED', 'a bearer credential is required', { details: { reason: 'missing-credential' } });
  }
  const match = /^Bearer +([^\s]+)$/.exec(header.trim());
  if (match === null) {
    throw new AppError('E_UNAUTHENTICATED', 'authorization scheme must be Bearer', { details: { reason: 'credential-scheme' } });
  }
  return match[1]!;
}

/**
 * Resolve one credential to one immutable request context. The comparison is constant-time over
 * every configured credential (no early exit, no lookup by attacker-chosen key) and no failure
 * detail ever contains the presented or configured token.
 */
export function authenticateRequest(config: ApiActorConfig, input: {
  readonly authorization: string | undefined;
  readonly requestId: string;
  readonly receivedAt: string;
}): RequestContext {
  const token = parseBearerToken(input.authorization);
  const presented = tokenDigest(token);
  let matched: ApiCredential | undefined;
  for (const credential of config.credentials) {
    if (sameDigest(presented, tokenDigest(credential.token))) matched ??= credential;
  }
  if (matched === undefined) {
    throw new AppError('E_UNAUTHENTICATED', 'credential is not recognized', {
      details: { reason: 'unknown-credential', requestId: input.requestId },
    });
  }
  const actor: AuthenticatedActor = Object.freeze({ kind: 'human' as const, id: matched.actorId });
  const grants: readonly SpaceGrant[] = Object.freeze(matched.grants.map(grant => {
    const actions = grant.actions;
    return Object.freeze({
      spaceId: grant.spaceId,
      scopeVersion: grant.scopeVersion,
      ...(actions === undefined ? {} : {
        actions: typeof actions === 'string' ? ALL_SPACE_ACTIONS : Object.freeze([...actions]) as readonly string[],
      }),
    });
  }));
  return Object.freeze({
    schemaVersion: API_REQUEST_CONTEXT_SCHEMA,
    requestId: input.requestId,
    actor,
    credentialId: matched.credentialId,
    grants,
    receivedAt: input.receivedAt,
  });
}

/** The Space grant this context holds, or null. `#authorize` still decides every action. */
export function grantFor(context: RequestContext, spaceId: string): SpaceGrant | null {
  return context.grants.find(grant => grant.spaceId === spaceId) ?? null;
}

export function spacesOf(context: RequestContext): readonly string[] {
  return context.grants.map(grant => grant.spaceId);
}

/**
 * Trusted ports for exactly one request: the actor is fixed, Space/action authorization comes from
 * the configured grants, and producer powers are never granted to a request.
 */
export function portsForRequest(context: RequestContext): TrustedPorts {
  const actor = context.actor;
  return Object.freeze({
    authenticate(): AuthenticatedActor {
      return actor;
    },
    authorize(input: AuthorizeInput): AuthorizationProof {
      if (input.actor.id !== actor.id) return { allowed: false, scopeVersion: 0 };
      const grant = grantFor(context, input.spaceId);
      if (grant === null) return { allowed: false, scopeVersion: 0 };
      const actions = grant.actions;
      if (actions !== undefined && typeof actions !== 'string' && !actions.includes(input.action)) {
        return { allowed: false, scopeVersion: grant.scopeVersion };
      }
      return { allowed: true, scopeVersion: grant.scopeVersion };
    },
    authorizeProducer(_input: ProducerInput): AuthorizationProof {
      // A request never publishes trusted producer facts (seals, effect facts, option sets).
      return { allowed: false, scopeVersion: 0 };
    },
    trustedSystemRead(): boolean {
      // Explicitly false: a request scope may only read the operations its own actor created.
      return false;
    },
    // No `legacyArchive`: the minimal API serves /v1/inputs and /v1/operations only.
  });
}

/** Non-secret summary for the audit journal and evidence. */
export function describeRequestContext(context: RequestContext): Record<string, unknown> {
  return {
    schemaVersion: context.schemaVersion,
    requestId: context.requestId,
    actorId: context.actor.id,
    credentialId: context.credentialId,
    spaces: spacesOf(context),
    receivedAt: context.receivedAt,
  };
}
