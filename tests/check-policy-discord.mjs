import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { readFileSync } from 'node:fs';

import { getContextParticipationState, RECENT_EVALUATIONS_SQL, splitPolicyPages } from '../laws/democracy/index.ts';

const baseSlot = {
  guildId: 'guild',
  userId: 'user',
  humanText: '',
  autoDraft: '',
  effectiveText: '',
  source: 'unknown',
  autoUpdateEnabled: true,
  maxChars: 4000,
  updatedAtMs: null,
};

assert.equal(getContextParticipationState(baseSlot, false), 'unset');
assert.equal(getContextParticipationState({ ...baseSlot, effectiveText: '方針', source: 'human' }, true), 'participating');
assert.equal(getContextParticipationState({ ...baseSlot, effectiveText: '方針', source: 'human' }, false), 'dormant');
assert.equal(
  getContextParticipationState({ ...baseSlot, autoUpdateEnabled: false, updatedAtMs: 10 }, false),
  'abstaining',
);

const db = new Database(':memory:');
db.exec(`CREATE TABLE citizen_eval_cache (
  guild_id TEXT, user_id TEXT, proposal_key TEXT, context_hash TEXT,
  score REAL, weight REAL DEFAULT 1, reason TEXT, evaluated_at_ms INTEGER
)`);
const insert = db.prepare('INSERT INTO citizen_eval_cache (guild_id,user_id,proposal_key,context_hash,score,reason,evaluated_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?)');
insert.run('guild', 'user', 'proposal-a', 'old-context', 90, '古い評価', 100);
insert.run('guild', 'user', 'proposal-a', 'new-context', 20, '最新評価', 200);
insert.run('guild', 'user', 'proposal-b', 'context-b', -1, '棄権', 150);
insert.run('other-guild', 'user', 'proposal-c', 'context-c', 100, '別サーバー', 300);
const evaluations = db.prepare(RECENT_EVALUATIONS_SQL).all('guild', 'user');
assert.deepEqual(evaluations.map((row) => row.proposal_key), ['proposal-a', 'proposal-b']);
assert.equal(evaluations[0].score, 20);
assert.equal(evaluations[0].reason, '最新評価');
assert.equal(evaluations[1].score, -1);
db.close();

const longPolicy = `${'方針🙂'.repeat(1200)}\n末尾も保持`;
const pages = splitPolicyPages(longPolicy, 900);
assert.ok(pages.length > 1, 'long policies should be readable as multiple Discord pages');
assert.equal(pages.join(''), longPolicy, 'pagination must not drop or truncate policy text');
assert.ok(pages.every((page) => Array.from(page).length <= 900), 'pages must stay within the configured limit');

const source = readFileSync(new URL('../laws/democracy/index.ts', import.meta.url), 'utf8');
assert.match(source, /\.setRequired\(true\)/, 'the edit modal must reject an empty submission');
assert.match(source, /if \(!text\.trim\(\)\)[\s\S]*?空欄のため保存しませんでした[\s\S]*?return;/);
assert.match(source, /deleteconfirm[\s\S]*?api\.deleteHumanContext/);
assert.ok(pages.every((page) => page.length <= 900), 'embeds must fit even when emoji use surrogate pairs');
assert.throws(() => splitPolicyPages('text', 0), RangeError);
assert.match(source, /setValue\(current\.effectiveText\)/, 'the edit modal must not silently slice saved policy text');

console.log('[PASS] Discord policy states, blank-submit protection, explicit abstention, and latest evaluation history');
