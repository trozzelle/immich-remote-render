import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { encodeOptionsHeader, PROTOCOL_VERSION, redactText } from '../packages/protocol/dist/index.js';

const execFileAsync = promisify(execFile);

function parseArgs(argv) {
  let image = 'immich-remote-renderer:v4.0.1';
  let immichVersion = 'v4.0.1';
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--image' && argv[i + 1]) image = argv[++i];
    if (argv[i] === '--immich-version' && argv[i + 1]) immichVersion = argv[++i];
  }
  return { image, immichVersion };
}

async function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close();
        return reject(new Error('Failed to bind ephemeral port'));
      }
      const port = addr.port;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
    srv.on('error', reject);
  });
}

async function waitForHealth(baseUrl, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/health`);
      if (res.ok) return await res.json();
      lastErr = new Error(`HTTP ${res.status}`);
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`Renderer failed health check within ${timeoutMs}ms: ${String(lastErr)}`);
}

async function main() {
  const { image, immichVersion } = parseArgs(process.argv.slice(2));
  const rootDir = path.resolve(import.meta.dirname, '..');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'irr-docker-verify-'));
  const apiKey = crypto.randomBytes(16).toString('hex');
  const port = await getFreePort();
  const containerName = `irr-verify-${crypto.randomBytes(4).toString('hex')}`;
  const baseUrl = `http://127.0.0.1:${port}`;
  const authHeaders = { Authorization: `Bearer ${apiKey}` };

  try {
    console.log(`[verify] Starting renderer container ${image} on ${baseUrl}...`);
    await execFileAsync(
      'docker',
      [
        'run',
        '-d',
        '--rm',
        '--name',
        containerName,
        '-p',
        `127.0.0.1:${port}:3004`,
        '-e',
        'RENDERER_API_KEY',
        image,
      ],
      { env: { ...process.env, RENDERER_API_KEY: apiKey } },
    );

    const health = await waitForHealth(baseUrl);
    if (health.status !== 'ok' || health.protocolVersion !== PROTOCOL_VERSION) {
      throw new Error(`Unexpected health payload: ${JSON.stringify(health)}`);
    }
    console.log(`[verify] /health OK: immichVersion=${health.immichVersion} protocol=${health.protocolVersion}`);

    const capRes = await fetch(`${baseUrl}/capabilities`);
    if (!capRes.ok) throw new Error(`/capabilities returned ${capRes.status}`);
    const caps = await capRes.json();
    console.log(`[verify] /capabilities OK: videoInterfaces=${JSON.stringify(caps.videoInterfaces)}`);

    // Generate synthetic JPEG and MP4 inside the container using Immich's own ffmpeg
    await execFileAsync('docker', [
      'exec',
      containerName,
      'ffmpeg',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc=duration=1:size=320x240:rate=24',
      '-frames:v',
      '1',
      '/tmp/test-photo.jpg',
    ]);
    await execFileAsync('docker', [
      'exec',
      containerName,
      'ffmpeg',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc=duration=1:size=320x240:rate=24',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '/tmp/test-video.mp4',
    ]);
    await execFileAsync('docker', ['cp', `${containerName}:/tmp/test-photo.jpg`, path.join(tmpDir, 'test-photo.jpg')]);
    await execFileAsync('docker', ['cp', `${containerName}:/tmp/test-video.mp4`, path.join(tmpDir, 'test-video.mp4')]);

    const photoBytes = await fs.readFile(path.join(tmpDir, 'test-photo.jpg'));
    const videoBytes = await fs.readFile(path.join(tmpDir, 'test-video.mp4'));

    // 1. Image metadata
    const imgMetaRes = await fetch(`${baseUrl}/v1/image/metadata`, {
      method: 'POST',
      headers: {
        ...authHeaders,
        'Content-Type': 'application/octet-stream',
        'X-IRR-Filename': 'test-photo.jpg',
        'X-IRR-Options': encodeOptionsHeader({}),
      },
      body: photoBytes,
    });
    if (!imgMetaRes.ok) throw new Error(`/v1/image/metadata failed: ${imgMetaRes.status} ${await imgMetaRes.text()}`);
    const imgMeta = await imgMetaRes.json();
    if (imgMeta.width !== 320 || imgMeta.height !== 240) {
      throw new Error(`Unexpected image dimensions: ${JSON.stringify(imgMeta)}`);
    }
    console.log(`[verify] /v1/image/metadata OK: ${imgMeta.width}x${imgMeta.height}`);

    // 2. Image session -> thumbhash + webp thumbnail -> close
    const openRes = await fetch(`${baseUrl}/v1/image/sessions`, {
      method: 'POST',
      headers: {
        ...authHeaders,
        'Content-Type': 'application/octet-stream',
        'X-IRR-Filename': 'test-photo.jpg',
        'X-IRR-Options': encodeOptionsHeader({ profile: 'srgb', strict: true }),
      },
      body: photoBytes,
    });
    if (openRes.status !== 201) throw new Error(`/v1/image/sessions failed: ${openRes.status} ${await openRes.text()}`);
    const opened = await openRes.json();
    const { sessionId } = opened;
    if (opened.width !== 320 || opened.height !== 240 || typeof opened.isTransparent !== 'boolean') {
      throw new Error(`Missing bitmap metadata on session create: ${JSON.stringify(opened)}`);
    }

    const [hashRes, thumbRes] = await Promise.all([
      fetch(`${baseUrl}/v1/image/sessions/${sessionId}/thumbhash`, {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      }),
      fetch(`${baseUrl}/v1/image/sessions/${sessionId}/thumbnail`, {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          options: { size: 150, format: 'webp', quality: 80, effort: 'medium', progressive: false, decodingTier: 0 },
          outputExt: '.webp',
        }),
      }),
    ]);
    if (!hashRes.ok) throw new Error(`/thumbhash failed: ${hashRes.status} ${await hashRes.text()}`);
    if (!thumbRes.ok) throw new Error(`/thumbnail failed: ${thumbRes.status} ${await thumbRes.text()}`);
    const hashBuf = Buffer.from(await hashRes.arrayBuffer());
    const thumbBuf = Buffer.from(await thumbRes.arrayBuffer());
    if (hashBuf.length === 0) throw new Error('Empty thumbhash');
    if (thumbBuf.subarray(0, 4).toString('ascii') !== 'RIFF' || thumbBuf.subarray(8, 12).toString('ascii') !== 'WEBP') {
      throw new Error(`Thumbnail output is not valid WebP (${thumbBuf.length} bytes)`);
    }
    const delRes = await fetch(`${baseUrl}/v1/image/sessions/${sessionId}`, {
      method: 'DELETE',
      headers: authHeaders,
    });
    if (delRes.status !== 204) throw new Error(`Session DELETE returned ${delRes.status}`);
    console.log(`[verify] Image session OK: thumbhash=${hashBuf.length}B, webp=${thumbBuf.length}B`);

    // 3. EXIF read-tags
    const tagsRes = await fetch(`${baseUrl}/v1/metadata/read-tags`, {
      method: 'POST',
      headers: {
        ...authHeaders,
        'Content-Type': 'application/octet-stream',
        'X-IRR-Filename': 'test-photo.jpg',
        'X-IRR-Options': encodeOptionsHeader({}),
      },
      body: photoBytes,
    });
    if (!tagsRes.ok) throw new Error(`/v1/metadata/read-tags failed: ${tagsRes.status} ${await tagsRes.text()}`);
    const tags = await tagsRes.json();
    if (!tags || typeof tags !== 'object') throw new Error('Invalid tags payload');
    console.log(`[verify] /v1/metadata/read-tags OK: ${Object.keys(tags).length} tags`);

    // 4. Video probe, frame extract, and transcode
    const probeRes = await fetch(`${baseUrl}/v1/video/probe`, {
      method: 'POST',
      headers: {
        ...authHeaders,
        'Content-Type': 'application/octet-stream',
        'X-IRR-Filename': 'test-video.mp4',
        'X-IRR-Options': encodeOptionsHeader({}),
      },
      body: videoBytes,
    });
    if (!probeRes.ok) throw new Error(`/v1/video/probe failed: ${probeRes.status} ${await probeRes.text()}`);
    const probeData = await probeRes.json();
    if (!probeData.videoStreams?.length) throw new Error(`No video streams probed: ${JSON.stringify(probeData)}`);
    console.log(`[verify] /v1/video/probe OK: ${probeData.videoStreams[0].codecName} ${probeData.videoStreams[0].width}x${probeData.videoStreams[0].height}`);

    const frameRes = await fetch(`${baseUrl}/v1/video/frame`, {
      method: 'POST',
      headers: {
        ...authHeaders,
        'Content-Type': 'application/octet-stream',
        'X-IRR-Filename': 'test-video.mp4',
        'X-IRR-Options': encodeOptionsHeader({
          inputOptions: ['-skip_frame', 'nointra', '-sws_flags', 'accurate_rnd+full_chroma_int'],
          outputOptions: [
            '-frames:v',
            '1',
            '-c:v',
            'png',
            '-compression_level',
            '0',
            '-f',
            'image2pipe',
            '-vf',
            'scale=flags=accurate_rnd+full_chroma_int:out_range=pc,format=rgb48be',
          ],
          twoPass: false,
          progress: { frameCount: 1, percentInterval: 10 },
        }),
      },
      body: videoBytes,
    });
    if (!frameRes.ok) throw new Error(`/v1/video/frame failed: ${frameRes.status} ${await frameRes.text()}`);
    const frameBuf = Buffer.from(await frameRes.arrayBuffer());
    if (frameBuf.length < 100 || frameBuf[0] !== 0x89 || frameBuf[1] !== 0x50 || frameBuf[2] !== 0x4e || frameBuf[3] !== 0x47) {
      throw new Error(`Invalid PNG frame output (${frameBuf.length} bytes)`);
    }
    console.log(`[verify] /v1/video/frame OK: ${frameBuf.length}B PNG`);

    const transcodeRes = await fetch(`${baseUrl}/v1/video/transcode`, {
      method: 'POST',
      headers: {
        ...authHeaders,
        'Content-Type': 'application/octet-stream',
        'X-IRR-Filename': 'test-video.mp4',
        'X-IRR-Output-Ext': '.mp4',
        'X-IRR-Options': encodeOptionsHeader({
          inputOptions: [],
          outputOptions: [
            '-c:v',
            'libx264',
            '-preset',
            'ultrafast',
            '-crf',
            '28',
            '-movflags',
            '+faststart',
            '-fps_mode',
            'passthrough',
            '-enc_time_base:v',
            '1/1000',
            '-v',
            'verbose',
          ],
          twoPass: false,
          progress: { frameCount: 24, percentInterval: 10 },
        }),
      },
      body: videoBytes,
    });
    if (!transcodeRes.ok) throw new Error(`/v1/video/transcode failed: ${transcodeRes.status} ${await transcodeRes.text()}`);
    const transcodedBuf = Buffer.from(await transcodeRes.arrayBuffer());
    if (transcodedBuf.length < 500 || !transcodedBuf.subarray(0, 64).includes(Buffer.from('ftyp'))) {
      throw new Error(`Invalid MP4 transcode output (${transcodedBuf.length} bytes)`);
    }
    console.log(`[verify] /v1/video/transcode OK: ${transcodedBuf.length}B MP4`);

    // 5. Verify startup contract self-check inside stock ghcr.io/immich-app/immich-server:${immichVersion}
    console.log(`[verify] Testing ESM preload startup contract inside stock ghcr.io/immich-app/immich-server:${immichVersion}...`);
    const pluginDist = path.join(rootDir, 'dist/plugin');
    const { stdout } = await execFileAsync('docker', [
      'run',
      '--rm',
      '--entrypoint',
      'node',
      '-v',
      `${pluginDist}:/opt/immich-remote-render:ro`,
      '-e',
      'NODE_OPTIONS=--import /opt/immich-remote-render/register.mjs',
      '-e',
      'IMMICH_REMOTE_RENDER_URLS=http://127.0.0.1:1',
      '-e',
      'IMMICH_REMOTE_RENDER_OFFLINE_POLICY=fallback',
      `ghcr.io/immich-app/immich-server:${immichVersion}`,
      '-e',
      `import('/usr/src/app/server/dist/repositories/media.repository.js').then(async (m) => {
         const md = await import('/usr/src/app/server/dist/repositories/metadata.repository.js');
         const sc = await import('/usr/src/app/server/dist/cores/storage.core.js');
         console.log(JSON.stringify({
           mediaPatched: Boolean(m.MediaRepository.prototype.__irrPatched),
           metadataPatched: Boolean(md.MetadataRepository.prototype.__irrPatched),
           storagePatched: Boolean(sc.StorageCore.prototype.__irrPatched),
         }));
         process.exit(0);
       }).catch((e) => { console.error(e); process.exit(1); });`,
    ]);
    const contractLine = stdout.trim().split('\n').pop();
    const contractResult = JSON.parse(contractLine);
    if (!contractResult.mediaPatched || !contractResult.metadataPatched || !contractResult.storagePatched) {
      throw new Error(`Startup contract self-check failed inside stock immich-server: ${JSON.stringify(contractResult)}`);
    }
    console.log(`[verify] Stock immich-server:${immichVersion} startup contract OK: ${JSON.stringify(contractResult)}`);
  } finally {
    await execFileAsync('docker', ['rm', '-f', containerName]).catch(() => {});
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((err) => {
  const msg = err instanceof Error ? redactText(err.stack ?? err.message) : redactText(String(err));
  console.error('[verify] FAILED:', msg);
  process.exit(1);
});
