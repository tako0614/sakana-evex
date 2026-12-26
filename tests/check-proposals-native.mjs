import './native-storage.mjs';
import assert from 'node:assert/strict';
import { MessageFlags } from 'discord.js';
import { createHostPolityStack } from '../host/boot.ts';
import { PolityStorage } from '../host/physics/storage.ts';
import { buildRuleGuidePayload } from '../laws/governance/rule-guide.ts';
import { buildProposalVoteComponents } from '../laws/governance/channels.ts';
import { persistProposalRecord } from '../laws/governance/brake.ts';

const storage = new PolityStorage({ polityDbPath: ':memory:', databaseDbPath: ':memory:', archiveDbPath: ':memory:' });
const guildId = '123456789012345678';
const now = 1800000000000;
const { runtime } = createHostPolityStack({ storage, discord: null, cloudflare: null, ipcClient: null, now: () => now });
const asJson = (value) => JSON.parse(JSON.stringify(value));
async function click(id, { selected, privatePanel = false, user = 'reader', guild = guildId } = {}) {
  let reply;
  const record = (mode) => async (payload) => { reply = { mode, ...asJson(payload) }; };
  await runtime.dispatchEvent({
    type: 'interaction', kind: selected ? 'select' : 'button', nameOrId: id, guildId: guild, userId: user,
    raw: { customId: id, guildId: guild, user: { id: user }, isButton: () => !selected,
      isStringSelectMenu: () => !!selected, values: [selected], showModal: record('modal'), reply: record('reply'), update: record('update'),
      message: { flags: { has: (bit) => privatePanel && bit === MessageFlags.Ephemeral } } },
  });
  assert.ok(reply, 'No interaction response for ' + id);
  if (!privatePanel) {
    assert.equal(reply.mode, 'reply', 'Public cards must not be edited');
    assert.equal(reply.flags, MessageFlags.Ephemeral);
  }
  assert.doesNotMatch(JSON.stringify(reply), /https?:\/\/|OTHERS_PRIVATE_TEXT|UNRELATED_GUILD/);
  return reply;
}
try {
  await runtime.reconcileAll();
  const list = asJson(buildRuleGuidePayload(guildId).components)[0].components.find((b) => b.label === '議案を見る').custom_id;
  assert.match((await click(list)).embeds[0].description, /まだ議案はありません/);
  for (let i = 0; i <= 8; i++) {
    persistProposalRecord({ services: { get: () => undefined } }, storage, {
      guildId: i === 8 ? 'other' : guildId, proposalId: 'p-' + i, status: i === 0 ? 'voting_window' : 'finalized',
      title: i === 8 ? 'UNRELATED_GUILD' : '議案' + i, summary: '対象の説明', tier: 'restricted', baseCommit: 'test',
      candidateCommit: null, branchName: null, diffText: '', changedFiles: [], testPassed: true, testSummary: 'ok',
      courtApproved: true, courtNotes: '事前審査の理由', createdAtMs: now + i,
      socialScore: { approvalRatePct: 64, totalActiveCitizens: 2, impactBrief: '通知の回数が減ります', entries: [
        { userId: 'reader', relevant: true, approvalPct: 73, weight: 1, reason: 'MY_PRIVATE_TEXT' },
        { userId: 'someone', relevant: true, approvalPct: 55, weight: 1, reason: 'OTHERS_PRIVATE_TEXT' },
      ] },
    });
  }
  const longText = '公開発言の扱いについて🙂'.repeat(150) + '末尾まで確認';
  runtime.getService('democracy').setHumanContext(guildId, 'reader', longText);
  const policy = await click('polity:context:btn:panel:' + guildId);
  assert.equal(policy.embeds[0].description, longText);
  assert.equal(policy.components[0].components[0].label, '編集');
  const edit = policy.components[0].components[0].custom_id;
  const modal = await click(edit, { privatePanel: true });
  assert.equal(modal.mode, 'modal');
  assert.equal(modal.components[0].components[0].value, longText);
  const empty = await click(edit, { privatePanel: true, user: 'new-member' });
  assert.equal(empty.mode, 'modal');
  assert.equal(empty.components[0].components[0].value, undefined);
  const settings = await click('polity:context:btn:settings:' + guildId, { privatePanel: true });
  assert.deepEqual(settings.embeds, []);
  const restored = await click('polity:context:btn:back:' + guildId, { privatePanel: true });
  assert.equal(restored.embeds[0].description, longText);
  const page = await click(list);
  const select = page.components[0].components[0];
  assert.equal(select.options[0].value, 'p-0', 'Active proposals appear first');
  assert.equal(select.options.length, 6);
  const more = await click(page.components[1].components[0].custom_id, { privatePanel: true });
  assert.equal(more.mode, 'update');
  const secondMenu = more.components[0].components[0];
  assert.equal(secondMenu.options.length, 2);
  const detail = await click(secondMenu.custom_id, { selected: secondMenu.options[0].value, privatePanel: true });
  assert.equal(detail.mode, 'update');
  assert.match(JSON.stringify(detail.embeds), /通知の回数が減ります/);
  assert.match(JSON.stringify(detail.embeds), /事前審査の理由/);
  assert.match(JSON.stringify(detail.embeds), /MY_PRIVATE_TEXT/);
  const back = await click(detail.components[0].components[0].custom_id, { privatePanel: true });
  assert.deepEqual(back.components, more.components);
  const direct = asJson(buildProposalVoteComponents({ proposalId: 'p-0', status: 'voting_window', tally: { approve: 1, reject: 0 } }))[0].components;
  assert.equal(direct.filter((b) => b.custom_id.startsWith('polity:vote:')).length, 2);
  const open = direct.find((b) => b.label === '議案の詳細').custom_id;
  assert.match(JSON.stringify(await click(open)), /MY_PRIVATE_TEXT/);
  assert.doesNotMatch(JSON.stringify(await click(open, { user: 'guest' })), /MY_PRIVATE_TEXT/);
  assert.match(JSON.stringify(await click(open, { guild: 'other' })), /見つかりません/);
  assert.match(JSON.stringify(await click(select.custom_id, { selected: 'p-8' })), /見つかりません/);
  storage.polityDb.prepare('UPDATE proposals SET social_score_json=? WHERE proposal_id=?').run(JSON.stringify({totalActiveCitizens:0,approvalRatePct:100}), 'p-0');
  const emptyElectorate = JSON.stringify((await click(open)).embeds);
  assert.match(emptyElectorate, /対象者なし/);
  assert.doesNotMatch(emptyElectorate, /100%/);
  assert.equal(storage.listSignedHumanActions(guildId, 'p-0').length, 0);
  console.log('[PASS] Native proposals without Web, pagination, private votes, guild scope and stale cards');
} finally {
  await runtime.shutdown();
  storage.close();
}
