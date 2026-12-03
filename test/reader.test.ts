import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import test from 'node:test';
import { collectionWindow } from '../src/shared/manila.ts';
import { getBlogFeed } from '../workers/cloudflare-blog.ts';
import { createCollector } from '../workers/collector.ts';
import { createEditorial } from '../workers/editorial.ts';
import { parseBrief, reserveModel } from '../workers/gemini.ts';
import type { Queue, JobNotice } from '../workers/platform.ts';
import reader from '../workers/reader.ts';
import { INITIAL_NEWS_SOURCES, readNews } from '../workers/sources.ts';
import { TestDatabase, localSql } from './postgres-fixture.ts';

function localQueue() {
  const sent: JobNotice[] = [];
  const queue: Queue = {
    async send(notice) { sent.push(notice); },
    async sendBatch(messages) { sent.push(...messages.map(({ body }) => body)); },
  };
  return { sent, queue };
}

test('owner sign-in and refresh drive one stored story with shared reading state', async () => {
  using postgres = new TestDatabase();
  const DB = localSql(postgres);
  const collection = localQueue();
  const editing = localQueue();
  const env = { DB, COLLECTOR_QUEUE: collection.queue, EDITORIAL_QUEUE: editing.queue,
    ASSETS: { async fetch() { return new Response('private shell'); } }, OWNER_PASSWORD: randomBytes(4).toString('hex') };
  let access = '';
  const req = (path: string, init: RequestInit = {}, session = access) => {
    const headers = new Headers(init.headers);
    if (session) headers.set('cookie', session);
    return reader.fetch(new Request(`https://reader.example.test${path}`, { ...init, headers }), env);
  };
  const login = (password = env.OWNER_PASSWORD) => req('/sign-in', {
    method: 'POST', headers: { origin: 'https://reader.example.test', 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ password }),
  }, '');
  assert.equal((await req('/api/feed', {}, '')).status, 401);
  assert.equal((await req('/api/research', {}, '')).status, 401);
  assert.equal((await req('/api/sources', {}, '')).status, 401);
  assert.equal((await req('/')).headers.get('location'), '/sign-in');
  assert.equal((await login('Wrong!87')).status, 401);
  assert.equal((await login(env.OWNER_PASSWORD.slice(1))).status, 401);
  assert.equal((await login(env.OWNER_PASSWORD + 'x')).status, 401);
  const signIn = await login();
  assert.equal(signIn.status, 303);
  assert.match(signIn.headers.get('set-cookie')!, /^__Host-newspull=[a-f0-9]{64}; .*Secure; HttpOnly; SameSite=Strict$/);
  access = signIn.headers.get('set-cookie')!.split(';')[0];
  const secondDevice = (await login()).headers.get('set-cookie')!.split(';')[0];
  assert.notEqual(secondDevice, access);
  assert.equal((await req('/api/feed', {}, '__Host-newspull=' + 'ab'.repeat(32))).status, 401);
  assert.equal((await req('/api/refresh', { method: 'POST', headers: { origin: 'https://other.example.test' } })).status, 403);
  assert.equal(await (await req('/')).text(), 'private shell');
  const update = { origin: 'https://reader.example.test', 'content-type': 'application/json' };
  assert.equal((await req('/api/sources', { method: 'POST', headers: update, body: '{"kind":"rss","url":"https://127.0.0.1/"}' })).status, 400);
  const added = await (await req('/api/sources', { method: 'POST', headers: update,
    body: '{"kind":"github","url":"example/public"}' })).json();
  assert.equal(added.id, 'github:example/public');
  assert.equal((await req('/api/sources/' + encodeURIComponent(added.id), { method: 'PUT', headers: update, body: '{"enabled":false}' })).status, 200);
  assert.equal((await (await req('/api/sources')).json()).sources.find(({ id }: { id: string }) => id === added.id).enabled, false);
  assert.deepEqual((await (await req('/api/research')).json()).papers, []);
  const refresh = () => req('/api/refresh', { method: 'POST', headers: {
    origin: 'https://reader.example.test', 'idempotency-key': 'bc194fa3-51dd-459d-a79e-895cd2c8b726',
  } });
  assert.equal((await refresh()).status, 202);
  assert.equal((await refresh()).status, 202);
  assert.equal(collection.sent.length, 1);

  const articleUrl = 'https://blog.cloudflare.com/test-release/';
  const evidence = 'The preview enables clients to keep a stable address during redeployments.';
  const sourceBody = `${evidence}\n`.repeat(8);
  const cutoff = collectionWindow(Date.now());
  const openai = INITIAL_NEWS_SOURCES.find(({ id }) => id === 'openai-news')!;
  let challengeRequests = 0;
  const collector = createCollector({
    sources: async () => [INITIAL_NEWS_SOURCES[0], openai].map((source) => ({ ...source, enabled: true })),
    researchChannels: [],
    discover: async ({ id }) => ({ entries: id === openai.id ? [
      { url: 'https://openai.com/index/test-release/', title: 'Challenged article', publishedMs: cutoff.startMs },
    ] : [
      { url: articleUrl, title: 'Café stable addresses preview', publishedMs: cutoff.startMs },
      { url: 'https://blog.cloudflare.com/older/', title: 'An earlier story', publishedMs: cutoff.startMs - 1 },
      { url: 'https://blog.cloudflare.com/undated/', title: 'Undated story', publishedMs: null },
    ] }),
    read: async (source, candidate) => {
      if (source.id === openai.id) return readNews(source, candidate, async () => {
        challengeRequests++;
        return new Response('Publisher challenge page', { status: 403, headers: { 'cf-mitigated': 'challenge' } });
      });
      assert.ok([articleUrl, 'https://blog.cloudflare.com/undated/'].includes(candidate.url));
      return { body: sourceBody };
    },
  });
  const deliver = (body: JobNotice) => ({ messages: [{ body, ack() {}, retry() { assert.fail('unexpected retry'); } }] });
  while (collection.sent.length) await collector.queue(deliver(collection.sent.shift()!), env);
  assert.equal(editing.sent.length, 1);
  assert.equal(challengeRequests, 1);
  const challengeStatus = await (await req('/api/status')).json();
  assert.ok(challengeStatus.latest.completedMs, 'a confirmed publisher challenge must finish the run');
  assert.deepEqual(challengeStatus.sourceIssues.find(({ id }: { id: string }) => id === openai.id),
    { id: openai.id, name: openai.name, state: 'partial', detail: 'Publisher requires a browser challenge (HTTP 403).' });
  const checked = (await (await req('/api/sources')).json()).sources.find(({ id }: { id: string }) => id === 'cloudflare-blog');
  assert.deepEqual([checked.report.state, checked.report.discovered, checked.report.captured, checked.report.held], ['partial', 2, 1, 1]);
  const refreshRun = postgres.prepare('SELECT id, edition, queued_ms FROM refresh_runs').get()!;
  postgres.prepare('UPDATE refresh_runs SET completed_ms=NULL WHERE id=?').run(refreshRun.id);
  postgres.prepare('INSERT INTO refresh_runs (id,edition,cutoff_ms,queued_ms) VALUES (?,?,?,?)')
    .run('earlier-run', refreshRun.edition, refreshRun.queued_ms, Number(refreshRun.queued_ms) - 1);
  const addBlockedExtract = (id: string, run: string, source: string) => {
    postgres.prepare("INSERT INTO refresh_work (id,run_id,source_id,kind) VALUES (?,?,?,'extract')").run(id, run, source);
    postgres.prepare("INSERT INTO jobs (id,target_id,kind,due_ms,error) VALUES (?,?,'extract',?,'Publisher returned HTTP 403')")
      .run('extract:' + id, id, Date.now());
  };
  addBlockedExtract('blocked-first', String(refreshRun.id), 'openai-news');
  addBlockedExtract('blocked-second', String(refreshRun.id), 'openai-news');
  addBlockedExtract('old-failure', 'earlier-run', 'deepmind-blog');
  const progress = await (await req('/api/status')).json();
  assert.equal(progress.latest.completedMs, null);
  assert.equal(progress.processing.pending, 1);
  assert.equal(progress.processing.error, null);
  assert.deepEqual(progress.sourceIssues, [
    { id: 'openai-news', name: 'OpenAI News', state: 'retrying', detail: 'Publisher returned HTTP 403' },
    { id: 'cloudflare-blog', name: 'Cloudflare Blog', state: 'partial', detail: 'Some items had no verified date or accessible full text.' },
  ]);
  postgres.prepare("UPDATE jobs SET done_ms=? WHERE id LIKE 'extract:blocked-%'").run(Date.now());
  postgres.prepare("UPDATE source_reports SET state='partial',detail='Publisher returned HTTP 403' WHERE run_id=? AND source_id='openai-news'")
    .run(refreshRun.id);
  postgres.prepare('UPDATE refresh_runs SET completed_ms=? WHERE id=?').run(Date.now(), refreshRun.id);
  const finished = await (await req('/api/status')).json();
  assert.ok(finished.latest.completedMs);
  assert.deepEqual(finished.sourceIssues.find(({ id }: { id: string }) => id === 'openai-news'),
    { id: 'openai-news', name: 'OpenAI News', state: 'partial', detail: 'Publisher returned HTTP 403' });
  const modelCalls: string[] = [];
  const editorial = createEditorial(async (input, init) => {
    const url = String(input);
    modelCalls.push(url);
    assert.equal(new Headers(init?.headers).get('x-goog-api-key'), 'fixture-key');
    assert.equal(init?.redirect, 'manual');
    if (url.endsWith('/decisions')) return Response.json({ answers: { eligibility: { type: 'choice', choice: 'news', confidence: 0.96 } } });
    if (url.endsWith(':embedContent')) return Response.json({ embedding: { values: [1, ...Array(127).fill(0)] } });
    const payload = JSON.parse(String(init?.body));
    const { sourceId, fingerprint } = JSON.parse(payload.contents.at(-1).parts[0].text).sources[0];
    const cited = { sourceId, fingerprint, evidence };
    return Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify({
      headline: 'Cloudflare previews stable addresses', genres: ['Developer Tools'],
      headlineEvidence: cited, claims: [{ text: 'Cloudflare says the preview keeps addresses stable during redeployments.', ...cited }],
      uncertainty: [], opinions: [],
    }) }] } }] });
  });
  const editorialEnv = { ...env, GEMINI_API_KEY: 'fixture-key' };
  const screen = editing.sent.shift()!;
  await editorial.queue(deliver(screen), editorialEnv);
  await editorial.queue(deliver(screen), editorialEnv);
  await editorial.queue(deliver(editing.sent.shift()!), editorialEnv);
  assert.equal(modelCalls.length, 3);
  const published = await req('/api/feed');
  assert.equal(published.headers.get('cache-control'), 'private, no-store');
  const body = await published.text();
  const { stories } = JSON.parse(body);
  assert.equal(stories.length, 1);
  assert.equal(stories[0].sources[0].url, articleUrl);
  assert.equal(stories[0].newsSourceCount, 1);
  assert.deepEqual((await (await req('/api/feed?genre=AI')).json()).stories, []);
  assert.equal((await (await req('/api/feed?genre=Developer+Tools&q=stable')).json()).stories[0].id, stories[0].id);
  assert.equal((await (await req('/api/feed?view=archive&q=STA+redep')).json()).stories[0].id, stories[0].id);
  assert.equal((await (await req('/api/feed?q=cafe+prév')).json()).stories[0].id, stories[0].id);
  assert.deepEqual((await (await req('/api/feed?q=stable+missing')).json()).stories, []);
  assert.equal((await (await req('/api/stories/' + stories[0].id)).json()).id, stories[0].id);
  assert.equal(stories[0].read, false);
  assert.equal(stories[0].newSource, false);
  assert.ok(!body.includes(evidence));
  assert.equal((await req(`/api/stories/${stories[0].id}/reading`, { method: 'PUT', headers: {
    origin: 'https://reader.example.test', 'content-type': 'application/json',
  }, body: '{"read":true}' })).status, 200);
  assert.equal((await (await req('/api/feed', {}, secondDevice)).json()).stories[0].read, true);
  const signOut = await req('/sign-out', { method: 'POST', headers: { origin: 'https://reader.example.test' } });
  assert.equal(signOut.headers.get('location'), '/sign-in');
  assert.equal((await req('/api/feed')).status, 401);
  assert.equal((await req('/api/feed', {}, secondDevice)).status, 200);
  postgres.prepare('UPDATE owner_sessions SET expires_ms = 0').run();
  assert.equal((await req('/api/feed', {}, secondDevice)).status, 401);
  const expiredLogout = await req('/sign-out', { method: 'POST', headers: { origin: 'https://reader.example.test' } }, secondDevice);
  assert.equal(expiredLogout.headers.get('location'), '/sign-in');
  assert.match(expiredLogout.headers.get('set-cookie')!, /Max-Age=0/);
});

test('RSS rejects a redirect using the Cloudflare Workers fetch mode', async () => {
  let mode: RequestRedirect | undefined;
  await assert.rejects(getBlogFeed(async (_url, init) => {
    mode = init?.redirect;
    return Response.redirect('https://unexpected.example.test/rss/');
  }), /HTTP 302/);
  assert.equal(mode, 'manual');
});

test('Gemini verifies evidence and leaves both counters intact when the minute budget is exhausted', async () => {
  using postgres = new TestDatabase();
  const DB = localSql(postgres);
  const now = Date.parse('2026-11-15T23:59:00Z');
  await reserveModel(DB, 'gemini-decision-1', 49_800, now);
  const competing = await Promise.allSettled([
    reserveModel(DB, 'gemini-decision-1', 200, now),
    reserveModel(DB, 'gemini-decision-1', 200, now),
  ]);
  assert.equal(competing.filter(result => result.status === 'fulfilled').length, 1);
  const denied = competing.find(result => result.status === 'rejected');
  assert.match(String(denied?.reason), /quota/);
  const counters = postgres.prepare('SELECT calls, input_tokens FROM model_usage ORDER BY bucket').all();
  assert.deepEqual(counters.map(row => [row.calls, row.input_tokens]), [[2, 50_000], [2, 50_000]]);
  assert.throws(() => parseBrief(JSON.stringify({ headline: 'Fabricated', genres: ['AI'],
    claims: [{ text: 'Unsupported claim', evidence: 'Invented quotation from the article' }] }), 'Original source text.'), /evidence/);
});
