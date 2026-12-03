import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { exportArchive, restoreArchive } from '../ops/reader/backup.mjs';

const week = 7 * 86_400_000;

async function target() {
  const db = new PGlite();
  await db.transaction(tx => tx.exec(readFileSync('supabase/migrations/20261203000000_newspull.sql', 'utf8')));
  await db.exec('SET search_path = pg_catalog, newspull');
  return db;
}

function transaction(db, action) {
  return db.transaction(tx => action(async (sql, values) => (await tx.query(sql, values)).rows));
}

async function seed(db) {
  const now = Date.now();
  await db.exec(`INSERT INTO articles(id, url, title, published_ms, edition, expires_ms, captured_ms, fingerprint) VALUES
    ('old','https://test/old','Archive story',${now - week - 99},'2026-01-04',${now + week},${now - 1000},'a'),
    ('live','https://test/live','Current story',${now - 2000},'2026-01-04',${now + week * 5},${now - 1000},'b');
    INSERT INTO articles(id, url, title, source_kind, author, published_ms, edition, expires_ms, fingerprint) VALUES
    ('bluesky', 'https://test/post', 'Bluesky post by Newsroom', 'bluesky', 'Newsroom', 2, '2026-01-04', 9, 'c');
    INSERT INTO article_text VALUES ('old','PRIVATE-EXPIRED'),('live','PRIVATE-LIVE'),('bluesky','PRIVATE-OLD-BLUESKY');
    INSERT INTO stories(id,headline,brief,genres_json,reviewed_fingerprint,edition,surfaced_edition,published_ms,source_revision)
      VALUES ('old','Café materials','Published summary','["Hardware"]','a','2026-01-04','2026-01-04',5,4);
    INSERT INTO story_editions VALUES ('old','2026-01-04');
    INSERT INTO story_sources VALUES ('old','old','news','a');
    INSERT INTO reading_state VALUES ('old',1,3);
    INSERT INTO story_evidence VALUES ('old',0,'old','a',16,27);
    INSERT INTO story_opinions VALUES ('old','old',0,'Expert','Public commentary','Retained quote');
    INSERT INTO editorial_groups(id,anchor_title,updated_ms,publish_token) VALUES
      ('old','Earlier',123,'PRIVATE-PUBLISH'),('bluesky','PRIVATE-OLD-BLUESKY',123,NULL);
    INSERT INTO editorial_prior_evidence VALUES ('live','b','PRIVATE-PRIOR',${now + week * 3}),('old','a','PRIVATE-EXPIRED',${now + week * 3});
    INSERT INTO editorial_screen_cache(article_id,fingerprint,verdict,block_start) VALUES ('old','a','news',0),('live','b','news',0);
    INSERT INTO owner_sessions VALUES ('PRIVATE-SESSION',11111);
    INSERT INTO refresh_runs(id,edition,cutoff_ms,queued_ms) VALUES ('run','2026-01-04',123,124);
    INSERT INTO refresh_work(id,run_id,source_id,kind,payload,captured_ms,payload_expires_ms) VALUES
      ('stale','run','rss','extract','{"item":{"body":"PRIVATE-EXPIRED"}}',${now - week - 5},${now + week}),
      ('unknown','run','rss','extract','{"item":{"body":"PRIVATE-UNKNOWN"}}',NULL,NULL),
      ('recent','run','rss','extract','{"item":{"body":"PRIVATE-STAGED"}}',${now - 5000},${now + week * 3}),
      ('meta','run','rss','discover','{"id":"rss"}',NULL,NULL);
    INSERT INTO jobs(id,kind,target_id,due_ms,attempts,lease,lease_until_ms) VALUES ('job','extract','live',123,2,'PRIVATE-LEASE',456);
    INSERT INTO model_usage VALUES ('model','day',3,60);
    UPDATE editorial_catalog SET revision=14;
    INSERT INTO research_observations(observation_key,kind,event_ms,latest_ms,payload) VALUES
      ('r1','announcement',1,1,'{"identifiers":["doi:z"]}'),
      ('r2','announcement',2,2,'{"identifiers":["arxiv:a"]}'),
      ('r3','publication',3,3,'{"identifiers":["doi:z","arxiv:a"]}');
  `);
}

test('archive restore verifies integrity and preserves published data and reading state', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'newspull-transfer-test-'));
  const file = join(dir, 'archive.jsonl');
  const db = await target();
  const recovery = await target();
  try {
    await seed(db);
    await transaction(db, query => exportArchive(query, file));
    const payload = readFileSync(file, 'utf8');
    assert.doesNotMatch(payload, /PRIVATE-/);
    assert.match(payload, /Published summary/);
    writeFileSync(file + '.damaged', payload.replace('Published summary','Altered summary'));
    await assert.rejects(transaction(recovery, query => restoreArchive(query, file + '.damaged')), /integrity/);
    await transaction(recovery, query => restoreArchive(query, file));
    const restored = async sql => (await recovery.query(sql)).rows;
    assert.deepEqual(await restored('SELECT is_read,seen_revision FROM reading_state'), [{is_read:1,seen_revision:3}]);
    assert.deepEqual(await restored('SELECT article_id FROM editorial_items'), [{article_id:'old'}]);
    assert.equal((await restored("SELECT story_id FROM story_search WHERE document @@ to_tsquery('simple','materials')"))[0].story_id, 'old');
    assert.deepEqual(await restored('SELECT DISTINCT paper_id FROM research_observations'), [{paper_id:'doi:z'}]);
    assert.deepEqual(await restored('SELECT body FROM article_text'), []);
    await assert.rejects(transaction(recovery, query => restoreArchive(query, file)), /empty/);
  } finally {
    await db.close();
    await recovery.close();
    rmSync(dir,{recursive:true,force:true});
  }
});
