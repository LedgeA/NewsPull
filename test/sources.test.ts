import test from 'node:test';
import assert from 'node:assert/strict';
import { discoverNews, INITIAL_NEWS_SOURCES, parseAddedSource, readNews } from '../workers/sources.ts';
import { collectionWindow } from '../src/shared/manila.ts';
import { fingerprint } from '../workers/cloudflare-blog.ts';
import { createCollector } from '../workers/collector.ts';
import { createRun, RECOVERY_CRON } from '../workers/jobs.ts';
import type { JobNotice } from '../workers/platform.ts';
import { TestDatabase, localSql } from './postgres-fixture.ts';
import { publicationDayRange } from '../workers/sources/policy.ts';

const window = collectionWindow(Date.parse('2026-11-14T15:59:00Z'));
const publishedMs = Date.parse('2026-11-13T01:00:00Z');
const source = (id: string) => INITIAL_NEWS_SOURCES.find((entry) => entry.id === id)!;

function feed(body: string, type = 'application/rss+xml') {
  return new Response(body, { headers: { 'content-type': type } });
}

function rssItem(href: string, date: string, body = '') {
  return `<item><title>Publisher item</title><link>${href}</link><pubDate>${date}</pubDate>${body}</item>`;
}

test('a publisher calendar day exposes inclusive date bounds without inventing a time or offset', () => {
  assert.deepEqual(publicationDayRange('November 9, 2026'), {
    day: '2026-11-09',
    startMs: Date.parse('2026-11-08T10:00:00.000Z'),
    endMs: Date.parse('2026-11-10T11:59:59.999Z'),
  });
  assert.equal(publicationDayRange('2026-02-30'), null);
  assert.equal(publicationDayRange('2026-11-09T13:00:00'), null);
});

test('collection checks every RSS date and distinguishes a feed preview from full text', async () => {
  const initial = source('openai-news');
  const inWindow = rssItem('https://openai.com/index/current?utm_source=rss', 'Fri, 13 Nov 2026 01:00:00 GMT', '<description>Preview.</description>');
  const archived = rssItem('https://openai.com/index/archive', 'Fri, 06 Nov 2026 01:00:00 GMT');
  const future = rssItem('https://openai.com/index/future', 'Sat, 14 Nov 2026 15:59:01 GMT');
  const result = await discoverNews(initial, window, async () => feed(`<rss><channel>${archived}${future}${inWindow}</channel></rss>`));
  assert.deepEqual(result.entries, [{ url: 'https://openai.com/index/current', title: 'Publisher item', publishedMs }]);
});

test('the publisher Atom update time can stage a candidate without dating publication', async () => {
  const initial = source('vercel-atom');
  const xml = `<feed xmlns="http://www.w3.org/2005/Atom"><entry><title>A new feature</title>
    <link href="https://vercel.com/changelog/new-feature"/><updated>2026-11-14T16:00:00Z</updated>
    <content type="html">A listing can provide an excerpt.</content></entry></feed>`;
  const result = await discoverNews(initial, window, async () => feed(xml, 'application/atom+xml'));
  assert.deepEqual(result.entries, [{ url: 'https://vercel.com/changelog/new-feature', title: 'A new feature', publishedMs: null }]);
});

test('feed XML rejects malformed documents, wrong types and doctypes', async () => {
  const initial = source('openai-news');
  for (const body of ['<rss><channel>', '<!DOCTYPE rss SYSTEM "https://example.com/file"><rss><channel/></rss>']) {
    await assert.rejects(discoverNews(initial, window, async () => feed(body)));
  }
  await assert.rejects(discoverNews(initial, window, async () => feed('<rss><channel/></rss>', 'text/html')));
});

test('developer changelog scans an oversized-for-general-RSS feed and retains all qualifying sample entries', async () => {
  const initial = source('cloudflare-changelog');
  const row = (i: number, date: string) => rssItem(`https://developers.cloudflare.com/changelog/post/entry-${i}/`, date,
    `<description>${'Body of the changelog. '.repeat(250)}</description>`);
  const archived = Array.from({ length: 1461 }, (_, i) => row(i, 'Fri, 06 Nov 2026 01:00:00 GMT')).join('');
  const active = Array.from({ length: 40 }, (_, i) => row(i + 1461, 'Fri, 13 Nov 2026 01:00:00 GMT')).join('');
  const result = await discoverNews(initial, window, async () => feed(`<rss><channel>${archived}${active}</channel></rss>`, 'application/xml'));
  assert.equal(result.entries.length, 40);
  assert.equal(result.entries[0]?.url, 'https://developers.cloudflare.com/changelog/post/entry-1461/');
});

test('registration accepts reviewed source kinds and fixes identity to a public repository or Bluesky account', () => {
  assert.equal(parseAddedSource({ kind: 'rss', url: 'https://openai.com/news/rss.xml' })?.id, 'openai-news');
  assert.equal(parseAddedSource({ kind: 'discourse', url: 'https://community.vercel.com/c/projects/19.rss' })?.kind, 'discourse');
  assert.equal(parseAddedSource({ kind: 'rss', url: 'https://developers.cloudflare.com/changelog/rss/workers.xml' })?.kind, 'cloudflare-changelog');
  assert.equal(parseAddedSource({ kind: 'index', url: 'https://www.anthropic.com/news' })?.id, 'anthropic-news');
  assert.equal(parseAddedSource({ kind: 'github', url: 'OpenAI/SDK' })?.url, 'https://github.com/openai/sdk');
  assert.equal(parseAddedSource({ kind: 'bluesky', url: '@Person.bsky.social' })?.url, 'https://bsky.app/profile/person.bsky.social');
  for (const url of ['http://openai.com/news/rss.xml', 'https://openai.com:444/news/rss.xml', 'https://openai.com/news/rss.xml?url=other',
    'https://openai.com@127.0.0.1/news/rss.xml', 'https://openai.com.evil.test/news/rss.xml', 'https://openai.com/arbitrary.xml']) {
    assert.equal(parseAddedSource({ kind: 'rss', url }), null);
  }
  assert.equal(parseAddedSource({ kind: 'github', url: 'https://github.com/a/../b' }), null);
  assert.equal(parseAddedSource({ kind: 'bluesky', url: 'https://bsky.app/profile/person.bsky.social/post/somepost' }), null);
});

test('an article redirect is confined to the publisher path policy', async () => {
  const initial = source('deepmind-blog');
  const original = 'https://deepmind.google/blog/example/';
  const visited: string[] = [];
  await assert.rejects(readNews(initial, { url: original, title: 'Example', publishedMs }, async (input, options) => {
    visited.push(String(input));
    assert.equal(options?.redirect, 'manual');
    return new Response(null, { status: 302, headers: { location: 'https://blog.google/technology/ai/some-article/' } });
  }));
  assert.deepEqual(visited, [original]);
});

test('undated transcript sources hold for first release evidence', async () => {
  for (const id of ['standup-transcripts', 'ai-engineer-transcripts']) {
    const result = await discoverNews(source(id), window, async () => assert.fail('held transcript bodies should never be fetched'));
    assert.equal(result.state, 'held');
    assert.deepEqual(result.entries, []);
  }
});

test('GitHub uses the public releases API and only accepts published written releases for the selected repository', async () => {
  const initial = parseAddedSource({ kind: 'github', url: 'Example/Widget' })!;
  const entry = { tag_name: 'v1', name: 'Widget 1', html_url: 'https://github.com/Example/Widget/releases/tag/v1',
    draft: false, published_at: '2026-11-13T01:00:00Z', body: 'Introduces support for the new renderer.', author: { login: 'maintainer' } };
  const result = await discoverNews(initial, window, async (input, options) => {
    assert.equal(String(input), 'https://api.github.com/repos/example/widget/releases?per_page=30&page=1');
    assert.equal(options?.redirect, 'manual');
    return Response.json([entry, { ...entry, html_url: 'https://github.com/other/widget/releases/tag/v1' },
      { ...entry, html_url: 'https://github.com/Example/Widget/releases/tag/v2', draft: true },
      { ...entry, html_url: 'https://github.com/Example/Widget/releases/tag/v3', published_at: null }]);
  });
  assert.deepEqual(result.entries, [{ url: 'https://github.com/example/widget/releases/tag/v1', title: 'Widget 1', publishedMs,
    body: 'Introduces support for the new renderer.', author: 'maintainer' }]);
});

test('written releases return canonical paper references from explicit text without making a request', async () => {
  const initial = parseAddedSource({ kind: 'github', url: 'Example/Widget' })!;
  const result = await readNews(initial, {
    url: 'https://github.com/example/widget/releases/tag/v1', title: 'Widget 1', publishedMs,
    body: 'Implements [the paper](https://arxiv.org/pdf/2601.12345v2.pdf), arXiv:2601.12345v1. DOI: 10.1234/EXAMPLE. https://openreview.net/forum?id=example123&referrer=example https://other.test/paper',
  }, async () => assert.fail('Extracting known written text should not make requests'));
  assert.deepEqual(result?.researchReferences, [
    'https://arxiv.org/abs/2601.12345', 'https://doi.org/10.1234/example', 'https://openreview.net/forum?id=example123',
  ]);
});

test('Bluesky follows the resolved author feed and excludes reposts and external embeds', async () => {
  const initial = parseAddedSource({ kind: 'bluesky', url: 'example.bsky.social' })!;
  const did = 'did:plc:abcdefghijklmnopqrstuvwx';
  const record = { $type: 'app.bsky.feed.post', createdAt: '2026-11-13T01:00:00Z', text: 'Original written commentary.', embed: { external: { uri: 'https://example.org/preview' } } };
  const post = { author: { did, handle: 'example.bsky.social' }, uri: `at://${did}/app.bsky.feed.post/1234`, record };
  const result = await discoverNews(initial, window, async (input, options) => {
    const url = new URL(String(input));
    assert.equal(url.origin, 'https://public.api.bsky.app');
    assert.equal(options?.redirect, 'manual');
    if (url.pathname === '/xrpc/app.bsky.actor.getProfile') return Response.json({ did, handle: 'example.bsky.social', displayName: 'Example' });
    assert.equal(url.pathname, '/xrpc/app.bsky.feed.getAuthorFeed');
    assert.equal(url.searchParams.get('actor'), did);
    return Response.json({ feed: [{ post }, { post: { ...post, uri: `at://${did}/app.bsky.feed.post/1235` }, reason: { $type: 'app.bsky.feed.defs#reasonRepost' } },
      { post: { ...post, uri: `at://${did}/app.bsky.feed.post/1236`, record: { ...record, text: '   ' } } }] });
  });
  assert.deepEqual(result.entries, [{ url: `https://bsky.app/profile/${did}/post/1234`, title: 'Bluesky post by Example', publishedMs,
    body: 'Original written commentary.', author: 'Example' }]);
});

test('natural rediscovery renews only changed text, and cleanup preserves the story and source identity', async (t) => {
  using sql = new TestDatabase();
  const DB = localSql(sql);
  const first = Date.parse('2026-11-13T02:00:00Z');
  const day = 86_400_000;
  let now = first;
  t.mock.method(Date, 'now', () => now);
  const notices: JobNotice[] = [];
  const screens: JobNotice[] = [];
  const env = { DB, COLLECTOR_QUEUE: { async send(body: JobNotice) { notices.push(body); } },
    EDITORIAL_QUEUE: { async send(body: JobNotice) { screens.push(body); } } };
  const release = parseAddedSource({ kind: 'github', url: 'example/widget' })!;
  const url = 'https://github.com/example/widget/releases/tag/v1';
  let body = 'The service now supports the new parser.';
  let cutoff = first;
  const collector = createCollector({ sources: async () => [{ ...release, enabled: true }], researchChannels: [],
    discover: async () => ({ entries: [{ url, title: 'Parser support', publishedMs, body }] }) });
  const run = async () => {
    const id = await createRun(DB, env.COLLECTOR_QUEUE, { kind: 'scheduled', scheduledMs: cutoff++ }, now);
    while (notices.length) {
      await collector.queue({ messages: [{ body: notices.shift()!, ack() {}, retry() {} }] }, env);
      assert.equal(sql.prepare("SELECT count(*) AS n FROM refresh_work WHERE kind='extract' AND payload LIKE ?").get('%' + body + '%')?.n, 0);
    }
    assert.equal(sql.prepare('SELECT completed_ms FROM refresh_runs WHERE id=?').get(id)?.completed_ms, now);
  };
  const article = () => sql.prepare('SELECT id, url, expires_ms FROM articles WHERE url=?').get(url)!;
  await run();
  assert.equal(article().expires_ms, first + 7 * day);
  sql.prepare(`INSERT INTO stories(id,headline,brief,genres_json,reviewed_fingerprint,edition,surfaced_edition,published_ms)
    SELECT id,title,'Saved brief','[]',fingerprint,edition,edition,published_ms FROM articles`).run();
  now += day;
  await run();
  assert.equal(article().expires_ms, first + 7 * day);
  assert.equal(screens.length, 1);

  now = first + 7 * day;
  await collector.scheduled({ cron: RECOVERY_CRON, scheduledTime: now }, env);
  assert.equal(sql.prepare('SELECT count(*) AS n FROM article_text').get()?.n, 0);
  assert.equal(sql.prepare('SELECT brief FROM stories').get()?.brief, 'Saved brief');
  assert.equal(article().url, url);
  // Each of these independently scheduled runs has its own original, in-window cutoff.
  notices.length = 0;
  await run();
  assert.equal(sql.prepare('SELECT count(*) AS n FROM article_text').get()?.n, 0);
  body = 'The service now supports a second parser.';
  await run();
  assert.equal(article().expires_ms, now + 7 * day);
  assert.equal(sql.prepare('SELECT body FROM article_text').get()?.body, body);
  assert.equal(screens.at(-1)?.id, `screen:${article().id}:${await fingerprint(body)}`);
  // Returning to an earlier body is another observed edit and needs a fresh comparison.
  sql.prepare("UPDATE jobs SET done_ms=? WHERE id=?").run(now, screens[0].id);
  now += 100;
  body = 'The service now supports the new parser.';
  await run();
  assert.equal(article().expires_ms, now + 7 * day);
  assert.equal(screens.at(-1)?.id, screens[0].id);
  assert.equal(sql.prepare('SELECT done_ms FROM jobs WHERE id=?').get(screens[0].id)?.done_ms, null);
});

test('an undated rediscovery of a known older article does not fetch its page', async () => {
  using sql = new TestDatabase();
  const DB = localSql(sql);
  const feedSource = source('openai-news');
  const url = 'https://openai.com/index/old';
  const start = collectionWindow(Date.now()).startMs;
  sql.prepare('INSERT INTO articles(id,url,title,published_ms,edition) VALUES(?,?,?,?,?)')
    .run(await fingerprint(url), url, 'Old article', start - 1, 'previous');
  const notices: JobNotice[] = [];
  const env = { DB, COLLECTOR_QUEUE: { async send(body: JobNotice) { notices.push(body); } },
    EDITORIAL_QUEUE: { async send() {} } };
  let reads = 0;
  const collector = createCollector({ sources: async () => [{ ...feedSource, enabled: true }], researchChannels: [],
    discover: async () => ({ entries: [{ url, title: 'Old article', publishedMs: null }] }),
    read: async () => { reads++; return null; } });
  await createRun(DB, env.COLLECTOR_QUEUE, { kind: 'manual', key: 'old' });
  while (notices.length) await collector.queue({ messages: [{ body: notices.shift()!, ack() {}, retry() {} }] }, env);
  assert.equal(reads, 0);
  assert.equal(sql.prepare("SELECT outcome FROM refresh_work WHERE kind='extract'").get()?.outcome, 'skipped');
});

test('a slow earlier extraction cannot replace a newer observation', async (t) => {
  using sql = new TestDatabase();
  const DB = localSql(sql);
  const first = Date.parse('2026-11-13T02:00:00Z');
  let now = first;
  t.mock.method(Date, 'now', () => now);
  const notices: JobNotice[] = [];
  const screens: JobNotice[] = [];
  const env = { DB, COLLECTOR_QUEUE: { async send(body: JobNotice) { notices.push(body); } },
    EDITORIAL_QUEUE: { async send(body: JobNotice) { screens.push(body); } } };
  const feedSource = source('openai-news');
  const url = 'https://openai.com/index/current';
  const release = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  let calls = 0;
  const collector = createCollector({ sources: async () => [{ ...feedSource, enabled: true }], researchChannels: [],
    discover: async () => ({ entries: [{ url, title: 'Release', publishedMs }] }),
    read: async () => {
      if (++calls === 1) {
        started.resolve();
        await release.promise;
        return { body: 'Original report.' };
      }
      return { body: 'Revised report with a new fact.' };
    } });
  const deliver = () => collector.queue({ messages: [{ body: notices.shift()!, ack() {}, retry() {} }] }, env);
  await createRun(DB, env.COLLECTOR_QUEUE, { kind: 'manual', key: 'first' });
  await deliver();
  await deliver();
  const slow = deliver();
  await started.promise;
  try {
    now += 500;
    await createRun(DB, env.COLLECTOR_QUEUE, { kind: 'manual', key: 'second' });
    while (notices.length) await deliver();
  } finally {
    release.resolve();
    await slow;
  }
  assert.equal(sql.prepare('SELECT body FROM article_text').get()?.body, 'Revised report with a new fact.');
  assert.equal(sql.prepare('SELECT expires_ms FROM articles').get()?.expires_ms, now + 7 * 86_400_000);
  assert.equal(screens.length, 1);
  assert.deepEqual(sql.prepare("SELECT run_id,outcome FROM refresh_work WHERE kind='extract' ORDER BY run_id").all(), [
    { run_id: 'manual:first', outcome: 'skipped' }, { run_id: 'manual:second', outcome: 'captured' },
  ]);
});
