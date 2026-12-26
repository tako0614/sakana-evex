import { randomUUID } from 'node:crypto';
import {
  ActionRowBuilder,
  ApplicationCommandType,
  ContextMenuCommandBuilder,
  type MessageContextMenuCommandInteraction,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  SlashCommandBuilder,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type GuildMember,
  type Message,
  type VoiceState,
} from 'discord.js';
import {
  POLITY_CONFIG,
  resolveCourtChannelId,
  resolveInternalChannelId,
  resolveObserverRoleId,
  resolvePoliceDryRun,
  resolvePrimaryGuildId,
} from '../../config.js';
import { INITIAL_CONSTITUTION } from '../../constitution/charter.js';
import type { LawExecutionContext, LawModule, RuntimeEvent } from '../../constitution/types.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import type { SignedHumanAction } from '../../host/physics/types.js';
import { getReadyDiscordClient, isPublicTextChannel } from '../shared/discord.js';
import { formatRuleNameJa } from '../shared/polity-utils.js';
import type { PoliceLawApi } from './api.js';
import { casePicker, pendingTrialNotice } from './case-picker.js';
import {
  adjudicateInitialReport,
  adjudicatePrivateDefense,
  APPEAL_WINDOW_MS,
  applyPoliceSanction,
  expireDuePoliceSanctions,
  filePoliceCase,
  getPoliceCaseStats,
  hasActivePoliceSanction,
  investigateChannelReport,
  liftPoliceCaseSanctions,
  recordOngoingPoliceEvidence,
  restorePoliceSanctionsOnJoin,
  revokePoliceSanction,
  runDueDefaultTrials,
  TRIAL_DEFENSE_WINDOW_MS,
  type ChannelReportCandidateMessage,
} from './cases.js';
import { findCourtThreadCase, syncPoliceCaseCourtThread } from './court-channel.js';
import {
  expireStaleObserverBanCards,
  handleDualObserverBanExecuted,
  handleDualObserverBanRegistered,
  handleDualObserverBanRejected,
  handleObserverBanCommandFallback,
  observerBanCommand,
} from './observer-ban.js';
import { runPolicePatrol } from './patrol.js';
import { detentionReason } from './procedure.js';
import { requiredArrestCriterionIndexForRuleId } from './statutes.js';
import { formatSanctionMeasureJa, syncSanctionRoleOverwrites, syncSingleChannelSanctionOverwrites } from './roles-sync.js';
import { PoliceRuleEngine } from './rules.js';
import { scanRealtimeRiskSignals } from './signals.js';
import { resetRealtimeTriageState, triageRealtimeSignal } from './triage.js';

const reportCommand = new ContextMenuCommandBuilder()
  .setName('このメッセージを通報')
  .setType(ApplicationCommandType.Message);

const appealCommand = new SlashCommandBuilder()
  .setName('appeal')
  .setDescription('自分宛の裁判・処分を確認し、弁明や異議を提出します')
  .addSubcommand((sc) => sc.setName('status').setDescription('受付中の自分宛の案件を確認します'))
  .addSubcommand((sc) =>
    sc
      .setName('submit')
      .setDescription('弁明または異議申し立てを提出します（#裁判所 に公開）')
      .addStringOption((o) =>
        o.setName('defense').setDescription('事情や理由（最大1800文字・#裁判所 に公開）').setMaxLength(1800).setRequired(true),
      )
      .addStringOption((o) =>
        o.setName('case_id').setDescription('案件ID（省略可）').setRequired(false),
      ),
  )
  .addSubcommand((sc) =>
    sc
      .setName('lift')
      .setDescription('（管理者用）案件の処分ロールを解除します')
      .addStringOption((o) => o.setName('case_id').setDescription('案件ID').setRequired(true))
      .addStringOption((o) => o.setName('reason').setDescription('解除理由（任意）').setMaxLength(300).setRequired(false)),
  );

/**
 * Real-Time Police, Quiet Patrol & Role-Only Sanction Enforcement Module (`laws/police`).
 *
 * - Runs $0 deterministic rules from `rules.ts` on `messageCreate` (banned words, flood, mass-ping).
 * - Enforces all sanctions exclusively via reversible Discord roles (`刑務所` timed / `終身刑` indefinite),
 *   NEVER Discord native timeout, kick, or ban.
 * - Includes real-time message-delete & VC-disconnect enforcement backstop for actively sanctioned users.
 * - Runs quiet periodic patrol (`patrol.ts`) strictly focused on violation enforcement (zero chat spam).
 * - Adjudicates `@通報` reports immediately and handles appeals via Bot DM, `#裁判所`, `/appeal`, and Web `/court`.
 */
const REPORT_COOLDOWN_MS = 5_000;
const MAX_REPORT_COOLDOWN_ENTRIES = 2_000;
const DM_EMPTY_HELP_COOLDOWN_MS = 60_000;
const PENDING_DM_DEFENSE_TTL_MS = 15 * 60_000;
const MAX_PENDING_DM_DEFENSES = 500;
const DM_CONFIRM_PREFIX = 'polity:police:dmconfirm:';
const DM_CANCEL_PREFIX = 'polity:police:dmcancel:';

function isObserverMember(interaction: ChatInputCommandInteraction): boolean {
  const observerRoleId = resolveObserverRoleId();
  if (!observerRoleId) return false;
  const member = interaction.member as GuildMember | { roles?: { cache?: { has: (id: string) => boolean } } | readonly string[] } | null;
  if (!member || !('roles' in member) || !member.roles) return false;
  if (Array.isArray(member.roles)) return member.roles.includes(observerRoleId);
  return Boolean('cache' in member.roles && member.roles.cache?.has(observerRoleId));
}

function findAppealableCasesForUser(
  storage: PolityStorage,
  userId: string,
  guildId: string | null,
  appealSinceMs: number,
  explicitCaseId?: string | null,
): Array<{ case_id: string; rule_id: string; severity: string; status: string; evidence_summary: string; created_at_ms: number }> {
  const whereIndefiniteOrRecent = `(
    lc.created_at_ms >= ?
    OR lc.status = 'awaiting_defense'
    OR EXISTS (
      SELECT 1 FROM law_sanctions ls
      WHERE ls.case_id = lc.case_id AND ls.status = 'active' AND ls.expires_at_ms = 0
    )
  )`;
  if (explicitCaseId) {
    const row = storage.polityDb
      .prepare(
        `SELECT lc.case_id, lc.rule_id, lc.severity, lc.status, lc.evidence_summary, lc.created_at_ms
         FROM law_cases lc
         WHERE lc.case_id = ? AND lc.target_user_id = ? AND (? IS NULL OR lc.guild_id = ?)
           AND lc.status IN ('sanctioned', 'awaiting_defense')
           AND (lc.defense_text IS NULL OR TRIM(lc.defense_text) = '')
           AND ${whereIndefiniteOrRecent}
         LIMIT 1`,
      )
      .get(explicitCaseId, userId, guildId ?? null, guildId ?? null, appealSinceMs) as
      | { case_id: string; rule_id: string; severity: string; status: string; evidence_summary: string; created_at_ms: number }
      | undefined;
    return row ? [row] : [];
  }
  if (guildId) {
    return storage.polityDb
      .prepare(
        `SELECT lc.case_id, lc.rule_id, lc.severity, lc.status, lc.evidence_summary, lc.created_at_ms
         FROM law_cases lc
         WHERE lc.guild_id = ? AND lc.target_user_id = ?
           AND lc.status IN ('sanctioned', 'awaiting_defense')
           AND (lc.defense_text IS NULL OR TRIM(lc.defense_text) = '')
           AND ${whereIndefiniteOrRecent}
         ORDER BY lc.created_at_ms DESC LIMIT 5`,
      )
      .all(guildId, userId, appealSinceMs) as Array<{
      case_id: string;
      rule_id: string;
      severity: string;
      status: string;
      evidence_summary: string;
      created_at_ms: number;
    }>;
  }
  return storage.polityDb
    .prepare(
      `SELECT lc.case_id, lc.rule_id, lc.severity, lc.status, lc.evidence_summary, lc.created_at_ms
       FROM law_cases lc
       WHERE lc.target_user_id = ?
         AND lc.status IN ('sanctioned', 'awaiting_defense')
         AND (lc.defense_text IS NULL OR TRIM(lc.defense_text) = '')
         AND ${whereIndefiniteOrRecent}
       ORDER BY lc.created_at_ms DESC LIMIT 5`,
    )
    .all(userId, appealSinceMs) as Array<{
    case_id: string;
    rule_id: string;
    severity: string;
    status: string;
    evidence_summary: string;
    created_at_ms: number;
  }>;
}

export function createPoliceLaw(): LawModule<PoliceLawApi> {
  let ctxRef: LawExecutionContext | null = null;
  const engine = new PoliceRuleEngine();
  const lastReportByReporter = new Map<string, number>();
  const lastEmptyDmReplyByUser = new Map<string, number>();
  const pendingDmDefenseByUser = new Map<
    string, { caseId: string; draftId: string; defenseText: string; createdAtMs: number; status: string }
  >();

  async function confirmDefense(
    message: Message, userId: string, defenseText: string, now: number,
    row: { case_id: string; rule_id: string; status: string },
  ) {
    if (defenseText.length > 1800) {
      await message.reply({ content: '1,800文字以内にまとめて送り直してください。まだ提出されていません。',
        allowedMentions: { parse: [], repliedUser: false } }).catch(() => {});
      return;
    }
    // A button must authorize exactly the draft shown above it, even after a second reply.
    const draftId = randomUUID();
    pendingDmDefenseByUser.delete(userId);
    if (pendingDmDefenseByUser.size >= MAX_PENDING_DM_DEFENSES) {
      const oldest = pendingDmDefenseByUser.keys().next().value;
      if (oldest) pendingDmDefenseByUser.delete(oldest);
    }
    pendingDmDefenseByUser.set(userId, { caseId: row.case_id, draftId, defenseText, createdAtMs: now, status: row.status });
    const action = row.status === 'awaiting_defense' ? '弁明' : '異議申し立て';
    const buttons = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId(DM_CONFIRM_PREFIX + draftId).setLabel('提出する').setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId(DM_CANCEL_PREFIX + draftId).setLabel('やめる').setStyle(ButtonStyle.Secondary),
    );
    await message.reply({
      content: [
        `**${action}の提出確認**（${formatRuleNameJa(row.rule_id)}）`,
        `> ${defenseText.replace(/\s+/g, ' ').slice(0, 320)}${defenseText.length > 320 ? '…（元の投稿全文を提出）' : ''}`,
        '提出は1回限りです。内容と判決は #裁判所 に公開されます。個人情報を含めないでください。',
        '-# 最新の確認ボタンだけが15分間有効です。',
      ].join('\n'),
      components: [buttons],
      allowedMentions: { parse: [], repliedUser: false },
    }).catch(() => {
      if (pendingDmDefenseByUser.get(userId)?.draftId === draftId) pendingDmDefenseByUser.delete(userId);
    });
  }

  const getStorage = (): PolityStorage => {
    const s = ctxRef?.host.storage as PolityStorage | null | undefined;
    if (!s) throw new Error('PolityStorage not bound to police');
    return s;
  };

  const api: PoliceLawApi = {
    evaluateMessage: (input) => engine.evaluate(input),
    fileCase: (input) => {
      if (!ctxRef) throw new Error('Police not initialized');
      // Filing a report cannot itself create a guilty verdict.
      return filePoliceCase(ctxRef, getStorage(), {
        ...input,
        initialStatus: input.initialStatus === 'acquitted' ? 'acquitted' : 'awaiting_defense',
      });
    },
    submitPrivateDefense: (caseId, userId, defenseText) => {
      if (!ctxRef) throw new Error('Police not initialized');
      return adjudicatePrivateDefense(ctxRef, getStorage(), caseId, userId, defenseText);
    },
    applySanction: (input) => {
      if (!ctxRef) throw new Error('Police not initialized');
      return applyPoliceSanction(ctxRef, getStorage(), input);
    },
    revokeSanction: (sanctionId, reason) => revokePoliceSanction(ctxRef, getStorage(), sanctionId, reason),
    liftCaseSanctions: (input) => {
      if (!ctxRef) throw new Error('Police not initialized');
      return liftPoliceCaseSanctions(ctxRef, getStorage(), input);
    },
    hasActiveSanction: (guildId, userId) => hasActivePoliceSanction(getStorage(), guildId, userId, ctxRef?.now() ?? Date.now()),
    expireDueSanctions: () => expireDuePoliceSanctions(ctxRef, getStorage()),
    runDueDefaultTrials: () => runDueDefaultTrials(ctxRef, getStorage()),
    restoreSanctionsOnJoin: (guildId, userId) => restorePoliceSanctionsOnJoin(ctxRef, getStorage(), guildId, userId),
    getCaseStats: (guildId) => getPoliceCaseStats(getStorage(), guildId),
    runPatrol: (guildId, options) => {
      if (!ctxRef) throw new Error('Police not initialized');
      return runPolicePatrol(ctxRef, getStorage(), guildId, options);
    },
  };

  const reviewingMessages = new Set<string>();
  async function reviewReportedMessage(ctx: LawExecutionContext, report: {
    guildId: string; channelId: string; reporterId: string; targetUserId: string; targetMsgId: string | null;
    reportedMessageSnippet: string; note: string; reportedRawMsg: Message | null; rawMsg?: Message;
    replyReport: (text: string, components?: ActionRowBuilder<ButtonBuilder>[]) => Promise<void>;
  }) {
    const { guildId, channelId, reporterId, targetUserId, targetMsgId, reportedMessageSnippet, note,
      reportedRawMsg, rawMsg, replyReport } = report;
    const storage = getStorage();
    const courtChId = resolveCourtChannelId();
    const courtMention = courtChId ? `<#${courtChId}>` : '`#裁判所`';
    const key = targetMsgId ? `${guildId}:${targetMsgId}` : null;
    if (key && reviewingMessages.has(key)) return replyReport('この投稿はすでに確認中です。');
    if (key) reviewingMessages.add(key);
    try {
      const nowMs = ctx.now();
      const reporterKey = `${guildId}:${reporterId}`;
      const lastReportAt = lastReportByReporter.get(reporterKey) ?? 0;
      if (nowMs - lastReportAt < REPORT_COOLDOWN_MS) {
        if (rawMsg && typeof rawMsg.react === 'function') await rawMsg.react('⏳').catch(() => {});
        await replyReport('少し時間を置いてからもう一度お試しください。');
        return;
      }
      const dupMsg = targetMsgId
        ? (storage.polityDb
            .prepare(
              `SELECT case_id, status FROM law_cases
               WHERE guild_id = ? AND message_id = ?
                 AND status IN ('sanctioned', 'awaiting_defense', 'adjudicating')
               LIMIT 1`,
            )
            .get(guildId, targetMsgId) as { case_id?: string; status?: string } | undefined)
        : undefined;
      if (dupMsg?.case_id) {
        if (rawMsg && typeof rawMsg.react === 'function') await rawMsg.react('⏳').catch(() => {});
        const dupStage = dupMsg.status === 'awaiting_defense' || dupMsg.status === 'adjudicating' ? '裁判待ち' : '審理済み';
        await replyReport(`この発言はすでに${dupStage}です。`);
        return;
      }
      lastReportByReporter.set(reporterKey, nowMs);
      if (lastReportByReporter.size > MAX_REPORT_COOLDOWN_ENTRIES) {
        for (const [k, ts] of lastReportByReporter.entries()) {
          if (nowMs - ts >= REPORT_COOLDOWN_MS * 2) lastReportByReporter.delete(k);
          if (lastReportByReporter.size <= MAX_REPORT_COOLDOWN_ENTRIES) break;
        }
      }

      const evidenceParts = [
        reportedMessageSnippet || '対象発言: （本文未特定）',
        `通報メモ: ${note.slice(0, 300)}`,
      ];
      const evidenceSummary = evidenceParts.join('\n').slice(0, 950);

      const initial = await adjudicateInitialReport(ctx, storage, {
        guildId,
        targetUserId,
        evidenceSummary,
        observedText: reportedRawMsg?.content ?? '',
        channelId,
        messageId: targetMsgId ?? undefined,
      });

      if (initial.guilty === null) {
        await replyReport('今は投稿を確認できませんでした。少し待ってから再度お試しください。');
        return;
      }
      const shouldIndict = initial.guilty === true;
      const arrestNeeded = shouldIndict && initial.arrestNeeded === true;
      const verdictReason = initial.reason;

      // Only delete message pre-trial when arrest is necessary to stop ongoing harm (and not in dry-run).
      if (arrestNeeded && !resolvePoliceDryRun() && reportedRawMsg && typeof reportedRawMsg.delete === 'function') {
        await reportedRawMsg.delete().catch(() => {});
      }
      const filedReport = await api.fileCase({
        guildId,
        ruleId: 'police/member-report',
        targetUserId,
        channelId,
        messageId: targetMsgId,
        severity: initial.severity,
        evidenceSummary,
        initialStatus: shouldIndict ? 'awaiting_defense' : 'acquitted',
        initialVerdictReason: verdictReason,
        arrested: arrestNeeded,
        arrestReason: arrestNeeded ? initial.arrestReason || null : null,
        arrestRuleId: arrestNeeded ? initial.arrestRuleId : undefined,
        arrestCriterionIndex: arrestNeeded ? initial.arrestCriterionIndex : undefined,
        arrestEvidence: arrestNeeded ? initial.arrestEvidence : undefined,
        arrestObservedText: reportedRawMsg?.content ?? '',
        defenseDeadlineMs: nowMs + TRIAL_DEFENSE_WINDOW_MS,
      });
      let detained = false;
      if (arrestNeeded) {
        const sanction = await api.applySanction({
          guildId,
          caseId: filedReport.caseId,
          targetUserId,
          kind: 'role',
          sanctionTier: 'arrest',
          durationMs: TRIAL_DEFENSE_WINDOW_MS,
          reason: (initial.arrestReason || initial.reason).slice(0, 200),
        });
        detained = sanction.status === 'active';
      }
      if (rawMsg && typeof rawMsg.react === 'function') await rawMsg.react('⚖️').catch(() => {});
      if (shouldIndict) {
        const dryNote = resolvePoliceDryRun()
          ? '\n-# テスト運用中のため実際のロール変更・削除は行われません。'
          : '';
        const thRef = storage.getLawKv<{ threadId?: string }>('police', `police_court_thread:${filedReport.caseId}`);
        const thBtns = thRef?.threadId
          ? [
              new ActionRowBuilder<ButtonBuilder>().addComponents(
                new ButtonBuilder()
                  .setStyle(ButtonStyle.Link)
                  .setLabel('裁判スレッドを見る')
                  .setURL(`https://discord.com/channels/${encodeURIComponent(guildId)}/${encodeURIComponent(thRef.threadId)}`),
              ),
            ]
          : undefined;
        await replyReport(
          [
            `**通報を確認し、裁判へ送りました**`,
            `対象: <@${targetUserId}> / ${detained ? '逮捕（仮拘束）' : '逮捕なし'}`,
            `理由: ${verdictReason.slice(0, 260)}`,
            `-# 詳細は ${courtMention} で確認できます。弁明があれば即審理、24時間以内に無ければ証拠のみで判決します。${dryNote}`,
          ].join('\n'),
          thBtns,
        );
      } else {
        await replyReport(
          [
            '**通報を確認しましたが、明確なルール違反は見つかりませんでした**',
            `対象: <@${targetUserId}>`,
            `理由: ${verdictReason.slice(0, 260)}`,
          ].join('\n'),
        );
      }
    } finally {
      if (key) reviewingMessages.delete(key);
    }
  }

  return {
    manifest: {
      domain: 'police',
      title: '警察・裁判・ロール処分',
      version: '4.4.0',
      summary: '荒らしの即時保護、定期巡回、`@通報` の確認、裁判による判決と可逆的な処分ロール（逮捕・刑務所・終身刑）を管理します。',
      capabilities: [
        'discord.read',
        'discord.send',
        'discord.channels',
        'discord.commands',
        'discord.moderate',
        'discord.roles',
        'db.polity.read',
        'db.polity.write',
        'db.archive.read',
        'ai.canonical',
        'audit.append',
        'japan_law.read',
      ],
      schedules: [
        { id: 'expire-sanctions', intervalMs: 60_000, timeoutMs: 180_000 },
        { id: 'patrol-sweep', intervalMs: INITIAL_CONSTITUTION.patrolIntervalMs, timeoutMs: 900_000 },
      ],
      eventTimeoutMs: 45_000,
    },
    api,
    commands: [
      {
        name: reportCommand.name,
        dataJson: reportCommand.toJSON() as unknown as Record<string, unknown>,
        async execute(raw, ctx) {
          ctxRef = ctx;
          const interaction = raw as MessageContextMenuCommandInteraction;
          const { guildId, guild, targetMessage: target } = interaction;
          const channel = target?.channel;
          const excluded = [resolveCourtChannelId(), resolveInternalChannelId()].filter(Boolean);
          if (!guild || !guildId || !target || target.guildId !== guildId || target.channelId !== interaction.channelId ||
              !channel || channel.isDMBased() || !isPublicTextChannel(channel, guild) ||
              excluded.includes(channel.id) || (channel.parentId && excluded.includes(channel.parentId))) {
            await interaction.reply({ content: 'この場所では通報できません。公開チャンネルの投稿を選んでください。', flags: MessageFlags.Ephemeral });
            return;
          }
          if (target.author.bot || target.author.id === interaction.user.id || target.system) {
            await interaction.reply({ content: 'ほかのメンバーの投稿を選んでください。', flags: MessageFlags.Ephemeral });
            return;
          }
          await interaction.deferReply({ flags: MessageFlags.Ephemeral });
          try {
            const attachments = target.attachments.size;
            await reviewReportedMessage(ctx, {
              guildId, channelId: target.channelId, reporterId: interaction.user.id, targetUserId: target.author.id,
              targetMsgId: target.id, reportedRawMsg: target, note: '投稿メニューからの通報',
              reportedMessageSnippet: `対象発言: ${target.content.trim().slice(0, 500) || '（本文なし）'}${attachments ? ` [添付${attachments}件]` : ''}`,
              replyReport: async (content, components) => {
                await interaction.editReply({ content, components, allowedMentions: { parse: [] } });
              },
            });
          } catch (error) {
            ctx.log('warn', 'Message report failed', { guildId, messageId: target.id, error: String(error) });
            await interaction.editReply({ content: '確認結果を表示できませんでした。少し待ってからもう一度お試しください。' }).catch(() => {});
          }
        },
      },
      {
        name: 'appeal',
        dataJson: appealCommand.toJSON() as unknown as Record<string, unknown>,
        async execute(rawInteraction, ctx) {
          ctxRef = ctx;
          const interaction = rawInteraction as ChatInputCommandInteraction;
          const userId = interaction.user.id;
          const guildId = interaction.guildId;
          const storage = getStorage();
          const sub = interaction.options.getSubcommand(true);

          if (sub === 'lift') {
            if (!guildId || !isObserverMember(interaction)) {
              await interaction.reply({ content: 'Observer のみ実行できます。', flags: MessageFlags.Ephemeral });
              return;
            }
            const caseId = interaction.options.getString('case_id', true).trim().toLowerCase();
            const liftReason = interaction.options.getString('reason')?.trim();
            await interaction.deferReply({ flags: MessageFlags.Ephemeral });
            const res = await api.liftCaseSanctions({
              guildId,
              caseId,
              actorUserId: userId,
              reason: liftReason,
            });
            if (!res.lifted) {
              await interaction.editReply({ content: `案件 \`${caseId}\` が見つかりませんでした。` });
              return;
            }
            await interaction.editReply({
              content: `案件 \`${caseId}\` の処分ロールを解除しました（${res.revokedCount}件）。`,
            });
            return;
          }

          const appealSinceMs = ctx.now() - APPEAL_WINDOW_MS;
          if (sub === 'status') {
            const rows = findAppealableCasesForUser(storage, userId, guildId, appealSinceMs);
            if (rows.length === 0) {
              await interaction.reply({ content: '現在、受付中の自分宛の案件はありません。', flags: MessageFlags.Ephemeral });
              return;
            }
            if (guildId) await interaction.reply(casePicker(guildId, rows));
            else await interaction.reply({ content: 'サーバー内で案件を確認してください。', flags: MessageFlags.Ephemeral });
            return;
          }

          const defense = interaction.options.getString('defense', true).trim();
          const explicitCaseId = interaction.options.getString('case_id')?.trim().toLowerCase() ?? null;
          if (!defense) {
            await interaction.reply({ content: '内容を入力してください。', flags: MessageFlags.Ephemeral });
            return;
          }
          const matches = findAppealableCasesForUser(storage, userId, guildId, appealSinceMs, explicitCaseId);
          if (guildId && matches.length > 1 && !explicitCaseId) {
            await interaction.reply(casePicker(guildId, matches));
            return;
          }
          const targetRow = matches[0];
          if (!targetRow?.case_id) {
            await interaction.reply({
              content: explicitCaseId
                ? `案件 \`${explicitCaseId}\` は見つからないか、受付を終了しています。`
                : '現在、提出できる案件はありません。',
              flags: MessageFlags.Ephemeral,
            });
            return;
          }

          await interaction.deferReply({ flags: MessageFlags.Ephemeral });
          const verdict = await api.submitPrivateDefense(targetRow.case_id, userId, defense);
          if (!verdict) {
            await interaction.editReply({ content: pendingTrialNotice(getStorage(), targetRow.case_id, userId) ?? 'この案件はすでに審理中または確定しています。' });
            return;
          }
          const verdictLabel = verdict.status === 'acquitted' ? '無罪判決（解除）' : '有罪確定';
          await interaction.editReply({
            content: `**${verdictLabel}**（${formatRuleNameJa(verdict.ruleId)}）\n${verdict.verdictReason ?? ''}`,
          });
        },
      },
      {
        name: 'ban',
        dataJson: observerBanCommand.toJSON() as unknown as Record<string, unknown>,
        async execute(rawInteraction, ctx) {
          ctxRef = ctx;
          await handleObserverBanCommandFallback(rawInteraction as ChatInputCommandInteraction);
        },
      },
    ],
    onReconcile(ctx) {
      ctxRef = ctx;
      engine.reset();
      resetRealtimeTriageState();
      lastReportByReporter.clear();
      lastEmptyDmReplyByUser.clear();
      pendingDmDefenseByUser.clear();
    },
    async onEvent(event: RuntimeEvent, ctx: LawExecutionContext) {
      ctxRef = ctx;

      if (event.type === 'ready') {
        if (resolvePoliceDryRun()) {
          ctx.log('info', 'Police dry-run enforcement mode ACTIVE (POLITY_POLICE_DRY_RUN=1): actual role/delete/VC/DM enforcement suspended for testing');
        }
        if (!resolvePoliceDryRun()) {
          const guildIds = Array.isArray(event.guildIds) ? (event.guildIds as string[]) : [];
          for (const gid of guildIds) {
            void syncSanctionRoleOverwrites(ctx, gid).catch((err) => {
              ctx.log('warn', 'Background sanction role overwrite sync failed', { guildId: gid, error: String(err) });
            });
          }
        }
        return;
      }

      if (event.type === 'channelCreate') {
        if (resolvePoliceDryRun()) return;
        const guildId = String(event.guildId ?? '');
        if (!guildId) return;
        await syncSingleChannelSanctionOverwrites(ctx, guildId, event.raw).catch(() => {});
        return;
      }

      if (event.type === 'dualObserverBanRegistered') {
        await handleDualObserverBanRegistered(ctx, getStorage(), event as unknown as Parameters<typeof handleDualObserverBanRegistered>[2]);
        return;
      }

      if (event.type === 'dualObserverBanExecuted') {
        await handleDualObserverBanExecuted(ctx, getStorage(), event as unknown as Parameters<typeof handleDualObserverBanExecuted>[2]);
        return;
      }

      if (event.type === 'dualObserverBanRejected') {
        await handleDualObserverBanRejected(ctx, getStorage(), event as unknown as Parameters<typeof handleDualObserverBanRejected>[2]);
        return;
      }

      if (event.type === 'voiceStateUpdate') {
        if (resolvePoliceDryRun()) return;
        const guildId = String(event.guildId ?? '');
        const userId = String(event.userId ?? '');
        const newChannelId = event.newChannelId ? String(event.newChannelId) : null;
        if (!guildId || !userId || !newChannelId || Boolean(event.isBot)) return;
        if (hasActivePoliceSanction(getStorage(), guildId, userId, ctx.now())) {
          const raw = event.raw as { newState?: VoiceState } | undefined;
          if (raw?.newState && typeof raw.newState.disconnect === 'function') {
            await raw.newState.disconnect('Polity OS: 制裁ロール適用中のため通話に参加できません').catch(() => {});
          }
        }
        return;
      }

      if (event.type === 'directMessage') {
        const userId = String(event.userId ?? '');
        const content = String(event.content ?? '').trim();
        if (!userId || !content) return;
        const storage = getStorage();
        const now = ctx.now();
        const appealSinceMs = now - APPEAL_WINDOW_MS;
        const explicitMatch = content.match(/\b(case-\d+-[a-z0-9]+)\b/i);
        const normalizedExplicitCaseId = explicitMatch ? explicitMatch[1]!.toLowerCase() : null;
        const targetRow = findAppealableCasesForUser(storage, userId, null, appealSinceMs, normalizedExplicitCaseId)[0];

        const rawMsg = event.raw as Message | undefined;
        if (!targetRow?.case_id) {
          const lastSent = lastEmptyDmReplyByUser.get(userId) ?? 0;
          if (rawMsg && typeof rawMsg.reply === 'function' && now - lastSent >= DM_EMPTY_HELP_COOLDOWN_MS) {
            lastEmptyDmReplyByUser.set(userId, now);
            if (lastEmptyDmReplyByUser.size > 500) {
              for (const [k, ts] of lastEmptyDmReplyByUser.entries()) {
                if (now - ts >= DM_EMPTY_HELP_COOLDOWN_MS) lastEmptyDmReplyByUser.delete(k);
              }
            }
            await rawMsg
              .reply({
                content: 'いま弁明・異議を受け付けている案件はありません。「自分の案件」から最近の履歴を確認できます。',
                components: [
                  new ActionRowBuilder<ButtonBuilder>().addComponents(
                    new ButtonBuilder().setStyle(ButtonStyle.Secondary).setLabel('自分の案件').setCustomId(`polity:court:mycases:${resolvePrimaryGuildId()}`),
                  ),
                ],
              })
              .catch(() => {});
          }
          return;
        }

        if (rawMsg && typeof rawMsg.reply === 'function') {
          await confirmDefense(rawMsg, userId, content, now, targetRow);
        }
        return;
      }

      if (event.type === 'interaction' && event.kind === 'button') {
        const btn = event.raw as ButtonInteraction | undefined;
        if (!btn) return;
        const cid = String(btn.customId ?? '');
        if (!cid.startsWith(DM_CONFIRM_PREFIX) && !cid.startsWith(DM_CANCEL_PREFIX)) return;
        const isConfirm = cid.startsWith(DM_CONFIRM_PREFIX);
        const draftId = cid.slice((isConfirm ? DM_CONFIRM_PREFIX : DM_CANCEL_PREFIX).length).trim();
        const userId = btn.user.id;
        const pending = pendingDmDefenseByUser.get(userId);
        const now = ctx.now();

        if (!pending || pending.draftId !== draftId) {
          await btn.reply({ content: 'この確認は無効です。最新の確認ボタンを使ってください。', flags: MessageFlags.Ephemeral }).catch(() => {});
          return;
        }
        const caseId = pending.caseId;
        const current = findAppealableCasesForUser(getStorage(), userId, null, now - APPEAL_WINDOW_MS, caseId)[0];
        if (now - pending.createdAtMs >= PENDING_DM_DEFENSE_TTL_MS || current?.status !== pending.status) {
          pendingDmDefenseByUser.delete(userId);
          await btn.update({ content: '期限が切れたか、案件の状態が変わりました。裁判所でご確認ください。', components: [] }).catch(() => {});
          return;
        }

        pendingDmDefenseByUser.delete(userId);
        if (!isConfirm) {
          await btn
            .update({
              content: '取り消しました。書き直す場合はそのまま DM に送ってください。',
              components: [],
            })
            .catch(() => {});
          return;
        }

        await btn.deferUpdate().catch(() => {});
        const verdict = await api.submitPrivateDefense(caseId, userId, pending.defenseText);
        if (!verdict) {
          await btn
            .editReply({
              content: pendingTrialNotice(getStorage(), caseId, userId) ?? 'この案件はすでに審理済みか、期限を過ぎています。',
              components: [],
            })
            .catch(() => {});
          return;
        }
        const verdictLabel = verdict.status === 'acquitted' ? '無罪判決（解除）' : '有罪確定';
        await btn
          .editReply({
            content: `**${verdictLabel}**（${formatRuleNameJa(verdict.ruleId)}）\n${verdict.verdictReason ?? ''}`,
            components: [],
          })
          .catch(() => {});
        return;
      }

      if (event.type === 'webAction') {
        const action = event.action as SignedHumanAction | undefined;
        if (!action || action.kind !== 'citizen_case_defense') return;
        const caseId = String(action.targetId || action.data?.caseId || '').trim();
        const defense = String(action.data?.defense ?? '').trim();
        if (!caseId || !defense) return;
        const storage = getStorage();
        const eligible = findAppealableCasesForUser(storage, action.actorUserId, action.guildId, ctx.now() - APPEAL_WINDOW_MS, caseId);
        if (eligible.length === 0) return;
        const verdict = await api.submitPrivateDefense(caseId, action.actorUserId, defense);
        if (verdict && !resolvePoliceDryRun()) {
          const client = getReadyDiscordClient(ctx);
          if (client && client.users?.fetch) {
            const user = await client.users.fetch(action.actorUserId).catch(() => null);
            const verdictLabel = verdict.status === 'acquitted' ? '無罪判決（釈放・制裁ロール解除）' : '有罪確定';
            await user
              ?.send(
                `**裁判判決: ${verdictLabel}**（${formatRuleNameJa(verdict.ruleId)}）\nWeb 裁判所から提出された弁明・異議申し立ての審理が完了しました。\n${verdict.verdictReason ?? ''}`,
              )
              .catch(() => {});
          }
        }
        return;
      }

      if (event.type === 'guildMemberAdd') {
        const guildId = String(event.guildId ?? '');
        const userId = String(event.userId ?? '');
        if (!guildId || !userId || Boolean(event.isBot)) return;
        await api.restoreSanctionsOnJoin(guildId, userId);
        return;
      }

      if (event.type === 'messageCreate') {
        const snap = event.message as {
          guildId?: string;
          channelId?: string;
          id?: string;
          authorId?: string;
          authorIsBot?: boolean;
          content?: string;
          referenceMessageId?: string | null;
          raw?: unknown;
        } | undefined;
        if (!snap?.guildId || !snap.channelId || !snap.authorId || snap.authorIsBot) return;
        const content = String(snap.content ?? '');
        const storage = getStorage();

        // 0. Direct appeal reply inside an open `#裁判所` case thread by the accused citizen
        const courtBinding = findCourtThreadCase(storage, snap.channelId);
        if (courtBinding && courtBinding.guildId === snap.guildId && courtBinding.targetUserId === snap.authorId && content.trim().length >= 2) {
          const openRow = findAppealableCasesForUser(storage, snap.authorId, snap.guildId, ctx.now() - APPEAL_WINDOW_MS, courtBinding.caseId)[0];
          if (openRow) {
            const rawThreadMsg = snap.raw as Message | undefined;
            if (rawThreadMsg && typeof rawThreadMsg.reply === 'function') {
              await confirmDefense(rawThreadMsg, snap.authorId, content.trim(), ctx.now(), openRow);
            }
            return;
          }
        }

        // 0b. Real-time role-sanction backstop (bypassed during dry-run enforcement mode).
        if (
          !resolvePoliceDryRun() &&
          !(courtBinding && courtBinding.targetUserId === snap.authorId) &&
          hasActivePoliceSanction(storage, snap.guildId, snap.authorId, ctx.now())
        ) {
          const rawBypassMsg = snap.raw as Message | undefined;
          if (rawBypassMsg && typeof rawBypassMsg.delete === 'function') {
            await rawBypassMsg.delete().catch(() => {});
          }
          return;
        }

        // 1. Deterministic real-time police rules ($0) — NEVER sentence before trial!
        //    Only active ongoing disruption (flood / duplicate / mass-ping / high severity) triggers temporary `逮捕` pending trial.
        const match = engine.evaluate({
          guildId: snap.guildId,
          channelId: snap.channelId,
          messageId: String(snap.id ?? ''),
          authorId: snap.authorId,
          content,
          nowMs: ctx.now(),
        });
        if (match) {
          const offendingRawMsg = snap.raw as Message | undefined;
          const shouldDelete = match.deleteMessageRecommended !== false;
          // Start removal immediately, but record the first case before yielding to another message.
          const removal = shouldDelete && !resolvePoliceDryRun() && offendingRawMsg?.delete
            ? offendingRawMsg.delete().catch(() => null) : null;
          const isOngoingSpamDisruption = match.arrestRecommended === true;
          const arrestEvidence = isOngoingSpamDisruption ? content.trim().slice(0, 120) : '';
          const arrestCriterionIndex = isOngoingSpamDisruption ? requiredArrestCriterionIndexForRuleId(match.ruleId) : undefined;
          const arrestReason = detentionReason(isOngoingSpamDisruption, match.ruleId, arrestCriterionIndex, arrestEvidence, content) || null;
          const arrestNeeded = Boolean(arrestReason);
          const nowMs = ctx.now();

          const hazard = match.ruleId === 'police/phishing-scam-link' || match.ruleId === 'police/chat-obliteration-flood';
          const existing = hazard && arrestNeeded ? recordOngoingPoliceEvidence(ctx, storage, {
            guildId: snap.guildId, ruleId: match.ruleId, targetUserId: snap.authorId,
            channelId: snap.channelId, messageId: snap.id ?? '', evidenceSummary: match.evidenceSummary,
            arrestRecommended: true, arrestReason, arrestCriterionIndex, arrestEvidence, arrestObservedText: content,
          }) : null;
          if (match.suppressCase && !existing) {
            await removal;
            return;
          }
          const filed = existing ?? await api.fileCase({
            guildId: snap.guildId,
            ruleId: match.ruleId,
            targetUserId: snap.authorId,
            channelId: snap.channelId,
            messageId: String(snap.id ?? ''),
            severity: match.severity,
            evidenceSummary: match.evidenceSummary,
            initialStatus: 'awaiting_defense',
            arrested: arrestNeeded,
            arrestReason,
            arrestCriterionIndex,
            arrestEvidence,
            arrestObservedText: content,
            defenseDeadlineMs: nowMs + TRIAL_DEFENSE_WINDOW_MS,
          });

          if (arrestNeeded) {
            const applied = await api.applySanction({
              guildId: snap.guildId,
              caseId: filed.caseId,
              targetUserId: snap.authorId,
              kind: 'role',
              sanctionTier: 'arrest',
              durationMs: TRIAL_DEFENSE_WINDOW_MS,
              reason: arrestReason ?? `${formatRuleNameJa(match.ruleId)}による仮拘束`,
            });
            if (existing && storage.getLawKv('police', `police_court_thread:${existing.caseId}`)) {
              const row = storage.polityDb.prepare('SELECT created_at_ms FROM law_cases WHERE case_id = ?')
                .get(existing.caseId) as { created_at_ms: number };
              await syncPoliceCaseCourtThread(ctx, storage, existing, {
                arrested: applied.status === 'active', arrestReason,
                defenseDeadlineMs: row.created_at_ms + TRIAL_DEFENSE_WINDOW_MS,
              });
            }
          }
          await removal;
          return;
        }

        // 2. Citizen report (`@通報` / report role)
        const trimmed = content.trim();
        const reportRoleId = (process.env.POLITY_REPORT_ROLE_ID ?? POLITY_CONFIG.discord.reportRoleId).trim();
        const isReport =
          trimmed.startsWith('@通報') ||
          trimmed.startsWith('通報:') ||
          (Boolean(reportRoleId) && trimmed.includes(`<@&${reportRoleId}>`));
        if (!isReport) {
          // 3. Stage-1 real-time semantic risk signal scan ($0, <1ms) -> Stage-2 non-blocking contextual AI triage
          if (!ctx.host.canonicalAi) return;
          const rawCandidate = snap.raw as Message | undefined;
          const courtChId = resolveCourtChannelId();
          const internalChId = resolveInternalChannelId();
          const parentChId =
            rawCandidate?.channel && 'parentId' in rawCandidate.channel && typeof rawCandidate.channel.parentId === 'string'
              ? rawCandidate.channel.parentId
              : null;
          if (
            (courtChId && (snap.channelId === courtChId || parentChId === courtChId)) ||
            (internalChId && (snap.channelId === internalChId || parentChId === internalChId))
          ) {
            return;
          }
          if (
            rawCandidate?.guild &&
            rawCandidate.channel &&
            !rawCandidate.channel.isDMBased() &&
            !isPublicTextChannel(rawCandidate.channel, rawCandidate.guild)
          ) {
            return;
          }
          const signal = scanRealtimeRiskSignals({ channelId: snap.channelId, content });
          if (signal) {
            void triageRealtimeSignal(ctx, storage, {
              guildId: snap.guildId,
              channelId: snap.channelId,
              messageId: String(snap.id ?? ''),
              authorId: snap.authorId,
              content,
              signal,
              rawMessage: rawCandidate,
              api,
            }).catch((err) => {
              ctx.log('warn', 'Background real-time signal triage error', {
                guildId: snap.guildId,
                signalKind: signal.signalKind,
                error: String(err),
              });
            });
          }
          return;
        }

        const rawMsg = snap.raw as Message | undefined;
        let targetUserId: string | null = null;
        let reportedMessageId: string | null = snap.referenceMessageId ?? null;
        let reportedMessageSnippet = '';
        let reportedRawMsg: Message | null = null;

        if (rawMsg?.reference?.messageId && rawMsg.channel && 'messages' in rawMsg.channel) {
          const ref = await rawMsg.channel.messages.fetch(rawMsg.reference.messageId).catch(() => null);
          if (ref && !ref.author.bot && ref.author.id !== snap.authorId) {
            reportedRawMsg = ref;
            targetUserId = ref.author.id;
            reportedMessageId = ref.id;
            const body = String(ref.content ?? '').trim().slice(0, 500);
            const attachCount = ref.attachments?.size ?? 0;
            const attachNote = attachCount > 0 ? ` [添付${attachCount}件]` : '';
            reportedMessageSnippet = body ? `対象発言: ${body}${attachNote}` : `対象発言: （本文なし${attachNote}）`;
          }
        }
        if (!targetUserId) {
          const mentionMatches = [...trimmed.matchAll(/<@!?(\d{16,21})>/g)].map((m) => m[1]!);
          for (const mentioned of mentionMatches) {
            if (mentioned === snap.authorId) continue;
            if (rawMsg?.guild) {
              const member = await rawMsg.guild.members.fetch(mentioned).catch(() => null);
              if (!member || member.user.bot) continue;
            }
            targetUserId = mentioned;
            break;
          }
          if (targetUserId && rawMsg?.channel && 'messages' in rawMsg.channel) {
            const recent = await rawMsg.channel.messages.fetch({ limit: 10 }).catch(() => null);
            const tenMinAgo = ctx.now() - 10 * 60_000;
            const latestTargetMsg = recent
              ? [...recent.values()]
                  .filter((m) => m.author.id === targetUserId && m.id !== rawMsg.id && m.createdTimestamp >= tenMinAgo)
                  .sort((a, b) => b.createdTimestamp - a.createdTimestamp)[0]
              : undefined;
            if (latestTargetMsg) {
              reportedRawMsg = latestTargetMsg;
              reportedMessageId = latestTargetMsg.id;
              const body = String(latestTargetMsg.content ?? '').trim().slice(0, 500);
              reportedMessageSnippet = body ? `直近発言: ${body}` : '';
            }
          }
        }
        const replyReport = async (content: string, components?: ActionRowBuilder<ButtonBuilder>[]): Promise<void> => {
          if (rawMsg && typeof rawMsg.reply === 'function') {
            await rawMsg
              .reply({
                content: content.slice(0, 1950),
                ...(components && components.length > 0 ? { components } : {}),
                allowedMentions: { parse: [], repliedUser: false },
              })
              .catch(() => {});
          }
        };
        const courtChId = resolveCourtChannelId();
        const courtMention = courtChId ? `<#${courtChId}>` : '`#裁判所`';

        if (!targetUserId) {
          // Mention-free / reply-free `@通報`: inspect recent channel conversation holistically.
          const rawById = new Map<string, Message>();
          const candidates: ChannelReportCandidateMessage[] = [];
          if (rawMsg?.channel && 'messages' in rawMsg.channel) {
            const fetched = await rawMsg.channel.messages.fetch({ limit: 35 }).catch(() => null);
            if (fetched) {
              const sorted = [...fetched.values()]
                .filter((m) => m.id !== snap.id && !m.author?.bot)
                .sort((a, b) => a.createdTimestamp - b.createdTimestamp)
                .slice(-30);
              for (const m of sorted) {
                rawById.set(m.id, m);
                const attachCount = m.attachments?.size ?? 0;
                const body = String(m.content ?? '').trim();
                const contentText = attachCount > 0 ? `${body} [添付${attachCount}件]`.trim() : body;
                candidates.push({
                  messageId: m.id,
                  authorId: m.author.id,
                  authorName: m.member?.displayName ?? m.author.displayName ?? m.author.username ?? m.author.id,
                  content: contentText,
                  createdAtMs: m.createdTimestamp,
                  isReporter: m.author.id === snap.authorId,
                });
              }
            }
          }
          if (candidates.length === 0) {
            const archive = ctx.services.get<{
              getRecentPublicMessages?: (
                guildId: string,
                opts?: { sinceMs?: number; limit?: number; excludeBots?: boolean },
              ) => readonly { id: string; channelId: string; authorId: string; authorName?: string; content: string; createdAtMs: number }[];
            }>('society/archive');
            const archived = archive?.getRecentPublicMessages?.(snap.guildId, {
              limit: 120,
              excludeBots: true,
            }) ?? [];
            for (const m of [...archived]
              .filter((r) => r.channelId === snap.channelId && r.id !== snap.id)
              .sort((a, b) => a.createdAtMs - b.createdAtMs)
              .slice(-30)) {
              candidates.push({
                messageId: m.id,
                authorId: m.authorId,
                authorName: m.authorName || m.authorId,
                content: m.content,
                createdAtMs: m.createdAtMs,
                isReporter: m.authorId === snap.authorId,
              });
            }
          }

          const hasOtherHuman = candidates.some((c) => !c.isReporter);
          if (!hasOtherHuman) {
            if (rawMsg && typeof rawMsg.react === 'function') await rawMsg.react('❓').catch(() => {});
            await replyReport(
              'このチャンネルに確認できる直近の他メンバーの発言が見つかりませんでした。該当メッセージに返信して `@通報` してください。',
            );
            return;
          }

          const nowMs = ctx.now();
          const reporterKey = `${snap.guildId}:${snap.authorId}`;
          const lastReportAt = lastReportByReporter.get(reporterKey) ?? 0;
          if (nowMs - lastReportAt < REPORT_COOLDOWN_MS) {
            if (rawMsg && typeof rawMsg.react === 'function') await rawMsg.react('⏳').catch(() => {});
            await replyReport('少し時間を置いてからもう一度お試しください。');
            return;
          }
          lastReportByReporter.set(reporterKey, nowMs);
          if (lastReportByReporter.size > MAX_REPORT_COOLDOWN_ENTRIES) {
            for (const [k, ts] of lastReportByReporter.entries()) {
              if (nowMs - ts >= REPORT_COOLDOWN_MS * 2) lastReportByReporter.delete(k);
              if (lastReportByReporter.size <= MAX_REPORT_COOLDOWN_ENTRIES) break;
            }
          }

          const investigation = await investigateChannelReport(ctx, storage, {
            guildId: snap.guildId,
            channelId: snap.channelId,
            reporterUserId: snap.authorId,
            reportMessageText: trimmed,
            candidates,
          });
          if (!investigation.ok) {
            if (rawMsg && typeof rawMsg.react === 'function') await rawMsg.react('❓').catch(() => {});
            await replyReport('現在確認できませんでした。少し時間を置いてもう一度お試しください。');
            return;
          }

          const candById = new Map(candidates.map((c) => [c.messageId, c]));
          const indictedFindings: Array<{ caseId: string; targetUserId: string; arrested: boolean; reason: string }> = [];
          let skippedDupCount = 0;
          for (const finding of investigation.findings) {
            const dupMsg = storage.polityDb
              .prepare(
                `SELECT case_id FROM law_cases
                 WHERE guild_id = ? AND rule_id = 'police/member-report' AND message_id = ?
                   AND status IN ('sanctioned', 'awaiting_defense', 'adjudicating')
                 LIMIT 1`,
              )
              .get(snap.guildId, finding.messageId) as { case_id?: string } | undefined;
            if (dupMsg?.case_id) {
              skippedDupCount += 1;
              continue;
            }

            // Only delete message before trial when arrest is necessary to stop ongoing harm (and not in dry-run).
            const offendingRaw = rawById.get(finding.messageId);
            if (finding.arrestNeeded && !resolvePoliceDryRun() && offendingRaw && typeof offendingRaw.delete === 'function') {
              await offendingRaw.delete().catch(() => {});
            }
            const cand = candById.get(finding.messageId);
            const snippet = cand?.content ? `対象発言: ${cand.content.slice(0, 500)}` : '対象発言: （直近ログから特定）';
            const evidenceSummary = `${snippet}\n通報メモ（チャンネル全体捜査）: ${trimmed.slice(0, 300)}`.slice(0, 950);

            const filed = await api.fileCase({
              guildId: snap.guildId,
              ruleId: 'police/member-report',
              targetUserId: finding.targetUserId,
              channelId: snap.channelId,
              messageId: finding.messageId,
              severity: finding.severity,
              evidenceSummary,
              initialStatus: 'awaiting_defense',
              initialVerdictReason: finding.reason,
              arrested: finding.arrestNeeded,
              arrestReason: finding.arrestReason || null,
              arrestRuleId: finding.arrestRuleId,
              arrestCriterionIndex: finding.arrestCriterionIndex,
              arrestEvidence: finding.arrestEvidence,
              arrestObservedText: cand?.content ?? '',
              defenseDeadlineMs: nowMs + TRIAL_DEFENSE_WINDOW_MS,
            });
            if (finding.arrestNeeded) {
              await api.applySanction({
                guildId: snap.guildId,
                caseId: filed.caseId,
                targetUserId: finding.targetUserId,
                kind: 'role',
                sanctionTier: 'arrest',
                durationMs: TRIAL_DEFENSE_WINDOW_MS,
                reason: (finding.arrestReason || finding.reason).slice(0, 200),
              });
            }
            indictedFindings.push({
              caseId: filed.caseId,
              targetUserId: finding.targetUserId,
              arrested: finding.arrestNeeded,
              reason: finding.reason,
            });
          }
          if (rawMsg && typeof rawMsg.react === 'function') await rawMsg.react('⚖️').catch(() => {});
          if (indictedFindings.length > 0) {
            const dryNote = resolvePoliceDryRun()
              ? '\n-# テスト運用中のため実際のロール変更・削除は行われません。'
              : '';
            const lines = [
              `**直近の会話を確認し、${indictedFindings.length}件を裁判へ送りました**`,
              ...indictedFindings.map(
                (f) =>
                  `- <@${f.targetUserId}>：${f.arrested ? '逮捕（判決まで仮拘束）' : '逮捕なし'} — ${f.reason.slice(0, 150)}`,
              ),
              `-# 詳細は ${courtMention} で確認できます。弁明があれば即審理、24時間以内に無ければ証拠のみで判決します。${dryNote}`,
            ];
            const threadBtns: ButtonBuilder[] = [];
            for (const f of indictedFindings.slice(0, 3)) {
              const th = storage.getLawKv<{ threadId?: string }>('police', `police_court_thread:${f.caseId}`);
              if (th?.threadId) {
                threadBtns.push(
                  new ButtonBuilder()
                    .setStyle(ButtonStyle.Link)
                    .setLabel(indictedFindings.length > 1 ? `裁判スレッド (${threadBtns.length + 1})` : '裁判スレッドを見る')
                    .setURL(`https://discord.com/channels/${encodeURIComponent(snap.guildId)}/${encodeURIComponent(th.threadId)}`),
                );
              }
            }
            await replyReport(
              lines.join('\n'),
              threadBtns.length > 0 ? [new ActionRowBuilder<ButtonBuilder>().addComponents(...threadBtns)] : undefined,
            );
          } else if (skippedDupCount > 0) {
            await replyReport('該当の発言はすでに受付済みでした。');
          } else {
            await replyReport(
              [
                '**直近の会話を確認しましたが、明確なルール違反は見つかりませんでした**',
                `${investigation.summary.slice(0, 260)}`,
              ].join('\n'),
            );
          }
          return;
        }

        await reviewReportedMessage(ctx, {
          guildId: snap.guildId, channelId: snap.channelId, reporterId: snap.authorId, targetUserId,
          targetMsgId: reportedMessageId ?? snap.id ?? null, reportedMessageSnippet, reportedRawMsg,
          note: trimmed, rawMsg, replyReport,
        });
      }
    },
    async onSchedule(scheduleId, ctx) {
      ctxRef = ctx;
      if (scheduleId === 'expire-sanctions') {
        await api.expireDueSanctions();
        await expireStaleObserverBanCards(ctx, getStorage()).catch(() => {});
      } else if (scheduleId === 'patrol-sweep') {
        const client = getReadyDiscordClient(ctx);
        const guilds = client ? [...client.guilds.cache.keys()] : [];
        for (const gid of guilds) {
          await api.runPatrol(gid).catch((err) => {
            ctx.log('warn', 'Police patrol sweep failed', { guildId: gid, error: String(err) });
          });
        }
      }
    },
  };
}
