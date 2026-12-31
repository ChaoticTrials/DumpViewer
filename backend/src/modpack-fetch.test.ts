// Runs the modpack lookups through the real built-in fetch against a local
// HTTP/2 server. Nothing here may mock fetch's transport or `undici`: importing
// app.ts loads the npm `undici` package, which replaces the dispatcher behind
// the built-in fetch, and a dependency bump can break that without any of our
// code changing (undici 8.11.0 dropped all HTTP/2 response headers, so
// compressed bodies were never decoded and every pack came out without mods).
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import type { Express } from 'express';
import type { AddressInfo } from 'node:net';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http2 from 'node:http2';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import zlib from 'node:zlib';
import request from 'supertest';
import AdmZip from 'adm-zip';

const DUMP_ID = '12340000-0000-4000-8000-ae0000000001';

const CURSEFORGE_FILES = [{ project: 446691, file: 12345, name: 'SkyblockBuilder-21.1.31.jar', versions: ['1.21.1'] }];
const MODRINTH_VERSIONS = [
  {
    version_number: '21.1.31',
    files: [
      {
        url: 'https://cdn.modrinth.com/data/por2AZc5/SkyblockBuilder-21.1.31.jar',
        filename: 'SkyblockBuilder-21.1.31.jar',
        primary: true,
        hashes: { sha1: 'aabbcc', sha512: 'ddeeff' },
        size: 123456,
      },
    ],
  },
];

const ENCODERS = { br: zlib.brotliCompressSync, gzip: zlib.gzipSync };

let encoding: keyof typeof ENCODERS = 'br';
let workDir: string;
let server: http2.Http2SecureServer;
let app: Express;
let defaultCertificates: string[];

beforeAll(async () => {
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dump-viewer-fetch-test-'));

  // Throwaway certificate, so no private key has to live in the repository
  const keyPath = path.join(workDir, 'key.pem');
  const certPath = path.join(workDir, 'cert.pem');
  execFileSync(
    'openssl',
    ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost'].concat([
      '-addext',
      'subjectAltName=DNS:localhost',
      '-keyout',
      keyPath,
      '-out',
      certPath,
    ]),
    { stdio: 'ignore' },
  );
  const cert = fs.readFileSync(certPath, 'utf-8');
  defaultCertificates = tls.getCACertificates('default');
  tls.setDefaultCACertificates([...defaultCertificates, cert]);

  // Like the real platform APIs: HTTP/2 with a compressed JSON body
  server = http2.createSecureServer({ key: fs.readFileSync(keyPath), cert, allowHTTP1: true }, (req, res) => {
    const body = req.url.startsWith('/v2/') ? MODRINTH_VERSIONS : CURSEFORGE_FILES;
    res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': encoding });
    res.end(ENCODERS[encoding](JSON.stringify(body)));
  });
  await new Promise<void>((resolve) => server.listen(0, 'localhost', resolve));
  const origin = `https://localhost:${(server.address() as AddressInfo).port}`;

  // Only the address changes; the request still goes through the built-in fetch
  const builtInFetch = globalThis.fetch;
  vi.stubGlobal('fetch', (input: string, init?: RequestInit) => {
    const url = new URL(input);
    return builtInFetch(`${origin}${url.pathname}${url.search}`, init);
  });

  // Own directory: app.test.ts removes the shared one while files run in parallel
  process.env.DUMPS_DIR = workDir;
  ({ app } = await import('./app.js'));

  const dump = new AdmZip();
  const manifest = {
    manifest_version: 2,
    manifest_id: DUMP_ID,
    versions: { minecraft: '1.21.1', neoforge: '21.1.268', skyblockbuilder: '21.1.31' },
    files: [],
  };
  dump.addFile('manifest.json', Buffer.from(JSON.stringify(manifest)));
  fs.writeFileSync(path.join(workDir, `${DUMP_ID}.zip`), dump.toBuffer());
});

afterAll(() => {
  vi.unstubAllGlobals();
  tls.setDefaultCACertificates(defaultCertificates);
  server.close();
  fs.rmSync(workDir, { recursive: true, force: true });
});

async function downloadPackIndex(platform: string, indexName: string): Promise<{ files: unknown[] }> {
  const res = await request(app)
    .get(`/api/dump/${DUMP_ID}/modpack?platform=${platform}`)
    .buffer(true)
    .parse((stream, callback) => {
      const chunks: Buffer[] = [];
      stream.on('data', (chunk: Buffer) => chunks.push(chunk));
      stream.on('end', () => callback(null, Buffer.concat(chunks)));
    });
  expect(res.status).toBe(200);
  return JSON.parse(new AdmZip(res.body as Buffer).readAsText(indexName)) as { files: unknown[] };
}

describe.each(['br', 'gzip'] as const)('modpack lookups with a %s-compressed HTTP/2 response', (contentEncoding) => {
  beforeAll(() => {
    encoding = contentEncoding;
  });

  it('lists the mod in the CurseForge pack', async () => {
    const manifest = await downloadPackIndex('curseforge', 'manifest.json');
    expect(manifest.files).toEqual([{ projectID: 446691, fileID: 12345, required: true }]);
  });

  it('lists the mod in the Modrinth pack', async () => {
    const index = await downloadPackIndex('modrinth', 'modrinth.index.json');
    expect(index.files).toEqual([expect.objectContaining({ path: 'mods/SkyblockBuilder-21.1.31.jar' })]);
  });
});
