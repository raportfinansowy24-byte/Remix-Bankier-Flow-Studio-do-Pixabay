import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import {
  ASSEMBLY_EXPORT_KEY_HEADER,
  OPERATOR_SESSION_COOKIE_NAME,
  OPERATOR_SESSION_TTL_SECONDS,
  createApiAuthGate,
  createAssemblyFileHandler,
  createAssemblyJobHandler,
  createAssemblySocialMetaHandler,
  createOperatorAuthRouter,
  createOperatorSessionToken,
  requireAssemblyExportKey,
  requireAssemblyExportOrOperator,
  resetOperatorAuthStateForTests,
  sanitizeSocialMetaAllowlist,
  timingSafeEqualStrings,
  validateStrictExportFilename,
  validateStrictJobId,
  verifyOperatorSessionToken,
} from '../server/operatorAuth.ts';
import {
  resolveJobExportFilePath,
  resolveJobFilePath,
} from '../server/videoAssembly.ts';
import { getLiveWsAvailability } from '../server/liveSecurity.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const REAL_ASSEMBLY_ROOT = path.join(REPO_ROOT, 'data', 'video-assembly');

const EXPECTED_CATALOG_SHA = 'ba0ae3bbeac20b0b9efdaf4090aa1b52d8704776a3640eaf435953d7cebfa352';
const EXPECTED_CTR_SHA = 'bdfdc490543ad0586d4f5e61d56a7d273c77c7cefeed7a877edaa9ca85448d27';

function sha256File(filePath: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function extractCookieValue(setCookie: string | null, name: string): string | null {
  if (!setCookie) return null;
  const firstPart = setCookie.split(';')[0] || '';
  const prefix = `${name}=`;
  if (!firstPart.startsWith(prefix)) return null;
  return firstPart.slice(prefix.length);
}

async function rawHttpGet(baseUrl: string, rawPath: string, headers: Record<string, string> = {}) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const parsed = new URL(baseUrl);
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: Number(parsed.port),
        path: rawPath,
        method: 'GET',
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

async function run(): Promise<void> {
  let passed = 0;
  const check = async (name: string, fn: () => void | Promise<void>) => {
    await fn();
    passed += 1;
    console.log(`PASS ${name}`);
  };

  const savedEnv = {
    OPERATOR_PASSWORD: process.env.OPERATOR_PASSWORD,
    OPERATOR_USERNAME: process.env.OPERATOR_USERNAME,
    GENERATOR_ASSEMBLY_EXPORT_KEY: process.env.GENERATOR_ASSEMBLY_EXPORT_KEY,
    PUBLISHER_API_KEY: process.env.PUBLISHER_API_KEY,
    ENABLE_LIVE_WS: process.env.ENABLE_LIVE_WS,
    NODE_ENV: process.env.NODE_ENV,
  };

  const testSuffix = crypto.randomBytes(5).toString('hex');
  const jobA = `test_job_a_${testSuffix}`;
  const jobB = `test_job_b_${testSuffix}`;
  const hadAssemblyRootBefore = fs.existsSync(REAL_ASSEMBLY_ROOT);
  const jobADir = path.join(REAL_ASSEMBLY_ROOT, jobA);
  const jobBDir = path.join(REAL_ASSEMBLY_ROOT, jobB);
  const outsideTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bfs-auth-outside-'));
  const outsideSecretFile = path.join(outsideTmpDir, 'secret.mp4');
  fs.writeFileSync(outsideSecretFile, 'outside-secret-content');

  // Fixture files in isolated test job folders (cleaned in finally)
  fs.mkdirSync(jobADir, { recursive: true });
  fs.mkdirSync(jobBDir, { recursive: true });
  fs.writeFileSync(path.join(jobADir, 'short-916-fixture.mp4'), 'fixture-mp4-a');
  fs.writeFileSync(path.join(jobADir, 'publisher-meta.json'), JSON.stringify({ secret: 'internal' }));
  fs.writeFileSync(path.join(jobBDir, 'short-916-other.mp4'), 'fixture-mp4-b');
  const symlinkPath = path.join(jobADir, 'escape-link.mp4');
  let symlinkCreated = false;
  try {
    fs.symlinkSync(outsideSecretFile, symlinkPath);
    symlinkCreated = true;
  } catch {
    // Some environments restrict symlinks; skip only symlink assertion if unsupported.
  }

  let fakeNowMs = 1_760_000_000_000;
  const authOptions = {
    nowMs: () => fakeNowMs,
    secureCookies: true,
  };

  const TEST_PASSWORD = `pw_${crypto.randomBytes(12).toString('hex')}`;
  const TEST_EXPORT_KEY = `exp_${crypto.randomBytes(16).toString('hex')}`;
  const TEST_PUBLISHER_KEY = `pub_${crypto.randomBytes(16).toString('hex')}`;

  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.get('/health', (_req, res) => res.json({ ok: true }));
  app.get('/api/health', (_req, res) => res.json({ ok: true }));
  app.use('/api/auth', createOperatorAuthRouter(authOptions));
  app.use('/api', createApiAuthGate(authOptions));

  // Simulated protected panel routes
  app.get('/api/news', (_req, res) => res.json({ ok: true, items: [] }));
  app.get('/api/publisher/status', (_req, res) => res.json({ ok: true }));
  app.get('/api/live/status', (_req, res) => {
    const avail = getLiveWsAvailability();
    res.json({ enabled: avail.enabled });
  });
  app.post('/api/live/token', (_req, res) => {
    const avail = getLiveWsAvailability();
    res.status(avail.statusCode).json({ code: avail.code, error: avail.reason });
  });
  app.post('/api/assembly/render', (req, res) => {
    const jobId = validateStrictJobId(req.body?.jobId);
    if (!jobId) {
      res.status(400).json({ error: 'Invalid jobId' });
      return;
    }
    res.status(400).json({ error: 'No clips' });
  });

  // Simulated machine-to-machine publisher route (keeps PUBLISHER_API_KEY check)
  app.get('/api/publisher/shorts', (req, res) => {
    const configured = (process.env.PUBLISHER_API_KEY || '').trim();
    if (!configured) {
      res.status(503).json({ error: 'missing publisher key' });
      return;
    }
    const m = String(req.headers.authorization || '').match(/^\s*Bearer\s+(.+)\s*$/i);
    if (!m || !timingSafeEqualStrings(configured, m[1].trim())) {
      res.status(401).json({ error: 'unauthorized publisher' });
      return;
    }
    res.json({ ok: true, shorts: [] });
  });

  const diskSocialFixtures: Record<string, unknown> = {
    [jobA]: {
      tiktok: { caption: 'TT caption', hashtags: ['#finanse', '#shorts'], extraEvilField: 'drop-me' },
      youtubeShorts: {
        title: 'YT title',
        caption: 'YT caption',
        hashtags: ['#yt'],
        nestedSecret: 'must-strip',
      },
      instagramReels: { caption: 'IG caption', hashtags: ['#ig'] },
      plan: { fullPrivatePlan: 'must-strip' },
      user: { email: 'operator@example.com' },
      offerDecisionSnapshot: { score: 95 },
      secret: 'top-secret',
    },
  };

  app.get(
    '/api/assembly/job/:jobId/social-meta',
    requireAssemblyExportKey(),
    createAssemblySocialMetaHandler({
      readDiskSocialMeta: (jobId) => {
        if (Object.prototype.hasOwnProperty.call(diskSocialFixtures, jobId)) {
          return { exists: true, rawSocialMeta: diskSocialFixtures[jobId] };
        }
        return { exists: false, rawSocialMeta: null };
      },
      readSupabaseSocialMeta: async (jobId) => {
        if (jobId === jobB) {
          return {
            ok: true,
            found: true,
            socialMeta: {
              tiktok: { caption: 'Supa TT', hashtags: ['#supa'] },
              rawPlan: 'strip-me',
            },
          };
        }
        return { ok: true, found: false, socialMeta: null };
      },
    }),
  );

  app.get(
    '/api/assembly/job/:jobId',
    requireAssemblyExportOrOperator(authOptions),
    createAssemblyJobHandler({
      inspectAssemblyJob: async (jobId) => {
        if (jobId === jobA) {
          return { jobId, exists: true, hasStockScenes: true };
        }
        return { jobId, exists: false };
      },
    }),
  );

  app.get(
    '/api/assembly/files/:jobId/:filename',
    requireAssemblyExportOrOperator(authOptions),
    createAssemblyFileHandler({ resolveJobExportFilePath }),
  );

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    // 1. Fail-closed when OPERATOR_PASSWORD and GENERATOR_ASSEMBLY_EXPORT_KEY are missing
    delete process.env.OPERATOR_PASSWORD;
    delete process.env.OPERATOR_USERNAME;
    delete process.env.GENERATOR_ASSEMBLY_EXPORT_KEY;
    process.env.PUBLISHER_API_KEY = TEST_PUBLISHER_KEY;
    process.env.ENABLE_LIVE_WS = 'false';
    resetOperatorAuthStateForTests();

    await check('public /health and /api/health remain accessible', async () => {
      const r1 = await fetch(`${baseUrl}/health`);
      const r2 = await fetch(`${baseUrl}/api/health`);
      assert.equal(r1.status, 200);
      assert.equal(r2.status, 200);
    });

    await check('missing OPERATOR_PASSWORD fails closed with 503 on session, login, and protected API', async () => {
      const sessionRes = await fetch(`${baseUrl}/api/auth/session`);
      assert.equal(sessionRes.status, 503);
      const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'operator', password: 'any' }),
      });
      assert.equal(loginRes.status, 503);
      const newsRes = await fetch(`${baseUrl}/api/news`);
      assert.equal(newsRes.status, 503);
      const socialRes = await fetch(`${baseUrl}/api/assembly/job/${jobA}/social-meta`);
      assert.equal(socialRes.status, 503);
    });

    // 2. Configure operator password + export key
    process.env.OPERATOR_PASSWORD = TEST_PASSWORD;
    process.env.OPERATOR_USERNAME = ''; // verify default username 'operator'
    process.env.GENERATOR_ASSEMBLY_EXPORT_KEY = TEST_EXPORT_KEY;
    resetOperatorAuthStateForTests();

    await check('protected routes reject unauthenticated requests with 401', async () => {
      assert.equal((await fetch(`${baseUrl}/api/news`)).status, 401);
      assert.equal((await fetch(`${baseUrl}/api/publisher/status`)).status, 401);
      assert.equal((await fetch(`${baseUrl}/api/live/status`)).status, 401);
      assert.equal((await fetch(`${baseUrl}/api/live/token`, { method: 'POST' })).status, 401);
      assert.equal(
        (
          await fetch(`${baseUrl}/api/assembly/render`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ jobId: jobA, clips: [] }),
          })
        ).status,
        401,
      );
    });

    await check('login rejects invalid password and rate-limits after 5 failures', async () => {
      for (let i = 0; i < 5; i += 1) {
        const res = await fetch(`${baseUrl}/api/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username: 'operator', password: 'wrong-password' }),
        });
        assert.equal(res.status, 401);
      }
      const blocked = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'operator', password: TEST_PASSWORD }),
      });
      assert.equal(blocked.status, 429);
      assert(blocked.headers.get('retry-after'));
      // Advance clock past 15-minute window
      fakeNowMs += 16 * 60 * 1000;
    });

    let validCookieHeader = '';
    let validToken = '';

    await check('valid login sets HttpOnly, SameSite=None, Secure, Partitioned, 8h cookie with default username', async () => {
      const res = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: TEST_PASSWORD }),
      });
      assert.equal(res.status, 200);
      const setCookie = res.headers.get('set-cookie');
      assert(setCookie);
      assert(setCookie.includes(`${OPERATOR_SESSION_COOKIE_NAME}=`));
      assert(/;\s*HttpOnly/i.test(setCookie));
      assert(/;\s*SameSite=None/i.test(setCookie));
      assert(/;\s*Secure/i.test(setCookie));
      assert(/;\s*Partitioned/i.test(setCookie));
      assert(setCookie.includes(`Max-Age=${OPERATOR_SESSION_TTL_SECONDS}`));
      const tokenVal = extractCookieValue(setCookie, OPERATOR_SESSION_COOKIE_NAME);
      assert(tokenVal);
      validToken = decodeURIComponent(tokenVal);
      validCookieHeader = `${OPERATOR_SESSION_COOKIE_NAME}=${tokenVal}`;
      const body = (await res.json()) as {
        authenticated: boolean;
        username: string;
        sessionToken?: string;
      };
      assert.equal(body.authenticated, true);
      assert.equal(body.username, 'operator');
      assert.equal(body.sessionToken, validToken);
    });

    await check('authenticated operator session unlocks UI API routes, keeps /live/token at 503, blocks cross-origin CSRF mutation', async () => {
      assert.equal(
        (await fetch(`${baseUrl}/api/news`, { headers: { Cookie: validCookieHeader } })).status,
        200,
      );
      assert.equal(
        (await fetch(`${baseUrl}/api/publisher/status`, { headers: { Cookie: validCookieHeader } })).status,
        200,
      );
      assert.equal(
        (await fetch(`${baseUrl}/api/live/status`, { headers: { Cookie: validCookieHeader } })).status,
        200,
      );
      const liveTokenRes = await fetch(`${baseUrl}/api/live/token`, {
        method: 'POST',
        headers: { Cookie: validCookieHeader },
      });
      assert.equal(liveTokenRes.status, 503);

      const csrfRes = await fetch(`${baseUrl}/api/assembly/render`, {
        method: 'POST',
        headers: {
          Cookie: validCookieHeader,
          Origin: 'https://evil.example.com',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ jobId: jobA, clips: [] }),
      });
      assert.equal(csrfRes.status, 403);

      const renderAuthOk = await fetch(`${baseUrl}/api/assembly/render`, {
        method: 'POST',
        headers: { Cookie: validCookieHeader, 'Content-Type': 'application/json' },
        body: JSON.stringify({ jobId: jobA, clips: [] }),
      });
      assert.equal(renderAuthOk.status, 400); // passed auth, failed validation (no clips)
    });

    await check('tampered HMAC signature and expired session token are rejected', async () => {
      const [payload, sig] = validToken.split('.');
      const tamperedSig = sig.slice(0, -1) + (sig.endsWith('A') ? 'B' : 'A');
      assert.equal(verifyOperatorSessionToken(`${payload}.${tamperedSig}`, fakeNowMs), null);
      const forgedRes = await fetch(`${baseUrl}/api/news`, {
        headers: { Cookie: `${OPERATOR_SESSION_COOKIE_NAME}=${encodeURIComponent(`${payload}.${tamperedSig}`)}` },
      });
      assert.equal(forgedRes.status, 401);

      const shortLived = createOperatorSessionToken('operator', fakeNowMs);
      assert(shortLived);
      assert(verifyOperatorSessionToken(shortLived.token, fakeNowMs) !== null);
      assert.equal(
        verifyOperatorSessionToken(shortLived.token, fakeNowMs + (OPERATOR_SESSION_TTL_SECONDS + 5) * 1000),
        null,
      );
    });

    await check('dual-auth assembly job & file endpoints enforce session OR header key (never query string)', async () => {
      // Unauthenticated -> 401
      assert.equal((await fetch(`${baseUrl}/api/assembly/job/${jobA}`)).status, 401);
      assert.equal(
        (await fetch(`${baseUrl}/api/assembly/files/${jobA}/short-916-fixture.mp4`)).status,
        401,
      );

      // Query string export key must be rejected
      assert.equal(
        (await fetch(`${baseUrl}/api/assembly/job/${jobA}?key=${TEST_EXPORT_KEY}`)).status,
        401,
      );
      assert.equal(
        (
          await fetch(
            `${baseUrl}/api/assembly/files/${jobA}/short-916-fixture.mp4?exportKey=${TEST_EXPORT_KEY}`,
          )
        ).status,
        401,
      );

      // Wrong header key -> 401 (and must not echo key value)
      const wrongRes = await fetch(`${baseUrl}/api/assembly/job/${jobA}`, {
        headers: { [ASSEMBLY_EXPORT_KEY_HEADER]: 'wrong-export-secret-xyz' },
      });
      assert.equal(wrongRes.status, 401);
      const wrongText = await wrongRes.text();
      assert(!wrongText.includes('wrong-export-secret-xyz'));

      // Valid operator cookie -> 200
      const opJobRes = await fetch(`${baseUrl}/api/assembly/job/${jobA}`, {
        headers: { Cookie: validCookieHeader },
      });
      assert.equal(opJobRes.status, 200);

      // Valid export key header -> 200
      const keyJobRes = await fetch(`${baseUrl}/api/assembly/job/${jobA}`, {
        headers: { [ASSEMBLY_EXPORT_KEY_HEADER]: TEST_EXPORT_KEY },
      });
      assert.equal(keyJobRes.status, 200);

      // Non-existent job -> 404
      assert.equal(
        (
          await fetch(`${baseUrl}/api/assembly/job/missing_job_999`, {
            headers: { [ASSEMBLY_EXPORT_KEY_HEADER]: TEST_EXPORT_KEY },
          })
        ).status,
        404,
      );

      // Valid file download via export key -> 200
      const fileRes = await fetch(`${baseUrl}/api/assembly/files/${jobA}/short-916-fixture.mp4`, {
        headers: { [ASSEMBLY_EXPORT_KEY_HEADER]: TEST_EXPORT_KEY },
      });
      assert.equal(fileRes.status, 200);
      assert.equal(await fileRes.text(), 'fixture-mp4-a');
    });

    await check('path traversal, cross-job, metadata .json, and symlink escapes are blocked without path leaks', async () => {
      const headers = { [ASSEMBLY_EXPORT_KEY_HEADER]: TEST_EXPORT_KEY };

      // Internal metadata .json must be blocked (403)
      const jsonRes = await fetch(`${baseUrl}/api/assembly/files/${jobA}/publisher-meta.json`, { headers });
      assert.equal(jsonRes.status, 403);
      const jsonText = await jsonRes.text();
      assert(!jsonText.includes(REPO_ROOT));
      assert(!jsonText.includes(REAL_ASSEMBLY_ROOT));

      // Encoded traversal -> 400
      const encTrav = await rawHttpGet(
        baseUrl,
        `/api/assembly/files/${jobA}/..%2f${jobB}%2fshort-916-other.mp4`,
        headers,
      );
      assert([400, 401, 404].includes(encTrav.status));
      assert(!encTrav.body.includes(REPO_ROOT));

      // Encoded backslash -> 400
      const bsTrav = await rawHttpGet(
        baseUrl,
        `/api/assembly/files/${jobA}/..%5c${jobB}%5cshort-916-other.mp4`,
        headers,
      );
      assert([400, 401, 404].includes(bsTrav.status));

      // Direct filename validator checks
      assert.equal(validateStrictExportFilename(`../${jobB}/short-916-other.mp4`).ok, false);
      assert.equal(validateStrictExportFilename('publisher-meta.json').ok, false);
      assert.equal(validateStrictExportFilename('short-916-fixture.mp4').ok, true);

      // Direct resolveJobFilePath rejects traversal instead of sanitizing
      assert.equal(resolveJobFilePath(jobA, `../${jobB}/short-916-other.mp4`), null);
      assert.equal(resolveJobFilePath(jobA, 'short-916-fixture.mp4') !== null, true);
      assert.equal(resolveJobExportFilePath(jobA, 'publisher-meta.json'), null);

      if (symlinkCreated) {
        assert.equal(resolveJobFilePath(jobA, 'escape-link.mp4'), null);
        const symRes = await fetch(`${baseUrl}/api/assembly/files/${jobA}/escape-link.mp4`, { headers });
        assert.equal(symRes.status, 404);
        assert(!(await symRes.text()).includes(outsideTmpDir));
      }
    });

    await check('socialMeta export endpoint requires export key header and returns strict allowlist only', async () => {
      // Cookie alone must NOT unlock server-only socialMeta endpoint
      assert.equal(
        (
          await fetch(`${baseUrl}/api/assembly/job/${jobA}/social-meta`, {
            headers: { Cookie: validCookieHeader },
          })
        ).status,
        401,
      );

      // Wrong key -> 401
      assert.equal(
        (
          await fetch(`${baseUrl}/api/assembly/job/${jobA}/social-meta`, {
            headers: { [ASSEMBLY_EXPORT_KEY_HEADER]: 'bad-key' },
          })
        ).status,
        401,
      );

      // Query string -> 401
      assert.equal(
        (await fetch(`${baseUrl}/api/assembly/job/${jobA}/social-meta?key=${TEST_EXPORT_KEY}`)).status,
        401,
      );

      // Valid key -> strict allowlist only (disk source)
      const resA = await fetch(`${baseUrl}/api/assembly/job/${jobA}/social-meta`, {
        headers: { [ASSEMBLY_EXPORT_KEY_HEADER]: TEST_EXPORT_KEY },
      });
      assert.equal(resA.status, 200);
      const bodyA = (await resA.json()) as { ok: boolean; source: string; socialMeta: Record<string, unknown> };
      assert.equal(bodyA.ok, true);
      assert.equal(bodyA.source, 'disk');
      assert.deepEqual(Object.keys(bodyA.socialMeta).sort(), ['instagramReels', 'tiktok', 'youtubeShorts']);
      assert.deepEqual(Object.keys(bodyA.socialMeta.tiktok as object).sort(), ['caption', 'hashtags']);
      assert.deepEqual(
        Object.keys(bodyA.socialMeta.youtubeShorts as object).sort(),
        ['caption', 'hashtags', 'title'],
      );
      assert.deepEqual(Object.keys(bodyA.socialMeta.instagramReels as object).sort(), ['caption', 'hashtags']);
      const serialized = JSON.stringify(bodyA);
      assert(!serialized.includes('must-strip'));
      assert(!serialized.includes('drop-me'));
      assert(!serialized.includes('top-secret'));
      assert(!serialized.includes('operator@example.com'));

      // Valid key -> Supabase fallback allowlist only
      const resB = await fetch(`${baseUrl}/api/assembly/job/${jobB}/social-meta`, {
        headers: { [ASSEMBLY_EXPORT_KEY_HEADER]: TEST_EXPORT_KEY },
      });
      assert.equal(resB.status, 200);
      const bodyB = (await resB.json()) as { source: string; socialMeta: Record<string, unknown> };
      assert.equal(bodyB.source, 'supabase');
      assert(!JSON.stringify(bodyB).includes('strip-me'));

      // Non-existent job -> 404
      assert.equal(
        (
          await fetch(`${baseUrl}/api/assembly/job/missing_job_888/social-meta`, {
            headers: { [ASSEMBLY_EXPORT_KEY_HEADER]: TEST_EXPORT_KEY },
          })
        ).status,
        404,
      );

      assert.equal(sanitizeSocialMetaAllowlist({ plan: 'only-plan' }), null);
    });

    await check('machine-to-machine /api/publisher/shorts remains governed by PUBLISHER_API_KEY', async () => {
      assert.equal((await fetch(`${baseUrl}/api/publisher/shorts`)).status, 401);
      assert.equal(
        (await fetch(`${baseUrl}/api/publisher/shorts`, { headers: { Cookie: validCookieHeader } })).status,
        401,
      );
      const okRes = await fetch(`${baseUrl}/api/publisher/shorts`, {
        headers: { Authorization: `Bearer ${TEST_PUBLISHER_KEY}` },
      });
      assert.equal(okRes.status, 200);
    });

    await check('invalid credentials (wrong username or wrong password) return 401 without Set-Cookie', async () => {
      resetOperatorAuthStateForTests();
      const prevUser = process.env.OPERATOR_USERNAME;
      process.env.OPERATOR_USERNAME = 'admin-op';
      try {
        // Default "operator" must fail when OPERATOR_USERNAME is customized
        const badUserRes = await fetch(`${baseUrl}/api/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username: 'operator', password: TEST_PASSWORD }),
        });
        assert.equal(badUserRes.status, 401);
        assert.equal(badUserRes.headers.get('set-cookie'), null);
        assert.equal(badUserRes.headers.get('cache-control'), 'no-store');

        // Valid custom username + wrong password must fail without issuing a cookie
        const badPwRes = await fetch(`${baseUrl}/api/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username: 'admin-op', password: 'not-the-password' }),
        });
        assert.equal(badPwRes.status, 401);
        assert.equal(badPwRes.headers.get('set-cookie'), null);

        // Missing password must fail with 401 without issuing a cookie
        const emptyPwRes = await fetch(`${baseUrl}/api/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username: 'admin-op', password: '' }),
        });
        assert.equal(emptyPwRes.status, 401);
        assert.equal(emptyPwRes.headers.get('set-cookie'), null);
      } finally {
        if (prevUser === undefined) delete process.env.OPERATOR_USERNAME;
        else process.env.OPERATOR_USERNAME = prevUser;
        resetOperatorAuthStateForTests();
      }
    });

    await check('/api/auth/session handles unauthenticated, valid, tampered, malformed, and expired sessions', async () => {
      // No cookie -> 200 authenticated:false with Cache-Control: no-store
      const noCookieRes = await fetch(`${baseUrl}/api/auth/session`);
      assert.equal(noCookieRes.status, 200);
      assert.equal(noCookieRes.headers.get('cache-control'), 'no-store');
      assert.deepEqual(await noCookieRes.json(), {
        configured: true,
        authenticated: false,
      });

      // Valid cookie -> 200 authenticated:true with username and ISO expiresAt
      const validSessRes = await fetch(`${baseUrl}/api/auth/session`, {
        headers: { Cookie: validCookieHeader },
      });
      assert.equal(validSessRes.status, 200);
      assert.equal(validSessRes.headers.get('cache-control'), 'no-store');
      const validSessBody = (await validSessRes.json()) as {
        configured: boolean;
        authenticated: boolean;
        username?: string;
        expiresAt?: string;
      };
      assert.equal(validSessBody.configured, true);
      assert.equal(validSessBody.authenticated, true);
      assert.equal(validSessBody.username, 'operator');
      assert(validSessBody.expiresAt && Number.isFinite(Date.parse(validSessBody.expiresAt)));

      // Malformed and tampered cookies -> 200 authenticated:false
      for (const badCookie of [
        `${OPERATOR_SESSION_COOKIE_NAME}=not-a-valid-token`,
        `${OPERATOR_SESSION_COOKIE_NAME}=bad.sig.extra`,
        `${OPERATOR_SESSION_COOKIE_NAME}=%E0%A4%A`,
        `unrelated_cookie=abc123`,
      ]) {
        const res = await fetch(`${baseUrl}/api/auth/session`, {
          headers: { Cookie: badCookie },
        });
        assert.equal(res.status, 200);
        assert.deepEqual(await res.json(), { configured: true, authenticated: false });
      }

      // Expired session over HTTP -> session returns authenticated:false and protected route returns 401
      const expToken = createOperatorSessionToken('operator', fakeNowMs);
      assert(expToken);
      const expCookie = `${OPERATOR_SESSION_COOKIE_NAME}=${encodeURIComponent(expToken.token)}`;
      const savedNow = fakeNowMs;
      fakeNowMs += (OPERATOR_SESSION_TTL_SECONDS + 1) * 1000;
      try {
        const expiredSessRes = await fetch(`${baseUrl}/api/auth/session`, {
          headers: { Cookie: expCookie },
        });
        assert.equal(expiredSessRes.status, 200);
        assert.deepEqual(await expiredSessRes.json(), { configured: true, authenticated: false });

        const expiredApiRes = await fetch(`${baseUrl}/api/news`, {
          headers: { Cookie: expCookie },
        });
        assert.equal(expiredApiRes.status, 401);
        const expiredApiBody = (await expiredApiRes.json()) as { code?: string };
        assert.equal(expiredApiBody.code, 'OPERATOR_AUTH_REQUIRED');
      } finally {
        fakeNowMs = savedNow;
      }
    });

    await check('/api/auth/logout enforces CSRF, clears cookies safely, revokes server-side, and is idempotent', async () => {
      // Cross-origin CSRF logout must be rejected with 403 and must NOT revoke the active session
      const csrfLogout = await fetch(`${baseUrl}/api/auth/logout`, {
        method: 'POST',
        headers: {
          Cookie: validCookieHeader,
          Origin: 'https://evil.example.com',
        },
      });
      assert.equal(csrfLogout.status, 403);
      assert.equal(csrfLogout.headers.get('cache-control'), 'no-store');
      assert.equal(
        (await fetch(`${baseUrl}/api/auth/session`, { headers: { Cookie: validCookieHeader } }))
          .status,
        200,
      );
      const stillValidBody = (await (
        await fetch(`${baseUrl}/api/auth/session`, { headers: { Cookie: validCookieHeader } })
      ).json()) as { authenticated: boolean };
      assert.equal(stillValidBody.authenticated, true);

      // Logout without cookie / with malformed cookie safely returns 200 and clears cookie
      for (const headers of [
        {} as Record<string, string>,
        { Cookie: `${OPERATOR_SESSION_COOKIE_NAME}=malformed.token` },
      ]) {
        const anonLogout = await fetch(`${baseUrl}/api/auth/logout`, { method: 'POST', headers });
        assert.equal(anonLogout.status, 200);
        assert.equal(anonLogout.headers.get('cache-control'), 'no-store');
        const cleared = anonLogout.headers.get('set-cookie') || '';
        assert(cleared.includes('Max-Age=0'));
        assert(/;\s*HttpOnly/i.test(cleared));
        assert(/;\s*SameSite=None/i.test(cleared));
        assert(/;\s*Secure/i.test(cleared));
        assert(/;\s*Partitioned/i.test(cleared));
        assert.deepEqual(await anonLogout.json(), { ok: true, authenticated: false });
      }

      // Valid logout revokes the token server-side
      const logoutRes = await fetch(`${baseUrl}/api/auth/logout`, {
        method: 'POST',
        headers: { Cookie: validCookieHeader },
      });
      assert.equal(logoutRes.status, 200);
      assert.equal(logoutRes.headers.get('cache-control'), 'no-store');
      const clearCookie = logoutRes.headers.get('set-cookie') || '';
      assert(clearCookie.includes('Max-Age=0'));
      assert(/;\s*HttpOnly/i.test(clearCookie));
      assert(/;\s*SameSite=None/i.test(clearCookie));
      assert(/;\s*Secure/i.test(clearCookie));
      assert(/;\s*Partitioned/i.test(clearCookie));

      // Replaying the revoked token must fail immediately on API and /api/auth/session
      assert.equal(
        (await fetch(`${baseUrl}/api/news`, { headers: { Cookie: validCookieHeader } })).status,
        401,
      );
      assert.equal(
        (await fetch(`${baseUrl}/api/news`, { headers: { Authorization: `Bearer ${validToken}` } }))
          .status,
        401,
      );
      const sessRes = await fetch(`${baseUrl}/api/auth/session`, {
        headers: { Cookie: validCookieHeader },
      });
      assert.equal(sessRes.status, 200);
      const sessBody = (await sessRes.json()) as { authenticated: boolean };
      assert.equal(sessBody.authenticated, false);

      // Second logout with already-revoked cookie is safely idempotent
      const secondLogout = await fetch(`${baseUrl}/api/auth/logout`, {
        method: 'POST',
        headers: { Cookie: validCookieHeader },
      });
      assert.equal(secondLogout.status, 200);
      assert.deepEqual(await secondLogout.json(), { ok: true, authenticated: false });
    });

    await check('Bearer operator sessionToken works without cookies in strict iframes, enforces isolation, and auto-detects HTTPS proxy cookies', async () => {
      // Login again to get fresh token
      const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: TEST_PASSWORD }),
      });
      assert.equal(loginRes.status, 200);
      const loginData = (await loginRes.json()) as { sessionToken: string };
      assert(loginData.sessionToken);

      // Works with Bearer only (no Cookie header)
      assert.equal(
        (
          await fetch(`${baseUrl}/api/news`, {
            headers: { Authorization: `Bearer ${loginData.sessionToken}` },
          })
        ).status,
        200,
      );
      assert.equal(
        (
          await fetch(`${baseUrl}/api/assembly/job/${jobA}`, {
            headers: { Authorization: `Bearer ${loginData.sessionToken}` },
          })
        ).status,
        200,
      );

      // Operator Bearer must NOT unlock machine-to-machine or server-only routes
      assert.equal(
        (
          await fetch(`${baseUrl}/api/publisher/shorts`, {
            headers: { Authorization: `Bearer ${loginData.sessionToken}` },
          })
        ).status,
        401,
      );
      assert.equal(
        (
          await fetch(`${baseUrl}/api/assembly/job/${jobA}/social-meta`, {
            headers: { Authorization: `Bearer ${loginData.sessionToken}` },
          })
        ).status,
        401,
      );

      // PUBLISHER_API_KEY must NOT unlock operator routes
      assert.equal(
        (
          await fetch(`${baseUrl}/api/news`, {
            headers: { Authorization: `Bearer ${TEST_PUBLISHER_KEY}` },
          })
        ).status,
        401,
      );

      // Logout with Bearer revokes session server-side
      const bearerLogout = await fetch(`${baseUrl}/api/auth/logout`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${loginData.sessionToken}` },
      });
      assert.equal(bearerLogout.status, 200);
      assert.equal(
        (
          await fetch(`${baseUrl}/api/news`, {
            headers: { Authorization: `Bearer ${loginData.sessionToken}` },
          })
        ).status,
        401,
      );

      // Auto-detection via x-forwarded-proto=https vs plain HTTP without secureCookies override
      const prevNodeEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = 'development';
      const proxyApp = express();
      proxyApp.set('trust proxy', 1);
      proxyApp.use(express.json());
      proxyApp.use('/api/auth', createOperatorAuthRouter({ nowMs: () => fakeNowMs }));
      const proxyServer = http.createServer(proxyApp);
      await new Promise<void>((resolve) => proxyServer.listen(0, '127.0.0.1', resolve));
      const proxyAddr = proxyServer.address();
      assert(proxyAddr && typeof proxyAddr === 'object');
      const proxyBaseUrl = `http://127.0.0.1:${proxyAddr.port}`;
      try {
        const httpsProxyRes = await fetch(`${proxyBaseUrl}/api/auth/login`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-forwarded-proto': 'https',
          },
          body: JSON.stringify({ password: TEST_PASSWORD }),
        });
        assert.equal(httpsProxyRes.status, 200);
        const httpsCookie = httpsProxyRes.headers.get('set-cookie') || '';
        assert(/;\s*SameSite=None/i.test(httpsCookie));
        assert(/;\s*Secure/i.test(httpsCookie));
        assert(/;\s*Partitioned/i.test(httpsCookie));

        const plainHttpRes = await fetch(`${proxyBaseUrl}/api/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ password: TEST_PASSWORD }),
        });
        assert.equal(plainHttpRes.status, 200);
        const httpCookie = plainHttpRes.headers.get('set-cookie') || '';
        assert(/;\s*SameSite=Lax/i.test(httpCookie));
        assert(!/;\s*Secure/i.test(httpCookie));
      } finally {
        await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
        if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = prevNodeEnv;
      }
    });

    await check('tracked catalog and CTR data files remain unmodified', () => {
      assert.equal(
        sha256File(path.join(REPO_ROOT, 'data', 'unified-offer-catalog.json')),
        EXPECTED_CATALOG_SHA,
      );
      assert.equal(
        sha256File(path.join(REPO_ROOT, 'data', 'affiliate-ctr.json')),
        EXPECTED_CTR_SHA,
      );
    });

    console.log(`\nALL ${passed} operator-auth & secure-export checks passed.`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(jobADir, { recursive: true, force: true });
    fs.rmSync(jobBDir, { recursive: true, force: true });
    fs.rmSync(outsideTmpDir, { recursive: true, force: true });
    if (!hadAssemblyRootBefore && fs.existsSync(REAL_ASSEMBLY_ROOT)) {
      const remaining = fs.readdirSync(REAL_ASSEMBLY_ROOT);
      if (remaining.length === 0) {
        fs.rmdirSync(REAL_ASSEMBLY_ROOT);
      }
    }
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    resetOperatorAuthStateForTests();
  }
}

run().catch((err) => {
  console.error('FAILED:', err);
  process.exit(1);
});
