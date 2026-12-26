import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, MessageFlags, StringSelectMenuBuilder,
  type ButtonInteraction, type StringSelectMenuInteraction,
} from 'discord.js';
import { OPEN_PROPOSAL_STATUSES_LIST } from '../../constitution/proposal-state.js';
import type { LawExecutionContext } from '../../constitution/types.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import type { DeterministicSocialScore } from '../democracy/api.js';
import { NO_MENTIONS } from '../shared/discord.js';
import { formatProposalStatusJa, formatTierJa, safeJsonParse } from '../shared/polity-utils.js';
import type { WebPortalSyncApi } from '../society/web-portal/api.js';

const PAGE_SIZE = 6;
const prefix = 'polity:bills:';
const clip = (text: string, limit: number) => text.length <= limit ? text : text.slice(0, limit - 1) + '…';
const control = (id: string, label: string) =>
  new ButtonBuilder().setCustomId(prefix + id).setLabel(label).setStyle(ButtonStyle.Secondary);

export const proposalListButton = () => control('browse:0', '議案を見る');
export const proposalDetailButton = (id: string) => control('open:' + id, '議案の詳細');

type Summary = {
  proposal_id: string; title: string; status: string; tier: string; created_at_ms: number;
};
type Detail = Summary & {
  summary: string; social_score_json: string; court_notes: string;
  window_ends_at_ms: number | null; post_veto_ends_at_ms: number | null;
};

function listPanel(storage: PolityStorage, guildId: string, page: number) {
  const rows = storage.polityDb.prepare(
    `SELECT proposal_id, title, status, tier, created_at_ms FROM proposals WHERE guild_id = ?
     ORDER BY (status IN (${OPEN_PROPOSAL_STATUSES_LIST.map(() => '?').join(',')})) DESC,
       created_at_ms DESC, proposal_id DESC LIMIT ? OFFSET ?`,
  ).all(guildId, ...OPEN_PROPOSAL_STATUSES_LIST, PAGE_SIZE + 1, page * PAGE_SIZE) as Summary[];
  if (!rows.length && page > 0) return listPanel(storage, guildId, 0);
  const embed = new EmbedBuilder().setTitle('議案').setColor('#2563eb');
  if (!rows.length) {
    return { embeds: [embed.setDescription('まだ議案はありません。新しい議案が出ると、ここに表示されます。')], components: [] };
  }
  const items = rows.slice(0, PAGE_SIZE);
  const menu = new StringSelectMenuBuilder().setCustomId(prefix + 'pick:' + page).setPlaceholder('議案を選んで詳細を見る');
  embed.setDescription(items.map((row, i) => {
    const title = row.title.trim() || '無題の議案';
    const status = formatProposalStatusJa(row.status, row.tier);
    menu.addOptions({ label: clip(`${i + 1}. ${title}`, 100), value: row.proposal_id, description: status });
    return `**${i + 1}. ${clip(title, 100)}**\n${status} ・ <t:${Math.floor(row.created_at_ms / 1000)}:d>`;
  }).join('\n\n'));
  const nav = new ActionRowBuilder<ButtonBuilder>();
  if (page > 0) nav.addComponents(control('list:' + (page - 1), '前へ'));
  if (rows.length > PAGE_SIZE) nav.addComponents(control('list:' + (page + 1), '次へ'));
  return { embeds: [embed], components: [
    new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu),
    ...(nav.components.length ? [nav] : []),
  ] };
}

function detailPanel(ctx: LawExecutionContext, storage: PolityStorage, guildId: string, userId: string, id: string, page: number) {
  const row = storage.polityDb.prepare(
    `SELECT proposal_id, tier, title, status, summary, court_notes, social_score_json, created_at_ms,
            window_ends_at_ms, post_veto_ends_at_ms FROM proposals WHERE guild_id = ? AND proposal_id = ?`,
  ).get(guildId, id) as Detail | undefined;
  const buttons = new ActionRowBuilder<ButtonBuilder>().addComponents(control('list:' + page, '議案一覧'));
  const embed = new EmbedBuilder().setColor('#2563eb');
  if (!row) return { embeds: [embed.setDescription('この議案は見つかりません。議案一覧から選び直してください。')], components: [buttons] };

  const score = safeJsonParse<Partial<DeterministicSocialScore>>(row.social_score_json, {}) ?? {};
  const deadline = row.status === 'voting_window' ? row.window_ends_at_ms
    : row.status === 'enacted_post_veto' ? row.post_veto_ends_at_ms : null;
  const status = deadline && deadline <= ctx.now() ? '投票終了・結果待ち' : formatProposalStatusJa(row.status, row.tier);
  const timing = deadline && deadline > ctx.now() ? ` ・ 締切 <t:${Math.floor(deadline / 1000)}:R>` : '';
  embed.setTitle(clip(row.title.trim() || '無題の議案', 250))
    .setDescription(clip(`**${status}**${timing}\n\n${row.summary}`, 900))
    .setFooter({ text: formatTierJa(row.tier) });
  if (typeof score.impactBrief === 'string' && score.impactBrief.trim() && score.impactBrief.trim() !== row.summary.trim()) {
    embed.addFields({ name: 'この改正で変わること', value: clip(score.impactBrief.trim(), 1024) });
  }
  if (row.court_notes.trim()) embed.addFields({ name: '事前審査', value: clip(row.court_notes, 700) });
  if (typeof score.approvalRatePct === 'number') {
    const result = score.totalActiveCitizens === 0 ? '投票対象者なし'
      : score.consistencyChecksPassed === false ? '集計の確認が必要です'
      : score.relevantWeight === 0 ? '賛否の判定なし'
      : `賛成率 ${score.approvalRatePct}%　賛成 ${score.supportCount ?? 0}人・反対 ${score.opposeCount ?? 0}人・中立 ${score.neutralCount ?? 0}人・棄権 ${score.abstainCount ?? 0}人`;
    embed.addFields({ name: '自動投票の結果', value: result });
  }
  // Only the requesting member's own entry may appear, and only in a private reply.
  const mine = Array.isArray(score.entries) ? score.entries.find((entry) => entry?.userId === userId) : null;
  if (mine) {
    const result = !mine.relevant || mine.approvalPct == null ? '棄権'
      : mine.weight < 0.2 ? '関連が薄い（人数は棄権扱い）' : `賛成度 ${mine.approvalPct}%`;
    embed.addFields({ name: 'あなたの自動投票', value: clip([result, mine.reason].filter(Boolean).join('\n'), 700) });
  }
  buttons.addComponents(new ButtonBuilder().setCustomId(`polity:context:btn:panel:${guildId}`)
    .setLabel('マイ方針').setStyle(ButtonStyle.Secondary));
  const discussion = storage.getLawKv<{ threadId?: string }>('governance', `parliament_thread:${id}`);
  if (discussion?.threadId) buttons.addComponents(new ButtonBuilder().setStyle(ButtonStyle.Link)
    .setLabel('話し合いを見る').setURL(`https://discord.com/channels/${encodeURIComponent(guildId)}/${encodeURIComponent(discussion.threadId)}`));
  const portal = ctx.services.get<WebPortalSyncApi>('society/web-portal');
  const url = portal?.isConfigured?.() ? portal.proposalUrl(guildId, id) : null;
  if (url && url.startsWith('https://')) {
    buttons.addComponents(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('コード差分をWebで見る').setURL(url));
  }
  return { embeds: [embed], components: [buttons] };
}

export async function handleProposalPanel(ctx: LawExecutionContext, storage: PolityStorage,
  interaction: ButtonInteraction | StringSelectMenuInteraction): Promise<boolean> {
  const { customId, guildId } = interaction;
  if (!guildId || !customId?.startsWith(prefix)) return false;
  const [action, arg] = customId.slice(prefix.length).split(':');
  const menu = interaction.isStringSelectMenu?.() === true;
  const page = action === 'open' ? 0 : Number(arg);
  if (!action || !Number.isSafeInteger(page) || page < 0 || page > 1_000_000 ||
      (menu ? action !== 'pick' : !['open', 'list', 'browse'].includes(action))) return false;
  const id = menu ? interaction.values[0] : arg;
  const panel = action === 'list' || action === 'browse' ? listPanel(storage, guildId, page)
    : detailPanel(ctx, storage, guildId, interaction.user.id, id ?? '', page);
  const payload = { ...panel, allowedMentions: NO_MENTIONS };
  if (interaction.message?.flags?.has(MessageFlags.Ephemeral) && (action === 'pick' || action === 'list')) {
    await interaction.update(payload);
  } else {
    await interaction.reply({ ...payload, flags: MessageFlags.Ephemeral });
  }
  return true;
}
