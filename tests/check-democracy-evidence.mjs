import assert from 'node:assert/strict';

import { approvalFromJevChoice } from '../laws/democracy/ballot-math.ts';
import { summarizeDiffForBallot } from '../laws/democracy/ballot.ts';
import { buildAutoContextMessages } from '../laws/democracy/store.ts';

const multiFileDiff = Array.from({ length: 25 }, (_, i) => {
  const name = `policy-${String(i + 1).padStart(2, '0')}.ts`;
  return `diff --git a/${name} b/${name}\n--- a/${name}\n+++ b/${name}\n@@ -1,2 +1,2 @@\n-${'old change '.repeat(24)}\n+${'new change '.repeat(24)}\n`;
}).join('\n');

const digest = summarizeDiffForBallot(multiFileDiff, 4_000);
assert.ok(digest.length <= 4_000, `diff digest exceeded budget: ${digest.length}`);
assert.match(digest, /全25ファイル変更/);
for (let i = 1; i <= 25; i += 1) {
  assert.ok(digest.includes(`policy-${String(i).padStart(2, '0')}.ts`), `missing file coverage ${i}`);
}
assert.match(digest, /未確認/, 'omitted diff content must be disclosed');

const manualText = '本'.repeat(2_000);
const autoMessages = buildAutoContextMessages(
  [{ content: '相手の質問に対する短い返事', id: 'msg-1', channelId: 'chan-1', authorId: 'citizen-1' }],
  manualText,
  true,
  '発言者 other [2026-12-26T00:00:00]: 何についてですか？\n本人 [2026-12-26T00:01:00] (返信先 msg-parent): 相手の質問に対する短い返事',
);
const autoInput = autoMessages.map((m) => m.content).join('\n');
assert.ok(autoInput.includes(manualText), 'the full 2,000-character manual text must reach the model');
assert.match(autoInput, /手入力したマイ方針は、公開発言からの推定より常に優先/);
assert.match(autoInput, /選択した公開会話の前後・返信先/);
assert.match(autoInput, /何についてですか/);

const choiceOnly = approvalFromJevChoice({ type: 'choice', choice: 'support' });
assert.equal(choiceOnly.approvalPct, 100, 'choice-only tally rule remains unchanged');
assert.match(choiceOnly.reason, /集計上の二値換算/);
assert.doesNotMatch(choiceOnly.reason, /100%/);

console.log('democracy evidence input checks passed');
