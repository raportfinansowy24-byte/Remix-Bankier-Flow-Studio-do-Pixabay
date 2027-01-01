import crypto from 'node:crypto';
import path from 'node:path';
import express from 'express';
import type { GeneratedScript } from '../src/types.ts';

export const OPERATOR_SESSION_COOKIE_NAME = 'bfs_operator_session';
export const OPERATOR_SESSION_TTL_SECONDS = 8 * 60 * 60; // 8 hours
export const ASSEMBLY_EXPORT_KEY_HEADER = 'x-generator-assembly-export-key';

const LOGIN_RATE_LIMIT_MAX_FAILURES = 5;
const LOGIN_RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000; // 15 minutes

const ALLOWED_EXPORT_EXTENSIONS = new Set([
  '.mp4',
  '.wav',
  '.mp3',
  '.m4a',
  '.ass',
  '.srt',
  '.vtt',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.zip',
]);

const JOB_ID_RE = /^[a-zA-Z0-9_-]{6,64}$/;
const EXPORT_FILENAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,180}$/;

const processRuntimeSecret = crypto.randomBytes(32).toString('hex');

const revokedSessionJtis = new Map<string, number>();
const failedLoginBuckets = new Map<string, { count: number; resetAtMs: number }>();

export type OperatorAuthMode = 'operator_session' | 'export_key';

export interface VerifiedOperatorSession {
  username: string;
  jti: string;
  iat: number;
  exp: number;
}

export interface OperatorAuthOptions {
  /** Override clock (ms) for deterministic unit tests. */
  nowMs?: () => number;
  /** Override cookie Secure flag; defaults to NODE_ENV === 'production'. */
  secureCookies?: boolean;
}

export function timingSafeEqualStrings(expected: string, provided: string): boolean {
  if (!expected || !provided) return false;
  const expectedHash = crypto.createHash('sha256').update(expected, 'utf8').digest();
  const providedHash = crypto.createHash('sha256').update(provided, 'utf8').digest();
  return crypto.timingSafeEqual(expectedHash, providedHash);
}

export function getOperatorUsername(): string {
  const configured = (process.env.OPERATOR_USERNAME || '').trim();
  return configured || 'operator';
}

export function getConfiguredOperatorPassword(): string {
  return (process.env.OPERATOR_PASSWORD || '').trim();
}

export function isOperatorAuthConfigured(): boolean {
  return Boolean(getConfiguredOperatorPassword());
}

export function getConfiguredAssemblyExportKey(): string {
  return (process.env.GENERATOR_ASSEMBLY_EXPORT_KEY || '').trim();
}

export function isAssemblyExportKeyConfigured(): boolean {
  return Boolean(getConfiguredAssemblyExportKey());
}

function getSessionSigningKey(): Buffer | null {
  const password = getConfiguredOperatorPassword();
  if (!password) return null;
  const username = getOperatorUsername();
  const envSecret = (process.env.OPERATOR_SESSION_SECRET || '').trim();
  const baseSecret = envSecret || processRuntimeSecret;
  return crypto
    .createHmac('sha256', baseSecret)
    .update(`bfs-operator-session-v1:${username}:${password}`, 'utf8')
    .digest();
}

function pruneRevokedJtis(nowMs: number): void {
  for (const [jti, expMs] of revokedSessionJtis.entries()) {
    if (expMs <= nowMs) {
      revokedSessionJtis.delete(jti);
    }
  }
}

function pruneLoginBuckets(nowMs: number): void {
  for (const [ip, bucket] of failedLoginBuckets.entries()) {
    if (bucket.resetAtMs <= nowMs) {
      failedLoginBuckets.delete(ip);
    }
  }
}

export function resetOperatorAuthStateForTests(): void {
  revokedSessionJtis.clear();
  failedLoginBuckets.clear();
}

export function revokeSessionJti(jti: string, expEpochSec: number, nowMs = Date.now()): void {
  if (!jti) return;
  pruneRevokedJtis(nowMs);
  revokedSessionJtis.set(jti, Math.max(expEpochSec * 1000, nowMs + 1000));
}

export function createOperatorSessionToken(
  username = getOperatorUsername(),
  nowMs = Date.now(),
): { token: string; session: VerifiedOperatorSession } | null {
  const signingKey = getSessionSigningKey();
  if (!signingKey) return null;

  const iat = Math.floor(nowMs / 1000);
  const exp = iat + OPERATOR_SESSION_TTL_SECONDS;
  const jti = crypto.randomBytes(18).toString('base64url');
  const session: VerifiedOperatorSession = { username, jti, iat, exp };

  const payloadB64 = Buffer.from(JSON.stringify(session), 'utf8').toString('base64url');
  const signatureB64 = crypto
    .createHmac('sha256', signingKey)
    .update(payloadB64, 'utf8')
    .digest('base64url');

  return {
    token: `${payloadB64}.${signatureB64}`,
    session,
  };
}

export function verifyOperatorSessionToken(
  rawToken: string | null | undefined,
  nowMs = Date.now(),
): VerifiedOperatorSession | null {
  if (!rawToken || typeof rawToken !== 'string') return null;
  const signingKey = getSessionSigningKey();
  if (!signingKey) return null;

  const parts = rawToken.split('.');
  if (parts.length !== 2) return null;
  const [payloadB64, providedSigB64] = parts;
  if (!payloadB64 || !providedSigB64) return null;
  if (!/^[A-Za-z0-9_-]+$/.test(payloadB64) || !/^[A-Za-z0-9_-]+$/.test(providedSigB64)) {
    return null;
  }

  const expectedSigB64 = crypto
    .createHmac('sha256', signingKey)
    .update(payloadB64, 'utf8')
    .digest('base64url');

  if (!timingSafeEqualStrings(expectedSigB64, providedSigB64)) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch {
    return null;
  }

  if (!parsed || typeof parsed !== 'object') return null;
  const candidate = parsed as Record<string, unknown>;
  const username = typeof candidate.username === 'string' ? candidate.username : '';
  const jti = typeof candidate.jti === 'string' ? candidate.jti : '';
  const iat = typeof candidate.iat === 'number' ? candidate.iat : NaN;
  const exp = typeof candidate.exp === 'number' ? candidate.exp : NaN;

  if (!username || !jti || !Number.isFinite(iat) || !Number.isFinite(exp)) return null;
  if (!timingSafeEqualStrings(getOperatorUsername(), username)) return null;

  const nowSec = Math.floor(nowMs / 1000);
  if (exp <= nowSec || iat > nowSec + 60) return null;

  pruneRevokedJtis(nowMs);
  if (revokedSessionJtis.has(jti)) return null;

  return { username, jti, iat, exp };
}

export function parseCookieHeader(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') return out;
  for (const part of cookieHeader.split(';')) {
    const eqIndex = part.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = part.slice(0, eqIndex).trim();
    const rawVal = part.slice(eqIndex + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(rawVal);
    } catch {
      out[key] = rawVal;
    }
  }
  return out;
}

function readBearerTokenFromRequest(req: express.Request): string | null {
  const raw = String(req.headers.authorization || '');
  const match = raw.match(/^\s*Bearer\s+(.+)\s*$/i);
  const token = match?.[1]?.trim() || '';
  return token || null;
}

export function readOperatorSessionFromRequest(
  req: express.Request,
  nowMs = Date.now(),
): VerifiedOperatorSession | null {
  const cookies = parseCookieHeader(req.headers.cookie);
  const cookieToken = cookies[OPERATOR_SESSION_COOKIE_NAME];
  const fromCookie = verifyOperatorSessionToken(cookieToken, nowMs);
  if (fromCookie) return fromCookie;

  const bearerToken = readBearerTokenFromRequest(req);
  if (bearerToken) {
    return verifyOperatorSessionToken(bearerToken, nowMs);
  }
  return null;
}

function shouldSetSecureCookie(options?: OperatorAuthOptions, req?: express.Request): boolean {
  if (typeof options?.secureCookies === 'boolean') return options.secureCookies;
  if (req?.secure) return true;
  const forwardedProto = String(req?.headers['x-forwarded-proto'] || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  if (forwardedProto === 'https') return true;
  return process.env.NODE_ENV === 'production';
}

export function buildSessionCookieHeader(
  token: string,
  maxAgeSeconds = OPERATOR_SESSION_TTL_SECONDS,
  options?: OperatorAuthOptions,
  req?: express.Request,
): string {
  const secure = shouldSetSecureCookie(options, req);
  const parts = [
    `${OPERATOR_SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    secure ? 'SameSite=None' : 'SameSite=Lax',
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
  ];
  if (secure) {
    parts.push('Secure', 'Partitioned');
  }
  return parts.join('; ');
}

export function buildClearSessionCookieHeader(
  options?: OperatorAuthOptions,
  req?: express.Request,
): string {
  return buildSessionCookieHeader('', 0, options, req);
}

function resolveClientIp(req: express.Request): string {
  const ip = (req.ip || req.socket?.remoteAddress || 'unknown').trim();
  return ip || 'unknown';
}

function checkLoginRateLimit(
  ip: string,
  nowMs: number,
): { allowed: true } | { allowed: false; retryAfterSec: number } {
  pruneLoginBuckets(nowMs);
  const bucket = failedLoginBuckets.get(ip);
  if (!bucket || bucket.resetAtMs <= nowMs) {
    return { allowed: true };
  }
  if (bucket.count >= LOGIN_RATE_LIMIT_MAX_FAILURES) {
    const retryAfterSec = Math.max(1, Math.ceil((bucket.resetAtMs - nowMs) / 1000));
    return { allowed: false, retryAfterSec };
  }
  return { allowed: true };
}

function recordLoginFailure(ip: string, nowMs: number): void {
  pruneLoginBuckets(nowMs);
  const existing = failedLoginBuckets.get(ip);
  if (!existing || existing.resetAtMs <= nowMs) {
    failedLoginBuckets.set(ip, {
      count: 1,
      resetAtMs: nowMs + LOGIN_RATE_LIMIT_WINDOW_MS,
    });
    return;
  }
  existing.count += 1;
}

function clearLoginFailures(ip: string): void {
  failedLoginBuckets.delete(ip);
}

function isSameOriginMutationAllowed(req: express.Request): boolean {
  const method = req.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    return true;
  }
  const secFetchSite = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
  if (secFetchSite === 'cross-site') {
    return false;
  }
  const origin = String(req.headers.origin || '').trim();
  if (!origin) {
    return true;
  }
  let originHost = '';
  try {
    originHost = new URL(origin).host.toLowerCase();
  } catch {
    return false;
  }
  const forwardedHost = String(req.headers['x-forwarded-host'] || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  const directHost = String(req.get('host') || '').trim().toLowerCase();
  return Boolean(
    originHost && ((forwardedHost && originHost === forwardedHost) || (directHost && originHost === directHost)),
  );
}

function readExportKeyHeader(req: express.Request): string | null {
  const raw = req.headers[ASSEMBLY_EXPORT_KEY_HEADER];
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed || null;
}

export function verifyAssemblyExportKeyRequest(
  req: express.Request,
): { ok: true } | { ok: false; statusCode: 401 | 503; error: string } {
  const configured = getConfiguredAssemblyExportKey();
  if (!configured) {
    return {
      ok: false,
      statusCode: 503,
      error: 'Eksport montażu jest niedostępny: brak konfiguracji klucza eksportu po stronie serwera.',
    };
  }
  const provided = readExportKeyHeader(req);
  if (!provided) {
    return {
      ok: false,
      statusCode: 401,
      error: 'Wymagany nagłówek eksportu montażu.',
    };
  }
  if (!timingSafeEqualStrings(configured, provided)) {
    return {
      ok: false,
      statusCode: 401,
      error: 'Nieprawidłowy klucz eksportu montażu.',
    };
  }
  return { ok: true };
}

export function validateStrictJobId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  if (!JOB_ID_RE.test(raw)) return null;
  return raw;
}

export function validateStrictExportFilename(
  rawFilename: unknown,
  rawOriginalUrl?: string,
): { ok: true; filename: string } | { ok: false; statusCode: 400 | 403; error: string } {
  if (typeof rawOriginalUrl === 'string') {
    const pathOnly = rawOriginalUrl.split('?')[0] || '';
    const lowerPath = pathOnly.toLowerCase();
    if (
      lowerPath.includes('%2e') ||
      lowerPath.includes('%2f') ||
      lowerPath.includes('%5c') ||
      lowerPath.includes('%00') ||
      lowerPath.includes('..') ||
      lowerPath.includes('\\')
    ) {
      return {
        ok: false,
        statusCode: 400,
        error: 'Nieprawidłowa nazwa pliku eksportu.',
      };
    }
    const marker = '/assembly/files/';
    const idx = pathOnly.indexOf(marker);
    if (idx !== -1) {
      const rest = pathOnly.slice(idx + marker.length);
      const segments = rest.split('/');
      if (segments.length !== 2) {
        return {
          ok: false,
          statusCode: 400,
          error: 'Nieprawidłowa ścieżka pliku eksportu.',
        };
      }
    }
  }

  if (typeof rawFilename !== 'string') {
    return {
      ok: false,
      statusCode: 400,
      error: 'Nieprawidłowa nazwa pliku eksportu.',
    };
  }

  if (
    rawFilename.includes('/') ||
    rawFilename.includes('\\') ||
    rawFilename.includes('..') ||
    rawFilename.includes('\0') ||
    rawFilename.toLowerCase().includes('%2e') ||
    rawFilename.toLowerCase().includes('%2f') ||
    rawFilename.toLowerCase().includes('%5c') ||
    !EXPORT_FILENAME_RE.test(rawFilename)
  ) {
    return {
      ok: false,
      statusCode: 400,
      error: 'Nieprawidłowa nazwa pliku eksportu.',
    };
  }

  const ext = path.extname(rawFilename).toLowerCase();
  if (!ALLOWED_EXPORT_EXTENSIONS.has(ext)) {
    return {
      ok: false,
      statusCode: 403,
      error: 'Ten typ pliku nie jest udostępniany przez eksport montażu.',
    };
  }

  return { ok: true, filename: rawFilename };
}

function sanitizeCaption(raw: unknown, maxLen = 2200): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

function sanitizeHashtags(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const result: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const cleaned = item.trim();
    if (!cleaned) continue;
    result.push(cleaned.slice(0, 80));
    if (result.length >= 30) break;
  }
  return result;
}

export function sanitizeSocialMetaAllowlist(raw: unknown): GeneratedScript['socialMeta'] | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;

  const rawTiktok = obj.tiktok && typeof obj.tiktok === 'object' && !Array.isArray(obj.tiktok)
    ? (obj.tiktok as Record<string, unknown>)
    : null;
  const rawYoutube =
    obj.youtubeShorts && typeof obj.youtubeShorts === 'object' && !Array.isArray(obj.youtubeShorts)
      ? (obj.youtubeShorts as Record<string, unknown>)
      : null;
  const rawInstagram =
    obj.instagramReels && typeof obj.instagramReels === 'object' && !Array.isArray(obj.instagramReels)
      ? (obj.instagramReels as Record<string, unknown>)
      : null;

  const hasTiktok = Boolean(rawTiktok && sanitizeCaption(rawTiktok.caption) !== null);
  const hasYoutube = Boolean(
    rawYoutube &&
      (sanitizeCaption(rawYoutube.title, 200) !== null ||
        sanitizeCaption(rawYoutube.caption) !== null),
  );
  const hasInstagram = Boolean(rawInstagram && sanitizeCaption(rawInstagram.caption) !== null);

  if (!hasTiktok && !hasYoutube && !hasInstagram) {
    return null;
  }

  return {
    tiktok: {
      caption: rawTiktok ? sanitizeCaption(rawTiktok.caption) ?? '' : '',
      hashtags: rawTiktok ? sanitizeHashtags(rawTiktok.hashtags) : [],
    },
    youtubeShorts: {
      title: rawYoutube ? sanitizeCaption(rawYoutube.title, 200) ?? '' : '',
      caption: rawYoutube ? sanitizeCaption(rawYoutube.caption) ?? '' : '',
      hashtags: rawYoutube ? sanitizeHashtags(rawYoutube.hashtags) : [],
    },
    instagramReels: {
      caption: rawInstagram ? sanitizeCaption(rawInstagram.caption) ?? '' : '',
      hashtags: rawInstagram ? sanitizeHashtags(rawInstagram.hashtags) : [],
    },
  };
}

export function extractSocialMetaFromShortMetadata(shortMetadata: unknown): unknown {
  if (!shortMetadata || typeof shortMetadata !== 'object' || Array.isArray(shortMetadata)) {
    return null;
  }
  const meta = shortMetadata as Record<string, unknown>;
  if (meta.publisherContext && typeof meta.publisherContext === 'object' && !Array.isArray(meta.publisherContext)) {
    const pubCtx = meta.publisherContext as Record<string, unknown>;
    if (pubCtx.socialMeta !== undefined) {
      return pubCtx.socialMeta;
    }
  }
  if (meta.socialMeta !== undefined) {
    return meta.socialMeta;
  }
  return null;
}

export function createOperatorAuthRouter(options?: OperatorAuthOptions): express.Router {
  const router = express.Router();
  const getNowMs = () => (options?.nowMs ? options.nowMs() : Date.now());

  router.get('/session', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!isOperatorAuthConfigured()) {
      res.status(503).json({
        configured: false,
        authenticated: false,
        error: 'Logowanie operatora nie jest skonfigurowane po stronie serwera.',
      });
      return;
    }
    const session = readOperatorSessionFromRequest(req, getNowMs());
    if (!session) {
      res.json({
        configured: true,
        authenticated: false,
      });
      return;
    }
    res.json({
      configured: true,
      authenticated: true,
      username: session.username,
      expiresAt: new Date(session.exp * 1000).toISOString(),
    });
  });

  router.post('/login', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const nowMs = getNowMs();
    if (!isSameOriginMutationAllowed(req)) {
      res.status(403).json({ error: 'Żądanie logowania z niedozwolonego źródła zostało odrzucone.' });
      return;
    }
    const configuredPassword = getConfiguredOperatorPassword();
    if (!configuredPassword) {
      res.status(503).json({
        error: 'Logowanie operatora nie jest skonfigurowane po stronie serwera (brak OPERATOR_PASSWORD).',
      });
      return;
    }

    const clientIp = resolveClientIp(req);
    const rateCheck = checkLoginRateLimit(clientIp, nowMs);
    if (!rateCheck.allowed) {
      res.setHeader('Retry-After', String(rateCheck.retryAfterSec));
      res.status(429).json({
        error: 'Zbyt wiele nieudanych prób logowania. Spróbuj ponownie za kilka minut.',
      });
      return;
    }

    const body = (req.body ?? {}) as { username?: unknown; password?: unknown };
    const providedUsername = typeof body.username === 'string' ? body.username.trim() : '';
    const providedPassword = typeof body.password === 'string' ? body.password : '';

    const expectedUsername = getOperatorUsername();
    const effectiveUsername = providedUsername || expectedUsername;
    const usernameOk = timingSafeEqualStrings(expectedUsername, effectiveUsername);
    const passwordOk = timingSafeEqualStrings(configuredPassword, providedPassword);

    if (!usernameOk || !passwordOk) {
      recordLoginFailure(clientIp, nowMs);
      res.status(401).json({
        error: 'Nieprawidłowy login lub hasło operatora.',
      });
      return;
    }

    clearLoginFailures(clientIp);
    const issued = createOperatorSessionToken(expectedUsername, nowMs);
    if (!issued) {
      res.status(503).json({
        error: 'Nie udało się utworzyć sesji operatora.',
      });
      return;
    }

    res.setHeader(
      'Set-Cookie',
      buildSessionCookieHeader(issued.token, OPERATOR_SESSION_TTL_SECONDS, options, req),
    );
    res.json({
      ok: true,
      authenticated: true,
      username: issued.session.username,
      expiresAt: new Date(issued.session.exp * 1000).toISOString(),
      // Also returned for in-memory Authorization Bearer fallback inside cross-site preview iframes
      // where browsers block third-party cookies; never stored in localStorage/sessionStorage.
      sessionToken: issued.token,
    });
  });

  router.post('/logout', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!isSameOriginMutationAllowed(req)) {
      res.status(403).json({ error: 'Żądanie wylogowania z niedozwolonego źródła zostało odrzucone.' });
      return;
    }
    const nowMs = getNowMs();
    const session = readOperatorSessionFromRequest(req, nowMs);
    if (session) {
      revokeSessionJti(session.jti, session.exp, nowMs);
    }
    res.setHeader('Set-Cookie', buildClearSessionCookieHeader(options, req));
    res.json({ ok: true, authenticated: false });
  });

  return router;
}

export function requireOperatorSession(options?: OperatorAuthOptions): express.RequestHandler {
  const getNowMs = () => (options?.nowMs ? options.nowMs() : Date.now());
  return (req, res, next) => {
    if (!isSameOriginMutationAllowed(req)) {
      res.status(403).json({
        error: 'Żądanie modyfikujące z niedozwolonego źródła zostało odrzucone.',
      });
      return;
    }
    if (!isOperatorAuthConfigured()) {
      res.status(503).json({
        error: 'Panel wymaga konfiguracji logowania operatora po stronie serwera.',
      });
      return;
    }
    const session = readOperatorSessionFromRequest(req, getNowMs());
    if (!session) {
      res.status(401).json({
        error: 'Sesja operatora wygasła lub nie jesteś zalogowany.',
        code: 'OPERATOR_AUTH_REQUIRED',
      });
      return;
    }
    res.locals.operatorSession = session;
    res.locals.authMode = 'operator_session' satisfies OperatorAuthMode;
    next();
  };
}

export function requireAssemblyExportKey(): express.RequestHandler {
  return (req, res, next) => {
    const check = verifyAssemblyExportKeyRequest(req);
    if (!check.ok) {
      res.status(check.statusCode).json({ error: check.error });
      return;
    }
    res.locals.authMode = 'export_key' satisfies OperatorAuthMode;
    next();
  };
}

export function requireAssemblyExportOrOperator(
  options?: OperatorAuthOptions,
): express.RequestHandler {
  const getNowMs = () => (options?.nowMs ? options.nowMs() : Date.now());
  return (req, res, next) => {
    const operatorConfigured = isOperatorAuthConfigured();
    const exportConfigured = isAssemblyExportKeyConfigured();

    if (operatorConfigured) {
      const session = readOperatorSessionFromRequest(req, getNowMs());
      if (session) {
        res.locals.operatorSession = session;
        res.locals.authMode = 'operator_session' satisfies OperatorAuthMode;
        next();
        return;
      }
    }

    const exportHeader = readExportKeyHeader(req);
    if (exportHeader !== null) {
      const check = verifyAssemblyExportKeyRequest(req);
      if (!check.ok) {
        res.status(check.statusCode).json({ error: check.error });
        return;
      }
      res.locals.authMode = 'export_key' satisfies OperatorAuthMode;
      next();
      return;
    }

    if (!operatorConfigured && !exportConfigured) {
      res.status(503).json({
        error: 'Dostęp do eksportu montażu nie jest skonfigurowany po stronie serwera.',
      });
      return;
    }

    res.status(401).json({
      error: 'Wymagana sesja operatora lub prawidłowy nagłówek eksportu montażu.',
    });
  };
}

/**
 * Centralized fail-closed gate mounted at `/api`.
 * Only explicitly allowlisted health, auth, machine-to-machine publisher, and
 * assembly export routes bypass the mandatory operator session check.
 */
export function createApiAuthGate(options?: OperatorAuthOptions): express.RequestHandler {
  const operatorGuard = requireOperatorSession(options);

  return (req, res, next) => {
    const method = req.method.toUpperCase();
    const subPath = req.path || '/';

    // 1. Public health check
    if ((method === 'GET' || method === 'HEAD') && subPath === '/health') {
      next();
      return;
    }

    // 2. Operator auth routes (handled by createOperatorAuthRouter)
    if (
      subPath === '/auth/session' ||
      subPath === '/auth/login' ||
      subPath === '/auth/logout'
    ) {
      next();
      return;
    }

    // 3. Machine-to-machine publisher endpoints (protected by requirePublisherApiKey)
    if (
      (method === 'GET' && subPath === '/publisher/shorts') ||
      (method === 'GET' && /^\/publisher\/shorts\/[^/]+\/download$/.test(subPath)) ||
      (method === 'POST' && /^\/publisher\/shorts\/[^/]+\/ack$/.test(subPath))
    ) {
      next();
      return;
    }

    // 4. Dedicated server-only socialMeta export (protected by requireAssemblyExportKey)
    if (
      (method === 'GET' || method === 'HEAD') &&
      /^\/assembly\/job\/[^/]+\/social-meta$/.test(subPath)
    ) {
      next();
      return;
    }

    // 5. Dual-auth assembly export routes (protected by requireAssemblyExportOrOperator)
    if (
      (method === 'GET' || method === 'HEAD') &&
      (/^\/assembly\/job\/[^/]+$/.test(subPath) ||
        /^\/assembly\/files\/[^/]+\/[^/]+$/.test(subPath))
    ) {
      next();
      return;
    }

    // 6. All other /api/* routes require a valid operator session cookie
    operatorGuard(req, res, next);
  };
}

export function createAssemblyJobHandler(deps: {
  inspectAssemblyJob: (jobId: string) => Promise<{ exists: boolean; [key: string]: unknown }>;
}): express.RequestHandler {
  return async (req, res) => {
    const jobId = validateStrictJobId(req.params.jobId);
    if (!jobId) {
      res.status(400).json({ error: 'Nieprawidłowy identyfikator sesji montażu (jobId).' });
      return;
    }
    try {
      const status = await deps.inspectAssemblyJob(jobId);
      if (!status.exists) {
        res.status(404).json({ error: 'Sesja montażu nie została znaleziona lub wygasła.' });
        return;
      }
      res.setHeader('Cache-Control', 'no-store');
      res.json(status);
    } catch {
      res.status(500).json({
        error: 'Nie udało się sprawdzić statusu plików montażu.',
      });
    }
  };
}

export function createAssemblyFileHandler(deps: {
  resolveJobExportFilePath: (jobId: string, filename: string) => string | null;
}): express.RequestHandler {
  return (req, res) => {
    const jobId = validateStrictJobId(req.params.jobId);
    if (!jobId) {
      res.status(400).json({ error: 'Nieprawidłowy identyfikator sesji montażu (jobId).' });
      return;
    }

    const fileCheck = validateStrictExportFilename(req.params.filename, req.originalUrl);
    if (!fileCheck.ok) {
      res.status(fileCheck.statusCode).json({ error: fileCheck.error });
      return;
    }

    const filePath = deps.resolveJobExportFilePath(jobId, fileCheck.filename);
    if (!filePath) {
      res.status(404).json({ error: 'Plik sesji montażu nie został znaleziony lub wygasł.' });
      return;
    }

    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');

    const safeDownloadName = path.basename(filePath);
    if (req.query.download === '1') {
      res.download(filePath, safeDownloadName, { dotfiles: 'deny' }, (err) => {
        if (err && !res.headersSent) {
          res.status(404).json({ error: 'Plik sesji montażu nie został znaleziony lub wygasł.' });
        }
      });
      return;
    }
    res.sendFile(filePath, { dotfiles: 'deny' }, (err) => {
      if (err && !res.headersSent) {
        res.status(404).json({ error: 'Plik sesji montażu nie został znaleziony lub wygasł.' });
      }
    });
  };
}

export function createAssemblySocialMetaHandler(deps: {
  readDiskSocialMeta: (jobId: string) => { exists: boolean; rawSocialMeta: unknown };
  readSupabaseSocialMeta: (jobId: string) => Promise<
    | { ok: true; found: boolean; socialMeta: unknown }
    | { ok: false; code: 'SUPABASE_UNCONFIGURED' | 'SUPABASE_ERROR' }
  >;
}): express.RequestHandler {
  return async (req, res) => {
    const jobId = validateStrictJobId(req.params.jobId);
    if (!jobId) {
      res.status(400).json({ error: 'Nieprawidłowy identyfikator sesji montażu (jobId).' });
      return;
    }

    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');

    const diskResult = deps.readDiskSocialMeta(jobId);
    if (diskResult.exists) {
      const sanitizedDisk = sanitizeSocialMetaAllowlist(diskResult.rawSocialMeta);
      if (sanitizedDisk) {
        res.json({
          ok: true,
          jobId,
          source: 'disk',
          socialMeta: sanitizedDisk,
        });
        return;
      }
    }

    const supaResult = await deps.readSupabaseSocialMeta(jobId);
    if (supaResult.ok && supaResult.found) {
      const sanitizedSupa = sanitizeSocialMetaAllowlist(supaResult.socialMeta);
      if (sanitizedSupa) {
        res.json({
          ok: true,
          jobId,
          source: 'supabase',
          socialMeta: sanitizedSupa,
        });
        return;
      }
      res.status(404).json({
        error: 'Dla tej sesji montażu nie zapisano metadanych socialMeta.',
      });
      return;
    }

    if (diskResult.exists) {
      res.status(404).json({
        error: 'Dla tej sesji montażu nie zapisano metadanych socialMeta.',
      });
      return;
    }

    if (!supaResult.ok && supaResult.code === 'SUPABASE_ERROR') {
      res.status(502).json({
        error: 'Nie udało się odczytać metadanych socialMeta z zaplecza danych.',
      });
      return;
    }

    res.status(404).json({
      error: 'Sesja montażu nie została znaleziona lub wygasła.',
    });
  };
}

/**
 * Wraps an async Express 4 handler so a rejected promise is forwarded to the
 * central API error handler via next(err) instead of becoming an unhandled
 * rejection that leaves the request hanging. Express 4 does not catch async
 * rejections itself; handlers without try/catch must use this wrapper.
 */
export function asyncHandler(
  fn: (req: express.Request, res: express.Response, next: express.NextFunction) => Promise<void>,
): express.RequestHandler {
  return (req, res, next) => {
    void fn(req, res, next).catch(next);
  };
}

/**
 * API error handler extracted from server.ts bootstrap (behaviour-preserving).
 * Sanitizes API errors (no path leaks, friendly 413/400 messages); non-API
 * errors are passed through with next(err).
 */
export function createApiErrorHandler(): express.ErrorRequestHandler {
  return (
    err: unknown,
    req: express.Request,
    res: express.Response,
    next: express.NextFunction,
  ) => {
    if (res.headersSent) {
      next(err);
      return;
    }
    if (req.path.startsWith('/api/') || req.path === '/api') {
      const errObj = err as { status?: unknown; statusCode?: unknown; type?: unknown };
      const status =
        typeof errObj?.status === 'number'
          ? errObj.status
          : typeof errObj?.statusCode === 'number'
          ? errObj.statusCode
          : 500;
      const rawMessage = err instanceof Error ? err.message : '';
      const leaksPath = /(?:^|[\s:'"])(?:\/[a-zA-Z0-9._-]+){2,}|[A-Za-z]:\\/.test(rawMessage);
      const message =
        errObj?.type === 'entity.too.large'
          ? 'Przesłane dane przekraczają dopuszczalny rozmiar żądania (5 MB).'
          : errObj?.type === 'entity.parse.failed'
          ? 'Przesłano nieprawidłowy format JSON w żądaniu API.'
          : status >= 500 || leaksPath
          ? 'Wewnętrzny błąd serwera API.'
          : rawMessage || 'Nie udało się obsłużyć żądania API.';
      res.status(status).json({ error: message });
      return;
    }
    next(err);
  };
}
