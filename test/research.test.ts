import assert from 'node:assert/strict';
import { TestDatabase, localSql } from './postgres-fixture.ts';
import test from 'node:test';
import { collectionWindow } from '../src/shared/manila.ts';
import { readResearch, refreshResearch } from '../workers/research.ts';

const window = collectionWindow(Date.parse('2026-11-21T15:59:00Z'));
const tuesday = Date.parse('2026-11-17T05:00:00Z');

function database() {
  const sql = new TestDatabase();
  return { sql, db: localSql(sql) };
}

function item(id: string, options: {
  title?: string; date?: string; type?: string; doi?: string; abstract?: string; category?: string;
} = {}) {
  const { title = 'A machine learning method', date = 'Tue, 17 Nov 2026 00:00:00 -0500', type = 'new',
    doi, abstract = 'We evaluate our model on three tasks.', category = 'cs.AI' } = options;
  return `<item><title>${title}</title><link>https://arxiv.org/abs/${id}</link><guid isPermaLink="false">oai:arXiv.org:${id}</guid>
    <description>arXiv:${id} Announce Type: ${type}\nAbstract: ${abstract}</description><pubDate>${date}</pubDate>
    <category>${category}</category><arxiv:announce_type>${type}</arxiv:announce_type>${doi ? `<arxiv:DOI>${doi}</arxiv:DOI>` : ''}
    <dc:creator>Mara Chen, Jaime Reyes</dc:creator></item>`;
}

function feed(items: string[]): Response {
  return new Response(`<rss version="2.0" xmlns:arxiv="http://arxiv.org/schemas/atom" xmlns:dc="http://purl.org/dc/elements/1.1/"><channel>${items.join('')}</channel></rss>`);
}

test('uses first announcements and the original Manila cutoff, then deduplicates normalized arXiv versions', async () => {
  const { sql, db } = database();
  using _ = sql;
  const entries = [
    item('2611.00013v1', { date: 'Sat, 21 Nov 2026 15:59:01 +0000' }),
    item('2611.00011v1', { date: 'Sat, 21 Nov 2026 15:59:00 +0000' }),
    item('2611.00012v1', { date: 'Sat, 14 Nov 2026 15:59:59 +0000' }),
    item('2610.00013v2', { type: 'replace-cross' }),
    item('2611.00014v1', { abstract: '' }),
  ];
  await refreshResearch(db, 'arxiv-ai', window, async () => feed(entries));
  await refreshResearch(db, 'arxiv-ml', window, async () => feed([
    item('2611.00011v1', { type: 'cross', category: 'cs.LG' }),
    item('2611.00011v2', { type: 'replace', category: 'cs.LG' }),
  ]));
  const papers = await readResearch(db, window.edition);
  assert.deepEqual(papers.map((paper) => paper.arxiv), ['2611.00011']);
  assert.equal(papers[0].status, 'preprint');
  assert.equal(papers[0].publishedMs, window.cutoffMs);
  assert.equal(papers[0].readUrl, 'https://arxiv.org/pdf/2611.00011');
  assert.deepEqual(papers[0].authors, ['Mara Chen', 'Jaime Reyes']);
  assert.deepEqual(papers[0].topics, ['AI', 'Machine Learning']);
});

const venue = 'ICLR.cc/2026/Conference';
function note(id: string, decision: string, date: number | null, arxiv?: string) {
  return {
    id, forum: id, domain: venue, number: 8, readers: ['everyone'], pdate: tuesday, tmdate: tuesday,
    content: {
      title: { value: 'Efficient inference with learned token routing' }, venueid: { value: venue },
      authors: { value: ['Mara Chen'] }, abstract: { value: 'We evaluate model inference on three tasks.' },
      pdf: { value: `/pdf?id=${id}` }, arxiv_id: { value: arxiv },
    },
    details: { directReplies: [{
      id: `d${id.slice(1)}`, forum: id, replyto: id, domain: venue, readers: ['everyone'],
      invitations: [`${venue}/Submission8/-/Decision`], signatures: [`${venue}/Program_Chairs`],
      content: { decision: { value: decision } }, tcdate: tuesday - 1000, odate: date,
    }] },
  };
}

test('an older preprint resurfaces for a verified ICLR decision and retains one canonical identity', async () => {
  const { sql, db } = database();
  using _ = sql;
  const earlier = collectionWindow(Date.parse('2026-11-14T15:59:00Z'));
  await refreshResearch(db, 'arxiv-ai', earlier, async () => feed([
    item('2611.00017v1', { date: 'Fri, 13 Nov 2026 00:00:00 -0500' }),
  ]));
  const [preprint] = await readResearch(db, earlier.edition);
  await refreshResearch(db, 'openreview-iclr', window, async (input) => {
    assert.equal(new URL(String(input)).hostname, 'api2.openreview.net');
    return Response.json({ notes: [
      note('AB12345678', 'Accept: poster', tuesday, 'arXiv:2611.00017v3'),
      note('AB12345679', 'Reject', tuesday),
      note('AB12345670', 'Accept: poster', null),
      note('AB12345671', 'Accept: poster', tuesday - 2000),
    ], count: 4 });
  });
  const papers = await readResearch(db, window.edition);
  assert.deepEqual(papers.map(({ id, status, venue, eventKind, publishedMs }) => ({ id, status, venue, eventKind, publishedMs })), [
    { id: preprint.id, status: 'accepted', venue: 'ICLR 2026', eventKind: 'acceptance', publishedMs: tuesday },
  ]);
  assert.equal((await readResearch(db, earlier.edition))[0].eventKind, 'announcement');
});

test('an OpenReview access challenge leaves the venue on hold without retries or alternate routes', async () => {
  const { sql, db } = database();
  using _ = sql;
  let attempts = 0;
  const result = await refreshResearch(db, 'openreview-iclr', window, async () => {
    attempts++;
    return Response.json({ name: 'ChallengeRequiredError' }, { status: 403 });
  });
  assert.equal(result.state, 'held');
  assert.equal(attempts, 1);
  assert.deepEqual(await readResearch(db, window.edition), []);
});

test('an acceptance burst resumes after the bounded page budget', async () => {
  const { sql, db } = database();
  using _ = sql;
  const cursors: (string | null)[] = [];
  const fetcher: typeof fetch = async (input) => {
    const cursor = new URL(String(input)).searchParams.get('after');
    cursors.push(cursor);
    const start = cursor ? Number(cursor.slice(2)) + 1 : 0;
    const notes = Array.from({ length: Math.min(50, 151 - start) }, (_, i) =>
      note(`AB${String(start + i).padStart(8, '0')}`, 'Accept: poster', start + i === 150 ? tuesday : tuesday + 7 * 86_400_000));
    return Response.json({ notes });
  };
  assert.equal((await refreshResearch(db, 'openreview-iclr', window, fetcher)).state, 'partial');
  assert.deepEqual(await readResearch(db, window.edition), []);
  assert.equal((await refreshResearch(db, 'openreview-iclr', window, fetcher)).state, 'ok');
  assert.deepEqual(cursors, [null, 'AB00000049', 'AB00000099', null, 'AB00000149']);
  assert.deepEqual((await readResearch(db, window.edition)).map((paper) => paper.id), ['openreview:AB00000150']);
});

test('formal publication requires exact DOI metadata with a date fully inside the Manila window', async () => {
  const { sql, db } = database();
  using _ = sql;
  const items = [item('2610.00015v2', { type: 'replace', doi: 'https://doi.org/10.1234/FIRST' }),
    item('2610.00016v2', { type: 'replace', doi: '10.1234/ambiguous' })];
  await refreshResearch(db, 'arxiv-ai', window, async (input) => {
    const url = new URL(String(input));
    if (url.hostname === 'rss.arxiv.org') return feed(items);
    assert.equal(url.hostname, 'api.crossref.org');
    const first = decodeURIComponent(url.pathname).endsWith('10.1234/first');
    return Response.json({ message: { DOI: first ? '10.1234/FIRST' : '10.1234/ambiguous', type: 'journal-article',
      'published-online': { 'date-parts': [[2026, 11, first ? 17 : 21]] }, 'container-title': ['Journal of Learning'] } });
  });
  const papers = await readResearch(db, window.edition, '10.1234/FIRST');
  assert.deepEqual(papers.map(({ arxiv, status, venue, eventKind }) => ({ arxiv, status, venue, eventKind })), [
    { arxiv: '2610.00015', status: 'published', venue: 'Journal of Learning', eventKind: 'publication' },
  ]);
  assert.equal((await readResearch(db, window.edition)).length, 1);
});

test('an explicitly shared DOI merges existing canonical records and preserves their edition events', async () => {
  const { sql, db } = database();
  using _ = sql;
  const earlier = collectionWindow(Date.parse('2026-11-14T15:59:00Z'));
  await refreshResearch(db, 'arxiv-ai', earlier, async () => feed([
    item('2611.00021v1', { date: 'Fri, 13 Nov 2026 00:00:00 -0500' }),
  ]));
  const submission = note('AB12345678', 'Accept: poster', tuesday);
  const fetcher: typeof fetch = async (input) => {
    const host = new URL(String(input)).hostname;
    if (host === 'api2.openreview.net') return Response.json({ notes: [{ ...submission,
      content: { ...submission.content, doi: { value: '10.1234/Shared' } } }] });
    if (host === 'rss.arxiv.org') return feed([item('2611.00021v2', { type: 'replace', doi: 'https://doi.org/10.1234/SHARED' })]);
    return Response.json({ message: { DOI: '10.1234/shared', type: 'journal-article',
      published: { 'date-parts': [[2026, 11, 18]] }, 'container-title': ['Journal of Learning'] } });
  };
  await refreshResearch(db, 'openreview-iclr', window, fetcher);
  assert.equal((await readResearch(db, window.edition))[0].id, 'openreview:AB12345678');
  await refreshResearch(db, 'arxiv-ai', window, fetcher);
  const current = await readResearch(db, window.edition);
  assert.deepEqual(current.map(({ id, doi, eventKind }) => ({ id, doi, eventKind })),
    [{ id: 'arxiv:2611.00021', doi: '10.1234/shared', eventKind: 'publication' }]);
  assert.equal((await readResearch(db, earlier.edition, 'arXiv:2611.00021v1'))[0].id, current[0].id);
});

test('a direct paper identifier in a tracked article outranks an artifact link and similar titles', async () => {
  const { sql, db } = database();
  using _ = sql;
  const ids = ['2611.00010', '2611.00011', '2611.00012', '2611.00013', '2611.00014', '2611.00015'];
  await refreshResearch(db, 'arxiv-ai', window, async () => feed(ids.map((id, index) => item(`${id}v1`, {
    title: `A shared training method ${index}`, abstract: index === 4 ? 'Code is available at https://github.com/team/project.' : undefined,
  }))));
  const article = sql.prepare('INSERT INTO articles (id, url, title, published_ms, edition) VALUES (?1, ?2, ?3, ?4, ?5)');
  const story = sql.prepare(`INSERT INTO stories (id, headline, brief, genres_json, reviewed_fingerprint, edition, surfaced_edition, published_ms)
    VALUES (?1, ?2, 'Brief', '[]', 'fingerprint', ?3, ?3, ?4)`);
  const assoc = sql.prepare("INSERT INTO story_sources (story_id, article_id, role, reviewed_fingerprint) VALUES (?1, ?2, 'news', 'fingerprint')");
  article.run('unrelated', 'https://example.test/title', 'A shared training method 0', tuesday, window.edition);
  story.run('unrelated', 'A shared training method 0', window.edition, tuesday);
  assoc.run('unrelated', 'unrelated');
  article.run('primary', 'https://example.test/research', 'Lab publishes research', tuesday, window.edition);
  story.run('primary', 'A lab publishes research', window.edition, tuesday);
  article.run('coverage', 'https://example.test/article', 'A report on new research', tuesday, window.edition);
  assoc.run('primary', 'coverage');
  sql.exec(`INSERT INTO article_research_refs(article_id,fingerprint,identifier)
    VALUES ('coverage','fingerprint','arxiv:2611.00015'),('coverage','not-published','arxiv:2611.00012')`);
  const results = await readResearch(db, window.edition);
  assert.deepEqual(results.map((paper) => paper.arxiv), ['2611.00015', '2611.00014', '2611.00010', '2611.00011', '2611.00012']);
  assert.equal(results[0].storyId, 'primary');
  assert.equal(results[1].codeUrl, 'https://github.com/team/project');
  assert.equal(results[2].storyId, undefined);
  assert.equal((await readResearch(db, window.edition, 'mara chen'))[0].id, results[0].id);
});
