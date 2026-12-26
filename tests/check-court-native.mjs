import './native-storage.mjs';
import assert from 'node:assert/strict';
import { PolityStorage } from '../host/physics/storage.ts';
import { filePoliceCase } from '../laws/police/cases.ts';
import { handleCourtButtonInteraction, handleCourtModalInteraction } from '../laws/governance/court-intake.ts';

const storage = new PolityStorage({ polityDbPath: ':memory:', databaseDbPath: ':memory:', archiveDbPath: ':memory:' });
const guildId = '123456789012345678';
const ownerId = 'case-owner';
const now = 1_800_000_000_000;
const ctx = { now: () => now, services: { get: () => undefined }, host: { discord: null }, log() {} };
let submits = 0;
ctx.services.get = (name) => name === 'police' ? {
  submitPrivateDefense: async (caseId, userId, defenseText) => {
    submits++;
    assert.equal(userId, ownerId);
    assert.ok(defenseText);
    storage.polityDb.prepare('UPDATE law_cases SET defense_text = ? WHERE case_id = ?').run(defenseText, caseId);
    return { status: 'sanctioned', verdictReason: 'fixture ruling' };
  },
} : undefined;

async function fixtureCase(targetUserId = ownerId) {
  return filePoliceCase(ctx, storage, {
    guildId, targetUserId, ruleId: 'police/short-burst-flood', severity: 'medium',
    evidenceSummary: 'Isolated fixture case', suppressDm: true,
  });
}

try {
  const filed = await fixtureCase();
  const customId = `polity:court:defense:${guildId}:${filed.caseId}`;
  let openedModal;
  const dmButton = {
    guildId: null, user: { id: ownerId }, customId,
    showModal: async (modal) => { openedModal = modal.toJSON(); },
    reply: async (payload) => { throw new Error(`unexpected reply: ${JSON.stringify(payload)}`); },
  };
  assert.equal(await handleCourtButtonInteraction(ctx, storage, dmButton), true);
  assert.equal(openedModal.custom_id, `polity:court:modal:defense:${guildId}:${filed.caseId}`);

  let mine;
  await handleCourtButtonInteraction(ctx, storage, {
    ...dmButton, customId: `polity:court:mycases:${guildId}`, reply: async (payload) => { mine = payload; },
  });
  assert.equal(mine.components[0].toJSON().components[0].custom_id, customId);
  assert.doesNotMatch(JSON.stringify(mine), /https?:/);
  let denied;
  await handleCourtButtonInteraction(ctx, storage, {
    ...dmButton, user: { id: 'not-the-owner' }, reply: async (payload) => { denied = payload; },
  });
  assert.match(denied.content, /対象外/);

  let replies = [];
  const modal = {
    guildId: null, user: { id: ownerId }, customId: openedModal.custom_id,
    fields: { getTextInputValue: () => 'fixture defense' },
    deferReply: async () => {}, editReply: async (payload) => { replies.push(payload); },
    reply: async (payload) => { replies.push(payload); },
  };
  assert.equal(await handleCourtModalInteraction(ctx, storage, modal), true);
  assert.equal(submits, 1);
  assert.match(replies.at(-1).content, /判決/);

  replies = [];
  await handleCourtModalInteraction(ctx, storage, modal);
  assert.equal(submits, 1, 'the submitted case must not be accepted twice');
  assert.match(replies.at(-1).content, /受付を終了/);

  const sanctioned = await fixtureCase();
  storage.polityDb.prepare("UPDATE law_cases SET status = 'sanctioned' WHERE case_id = ?").run(sanctioned.caseId);
  let staleDefenseReply;
  await handleCourtButtonInteraction(ctx, storage, {
    ...dmButton,
    customId: `polity:court:defense:${guildId}:${sanctioned.caseId}`,
    reply: async (payload) => { staleDefenseReply = payload; },
  });
  assert.match(staleDefenseReply.content, /対象外/);

  const other = await fixtureCase('different-owner');
  let mismatchedGuildReply;
  await handleCourtButtonInteraction(ctx, storage, {
    ...dmButton,
    customId: `polity:court:appeal:999999999999999999:${other.caseId}`,
    reply: async (payload) => { mismatchedGuildReply = payload; },
  });
  assert.match(mismatchedGuildReply.content, /対象外/);

  const stale = await fixtureCase();
  storage.polityDb.prepare("UPDATE law_cases SET status = 'adjudicating' WHERE case_id = ?").run(stale.caseId);
  let staleReply;
  await handleCourtButtonInteraction(ctx, storage, {
    ...dmButton, customId: `polity:court:defense:${guildId}:${stale.caseId}`,
    reply: async (payload) => { staleReply = payload; },
  });
  assert.match(staleReply.content, /対象外/);
} finally {
  storage.close();
}

console.log('[PASS] native Discord court DM button, owner/guild/stage checks and one-use submit');
