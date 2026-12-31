import express from 'express';
import cors from 'cors';
import rateLimit from 'express-rate-limit';
import multer from 'multer';
import AdmZip from 'adm-zip';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import dns from 'node:dns';
import { fileURLToPath } from 'node:url';
import { Agent, fetch as undiciFetch } from 'undici';
import { lookupCurseForgeFile, lookupModrinthVersion } from './platform-api.js';

// Resolve platform-ids.json from same directory as this file (works in both tsx dev and compiled dist/)
const MODPACK_IDS_PATH = new URL('./platform-ids.json', import.meta.url).pathname;

type ModpackIds = Record<string, { curseforge: number | null; modrinth: string | null }>;

const DUMPS_DIR = path.resolve(process.env.DUMPS_DIR ?? './dumps');
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN ?? '*';

function loadAuthToken(): string {
  if (process.env.AUTH_TOKEN) return process.env.AUTH_TOKEN;
  const file = process.env.AUTH_TOKEN_FILE ?? '/run/secrets/dumpviewer_token';
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch {
    return '';
  }
}

const AUTH_TOKEN = loadAuthToken();
const KEYS_DIR = path.join(DUMPS_DIR, 'keys');

function loadOrGenerateKeyPair(): { publicKey: crypto.KeyObject; privateKey: crypto.KeyObject } {
  const pubPath = path.join(KEYS_DIR, 'delete_public.pem');
  const privPath = path.join(KEYS_DIR, 'delete_private.pem');
  if (fs.existsSync(pubPath) && fs.existsSync(privPath)) {
    return {
      publicKey: crypto.createPublicKey(fs.readFileSync(pubPath, 'utf8')),
      privateKey: crypto.createPrivateKey(fs.readFileSync(privPath, 'utf8')),
    };
  }
  const { publicKey: pub, privateKey: priv } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  fs.mkdirSync(KEYS_DIR, { recursive: true });
  fs.writeFileSync(pubPath, pub, { mode: 0o644 });
  fs.writeFileSync(privPath, priv, { mode: 0o600 });
  return { publicKey: crypto.createPublicKey(pub), privateKey: crypto.createPrivateKey(priv) };
}

const { publicKey: DELETE_PUBLIC_KEY, privateKey: DELETE_PRIVATE_KEY } = loadOrGenerateKeyPair();

export function generateDeleteKey(id: string): string {
  const encrypted = crypto.privateEncrypt(
    { key: DELETE_PRIVATE_KEY, padding: crypto.constants.RSA_PKCS1_PADDING },
    Buffer.from(id, 'utf-8'),
  );
  return encrypted.toString('base64url');
}

export function resolveDeleteKey(key: string): string | null {
  try {
    const decrypted = crypto.publicDecrypt(
      { key: DELETE_PUBLIC_KEY, padding: crypto.constants.RSA_PKCS1_PADDING },
      Buffer.from(key, 'base64url'),
    );
    const id = decrypted.toString('utf-8');
    return isValidId(id) ? id : null;
  } catch {
    return null;
  }
}

const ONE_YEAR_SECS = 365 * 24 * 60 * 60;
const ONE_YEAR_MS = ONE_YEAR_SECS * 1000;

// Max sizes
const MAX_UPLOAD_BYTES = 512 * 1024 * 1024; // 512 MB
const MAX_MANIFEST_ENTRY_BYTES = 10 * 1024 * 1024; // 10 MB for manifest.json
const MAX_OVERRIDE_ENTRY_BYTES = 64 * 1024 * 1024; // 64 MB per modpack override entry

// UUID v4 regex (Java lowercase output: 550e8400-e29b-41d4-a716-446655440000)
const UUID_V4_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

// Optional display metadata stored alongside a dump
const MAX_DUMP_NAME_CHARS = 256;
const MAX_DUMP_LINK_CHARS = 2048;

// C0/C1 control characters (newlines would break the single-line table cell)
// plus bidi-override and zero-width characters (cheap anti-spoofing for a
// label rendered next to a UUID).
const FORBIDDEN_NAME_CHARS = /[\u0000-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\ufeff]/;

// Helper: read a positive integer from the environment, with a default
function envInt(name: string, fallback: number): number {
  const parsed = parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

// Delay before answering a failed auth attempt — caps token-guessing throughput
const AUTH_FAIL_DELAY_MS = envInt('AUTH_FAIL_DELAY_MS', 500);

// Rate limiter for POST endpoints: max 10 requests per 10s (avg 1/sec)
const uploadLimiter = rateLimit({ windowMs: 10_000, limit: 10, standardHeaders: true, legacyHeaders: false });

// Separate bucket for the auth-free delete-by-key routes so delete traffic
// can't starve uploads (and vice versa)
const deleteLimiter = rateLimit({ windowMs: 10_000, limit: 10, standardHeaders: true, legacyHeaders: false });

// General per-IP bucket for the remaining API endpoints (reads, list, delete-by-id)
const generalLimiter = rateLimit({
  windowMs: 10_000,
  limit: envInt('GENERAL_RATE_LIMIT', 100),
  standardHeaders: true,
  legacyHeaders: false,
});

// Modpack generation fans out to external platform APIs — keep it on a tight budget
const modpackLimiter = rateLimit({
  windowMs: 60_000,
  limit: envInt('MODPACK_RATE_LIMIT', 10),
  standardHeaders: true,
  legacyHeaders: false,
});

// Brute-force protection for all token-gated endpoints: only requests that end
// in 401 count toward the budget, so legitimate admin use is never throttled.
// Once exceeded, the IP is locked out (even with a valid token) until the
// window expires.
const authFailureLimiter = rateLimit({
  windowMs: 15 * 60_000,
  limit: envInt('AUTH_FAIL_LIMIT', 10),
  skipSuccessfulRequests: true,
  requestWasSuccessful: (_req, res) => res.statusCode !== 401,
  standardHeaders: true,
  legacyHeaders: false,
});

// Ensure dumps directory exists
fs.mkdirSync(DUMPS_DIR, { recursive: true });

export const app = express();

// Open CORS — expose X-Expires-At and X-Dump-Link for browser fetch
app.use(cors({ origin: ALLOWED_ORIGIN, exposedHeaders: ['X-Expires-At', 'X-Dump-Link'] }));

// 8 kb: a 2048-char link plus a 2048-char import url plus a 256-char name can
// cross 4 kb and would otherwise fail with a confusing 413.
app.use(express.json({ limit: '8kb' }));

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_BYTES },
});

// Helper: check whether an IP address (or IP-shaped hostname) is private,
// loopback, link-local or otherwise off-limits for imports. Returns false for
// non-IP hostnames — those are validated at connection time by safeLookup().
export function isForbiddenIp(ip: string): boolean {
  const addr = ip.toLowerCase();

  // Block all IPv4-mapped IPv6 addresses (::ffff:...) — covers all private IPv4 ranges
  // Node.js URL normalizes ::ffff:127.0.0.1 to ::ffff:7f00:1, so we block all ::ffff:
  if (/^::ffff:/.test(addr)) {
    return true;
  }

  // Block loopback and special addresses
  if (
    addr === '::1' ||
    addr === '::' || // IPv6 unspecified (equivalent to 0.0.0.0)
    addr === '0.0.0.0'
  ) {
    return true;
  }

  // Block IPv4 loopback and link-local
  if (
    /^127\./.test(addr) ||
    /^169\.254\./.test(addr) // link-local / cloud metadata (AWS IMDS, etc.)
  ) {
    return true;
  }

  // Block private IPv4 ranges (RFC 1918)
  if (/^10\./.test(addr) || /^192\.168\./.test(addr) || /^172\.(1[6-9]|2[0-9]|3[01])\./.test(addr)) {
    return true;
  }

  // Block IPv6 private/link-local ranges
  return (
    /^fc/.test(addr) || // ULA fc00::/7
    /^fd/.test(addr) || // ULA fd00::/8
    /^fe80/.test(addr)
  );
}

// DNS lookup that rejects hostnames resolving to a forbidden address. Used as
// the connection-time lookup for import fetches, so a public domain whose DNS
// points at 127.0.0.1 / 169.254.169.254 / RFC 1918 space (DNS rebinding) can
// never be connected to — the addresses validated here are the ones used.
export function safeLookup(
  hostname: string,
  options: dns.LookupOptions,
  callback: (err: NodeJS.ErrnoException | null, addresses: dns.LookupAddress[]) => void,
): void {
  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) {
      callback(err, []);
      return;
    }
    const forbidden = addresses.find((a) => isForbiddenIp(a.address));
    if (forbidden) {
      callback(new Error(`Resolved address ${forbidden.address} is not allowed`), []);
      return;
    }
    callback(null, addresses);
  });
}

// Dispatcher that pins DNS resolution through safeLookup for every connection
const safeDispatcher = new Agent({ connect: { lookup: safeLookup } });

// Helper: fetch a URL following redirects, validating each redirect target with isSafeUrl()
async function fetchWithSafeRedirects(url: string, signal: AbortSignal, maxRedirects = 5): Promise<Response> {
  let currentUrl = url;
  for (let i = 0; i <= maxRedirects; i++) {
    const response = await undiciFetch(currentUrl, { signal, redirect: 'manual', dispatcher: safeDispatcher });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location) throw new Error('Redirect with no Location header');
      const resolved = new URL(location, currentUrl).toString();
      if (!isSafeUrl(resolved)) throw new Error('Redirect target is not allowed');
      currentUrl = resolved;
      continue;
    }
    return response as unknown as Response;
  }
  throw new Error('Too many redirects');
}

// Helper: validate a URL is safe to fetch (no SSRF). String-level checks only;
// DNS resolution is additionally validated at connection time by safeLookup().
export function isSafeUrl(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }

  // Only allow http/https
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return false;
  }

  // Strip IPv6 brackets — Node normalizes [::1] to hostname [::1]
  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');

  if (hostname === 'localhost') {
    return false;
  }

  return !isForbiddenIp(hostname);
}

// Helper: parse and validate a Skyblock Builder dump zip, returning manifest_id
export function validateAndExtractManifestId(buffer: Buffer): string {
  const zip = new AdmZip(buffer);
  const manifestEntry = zip.getEntry('manifest.json');
  if (!manifestEntry) {
    throw new Error('manifest.json not found in zip');
  }

  // Check the declared (uncompressed) size before inflating so a tiny
  // compressed entry can't expand to gigabytes in memory (decompression bomb)
  if (manifestEntry.header.size > MAX_MANIFEST_ENTRY_BYTES) {
    throw new Error('manifest.json exceeds size limit');
  }

  let manifest: unknown;
  const manifestData = manifestEntry.getData();
  if (manifestData.length > MAX_MANIFEST_ENTRY_BYTES) {
    throw new Error('manifest.json exceeds size limit');
  }

  try {
    manifest = JSON.parse(manifestData.toString('utf-8')) as unknown;
  } catch (err) {
    throw new Error(err instanceof Error ? err.message : 'manifest.json contains invalid JSON');
  }

  if (typeof manifest !== 'object' || manifest === null) {
    throw new Error('manifest.json must be a JSON object');
  }

  const m = manifest as Record<string, unknown>;

  // manifest_version must be a number
  if (typeof m['manifest_version'] !== 'number') {
    throw new Error('manifest_version is missing or not a number');
  }

  // manifest_id must be a valid UUID v4
  if (typeof m['manifest_id'] !== 'string' || !UUID_V4_REGEX.test(m['manifest_id'] as string)) {
    throw new Error('manifest_id must be a valid UUID v4');
  }

  // versions must be an object
  if (typeof m['versions'] !== 'object' || m['versions'] === null || Array.isArray(m['versions'])) {
    throw new Error('versions is missing or not an object');
  }

  const versions = m['versions'] as Record<string, unknown>;

  // versions.skyblockbuilder must be a non-empty string — key SBB-specific check
  if (typeof versions['skyblockbuilder'] !== 'string' || versions['skyblockbuilder'] === '') {
    throw new Error('Not a valid Skyblock Builder dump: missing versions.skyblockbuilder');
  }

  // versions.minecraft must be a non-empty string
  if (typeof versions['minecraft'] !== 'string' || versions['minecraft'] === '') {
    throw new Error('versions.minecraft is missing or empty');
  }

  // files must be an array
  if (!Array.isArray(m['files'])) {
    throw new Error('files is missing or not an array');
  }

  return m['manifest_id'] as string;
}

// Helper: validate id — must be a valid UUID v4
export function isValidId(id: string): boolean {
  return UUID_V4_REGEX.test(id);
}

// Helper: return the resolved DUMPS_DIR (useful for tests)
export function getDumpsDir(): string {
  return DUMPS_DIR;
}

// Helper: parse a ttl value (seconds, from request) into milliseconds.
// Accepts string (form field) or number (JSON). Clamps to 1 year, defaults to 1 year.
export function parseTtlMs(raw: unknown): number {
  const secs = typeof raw === 'string' ? parseInt(raw, 10) : typeof raw === 'number' ? Math.trunc(raw) : NaN;
  if (!Number.isFinite(secs) || secs <= 0) return ONE_YEAR_MS;
  return Math.min(secs, ONE_YEAR_SECS) * 1000;
}

export type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string };

// Helper: parse the optional display `name` for a dump. Trims, maps empty to
// null, caps the length and rejects characters that would break or spoof the
// single-line label rendered next to the dump id.
export function parseDumpName(raw: unknown): ParseResult<string | null> {
  if (raw === null || raw === undefined) return { ok: true, value: null };
  if (typeof raw !== 'string') return { ok: false, error: 'name must be a string' };

  const trimmed = raw.trim();
  if (trimmed === '') return { ok: true, value: null };
  if (trimmed.length > MAX_DUMP_NAME_CHARS) {
    return { ok: false, error: `name must be at most ${MAX_DUMP_NAME_CHARS} characters` };
  }
  if (FORBIDDEN_NAME_CHARS.test(trimmed)) {
    return { ok: false, error: 'name must not contain control or invisible characters' };
  }
  return { ok: true, value: trimmed };
}

// Helper: parse the optional `link` for a dump. Deliberately *not* isSafeUrl():
// that is an SSRF guard for URLs the server fetches, and it also rejects
// localhost / RFC 1918 — wrong here, because this link is never fetched by the
// server. It is rendered as an <a> in the admin panel and also returned publicly
// (X-Dump-Link on GET /api/dump/:id) for the launcher deep link, so it is not
// secret. The real risk is scheme injection (javascript:, data:), which the
// http/https check covers.
export function parseDumpLink(raw: unknown): ParseResult<string | null> {
  if (raw === null || raw === undefined) return { ok: true, value: null };
  if (typeof raw !== 'string') return { ok: false, error: 'link must be a string' };

  const trimmed = raw.trim();
  if (trimmed === '') return { ok: true, value: null };
  if (trimmed.length > MAX_DUMP_LINK_CHARS) {
    return { ok: false, error: `link must be at most ${MAX_DUMP_LINK_CHARS} characters` };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'link must be a valid URL' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: 'link must use http or https' };
  }
  return { ok: true, value: trimmed };
}

// The stored link as an HTTP header value: re-checked as http(s), since the
// sidecar is just a file, and serialized through URL so non-ASCII is
// percent-encoded (a raw one would make setHeader throw and fail the download).
function headerSafeLink(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const parsed = parseDumpLink(raw);
  // parseDumpLink already proved the value parses as a URL
  return parsed.ok && parsed.value !== null ? new URL(parsed.value).href : null;
}

// Helper: delete expired dump files; returns count of deleted files.
// Expiry is read from the sidecar <id>.meta file written at upload time.
// Files with no sidecar fall back to mtime + 1 year.
export function cleanupOldDumps(dumpsDir: string): number {
  let files: string[];
  try {
    files = fs.readdirSync(dumpsDir).filter((f) => f.endsWith('.zip'));
  } catch {
    return 0;
  }
  let deleted = 0;
  for (const file of files) {
    const id = file.slice(0, -4);
    const zipPath = path.join(dumpsDir, file);
    const metaPath = path.join(dumpsDir, `${id}.meta`);
    let expiresAt: number;
    try {
      if (fs.existsSync(metaPath)) {
        const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8')) as { expiresAt: number };
        expiresAt = meta.expiresAt;
      } else {
        const stat = fs.statSync(zipPath);
        expiresAt = stat.mtimeMs + ONE_YEAR_MS;
      }
    } catch {
      console.error(`Failed to read sidecar for ${id}`);
      expiresAt = 0;
    }

    if (Date.now() > expiresAt) {
      fs.unlinkSync(zipPath);
      try {
        fs.unlinkSync(metaPath);
      } catch {
        /* no sidecar is fine */
      }
      deleted++;
    }
  }

  return deleted;
}

// Helper: atomic file write via temp file + rename
function writeFileAtomic(dest: string, buffer: Buffer): void {
  const tmp = dest + '.' + crypto.randomBytes(6).toString('hex') + '.tmp';

  try {
    fs.writeFileSync(tmp, buffer);
    fs.renameSync(tmp, dest);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* ignore cleanup error */
    }

    throw err;
  }
}

// Manifest info stored in the sidecar .meta file. `manifestVersion: null`
// means the zip was inspected but unreadable (don't retry); a missing
// `manifestVersion` key in an on-disk meta means "not yet inspected".
interface ManifestInfo {
  hashes?: Record<string, unknown>;
  manifestVersion: number | null;
  versions: Record<string, string> | null;
}

// Helper: extract manifest info (format version, all mod versions, v2 hashes)
// from a dump zip buffer. Returns null fields if the zip or manifest is unreadable.
export function extractManifestInfo(buffer: Buffer): ManifestInfo {
  try {
    const zip = new AdmZip(buffer);
    const manifestEntry = zip.getEntry('manifest.json');
    if (!manifestEntry || manifestEntry.header.size > MAX_MANIFEST_ENTRY_BYTES) {
      return { manifestVersion: null, versions: null };
    }
    const manifest = JSON.parse(manifestEntry.getData().toString('utf-8')) as Record<string, unknown>;

    const info: ManifestInfo = {
      manifestVersion: typeof manifest['manifest_version'] === 'number' ? manifest['manifest_version'] : null,
      versions: null,
    };

    const v = manifest['versions'];
    if (typeof v === 'object' && v !== null && !Array.isArray(v)) {
      const versions: Record<string, string> = {};
      for (const [key, value] of Object.entries(v)) {
        if (typeof value === 'string') versions[key] = value;
      }
      info.versions = versions;
    }

    const h = manifest['hashes'];
    if (typeof h === 'object' && h !== null && !Array.isArray(h)) {
      info.hashes = h as Record<string, unknown>;
    }

    return info;
  } catch {
    return { manifestVersion: null, versions: null };
  }
}

// Helper: persist a sidecar .meta atomically. A torn write is not harmless —
// cleanupOldDumps() treats an unparseable sidecar as expiresAt=0 and deletes
// the dump on its next pass.
function writeMetaFile(metaPath: string, meta: Record<string, unknown>): void {
  writeFileAtomic(metaPath, Buffer.from(JSON.stringify(meta), 'utf-8'));
}

// Optional display metadata supplied at upload/import time
interface DumpMetadata {
  name: string | null;
  link: string | null;
}

// Helper: write a sidecar .meta file recording expiry, creation time and manifest info
function writeMeta(zipDest: string, ttlMs: number, info?: ManifestInfo, metadata?: DumpMetadata): void {
  const metaDest = zipDest.replace(/\.zip$/, '.meta');
  const now = Date.now();
  const meta: Record<string, unknown> = { expiresAt: now + ttlMs, createdAt: now };
  if (info) {
    if (info.hashes) meta['hashes'] = info.hashes;
    meta['manifestVersion'] = info.manifestVersion;
    meta['versions'] = info.versions;
  }
  // Absent == null, so only non-null values get a key
  if (metadata?.name) meta['name'] = metadata.name;
  if (metadata?.link) meta['link'] = metadata.link;
  writeMetaFile(metaDest, meta);
}

// Middleware: require auth token if configured
function requireUploadToken(req: express.Request, res: express.Response, next: express.NextFunction): void {
  if (!AUTH_TOKEN) {
    next();
    return;
  } // token not configured → open

  const auth = (req.headers['authorization'] as string) ?? '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : ((req.headers['x-auth-token'] as string) ?? '');

  // Constant-time comparison to prevent timing attacks
  let valid = false;
  try {
    const tokenBuf = Buffer.from(token);
    const expectedBuf = Buffer.from(AUTH_TOKEN);
    valid = tokenBuf.length === expectedBuf.length && crypto.timingSafeEqual(tokenBuf, expectedBuf);
  } catch {
    valid = false;
  }

  if (!valid) {
    // Constant delay on failure caps guessing throughput without slowing valid requests
    setTimeout(() => res.status(401).json({ error: 'Invalid or missing auth token' }), AUTH_FAIL_DELAY_MS);
    return;
  }

  next();
}

// POST /api/dump/import
app.post('/api/dump/import', uploadLimiter, authFailureLimiter, requireUploadToken, async (req, res) => {
  const { url, ttl, name, link } = req.body as { url?: unknown; ttl?: unknown; name?: unknown; link?: unknown };
  if (typeof url !== 'string' || !url) {
    res.status(400).json({ error: 'Missing or invalid url' });
    return;
  }

  if (!isSafeUrl(url)) {
    res.status(400).json({ error: 'URL is not allowed' });
    return;
  }

  // Validate the optional metadata before the fetch so a bad value fails fast
  // instead of after a 30 s download
  const parsedName = parseDumpName(name);
  if (!parsedName.ok) {
    res.status(400).json({ error: parsedName.error });
    return;
  }
  const parsedLink = parseDumpLink(link);
  if (!parsedLink.ok) {
    res.status(400).json({ error: parsedLink.error });
    return;
  }

  let buffer: Buffer;
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30_000);
    let response: Response;
    try {
      response = await fetchWithSafeRedirects(url, controller.signal);
    } finally {
      clearTimeout(timeout);
    }

    if (!response.ok) {
      res.status(502).json({ error: `Upstream returned an error` });
      return;
    }

    // Stream response with size cap to prevent memory exhaustion
    const reader = response.body?.getReader();
    if (!reader) {
      res.status(502).json({ error: 'No response body from upstream' });
      return;
    }
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > MAX_UPLOAD_BYTES) {
        reader.cancel();
        res.status(413).json({ error: 'Remote file exceeds size limit' });
        return;
      }
      chunks.push(value);
    }
    buffer = Buffer.concat(chunks);
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      res.status(504).json({ error: 'Request timed out' });
    } else {
      res.status(502).json({ error: 'Failed to fetch URL' });
    }
    return;
  }

  let id: string;
  try {
    id = validateAndExtractManifestId(buffer);
  } catch {
    res.status(422).json({ error: 'Failed to read manifest: invalid or unsupported dump file' });
    return;
  }

  const dest = path.join(DUMPS_DIR, `${id}.zip`);
  try {
    writeFileAtomic(dest, buffer);
    writeMeta(dest, parseTtlMs(ttl), extractManifestInfo(buffer), { name: parsedName.value, link: parsedLink.value });
  } catch {
    res.status(500).json({ error: 'Failed to save dump' });
    return;
  }

  res.json({ id, deleteKey: generateDeleteKey(id) });
});

// POST /api/dump/upload
app.post('/api/dump/upload', uploadLimiter, authFailureLimiter, requireUploadToken, upload.single('file'), (req, res) => {
  if (!req.file) {
    res.status(400).json({ error: 'No file uploaded' });
    return;
  }

  const buffer = req.file.buffer;
  const fields = (req.body ?? {}) as Record<string, unknown>;
  const ttl = fields['ttl'];

  // Validate the optional metadata before touching the disk
  const parsedName = parseDumpName(fields['name']);
  if (!parsedName.ok) {
    res.status(400).json({ error: parsedName.error });
    return;
  }
  const parsedLink = parseDumpLink(fields['link']);
  if (!parsedLink.ok) {
    res.status(400).json({ error: parsedLink.error });
    return;
  }

  let id: string;
  try {
    id = validateAndExtractManifestId(buffer);
  } catch {
    res.status(422).json({ error: 'Failed to read manifest: invalid or unsupported dump file' });
    return;
  }

  const dest = path.join(DUMPS_DIR, `${id}.zip`);
  try {
    writeFileAtomic(dest, buffer);
    writeMeta(dest, parseTtlMs(ttl), extractManifestInfo(buffer), { name: parsedName.value, link: parsedLink.value });
  } catch {
    res.status(500).json({ error: 'Failed to save dump' });
    return;
  }

  res.json({ id, deleteKey: generateDeleteKey(id) });
});

// GET /api/dump/:id
app.get('/api/dump/:id', generalLimiter, (req, res) => {
  const id = req.params['id'] as string;

  if (!isValidId(id)) {
    res.status(400).json({ error: 'Invalid dump id' });
    return;
  }

  const filePath = path.join(DUMPS_DIR, `${id}.zip`);
  if (!fs.existsSync(filePath)) {
    res.status(404).json({ error: 'Not found' });
    return;
  }

  // Add expiry header if sidecar meta exists
  const metaPath = path.join(DUMPS_DIR, `${id}.meta`);
  if (fs.existsSync(metaPath)) {
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8')) as { expiresAt: number; link?: unknown };
      // Before the expiry headers: a bad `expiresAt` throws and must not take the link with it
      const link = headerSafeLink(meta.link);
      if (link) res.setHeader('X-Dump-Link', link);
      const expiresDate = new Date(meta.expiresAt);
      res.setHeader('X-Expires-At', expiresDate.toISOString());
      res.setHeader('Expires', expiresDate.toUTCString());
    } catch {
      /* ignore missing or malformed meta */
    }
  }

  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="${id}.zip"`);
  const stream = fs.createReadStream(filePath);
  stream.on('error', () => {
    if (!res.headersSent) {
      res.status(500).json({ error: 'Failed to read dump' });
    } else {
      res.destroy();
    }
  });
  stream.pipe(res);
});

// GET /api/dump/:id/manifest — returns parsed manifest.json from the stored zip (public)
app.get('/api/dump/:id/manifest', generalLimiter, (req, res) => {
  const id = req.params['id'] as string;

  if (!isValidId(id)) {
    res.status(400).json({ error: 'Invalid dump id' });
    return;
  }

  const filePath = path.join(DUMPS_DIR, `${id}.zip`);
  if (!fs.existsSync(filePath)) {
    res.status(404).json({ error: 'Not found' });
    return;
  }

  try {
    const zip = new AdmZip(filePath);
    const manifestEntry = zip.getEntry('manifest.json');
    if (!manifestEntry) {
      res.status(422).json({ error: 'No manifest.json in stored zip' });
      return;
    }
    const manifest = JSON.parse(manifestEntry.getData().toString('utf-8')) as unknown;
    res.json(manifest);
  } catch {
    res.status(500).json({ error: 'Failed to read manifest' });
  }
});

// DELETE /api/dump/:id
app.delete('/api/dump/:id', generalLimiter, authFailureLimiter, requireUploadToken, (req, res) => {
  const id = req.params['id'] as string;

  if (!isValidId(id)) {
    res.status(400).json({ error: 'Invalid dump id' });
    return;
  }

  const filePath = path.join(DUMPS_DIR, `${id}.zip`);
  if (!fs.existsSync(filePath)) {
    res.status(404).json({ error: 'Not found' });
    return;
  }

  try {
    fs.unlinkSync(filePath);
    try {
      fs.unlinkSync(path.join(DUMPS_DIR, `${id}.meta`));
    } catch {
      /* no sidecar is fine */
    }
  } catch {
    res.status(500).json({ error: 'Failed to delete dump' });
    return;
  }

  res.status(204).send();
});

// PATCH /api/dump/:id — update the optional display metadata (name, link).
// Deliberately on the general bucket, not the precious upload bucket.
app.patch('/api/dump/:id', generalLimiter, authFailureLimiter, requireUploadToken, (req, res) => {
  const id = req.params['id'] as string;

  if (!isValidId(id)) {
    res.status(400).json({ error: 'Invalid dump id' });
    return;
  }

  const zipPath = path.join(DUMPS_DIR, `${id}.zip`);
  if (!fs.existsSync(zipPath)) {
    res.status(404).json({ error: 'Not found' });
    return;
  }

  const body = (req.body ?? {}) as Record<string, unknown>;
  const hasName = Object.prototype.hasOwnProperty.call(body, 'name');
  const hasLink = Object.prototype.hasOwnProperty.call(body, 'link');
  if (!hasName && !hasLink) {
    res.status(400).json({ error: 'Provide at least one of name or link' });
    return;
  }

  // Validate everything before touching the sidecar, so a rejected request
  // leaves the file byte-identical
  let name: string | null = null;
  if (hasName) {
    const parsed = parseDumpName(body['name']);
    if (!parsed.ok) {
      res.status(400).json({ error: parsed.error });
      return;
    }
    name = parsed.value;
  }
  let link: string | null = null;
  if (hasLink) {
    const parsed = parseDumpLink(body['link']);
    if (!parsed.ok) {
      res.status(400).json({ error: parsed.error });
      return;
    }
    link = parsed.value;
  }

  // Read-modify-write: a missing or corrupt sidecar starts from {} rather than
  // failing the request
  const metaPath = path.join(DUMPS_DIR, `${id}.meta`);
  let meta: Record<string, unknown> = {};
  try {
    if (fs.existsSync(metaPath)) {
      const parsed = JSON.parse(fs.readFileSync(metaPath, 'utf-8')) as unknown;
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        meta = parsed as Record<string, unknown>;
      }
    }
  } catch {
    meta = {};
  }

  // Backfill only the timestamps — never `manifestVersion`, which would poison
  // the "not yet inspected" sentinel the listing backfill relies on
  if (typeof meta['expiresAt'] !== 'number' || typeof meta['createdAt'] !== 'number') {
    try {
      const stat = fs.statSync(zipPath);
      if (typeof meta['expiresAt'] !== 'number') meta['expiresAt'] = stat.mtimeMs + ONE_YEAR_MS;
      if (typeof meta['createdAt'] !== 'number') meta['createdAt'] = stat.mtimeMs;
    } catch {
      res.status(500).json({ error: 'Failed to update dump' });
      return;
    }
  }

  // Absent == null: clearing a field deletes the key rather than storing null
  if (hasName) {
    if (name === null) delete meta['name'];
    else meta['name'] = name;
  }
  if (hasLink) {
    if (link === null) delete meta['link'];
    else meta['link'] = link;
  }

  try {
    writeMetaFile(metaPath, meta);
  } catch {
    res.status(500).json({ error: 'Failed to update dump' });
    return;
  }

  res.json({
    id,
    name: typeof meta['name'] === 'string' ? meta['name'] : null,
    link: typeof meta['link'] === 'string' ? meta['link'] : null,
  });
});

// GET /api/dumps
app.get('/api/dumps', generalLimiter, authFailureLimiter, requireUploadToken, (_req, res) => {
  let files: string[];
  try {
    files = fs.readdirSync(DUMPS_DIR).filter((f) => f.endsWith('.zip'));
  } catch {
    res.status(500).json({ error: 'Failed to list dumps' });
    return;
  }

  const dumps = files
    .map((file) => {
      const id = file.slice(0, -4); // strip .zip
      try {
        const zipPath = path.join(DUMPS_DIR, file);
        const stat = fs.statSync(zipPath);
        const metaPath = path.join(DUMPS_DIR, `${id}.meta`);
        let meta: Record<string, unknown> = {};
        if (fs.existsSync(metaPath)) {
          meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8')) as Record<string, unknown>;
        }
        if (typeof meta['expiresAt'] !== 'number') meta['expiresAt'] = stat.mtimeMs + ONE_YEAR_MS;
        if (typeof meta['createdAt'] !== 'number') meta['createdAt'] = stat.mtimeMs;

        // Backfill manifest info for dumps stored before it was recorded at
        // upload time. A persisted `manifestVersion: null` marks an unreadable
        // zip so it isn't re-parsed on every listing.
        if (!('manifestVersion' in meta)) {
          const info = extractManifestInfo(fs.readFileSync(zipPath));
          meta['manifestVersion'] = info.manifestVersion;
          meta['versions'] = info.versions;
          try {
            writeMetaFile(metaPath, meta);
          } catch {
            /* persisting the backfill is best-effort */
          }
        }

        return {
          id,
          size: stat.size,
          createdAt: new Date(meta['createdAt'] as number).toISOString(),
          expiresAt: new Date(meta['expiresAt'] as number).toISOString(),
          manifestVersion: (meta['manifestVersion'] as number | null) ?? null,
          versions: (meta['versions'] as Record<string, string> | null) ?? null,
          // Absent is read as null; never backfilled (there is nothing to compute)
          name: typeof meta['name'] === 'string' ? meta['name'] : null,
          link: typeof meta['link'] === 'string' ? meta['link'] : null,
        };
      } catch {
        return null;
      }
    })
    .filter((d): d is NonNullable<typeof d> => d !== null)
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

  res.json({ dumps });
});

// Helper: wait for the mod lookups of a modpack export. A pack without one of
// its mods is broken, so if any lookup fails this logs the reasons, answers 502
// and returns null. Also returns null if the client has already gone away.
async function collectMods<T>(
  lookups: Array<{ key: string; entry: Promise<T> }>,
  platform: string,
  res: express.Response,
  signal: AbortSignal,
): Promise<T[] | null> {
  const results = await Promise.allSettled(lookups.map((l) => l.entry));
  if (signal.aborted) return null;

  const mods: T[] = [];
  const failed: string[] = [];
  results.forEach((result, i) => {
    if (result.status === 'fulfilled') {
      mods.push(result.value);
      return;
    }
    const { key } = lookups[i]!;
    failed.push(key);
    console.error(`Modpack export: ${platform} lookup of ${key} failed:`, result.reason);
  });

  if (failed.length > 0) {
    res.status(502).json({ error: `Failed to resolve mods on ${platform}: ${failed.join(', ')}` });
    return null;
  }
  return mods;
}

// GET /api/dump/:id/modpack?platform=curseforge|modrinth
app.get('/api/dump/:id/modpack', modpackLimiter, async (req, res) => {
  const id = req.params['id'] as string;

  if (!isValidId(id)) {
    res.status(400).json({ error: 'Invalid dump id' });
    return;
  }

  const platform = req.query['platform'] as string | undefined;
  if (platform !== 'curseforge' && platform !== 'modrinth') {
    res.status(400).json({ error: 'platform must be curseforge or modrinth' });
    return;
  }

  const filePath = path.join(DUMPS_DIR, `${id}.zip`);
  if (!fs.existsSync(filePath)) {
    res.status(404).json({ error: 'Not found' });
    return;
  }

  let modpackIds: ModpackIds;
  try {
    modpackIds = JSON.parse(fs.readFileSync(MODPACK_IDS_PATH, 'utf-8')) as ModpackIds;
  } catch {
    res.status(500).json({ error: 'Failed to load modpack-ids.json' });
    return;
  }

  let manifest: Record<string, unknown>;
  let zip: AdmZip;
  try {
    zip = new AdmZip(filePath);
    const manifestEntry = zip.getEntry('manifest.json');
    if (!manifestEntry) {
      res.status(422).json({ error: 'No manifest.json in stored zip' });
      return;
    }
    manifest = JSON.parse(manifestEntry.getData().toString('utf-8')) as Record<string, unknown>;
  } catch {
    res.status(500).json({ error: 'Failed to read dump' });
    return;
  }

  let packInstanceName = 'SkyBlock';
  const metaFilePath = path.join(DUMPS_DIR, `${id}.meta`);
  if (fs.existsSync(metaFilePath)) {
    const metaJson = JSON.parse(fs.readFileSync(metaFilePath).toString('utf-8'));
    packInstanceName = metaJson['name'] ?? packInstanceName;
  }

  const versions = (manifest['versions'] ?? {}) as Record<string, unknown>;
  const mcVersion = (versions['minecraft'] as string | undefined) ?? '';
  const forgeVersion = (versions['forge'] as string | undefined) ?? null;
  const neoforgeVersion = (versions['neoforge'] as string | undefined) ?? null;
  const loaderName = forgeVersion ? 'forge' : neoforgeVersion ? 'neoforge' : null;
  const loaderVersion = forgeVersion ?? neoforgeVersion ?? null;

  // Map dump-relative paths to modpack override paths.
  // Dump layout (paths relative to .minecraft/):
  //   config/<file>          → config/skyblockbuilder/<file>
  //   templates/<rest>       → config/skyblockbuilder/templates/<rest>
  //   level.dat              → saves/SkyBlock/level.dat
  //   logs/latest.log        → logs/latest.log               (only with ?with_logs=1)
  //   crash-report.txt       → crash-reports/crash-report.txt (only with ?with_logs=1)
  //   anything else          → skip
  function dumpPathToOverride(entryPath: string, includeLogsAndCrashes: boolean): string | null {
    if (entryPath === 'level.dat' || entryPath.endsWith('/level.dat')) {
      return 'overrides/saves/SkyBlock/level.dat';
    }
    if (entryPath === 'world_gen_settings.dat' || entryPath.endsWith('/world_gen_settings.dat')) {
      return 'overrides/saves/SkyBlock/data/minecraft/world_gen_settings.dat';
    }
    if (entryPath.startsWith('config/')) {
      return `overrides/config/skyblockbuilder/${entryPath.slice('config/'.length)}`;
    }
    if (entryPath.startsWith('templates/')) {
      return `overrides/config/skyblockbuilder/${entryPath}`;
    }
    // Only the two files a launcher needs to reproduce an issue, at the exact
    // place Minecraft keeps them inside the game directory.
    if (includeLogsAndCrashes) {
      if (entryPath === 'logs/latest.log') {
        return 'overrides/logs/latest.log';
      }
      if (entryPath === 'crash-report.txt' || entryPath.endsWith('/crash-report.txt')) {
        return 'overrides/crash-reports/crash-report.txt';
      }
    }
    // Skip other logs and anything else that doesn't belong in a modpack
    return null;
  }

  const manifestFiles = (manifest['files'] as Array<Record<string, unknown>> | undefined) ?? [];
  // Opt-in (used by the Ephervex deep link only): the plain download omits logs.
  const withLogsParam = req.query['with_logs'];
  const withLogs = typeof withLogsParam === 'string' && ['1', 'true', 'yes'].includes(withLogsParam.toLowerCase());
  const overrideEntries: Array<{ outPath: string; data: Buffer }> = [];
  for (const fileEntry of manifestFiles) {
    const entryPath = fileEntry['path'] as string | undefined;
    if (!entryPath) continue;
    const outPath = dumpPathToOverride(entryPath, withLogs);
    if (!outPath) continue;
    const zipEntry = zip.getEntry(entryPath);
    if (!zipEntry) continue;
    // Skip entries whose declared (uncompressed) size is implausibly large
    // instead of inflating them into memory (decompression bomb)
    if (zipEntry.header.size > MAX_OVERRIDE_ENTRY_BYTES) continue;
    overrideEntries.push({ outPath, data: zipEntry.getData() });
  }

  const controller = new AbortController();
  res.on('close', () => controller.abort());

  if (platform === 'curseforge') {
    // Fan out CurseForge file lookups
    const lookups = Object.entries(modpackIds).flatMap(([key, ids]) => {
      const cfId = ids.curseforge;
      const modVersion = versions[key] as string | undefined;
      if (cfId === null || !modVersion) return [];
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]);
      return [{ key, entry: lookupCurseForgeFile(cfId, mcVersion, modVersion, signal) }];
    });

    const files = await collectMods(lookups, platform, res, controller.signal);
    if (!files) return;

    const modLoaders =
      loaderName && loaderVersion
        ? [
            {
              id: `${loaderName}-${loaderVersion}`,
              primary: true,
            },
          ]
        : [];

    const cfManifest = {
      minecraft: { version: mcVersion, modLoaders },
      manifestType: 'minecraftModpack',
      manifestVersion: 1,
      name: packInstanceName,
      version: '1.0.0',
      author: '',
      files,
      overrides: 'overrides',
    };

    const outZip = new AdmZip();
    outZip.addFile('manifest.json', Buffer.from(JSON.stringify(cfManifest, null, 2)));
    for (const { outPath, data } of overrideEntries) {
      outZip.addFile(outPath, data);
    }

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', 'attachment; filename="SkyBlock-modpack.zip"');
    res.send(outZip.toBuffer());
  } else {
    // Modrinth
    const lookups = Object.entries(modpackIds).flatMap(([key, ids]) => {
      const mrId = ids.modrinth;
      const modVersion = versions[key] as string | undefined;
      if (mrId === null || !modVersion) return [];
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]);
      return [{ key, entry: lookupModrinthVersion(mrId, mcVersion, modVersion, loaderName, signal) }];
    });

    const files = await collectMods(lookups, platform, res, controller.signal);
    if (!files) return;

    const dependencies: Record<string, string> = { minecraft: mcVersion };
    if (loaderName && loaderVersion) dependencies[loaderName] = loaderVersion;

    const mrIndex = {
      formatVersion: 1,
      game: 'minecraft',
      versionId: '1.0.0',
      name: packInstanceName,
      files,
      dependencies,
    };

    const outZip = new AdmZip();
    outZip.addFile('modrinth.index.json', Buffer.from(JSON.stringify(mrIndex, null, 2)));
    for (const { outPath, data } of overrideEntries) {
      outZip.addFile(outPath, data);
    }

    res.setHeader('Content-Type', 'application/x-modrinth-modpack+zip');
    res.setHeader('Content-Disposition', 'attachment; filename="SkyBlock.mrpack"');
    res.send(outZip.toBuffer());
  }
});

// Resolve a delete key to a dump id that exists on disk, or send the matching
// error response and return null. Rejects non-base64url keys so the raw key is
// safe to reflect into the confirmation page.
function resolveDeletableId(key: string, res: express.Response): string | null {
  const id = /^[A-Za-z0-9_-]+$/.test(key) ? resolveDeleteKey(key) : null;
  if (!id) {
    res.status(400).type('text/plain').send('Invalid delete key');
    return null;
  }
  if (!fs.existsSync(path.join(DUMPS_DIR, `${id}.zip`))) {
    res.status(404).type('text/plain').send('Not found');
    return null;
  }
  return id;
}

// GET /api/delete/:key — confirmation page; the actual deletion happens via
// POST so link prefetchers/crawlers can't delete dumps (no auth required)
app.get('/api/delete/:key', deleteLimiter, (req, res) => {
  const key = req.params['key'] as string;
  const id = resolveDeletableId(key, res);
  if (!id) return;
  res.type('html').send(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex">
  <title>Delete dump</title>
  <style>
    body { font-family: system-ui, sans-serif; display: flex; justify-content: center; padding-top: 15vh; background: #16181d; color: #e8eaed; }
    main { text-align: center; }
    code { background: #23262e; padding: 2px 6px; border-radius: 4px; }
    button { margin-top: 20px; padding: 10px 24px; font-size: 15px; border: 0; border-radius: 6px; background: #dc3545; color: #fff; cursor: pointer; }
    button:hover { background: #b02a37; }
  </style>
</head>
<body>
  <main>
    <h1>Delete this dump?</h1>
    <p>Dump <code>${id}</code> will be permanently deleted.</p>
    <form method="post">
      <button type="submit">Delete dump</button>
    </form>
  </main>
</body>
</html>
`);
});

// POST /api/delete/:key — delete a dump using its delete key (no auth required)
app.post('/api/delete/:key', deleteLimiter, (req, res) => {
  const key = req.params['key'] as string;
  const id = resolveDeletableId(key, res);
  if (!id) return;
  try {
    fs.unlinkSync(path.join(DUMPS_DIR, `${id}.zip`));
    try {
      fs.unlinkSync(path.join(DUMPS_DIR, `${id}.meta`));
    } catch {
      /* no sidecar is fine */
    }
  } catch {
    res.status(500).type('text/plain').send('Failed to delete dump');
    return;
  }
  res.type('text/plain').send('Deleted');
});

// GET /health
app.get('/health', (_req, res) => {
  res.json({ ok: true });
});

// Serve frontend static files in production
if (process.env.NODE_ENV === 'production') {
  const frontendDir = path.resolve(
    process.env.FRONTEND_DIR ?? path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'frontend', 'dist'),
  );
  app.use(express.static(frontendDir));
  // Fallback to index.html for SPA routing
  app.use((_req, res) => {
    res.sendFile(path.join(frontendDir, 'index.html'));
  });
}
