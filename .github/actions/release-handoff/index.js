// Pass files between jobs through a draft GitHub Release (no dependencies).
'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { pipeline } = require('stream/promises');
const { Transform } = require('stream');

const API = process.env.GITHUB_API_URL || 'https://api.github.com';
const REPO = process.env.GITHUB_REPOSITORY;
// Only drafts carrying this title are ever modified or deleted.
const TITLE = 'Temporary CI files (do not publish)';
const BODY = 'Files exchanged between the jobs of a workflow. Managed automatically: do not publish or edit.';
const MAX_ASSET = Number(process.env.HANDOFF_MAX_ASSET || 2000000000); // GitHub refuses 2 GiB and above
const PART_SIZE = Number(process.env.HANDOFF_PART_SIZE || 1073741824);
const RETRY_MS = Number(process.env.HANDOFF_RETRY_MS || 5000);
const POLL_MS = Number(process.env.HANDOFF_POLL_MS || 15000);
const IDLE_MS = Number(process.env.HANDOFF_IDLE_MS || 120000);
// GitHub can take several minutes to answer once it has received a large file.
const STORE_MS = Number(process.env.HANDOFF_STORE_MS || 900000);
const ATTEMPTS = 4;

const input = (n) => (process.env[`INPUT_${n.toUpperCase()}`] || '').trim();
const lines = (n) => input(n).split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mb = (n) => `${Math.round(n / 1048576)} MiB`;
const token = input('github_token');

// GitHub replaces the characters it does not accept in asset names: do it first, the same way for all jobs.
const assetName = (n) => n.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^A-Za-z0-9._-]+/g, '.').replace(/^\.+|\.+$/g, '');

class HttpError extends Error {
  constructor(status, method, url, text, retryAfter) {
    super(`${method} ${url.split('?')[0]} -> HTTP ${status} ${text.slice(0, 300)}`);
    this.status = status;
    this.retryAfter = retryAfter;
    this.retry = status >= 500 || status === 408 || status === 429 || (status === 403 && /rate limit|abuse/i.test(text));
  }
}

// Resolves with the response (not read) for 2xx and 3xx.
function open(method, url, { headers = {}, auth = true, body, length, file } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const h = { 'User-Agent': 'release-handoff', 'X-GitHub-Api-Version': '2022-11-28', Accept: 'application/vnd.github+json', ...headers };
    if (auth) h.Authorization = `Bearer ${token}`;
    if (length !== undefined) h['Content-Length'] = length;
    const req = (u.protocol === 'http:' ? http : https).request(u, { method, headers: h, agent: false }, (res) => {
      if (res.statusCode < 400) return resolve(res);
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { if (text.length < 2000) text += c; });
      res.on('end', () => reject(new HttpError(res.statusCode, method, url, text, Number(res.headers['retry-after']) || 0)));
      res.on('error', reject);
    });
    let idle = IDLE_MS;
    req.setTimeout(idle);
    req.on('timeout', () => req.destroy(new Error(`${method} ${u.host}: no activity for ${idle / 1000}s`)));
    if (file) req.on('finish', () => { idle = STORE_MS; req.setTimeout(idle); });
    req.on('error', reject);
    if (file) {
      const src = fs.createReadStream(file.path, { start: file.start, end: file.end });
      src.on('error', (e) => req.destroy(e));
      req.on('close', () => src.destroy());
      src.pipe(req);
    } else req.end(body);
  });
}

async function retrying(what, fn) {
  for (let i = 1; ; i++) {
    try { return await fn(); } catch (e) {
      if (i >= ATTEMPTS || (e instanceof HttpError && !e.retry)) throw e;
      console.log(`[WARN] ${what}: ${e.message} (attempt ${i}/${ATTEMPTS})`);
      await sleep(Math.max(RETRY_MS * i, (e.retryAfter || 0) * 1000));
    }
  }
}

const api = (method, url, payload) => retrying(`${method} ${url}`, async () => {
  const body = payload ? JSON.stringify(payload) : undefined;
  const res = await open(method, url.startsWith('http') ? url : `${API}/repos/${REPO}${url}`, {
    body, length: body ? Buffer.byteLength(body) : undefined, headers: body ? { 'Content-Type': 'application/json' } : {},
  });
  let text = '';
  for await (const c of res) text += c;
  return text ? JSON.parse(text) : null;
});

async function drafts(match) {
  const found = [];
  for (let page = 1; ; page++) {
    const list = await api('GET', `/releases?per_page=100&page=${page}`);
    found.push(...list.filter((r) => r.draft === true && r.name === TITLE && match(r.tag_name)));
    if (list.length < 100) return found;
  }
}

async function remove(url) {
  try { await api('DELETE', url); } catch (e) { if (e.status !== 404) throw e; }
}

// "name" or "name.part2of3"
function piece(asset, name) {
  if (asset.name === name) return { i: 1, n: 1 };
  if (!asset.name.startsWith(`${name}.part`)) return null;
  const m = /^(\d+)of(\d+)$/.exec(asset.name.slice(name.length + 5));
  return m ? { i: Number(m[1]), n: Number(m[2]) } : null;
}

async function upload(tag) {
  const files = lines('files');
  if (!files.length) throw new Error('No file to upload');
  for (const f of files) {
    const st = fs.existsSync(f) && fs.statSync(f);
    if (!st || !st.isFile() || st.size === 0) throw new Error(`Missing or empty file: ${f}`);
  }
  // Two jobs may create the draft at the same time: duplicates are fine, every mode looks at all of them.
  let list = await drafts((t) => t === tag);
  if (!list.length) list = [await api('POST', '/releases', { tag_name: tag, name: TITLE, body: BODY, draft: true })];
  const base = list[0].upload_url.replace(/\{.*$/, '');
  for (const f of files) {
    const name = assetName(path.basename(f));
    const size = fs.statSync(f).size;
    const n = size <= MAX_ASSET ? 1 : Math.ceil(size / PART_SIZE);
    for (const a of list.flatMap((r) => r.assets || [])) if (piece(a, name)) await remove(`/releases/assets/${a.id}`);
    const t0 = Date.now();
    for (let i = 1; i <= n; i++) {
      const start = n === 1 ? 0 : (i - 1) * PART_SIZE;
      const end = n === 1 ? size - 1 : Math.min(size, i * PART_SIZE) - 1;
      const part = n === 1 ? name : `${name}.part${i}of${n}`;
      let first = true;
      await retrying(`upload ${part}`, async () => {
        if (!first) { // a failed upload can leave an incomplete asset
          for (const a of await api('GET', `/releases/${list[0].id}/assets?per_page=100`)) {
            if (a.name !== part) continue;
            if (a.state === 'uploaded' && a.size === end - start + 1) return; // stored, only the answer was lost
            await remove(`/releases/assets/${a.id}`);
          }
        }
        first = false;
        let res;
        try {
          res = await open('POST', `${base}?name=${encodeURIComponent(part)}`, {
            headers: { 'Content-Type': 'application/octet-stream' }, length: end - start + 1, file: { path: f, start, end },
          });
        } catch (e) {
          if (e.status === 422) e.retry = true; // already_exists: removed before the next attempt
          throw e;
        }
        let text = '';
        for await (const c of res) text += c;
        const a = JSON.parse(text);
        if (a.name !== part || a.size !== end - start + 1) throw new Error(`stored as ${a.name}, ${a.size} bytes`);
      });
    }
    console.log(`Uploaded ${name} (${mb(size)}${n > 1 ? `, ${n} parts` : ''}) in ${Math.round((Date.now() - t0) / 1000)}s`);
    if (input('delete_files') === 'true') fs.rmSync(f);
  }
}

function complete(assets, name) {
  const got = new Map();
  let n = 0;
  for (const a of assets) {
    const p = a.state === 'uploaded' && piece(a, name);
    if (p) { got.set(p.i, a); n = p.n; }
  }
  return n && got.size === n ? [...got.keys()].sort((x, y) => x - y).map((i) => got.get(i)) : null;
}

async function fetchPart(asset, out, offset) {
  let res = await open('GET', asset.url, { headers: { Accept: 'application/octet-stream' } });
  if (res.statusCode >= 300) { // signed storage URL: never send the token there
    res.resume();
    res = await open('GET', res.headers.location, { auth: false, headers: { Accept: '*/*' } });
  }
  const hash = crypto.createHash('sha256');
  let size = 0;
  const tap = new Transform({ transform(c, _e, cb) { hash.update(c); size += c.length; cb(null, c); } });
  await pipeline(res, tap, fs.createWriteStream(out, { flags: 'r+', start: offset }));
  if (size !== asset.size) throw new Error(`${asset.name}: ${size} bytes instead of ${asset.size}`);
  const digest = `sha256:${hash.digest('hex')}`;
  if (asset.digest && asset.digest !== digest) throw new Error(`${asset.name}: wrong SHA-256`);
}

async function download(tag) {
  const names = lines('names').map(assetName);
  const out = input('output');
  if (!names.length || !out) throw new Error('names and output are required');
  const limit = Date.now() + Number(input('wait_minutes') || 2) * 60000;
  let name; let parts;
  for (;;) {
    const assets = (await drafts((t) => t === tag)).flatMap((r) => r.assets || []);
    for (name of names) if ((parts = complete(assets, name))) break;
    if (parts) break;
    if (Date.now() + POLL_MS > limit) throw new Error(`Not found in ${tag}: ${names.join(', ')}`);
    console.log(`Waiting for ${names.join(' or ')}...`);
    await sleep(POLL_MS);
  }
  fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
  const tmp = `${out}.partial`;
  fs.writeFileSync(tmp, '');
  const t0 = Date.now();
  let offset = 0;
  for (const a of parts) {
    await retrying(`download ${a.name}`, () => fetchPart(a, tmp, offset));
    offset += a.size;
  }
  fs.truncateSync(tmp, offset);
  fs.rmSync(out, { recursive: true, force: true });
  fs.renameSync(tmp, out);
  console.log(`Downloaded ${name} (${mb(offset)}) in ${Math.round((Date.now() - t0) / 1000)}s -> ${out}`);
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `name=${name}\n`);
}

async function clean(tag) {
  const oldest = Date.now() - Number(input('max_age_days') || 7) * 86400000;
  for (const r of await drafts((t) => t === tag || /^handoff-\d+$/.test(t))) {
    // created_at is the date of the commit, not of the draft: use the date of the files.
    const dates = (r.assets || []).map((a) => Date.parse(a.updated_at || a.created_at));
    if (r.tag_name !== tag && (!dates.length || Math.max(...dates) > oldest)) continue;
    await remove(`/releases/${r.id}`);
    console.log(`Deleted draft ${r.tag_name} (${dates.length} files)`);
  }
}

async function main() {
  const tag = input('tag') || `handoff-${process.env.GITHUB_RUN_ID}`;
  const run = { upload, download, clean }[input('mode')];
  if (!run) throw new Error(`Unknown mode: ${input('mode')}`);
  if (!/^[A-Za-z0-9._-]+$/.test(tag)) throw new Error(`Invalid tag: ${tag}`);
  if (!token || !REPO) throw new Error('github_token and GITHUB_REPOSITORY are required');
  await run(tag);
}

main().catch((e) => {
  const hint = e.status === 403 || e.status === 404 ? ' (does the job have "contents: write"?)' : '';
  console.log(`::error title=Release handoff::${String(e.message).replace(/\r?\n/g, ' ')}${hint}`);
  process.exitCode = 1;
});
