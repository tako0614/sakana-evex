import assert from 'node:assert/strict';
import { buildRuleGuidePayload, ruleDetailsPanel, SERVER_RULE_GUIDE_ITEMS } from '../laws/governance/rule-guide.ts';

const guide = buildRuleGuidePayload('test-guild', 'https://example.invalid');
const renderedText = [guide.content, ...guide.embeds.map((embed) => embed.data.description ?? '')].join('\n');

assert.equal(SERVER_RULE_GUIDE_ITEMS.length, 5, 'The public guide should stay short and scannable');
for (const item of SERVER_RULE_GUIDE_ITEMS) {
  assert.equal(item.lines.length, 1, `${item.id} should have one plain public sentence`);
  assert.ok(item.title.length <= 30, `${item.id} title should stay concise`);
  assert.ok(renderedText.includes(item.title), `${item.id} title should appear in the guide`);
  assert.ok(renderedText.includes(item.lines[0]), `${item.id} explanation should appear in the guide`);
}

assert.ok(guide.content.length <= 1980, 'Discord message content must fit the message limit');
assert.ok(renderedText.includes('### 困ったとき'), 'The guide should expose where to go for help');
assert.ok(renderedText.includes('問題の発言に `@通報`'), 'The report path should be clear');
assert.ok(renderedText.includes('弁明・異議'), 'The appeal path should be clear');
assert.ok(renderedText.includes('処分は裁判所の判決後に行います'), 'The guide should say when punishment can happen');
assert.ok(renderedText.includes('ルールの相談・改正'), 'The rule-change path should be clear');
assert.match(renderedText, /スレッドに返信/, 'Explain how members can join the discussion');
assert.ok(renderedText.includes('マイ方針'), 'The personal policy editor path should stay discoverable');
assert.ok(!renderedText.includes('プロンプトインジェクション'), 'Internal AI security jargon should not appear in the citizen guide');
assert.equal(guide.components.length, 1, 'The guide should keep one compact action row');
assert.deepEqual(
  guide.components[0].components.map((component) => component.data.label),
  ['判断基準と対象外', 'マイ方針', '議案を見る', '自分の案件', '使いかた'],
  'Buttons should name their destination or action plainly',
);

assert.ok(guide.components[0].components.every((btn) => !btn.data.url));
assert.ok(renderedText.includes('このメッセージを通報'));
for (const rule of SERVER_RULE_GUIDE_ITEMS) {
  const details = ruleDetailsPanel('test-guild', rule.id);
  assert.equal(details.embeds[0].toJSON().title, rule.title);
  assert.equal(details.components[0].toJSON().components[0].options.filter((o) => o.default).length, 1);
}
console.log('[PASS] Discord rule guide and navigation');
