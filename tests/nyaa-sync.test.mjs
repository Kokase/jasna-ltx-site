import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import sync from '../scripts/sync.js';

const run = promisify(execFile);
const { parseRss, updateIncoming, fillMissingLinks } = sync;
const now = new Date('2026-11-24T00:00:00Z');
const hash = '0123456789ABCDEF0123456789ABCDEF01234567';
const magnet = `magnet:?xt=urn:btih:${hash.toLowerCase()}`;
const torrent = 'https://example.invalid/download/42.torrent';
const rss = (items = '') => `<?xml version="1.0"?><rss xmlns:nyaa="https://example.invalid/nyaa"><channel>${items}</channel></rss>`;
const entry = (title, link, infoHash = '') => `<item><title>${title}</title><link>${link}</link><nyaa:infoHash>${infoHash}</nyaa:infoHash></item>`;

test('RSS info hashes become magnets; a torrent URL without a valid hash is not a download link', () => {
  const ed2k = 'ed2k://|file|fixture|42|0123456789abcdef0123456789abcdef|/';
  const releases = parseRss(rss(entry('ABC-001', torrent, hash) + entry('ABC-002', torrent, 'not-a-hash')
    + entry('ABC-003', `${magnet}&amp;dn=fixture`) + entry('ABC-004', ed2k)));
  assert.deepEqual(releases.map(release => release.link), [magnet, '', `${magnet}&dn=fixture`, ed2k]);
  assert.deepEqual(parseRss(rss()), []);
  assert.throws(() => parseRss('<html>Access denied</html>'), /Expected an RSS document/);
});

test('refreshes legacy torrent entries, deduplicates releases, and skips ambiguous titles', () => {
  const previous = { items: [{ code: 'ABC-001', title: 'keep', link: torrent, linkType: 'ed2k' }] };
  const releases = parseRss(rss(entry('release@ABC-001_LTX', torrent, hash) + entry('XYZ-004', torrent, hash)
    + entry('XYZ-004', torrent, hash) + entry('XYZ-005 / XYZ-006', torrent, hash)));
  const updated = updateIncoming(previous, releases, now);
  assert.equal(updated.added, 1);
  assert.equal(updated.repaired, 1);
  assert.deepEqual(updated.document.items.map(item => [item.code, item.link, item.linkType]),
    [['XYZ-004', magnet, 'magnet'], ['ABC-001', magnet, 'magnet']]);
  assert.equal(updated.document.items[1].title, 'keep');
  assert.equal(previous.items[0].link, torrent);
  assert.equal(updateIncoming(updated.document, releases, now).document, updated.document);
});

test('only fills missing links for unique exact numbers and preserves catalogue metadata', () => {
  const catalogue = { actors: ['actor'], items: [
    { code: 'abc-001', title: 'keep', cover: 'keep', links: [' '] },
    { code: 'ABC-002', links: ['existing'], pending_links: ['existing'] },
    { code: 'ABC-003', link: 'existing' },
    { code: 'ABC-004', links: [] },
    { code: 'ABC-005', links: [] },
    { code: 'ABC-006', links: [] },
    { code: 'ABC_006', links: [] },
  ] };
  const incoming = { items: [
    ...['ABC-001', 'ABC-002', 'ABC-003', 'ABC-05', 'ABC-006', 'ABC-007'].map(code => ({ code, link: magnet })),
    { code: 'ABC-004', link: torrent, linkType: 'ed2k' },
  ] };
  const merged = fillMissingLinks(catalogue, incoming, now);
  assert.equal(merged.filled, 1);
  assert.deepEqual(merged.document, { ...catalogue, updated_at: now.toISOString(), items: [
    { ...catalogue.items[0], links: [magnet], pending_links: [magnet] }, ...catalogue.items.slice(1),
  ] });
  assert.equal(fillMissingLinks(merged.document, incoming, now).document, merged.document);
});

test('CLI: dry-run and invalid RSS do not write; persists candidates and merges the backlog later', async t => {
  const root = await mkdtemp(join(tmpdir(), 'nyaa-sync-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const script = join(root, 'scripts/sync.js');
  const movies = join(root, 'data/movies.json');
  const incoming = join(root, 'data/nyaa-incoming.json');
  await mkdir(join(root, 'scripts'));
  await mkdir(join(root, 'data'));
  await copyFile(new URL('../scripts/sync.js', import.meta.url), script);
  await writeFile(movies, JSON.stringify({ items: [] }));
  const originalIncoming = JSON.stringify({ items: [] });
  await writeFile(incoming, originalIncoming);

  let body = rss(entry('ABC-001', torrent, hash));
  const server = createServer((_request, response) => response.end(body));
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const env = { ...process.env, NYAA_BASE: `http://127.0.0.1:${server.address().port}`, MAX_ITEMS: '100' };
  const execute = (...args) => run(process.execPath, [script, ...args], { env, timeout: 5000 });

  assert.match((await execute('--dry-run')).stdout, /added=1 repaired=0 filled=0/);
  assert.equal(await readFile(incoming, 'utf8'), originalIncoming);
  assert.equal(await readFile(movies, 'utf8'), JSON.stringify({ items: [] }));
  assert.match((await execute()).stdout, /added=1 repaired=0 filled=0/);
  assert.equal(JSON.parse(await readFile(incoming, 'utf8')).items[0].link, magnet);

  const before = JSON.stringify({ items: [{ code: 'ABC-001', title: 'Existing title', links: [] }] });
  await writeFile(movies, before);
  body = '<html>Access denied</html>';
  await assert.rejects(execute(), error => error.code === 1 && /valid RSS feed/.test(error.stderr));
  assert.equal(await readFile(movies, 'utf8'), before);

  body = rss();
  assert.match((await execute()).stdout, /rss=0 usable=0 added=0 repaired=0 filled=1/);
  const result = await readFile(movies, 'utf8');
  assert.deepEqual(JSON.parse(result).items, [{ code: 'ABC-001', title: 'Existing title', links: [magnet], pending_links: [magnet] }]);
  assert.match((await execute()).stdout, /filled=0/);
  assert.equal(await readFile(movies, 'utf8'), result);
});
