#!/usr/bin/env node
/**
 * Refresh content/image-dimensions.json, the store of delivered pixel sizes
 * for Cloudinary body images referenced from authored Markdown.
 *
 * The content processor uses the store to emit width/height attributes on
 * body <img> tags so browsers can reserve the aspect ratio before the image
 * loads (CLS). Sizes are measured from the actual `t_body` delivery, so they
 * always match what the browser receives.
 *
 * Usage:
 *   node scripts/refresh-image-dimensions.mjs [--dry-run] [--force]
 *
 * - Default: fetch only public IDs missing from the store.
 * - --force: refetch every referenced public ID.
 * - --dry-run: report what would change without writing the store.
 */
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const contentRoots = [path.join(repoRoot, 'content/blog'), path.join(repoRoot, 'content/notes')];
const storePath = path.join(repoRoot, 'content/image-dimensions.json');
const cloudName = process.env.PUBLIC_CLOUDINARY_CLOUD_NAME ?? 'damonge';
const concurrency = 5;
const maxHeaderBytes = 512 * 1024;

const args = new Set(process.argv.slice(2));
const dryRun = args.has('--dry-run');
const force = args.has('--force');

async function listMarkdownFiles(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listMarkdownFiles(full)));
    } else if (/\.mdx?$/.test(entry.name)) {
      files.push(full);
    }
  }
  return files;
}

/** Mirror of getBodyImagePublicId in packages/content-processor (image-transform.ts). */
function toPublicId(src) {
  if (/^(?:\/\/|[A-Za-z][A-Za-z0-9+.-]*:)/.test(src)) {
    return undefined;
  }
  const rawPath = src.split(/[?#]/, 1)[0] ?? '';
  const normalized = rawPath.startsWith('/') ? rawPath.slice(1) : rawPath.replace(/^\.\//, '');
  if (normalized.split('/').includes('..')) {
    return undefined;
  }
  const filenameStart = normalized.lastIndexOf('/') + 1;
  const extensionStart = normalized.lastIndexOf('.');
  const hasExtension = extensionStart > filenameStart && extensionStart < normalized.length - 1;
  return hasExtension ? normalized.slice(0, extensionStart) : normalized;
}

function collectPublicIds(markdown) {
  const ids = new Set();
  for (const match of markdown.matchAll(/!\[[^\]]*\]\(([^)\s]+)/g)) {
    const id = match[1] && toPublicId(match[1]);
    if (id) ids.add(id);
  }
  for (const match of markdown.matchAll(/<img[^>]+src=["']([^"']+)["']/g)) {
    const id = match[1] && toPublicId(match[1]);
    if (id) ids.add(id);
  }
  return ids;
}

function parsePng(buf) {
  if (buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47) return undefined;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

function parseGif(buf) {
  if (buf.length < 10 || buf.toString('ascii', 0, 3) !== 'GIF') return undefined;
  return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
}

function parseWebp(buf) {
  if (
    buf.length < 30 ||
    buf.toString('ascii', 0, 4) !== 'RIFF' ||
    buf.toString('ascii', 8, 12) !== 'WEBP'
  ) {
    return undefined;
  }
  const chunk = buf.toString('ascii', 12, 16);
  if (chunk === 'VP8X') {
    return {
      width: 1 + buf.readUIntLE(24, 3),
      height: 1 + buf.readUIntLE(27, 3),
    };
  }
  if (chunk === 'VP8L') {
    const b = buf.readUInt32LE(21);
    return { width: 1 + (b & 0x3fff), height: 1 + ((b >> 14) & 0x3fff) };
  }
  if (chunk === 'VP8 ') {
    return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
  }
  return undefined;
}

function parseJpeg(buf) {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return undefined;
  let offset = 2;
  while (offset + 9 < buf.length) {
    if (buf[offset] !== 0xff) return undefined;
    const marker = buf[offset + 1];
    // Standalone markers without a length segment.
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }
    const length = buf.readUInt16BE(offset + 2);
    const isSof =
      marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof) {
      return { height: buf.readUInt16BE(offset + 5), width: buf.readUInt16BE(offset + 7) };
    }
    offset += 2 + length;
  }
  return undefined;
}

function parseSvg(buf) {
  const head = buf.toString('utf8', 0, 4096);
  const tag = head.match(/<svg\b[^>]*>/);
  if (!tag) return undefined;
  const width = tag[0].match(/\bwidth="([\d.]+)"/);
  const height = tag[0].match(/\bheight="([\d.]+)"/);
  if (width && height) {
    return { width: Math.round(Number(width[1])), height: Math.round(Number(height[1])) };
  }
  const viewBox = tag[0].match(/\bviewBox="[\d.\s-]*?\s([\d.]+)\s+([\d.]+)"/);
  if (viewBox) {
    return { width: Math.round(Number(viewBox[1])), height: Math.round(Number(viewBox[2])) };
  }
  return undefined;
}

function parseDimensions(buf) {
  return parsePng(buf) ?? parseGif(buf) ?? parseWebp(buf) ?? parseJpeg(buf) ?? parseSvg(buf);
}

async function fetchDimensions(publicId) {
  const url = `https://res.cloudinary.com/${cloudName}/image/upload/t_body/${publicId}`;
  const response = await fetch(url);
  if (!response.ok || !response.body) {
    throw new Error(`HTTP ${response.status} for ${publicId}`);
  }
  const reader = response.body.getReader();
  let buf = Buffer.alloc(0);
  try {
    while (buf.length < maxHeaderBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      buf = Buffer.concat([buf, Buffer.from(value)]);
      const dims = parseDimensions(buf);
      if (dims) return dims;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const dims = parseDimensions(buf);
  if (!dims) {
    throw new Error(`Could not parse dimensions for ${publicId} (${buf.length} bytes read)`);
  }
  return dims;
}

async function main() {
  const files = (await Promise.all(contentRoots.map(listMarkdownFiles))).flat();
  const referenced = new Set();
  for (const file of files) {
    for (const id of collectPublicIds(await readFile(file, 'utf8'))) {
      referenced.add(id);
    }
  }

  let store = { version: 1, entries: {} };
  try {
    store = JSON.parse(await readFile(storePath, 'utf8'));
  } catch {
    // First run: start from an empty store.
  }
  const entries = { ...(store.entries ?? {}) };

  const targets = [...referenced].filter((id) => force || !entries[id]).sort();
  console.log(
    `${referenced.size} referenced images, ${Object.keys(entries).length} stored, ${targets.length} to fetch`,
  );

  const failures = [];
  let cursor = 0;
  async function worker() {
    while (cursor < targets.length) {
      const id = targets[cursor++];
      try {
        entries[id] = await fetchDimensions(id);
      } catch (error) {
        failures.push(`${id}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker));

  const sortedEntries = Object.fromEntries(
    Object.entries(entries).sort(([a], [b]) => a.localeCompare(b)),
  );
  const next = `${JSON.stringify({ version: 1, entries: sortedEntries }, null, 2)}\n`;

  if (dryRun) {
    console.log('Dry run: store not written.');
  } else {
    await writeFile(storePath, next, 'utf8');
    console.log(
      `Wrote ${Object.keys(sortedEntries).length} entries to content/image-dimensions.json`,
    );
  }

  if (failures.length > 0) {
    console.error(`Failed to measure ${failures.length} image(s):`);
    for (const failure of failures) console.error(`  - ${failure}`);
    process.exit(1);
  }
}

await main();
