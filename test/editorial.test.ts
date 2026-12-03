import assert from 'node:assert/strict';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { createEditorial } from '../workers/editorial.ts';
import { reserveModel } from '../workers/gemini.ts';
import type { Queue } from '../workers/platform.ts';
import { TestDatabase, localSql } from './postgres-fixture.ts';

function fixture(t: TestContext) {
  const postgres = new TestDatabase();
  t.after(() => postgres.close());
  const DB = localSql(postgres);
  const queue: Queue = { async send() {} };
  const env = { DB, EDITORIAL_QUEUE: queue, GEMINI_API_KEY: 'fixture' };
  function add(id: string, title: string, body: string, edition = '2026-11-15', author: string | null = null, revision = 'v1') {
    const now = Date.now();
    postgres.prepare(`INSERT INTO articles(id, url, title, published_ms, edition, expires_ms, captured_ms,
        fingerprint, source_id, source_name, source_kind, author, individual)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'feed', ?, ?)
      ON CONFLICT(id) DO UPDATE SET title = excluded.title, captured_ms = excluded.captured_ms, fingerprint = excluded.fingerprint`)
      .run(id, `https://example.test/${id}`, title, now, edition, now + 10_000_000, now, revision, id, id, author, author ? 1 : 0);
    postgres.prepare('INSERT INTO article_text VALUES (?, ?) ON CONFLICT(article_id) DO UPDATE SET body = excluded.body').run(id, body);
    postgres.prepare("INSERT INTO jobs(id, kind, target_id, fingerprint, due_ms) VALUES (?, 'screen', ?, ?, ?)")
      .run(`screen:${id}:${revision}`, id, revision, now);
  }
  async function deliver(editorial: ReturnType<typeof createEditorial>, id: string) {
    await editorial.queue({ messages: [{ body: { id }, ack() {}, retry() { assert.fail('unexpected queue retry'); } }] }, env);
  }
  async function drain(editorial: ReturnType<typeof createEditorial>) {
    for (let attempt = 0; attempt < 15; attempt++) {
      const next = postgres.prepare('SELECT id FROM jobs WHERE done_ms IS NULL AND due_ms <= ? ORDER BY due_ms, id LIMIT 1').get(Date.now());
      if (!next) return;
      await deliver(editorial, next.id as string);
    }
    assert.fail('editorial jobs did not settle');
  }
  return { postgres, DB, add, deliver, drain };
}

interface Source { sourceId: string; fingerprint: string; role: string; text?: string; author: string | null;
  passages?: { passage: number; text: string }[] }
interface ModelFixture {
  eligibility?: string;
  sameEvent?: string;
  requested?: (url: string, payload: any) => Response | void | Promise<Response | void>;
  gemma?: (input: { source: Source; candidates: { id: string; text: string }[] }) => unknown;
  draft?: (input: { sources: Source[] }) => unknown;
}

const choice = (answer: string) => ({ type: 'choice', choice: answer, confidence: 0.98 });
const firstText = (source: Source) => source.passages?.[0].text ?? source.text!.split('\n')[0];
const evidence = (source: Source) => ({ sourceId: source.sourceId, fingerprint: source.fingerprint,
  ...(source.passages ? { passage: source.passages[0].passage } : { evidence: firstText(source) }) });
const generated = (value: unknown) => Response.json({ candidates: [{
  finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(value) }] },
}] });
function defaultBrief(sources: Source[]) {
  const news = sources.filter((source) => source.role === 'news');
  return {
    headline: 'Cloudflare releases Edge Connect', genres: ['Developer Tools'], headlineEvidence: news.length ? evidence(news[0]) : null,
    claims: news.map((source) => ({ text: firstText(source), ...evidence(source) })), uncertainty: [],
    opinions: sources.filter((source) => source.role === 'opinion').map((source) => ({
      ...evidence(source), author: source.author, text: 'The writer welcomes the design.', quote: firstText(source),
    })),
  };
}

function editor(config: ModelFixture = {}) {
  return createEditorial(async (request, init) => {
    const url = String(request);
    const payload = JSON.parse(String(init?.body));
    const override = await config.requested?.(url, payload);
    if (override) return override;
    if (url.endsWith('/decisions')) {
      return Response.json({ answers: {
        eligibility: choice(config.eligibility ?? 'news'),
        ...(payload.questions.sameEvent && { sameEvent: choice(config.sameEvent ?? 'none') }),
      } });
    }
    if (url.endsWith('gemini-embedding-2:embedContent')) {
      return Response.json({ embedding: { values: [1, ...Array(127).fill(0)] } });
    }
    const input = JSON.parse(payload.contents[0].parts[0].text);
    if (url.includes('gemma-4-31b-it:')) return generated(config.gemma?.(input) ?? { action: 'reject' });
    assert.match(url, /gemini-3\.5-flash-lite:generateContent$/);
    return generated(config.draft?.(input) ?? defaultBrief(input.sources));
  });
}

const cloudflare = 'Cloudflare launched Edge Connect in the US as a public developer preview.';
const reporter = 'The public Edge Connect preview from Cloudflare is live for developers in the US.';
const opinion = 'Edge Connect looks like a cleaner replacement for a manually managed tunnel.';

test('matching cross-week coverage joins one story with both source links and edition memberships', async (t) => {
  const { postgres, add, drain } = fixture(t);
  add('launch', 'Cloudflare launches Edge Connect', cloudflare, '2026-11-08');
  await drain(editor());
  assert.equal(postgres.prepare('SELECT id FROM stories').get()?.id, 'launch');
  add('report', 'Edge Connect preview opens to US developers', reporter);
  await drain(editor({ sameEvent: 'candidate_1' }));
  assert.equal(postgres.prepare('SELECT COUNT(*) AS count FROM stories').get()?.count, 1);
  assert.deepEqual(postgres.prepare('SELECT article_id FROM story_sources ORDER BY article_id').all().map((row) => row.article_id), ['launch', 'report']);
  const editions = postgres.prepare('SELECT edition FROM story_editions WHERE story_id = ? ORDER BY edition').all('launch');
  assert.ok(editions.some((row) => row.edition === '2026-11-08'));
  assert.ok(editions.some((row) => row.edition === '2026-11-15'));
  assert.equal(postgres.prepare('SELECT source_revision FROM stories').get()?.source_revision, 1);
});

test('a fabricated evidence fingerprint cannot replace a published brief or expose pending source links', async (t) => {
  const { postgres, add, drain } = fixture(t);
  add('launch', 'Cloudflare launches Edge Connect', cloudflare);
  await drain(editor());
  const baseline = postgres.prepare('SELECT headline, brief FROM stories').get();
  assert.ok(baseline);
  add('report', 'Edge Connect preview opens to US developers', reporter);
  await drain(editor({ sameEvent: 'candidate_1', draft(input) {
    const draft = defaultBrief(input.sources);
    draft.claims[0].fingerprint = 'stale';
    return draft;
  } }));
  assert.deepEqual(postgres.prepare('SELECT headline, brief FROM stories').get(), baseline);
  assert.equal(postgres.prepare('SELECT COUNT(*) AS count FROM story_sources').get()?.count, 1);
  assert.match(postgres.prepare("SELECT error FROM jobs WHERE done_ms IS NULL AND kind = 'brief'").get()?.error as string, /evidence/i);
});

test('same-URL copy edits preserve the brief and factual edits retain the story and source revision', async (t) => {
  const { postgres, add, drain } = fixture(t);
  add('launch', 'Cloudflare launches Edge Connect', cloudflare);
  await drain(editor());
  assert.equal(postgres.prepare('SELECT reviewed_fingerprint FROM stories').get()?.reviewed_fingerprint, 'v1');
  add('launch', 'Cloudflare launches Edge Connect', cloudflare.replace('launched', 'introduced'), '2026-11-15', null, 'v2');
  await drain(editor({ gemma: () => ({ action: 'reject' }) }));
  assert.equal(postgres.prepare('SELECT reviewed_fingerprint FROM stories').get()?.reviewed_fingerprint, 'v1');
  add('launch', 'Cloudflare launches Edge Connect', cloudflare + ' Cloudflare also confirmed a December 5 opening for the EU.', '2026-11-15', null, 'v3');
  const updatedExpiry = Date.now() + 7 * 86_400_000;
  postgres.prepare("UPDATE articles SET expires_ms = ? WHERE id = 'launch'").run(updatedExpiry);
  await drain(editor({ gemma: ({ source, candidates }) => ({
    action: 'attach', candidateId: candidates[0].id, evidence: evidence(source),
    candidateEvidence: candidates[0].text.split('\n')[0], newFact: 'Cloudflare also confirmed a December 5 opening for the EU.',
  }) }));
  const current = postgres.prepare('SELECT reviewed_fingerprint, source_revision, brief FROM stories').get();
  assert.equal(current?.reviewed_fingerprint, 'v3');
  assert.equal(current?.source_revision, 0);
  assert.match(current?.brief as string, /December 5/);
  assert.equal(postgres.prepare("SELECT expires_ms FROM editorial_prior_evidence WHERE article_id = 'launch'").get()?.expires_ms, updatedExpiry);
});

test('an early named individual opinion waits for a news story and publishes with original attribution', async (t) => {
  const { postgres, add, drain } = fixture(t);
  add('opinion', 'A view on Cloudflare Edge Connect', opinion, '2026-11-15', 'Ada Article');
  await drain(editor({ eligibility: 'opinion' }));
  assert.equal(postgres.prepare('SELECT COUNT(*) AS count FROM stories').get()?.count, 0);
  assert.match(postgres.prepare('SELECT error FROM jobs').get()?.error as string, /opinion/i);
  add('launch', 'Cloudflare launches Edge Connect', cloudflare);
  await drain(editor());
  postgres.prepare("UPDATE stories SET uncertainty_json = '[\"Regional timing is uncertain.\"]'").run();
  const original = postgres.prepare('SELECT headline, brief, uncertainty_json FROM stories').get();
  const facts = postgres.prepare("SELECT * FROM story_evidence WHERE article_id = 'launch' ORDER BY ordinal").all();
  postgres.prepare("UPDATE jobs SET due_ms = 0 WHERE target_id = 'opinion' AND done_ms IS NULL").run();
  await drain(editor({ eligibility: 'opinion', gemma: ({ source, candidates }) => ({
    action: 'attach', candidateId: candidates[0].id, evidence: evidence(source), candidateEvidence: candidates[0].text.split('\n')[0],
  }), draft({ sources }) {
    return { ...defaultBrief(sources), headline: 'Draft headline reserved for archived opinion result only' };
  } }));
  assert.equal(postgres.prepare('SELECT COUNT(*) AS count FROM stories').get()?.count, 1);
  assert.equal(postgres.prepare("SELECT role FROM story_sources WHERE article_id = 'opinion'").get()?.role, 'opinion');
  const retained = postgres.prepare('SELECT author, quote FROM story_opinions').get();
  assert.equal(retained?.author, 'Ada Article');
  assert.equal(retained?.quote, opinion);
  assert.deepEqual(postgres.prepare('SELECT headline, brief, uncertainty_json FROM stories').get(), original);
  assert.deepEqual(postgres.prepare("SELECT * FROM story_evidence WHERE article_id = 'launch' ORDER BY ordinal").all(), facts);
  assert.ok(postgres.prepare("SELECT story_id FROM story_search WHERE document @@ to_tsquery('simple', 'Ada')").get());
});

test('a substantially different development links to its predecessor under a separate story ID', async (t) => {
  const { postgres, add, drain } = fixture(t);
  add('launch', 'Cloudflare launches Edge Connect', cloudflare);
  await drain(editor());
  add('incident', 'Cloudflare Edge Connect suffers first major outage',
    'The Edge Connect preview experienced a regional authentication outage on Monday.');
  await drain(editor({ sameEvent: 'uncertain', gemma: ({ source, candidates }) => ({
    action: 'linked', candidateId: candidates[0].id, evidence: evidence(source), candidateEvidence: candidates[0].text.split('\n')[0],
  }) }));
  assert.equal(postgres.prepare("SELECT related_story_id FROM stories WHERE id = 'incident'").get()?.related_story_id, 'launch');
  assert.equal(postgres.prepare('SELECT COUNT(*) AS count FROM stories').get()?.count, 2);
});

test('publication discards a draft when its source changes during model generation', async (t) => {
  const { postgres, add, drain } = fixture(t);
  add('launch', 'Cloudflare launches Edge Connect', cloudflare);
  await drain(editor());
  const baseline = postgres.prepare('SELECT headline, brief FROM stories').get();
  add('report', 'Edge Connect preview opens to US developers', reporter);
  await drain(editor({ sameEvent: 'candidate_1', draft(input) {
    postgres.prepare("UPDATE articles SET fingerprint = 'v2' WHERE id = 'report'").run();
    return defaultBrief(input.sources);
  } }));
  assert.deepEqual(postgres.prepare('SELECT headline, brief FROM stories').get(), baseline);
  assert.equal(postgres.prepare("SELECT article_id FROM story_sources WHERE article_id = 'report'").get(), undefined);
  assert.equal(postgres.prepare("SELECT error FROM jobs WHERE kind = 'brief' AND done_ms IS NULL").get()?.error, 'Source changed before publication');
});

test('a competing screen supersedes an in-flight draft before any publication writes', async (t) => {
  const { postgres, add, deliver, drain } = fixture(t);
  add('launch', 'Cloudflare launches Edge Connect', cloudflare);
  await deliver(editor(), 'screen:launch:v1');
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const publishing = deliver(editor({ async requested(url) {
    if (url.endsWith(':generateContent')) {
      started.resolve();
      await release.promise;
    }
  } }), 'brief:launch:1');
  try {
    await Promise.race([started.promise, publishing.then(() => assert.fail('Expected an in-flight draft'))]);
    add('report', 'Edge Connect preview opens to US developers', reporter);
    await deliver(editor({ sameEvent: 'candidate_1' }), 'screen:report:v1');
  } finally {
    release.resolve();
    await publishing;
  }
  assert.equal(postgres.prepare('SELECT id FROM stories').get(), undefined);
  assert.equal(postgres.prepare('SELECT story_id FROM story_search').get(), undefined);
  await drain(editor());
  assert.deepEqual(postgres.prepare('SELECT article_id FROM story_sources ORDER BY article_id').all().map(row => row.article_id),
    ['launch', 'report']);
});

test('a supported disagreement survives as an attributed uncertainty', async (t) => {
  const { postgres, add, drain } = fixture(t);
  add('launch', 'Cloudflare launches Edge Connect', cloudflare);
  await drain(editor());
  add('report', 'Edge Connect preview opens to US developers', 'The outlet could only verify the Edge Connect release in Canada at launch.');
  await drain(editor({ sameEvent: 'candidate_1', draft({ sources }) {
    const brief = defaultBrief(sources);
    const disagreement = 'Cloudflare says the preview began in the US. A report could verify access only in Canada.';
    return { ...brief, uncertainty: [{ kind: 'disagreement', text: disagreement, references: sources.map(evidence) }] };
  } }));
  assert.match(postgres.prepare('SELECT uncertainty_json FROM stories').get()?.uncertainty_json as string, /verify access only in Canada/);
});

test('an updated story retains its earlier published context after source-text expiry', async (t) => {
  const { postgres, add, drain } = fixture(t);
  add('launch', 'Cloudflare launches Edge Connect', cloudflare, '2026-11-08');
  await drain(editor());
  postgres.prepare("UPDATE articles SET expires_ms = 0 WHERE id = 'launch'").run();
  add('report', 'Edge Connect preview opens to US developers', reporter);
  await drain(editor({ sameEvent: 'candidate_1' }));
  const updated = postgres.prepare('SELECT historical_brief, brief FROM stories WHERE id = ?').get('launch');
  assert.equal(updated?.historical_brief, cloudflare);
  assert.equal(updated?.brief, reporter);
});

test('a Gemini 429 pauses only the affected model and survives the worker instance', async (t) => {
  const { postgres, DB, add, drain } = fixture(t);
  let calls = 0;
  const throttle = createEditorial(async () => {
    calls++;
    return new Response(null, { status: 429, headers: { 'Retry-After': '900' } });
  });
  add('first', 'Cloudflare launches Edge Connect', cloudflare);
  await drain(throttle);
  const resumed = postgres.prepare('SELECT model, resume_ms FROM model_backoff').get();
  assert.equal(resumed?.model, 'gemini-decision-1');
  assert.ok(Number(resumed?.resume_ms) > Date.now() + 850_000);

  add('second', 'Edge Connect preview opens to US developers', reporter);
  await drain(createEditorial(async () => {
    calls++;
    assert.fail('paused model request reached Gemini');
  }));
  assert.equal(calls, 1);
  assert.match(postgres.prepare("SELECT error FROM jobs WHERE target_id = 'second'").get()?.error as string, /quota/);
  await reserveModel(DB, 'gemini-embedding-2', 200);
});

test('daily budget resumes at Pacific midnight after the fall clock change', async (t) => {
  const { postgres, DB } = fixture(t);
  postgres.prepare('INSERT INTO model_usage VALUES (?, ?, ?, ?)').run('gemini-embedding-2', 'd:2026-11-01', 1000, 100_000);
  const now = Date.parse('2026-11-01T07:00:00Z');
  await assert.rejects(reserveModel(DB, 'gemini-embedding-2', 1, now), { delaySeconds: 25 * 3600 });
  await reserveModel(DB, 'gemini-embedding-2', 1, Date.parse('2026-11-02T08:00:00Z'));
});

test('sources with the same product name and unrelated events publish separately', async (t) => {
  const { postgres, add, drain } = fixture(t);
  add('launch', 'Cloudflare launches Edge Connect', cloudflare);
  await drain(editor());
  add('survey', 'Edge Connect user survey begins', 'Cloudflare invited Edge Connect developers to a voluntary usage survey.');
  await drain(editor({ sameEvent: 'none' }));
  assert.equal(postgres.prepare('SELECT COUNT(*) AS count FROM stories').get()?.count, 2);
  assert.equal(postgres.prepare("SELECT related_story_id FROM stories WHERE id = 'survey'").get()?.related_story_id, null);
});

test('a two-week-old lexical match can surface after leaving the recent shortlist', async (t) => {
  const { postgres, add, drain } = fixture(t);
  add('launch', 'Cloudflare launches Edge Connect', cloudflare, '2026-10-04');
  postgres.prepare("UPDATE articles SET published_ms = ? WHERE id = 'launch'").run(Date.now() - 14 * 86_400_000);
  await drain(editor());
  const insertArticle = postgres.prepare(`INSERT INTO articles (id, url, title, edition, published_ms)
    VALUES (?, ?, 'Unrelated headlines', '2026-11-15', ?)`);
  const insertGroup = postgres.prepare("INSERT INTO editorial_groups(id, anchor_title, updated_ms) VALUES (?, 'Unrelated headlines', ?)");
  for (let i = 0; i < 40; i++) {
    insertArticle.run(`unrelated-${i}`, `https://example.test/unrelated-${i}`, Date.now());
    insertGroup.run(`unrelated-${i}`, Date.now());
  }
  add('report', 'Edge Connect passes preview milestone', reporter);
  await drain(editor({ sameEvent: 'candidate_1' }));
  assert.equal(postgres.prepare("SELECT story_id FROM story_sources WHERE article_id = 'report'").get()?.story_id, 'launch');
});

test('waiting across a worker restart makes no new model calls until the story catalog changes', async (t) => {
  const { postgres, add, drain } = fixture(t);
  add('opinion', 'A view on Cloudflare Edge Connect', opinion, '2026-11-15', 'Ada Article');
  await drain(editor({ eligibility: 'opinion' }));
  postgres.prepare("UPDATE jobs SET due_ms = 0 WHERE target_id = 'opinion'").run();
  await drain(editor({ requested() { return new Response(null, { status: 503 }); } }));
  assert.equal(postgres.prepare("SELECT error FROM jobs WHERE target_id = 'opinion'").get()?.error, 'Opinion awaiting matching story');
  assert.equal(postgres.prepare("SELECT sum(calls) AS calls FROM model_usage WHERE bucket LIKE 'm:%'").get()?.calls, 2);
});

test('retries after embedding quota reuse the accepted screen without rerunning Decision', async (t) => {
  const { postgres, add, drain } = fixture(t);
  add('launch', 'Cloudflare launches Edge Connect', cloudflare);
  await drain(editor({ requested(url) {
    if (url.endsWith(':embedContent')) return new Response(null, { status: 429 });
  } }));
  postgres.prepare("UPDATE jobs SET due_ms = 0 WHERE target_id = 'launch'").run();
  postgres.prepare("UPDATE model_backoff SET resume_ms = 0 WHERE model = 'gemini-embedding-2'").run();
  await drain(editor({ requested(url) {
    if (url.endsWith('/decisions')) return new Response(null, { status: 503 });
  } }));
  assert.equal(postgres.prepare('SELECT id FROM stories').get()?.id, 'launch');
});

test('screening discards model results when the article changes while Decision is running', async (t) => {
  const { postgres, add, drain } = fixture(t);
  add('launch', 'Cloudflare launches Edge Connect', cloudflare);
  await drain(editor({ requested(url) {
    if (url.endsWith('/decisions')) {
      postgres.prepare("UPDATE articles SET fingerprint = 'v2' WHERE id = 'launch'").run();
    }
  } }));
  assert.equal(postgres.prepare('SELECT article_id FROM editorial_screen_cache').get(), undefined);
  assert.equal(postgres.prepare("SELECT calls FROM model_usage WHERE model = 'gemini-embedding-2'").get(), undefined);
});

test('expired article text is inaccessible to the cached screen and eviction removes its checkpoint', async (t) => {
  const { postgres, add, drain } = fixture(t);
  add('opinion', 'A view on Cloudflare Edge Connect', opinion, '2026-11-15', 'Ada Article');
  await drain(editor({ eligibility: 'opinion' }));
  assert.equal(postgres.prepare("SELECT verdict FROM editorial_screen_cache WHERE article_id = 'opinion'").get()?.verdict, 'opinion');
  postgres.prepare("UPDATE articles SET expires_ms = 0 WHERE id = 'opinion'").run();
  postgres.prepare("UPDATE jobs SET due_ms = 0 WHERE target_id = 'opinion'").run();
  await drain(editor());
  assert.equal(postgres.prepare("SELECT error FROM jobs WHERE target_id = 'opinion'").get()?.error, null);
  postgres.prepare("DELETE FROM article_text WHERE article_id = 'opinion'").run();
  assert.equal(postgres.prepare('SELECT article_id FROM editorial_screen_cache').get(), undefined);
});

test('a bounded revision keeps the previous account when accepted active references are omitted', async (t) => {
  const { postgres, add, drain } = fixture(t);
  const now = Date.now();
  add('launch', 'Cloudflare launches Edge Connect', cloudflare);
  await drain(editor());
  for (let index = 1; index <= 4; index++) {
    const id = `report-${index}`;
    add(id, `Edge Connect report number ${index}`, `Edge Connect developer preview publication corroboration number ${index}.`);
    postgres.prepare('UPDATE articles SET published_ms = ? WHERE id = ?').run(now + index * 60_000, id);
    const prior = postgres.prepare('SELECT brief FROM stories').get()?.brief;
    await drain(editor({ sameEvent: 'candidate_1' }));
    if (index === 4) assert.equal(postgres.prepare('SELECT historical_brief FROM stories').get()?.historical_brief, prior);
  }
});
