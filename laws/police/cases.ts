import { APPEAL_WINDOW_MS, TRIAL_DEFENSE_WINDOW_MS, detentionReason, detentionCriterion, detentionFields, readAnchoredPublicMessageContext, readRuleFile, reviewPrompt, ruleFileParameters } from './procedure.js';
import { randomUUID } from 'node:crypto';
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, type Client } from 'discord.js';
import { POLITY_CONFIG, resolveInternalChannelId, resolvePoliceDryRun } from '../../config.js';
import type { AiToolDefinition, LawExecutionContext } from '../../constitution/types.js';
import { wrapUntrustedData } from '../../host/physics/prompt-guard.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import { runAgentLoop } from '../shared/agent-loop.js';
import { getReadyDiscordClient, NO_MENTIONS } from '../shared/discord.js';
import { readUserCaseHistory } from '../shared/investigate-tools.js';
import { executeJapanLawTool, isJapanLawToolName, JAPAN_LAW_TOOLS, verifiedArticleCitations } from '../shared/japan-law-tools.js';
import { formatRuleNameJa, parseJsonFromLlm } from '../shared/polity-utils.js';
import type { ArchiveLawApi } from '../society/archive/api.js';
import type { WebPortalSyncApi } from '../society/web-portal/api.js';
import type { PoliceCase, PoliceRuleStat, PoliceSanction, PoliceSanctionTier } from './api.js';
import { syncPoliceCaseCourtThread } from './court-channel.js';
import {
  formatSanctionMeasureJa,
  inferSanctionTier,
  resolveConfiguredSanctionRoleId,
  resolveSanctionRoleIdForGuild,
} from './roles-sync.js';
import { computeEscalatedSanction, POLICE_THRESHOLDS, POLICE_SANCTION_LADDER } from './rules.js';
import { resolveStatuteForRuleId } from './statutes.js';

const MAX_FINITE_SANCTION_MS = 365 * 24 * 60 * 60 * 1000;
export { APPEAL_WINDOW_MS, TRIAL_DEFENSE_WINDOW_MS } from './procedure.js';
const STALE_ADJUDICATING_RECOVERY_MS = 5 * 60 * 1000;
const PRIOR_OFFENSE_LOOKBACK_MS = POLICE_THRESHOLDS.repeatEscalationWindowMs;
const MAX_DEFAULT_TRIALS_PER_TICK = 5;
const MAX_AUTOMATIC_TRIAL_RETRIES = 3;

export function hasActivePoliceSanction(
  storage: PolityStorage,
  guildId: string,
  userId: string,
  nowMs: number,
): boolean {
  const row = storage.polityDb
    .prepare(
      `SELECT 1 AS hit FROM law_sanctions
       WHERE guild_id = ? AND target_user_id = ? AND status = 'active'
         AND (expires_at_ms = 0 OR expires_at_ms > ?)
       LIMIT 1`,
    )
    .get(guildId, userId, nowMs) as { hit?: number } | undefined;
  return Boolean(row?.hit);
}

export function syncPoliceCaseToWeb(ctx: LawExecutionContext | null, storage: PolityStorage, caseId: string): void {
  const portal = ctx?.services.get<WebPortalSyncApi>('society/web-portal');
  if (!portal?.isConfigured() || typeof portal.syncPoliceCase !== 'function') return;
  const row = storage.polityDb
    .prepare(
      `SELECT case_id, guild_id, rule_id, target_user_id, status, severity,
              evidence_summary, defense_text, verdict_json, created_at_ms, updated_at_ms
       FROM law_cases WHERE case_id = ?`,
    )
    .get(caseId) as Record<string, unknown> | undefined;
  if (!row) return;
  const now = ctx?.now() ?? Date.now();
  let verdictReason = '';
  let defenseDeadlineMs: number | null = null;
  if (row.verdict_json) {
    try {
      const parsed = JSON.parse(String(row.verdict_json)) as { reason?: unknown; defenseDeadlineMs?: unknown };
      if (typeof parsed.reason === 'string') verdictReason = parsed.reason.slice(0, 500);
      if (typeof parsed.defenseDeadlineMs === 'number' && Number.isFinite(parsed.defenseDeadlineMs)) {
        defenseDeadlineMs = parsed.defenseDeadlineMs;
      }
    } catch {
      // ignore malformed verdict json
    }
  }
  const activeSanction = storage.polityDb
    .prepare(
      `SELECT kind, role_id, reason, expires_at_ms FROM law_sanctions
       WHERE guild_id = ? AND case_id = ? AND status = 'active'
         AND (expires_at_ms = 0 OR expires_at_ms > ?)
       ORDER BY CASE WHEN expires_at_ms = 0 THEN 1 ELSE 0 END DESC, expires_at_ms DESC
       LIMIT 1`,
    )
    .get(String(row.guild_id), caseId, now) as
    | { kind?: string; role_id?: string | null; reason?: string; expires_at_ms?: number }
    | undefined;
  const activeTier = activeSanction
    ? inferSanctionTier(activeSanction.role_id ?? null, Number(activeSanction.expires_at_ms ?? 0))
    : null;
  const activeSanctionSummary = activeSanction
    ? `${
        activeTier === 'ban'
          ? '終身刑（無期限）'
          : activeTier === 'arrest'
            ? '逮捕（仮拘束）'
            : '刑務所'
      }: ${String(activeSanction.reason ?? '')}`.slice(0, 300)
    : '';
  const activeSanctionExpiresAtMs =
    activeSanction !== undefined ? Number(activeSanction.expires_at_ms ?? 0) : null;
  const courtThreadRef = storage.getLawKv<{ threadId?: string }>('police', `police_court_thread:${caseId}`);
  const courtThreadUrl = courtThreadRef?.threadId
    ? `https://discord.com/channels/${encodeURIComponent(String(row.guild_id))}/${encodeURIComponent(courtThreadRef.threadId)}`
    : null;
  void portal
    .syncPoliceCase({
      guildId: String(row.guild_id),
      caseId: String(row.case_id),
      ruleId: String(row.rule_id),
      targetUserId: String(row.target_user_id),
      status: String(row.status),
      severity: String(row.severity),
      evidenceSummary: String(row.evidence_summary ?? ''),
      defenseText: row.defense_text != null ? String(row.defense_text) : null,
      verdictReason,
      defenseDeadlineMs,
      activeSanctionSummary,
      activeSanctionExpiresAtMs,
      courtThreadUrl,
      createdAtMs: Number(row.created_at_ms ?? now),
      updatedAtMs: Math.max(Number(row.updated_at_ms ?? 0), now),
    })
    .catch(() => {});
}

export async function notifySevereSanctionToObservers(
  ctx: LawExecutionContext,
  guildId: string,
  payload: { readonly caseId: string; readonly targetUserId: string; readonly ruleId: string; readonly reason: string; readonly courtThreadUrl?: string | null },
): Promise<boolean> {
  const client = getReadyDiscordClient(ctx);
  // Route strictly to `#internal` (Observer ops), NEVER polluting `#投票`!
  const channelId = resolveInternalChannelId() || '';
  if (!client || !channelId) return false;
  const ch = await client.channels?.fetch?.(channelId).catch(() => null);
  if (!ch || !ch.isTextBased() || ch.isDMBased()) return false;
  const text = [
    '**終身刑ロールを適用しました**',
    `対象: <@${payload.targetUserId}> / ${formatRuleNameJa(payload.ruleId)} / \`${payload.caseId}\``,
    `理由: ${payload.reason.slice(0, 320)}`,
    `-# 解除するには \`/govern pardon case_id:${payload.caseId}\` を実行してください。`,
  ].join('\n');
  ctx.host.auditAppend?.({
    eventType: 'police_severe_escalation',
    guildId,
    payload: { caseId: payload.caseId, ruleId: payload.ruleId, sanctionTier: 'ban' },
  });
  const components = payload.courtThreadUrl
    ? [
        new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('裁判スレッドを見る').setURL(payload.courtThreadUrl),
        ),
      ]
    : undefined;
  return await ch
    .send({ content: text, ...(components ? { components } : {}), allowedMentions: NO_MENTIONS })
    .then(() => true)
    .catch(() => false);
}

function strippedRolesKvKey(guildId: string, userId: string): string {
  return `stripped_roles:${guildId}:${userId}`;
}

export function clearStrippedRolesRecord(storage: PolityStorage, guildId: string, userId: string, nowMs: number): void {
  storage.setLawKv('police', strippedRolesKvKey(guildId, userId), null, nowMs);
}

function getAllSanctionRoleIdSet(extraRoleId?: string | null): Set<string> {
  const out = new Set<string>();
  const arrestId = resolveConfiguredSanctionRoleId('arrest');
  const muteId = resolveConfiguredSanctionRoleId('mute');
  const banId = resolveConfiguredSanctionRoleId('ban');
  if (arrestId) out.add(arrestId);
  if (muteId) out.add(muteId);
  if (banId) out.add(banId);
  if (extraRoleId) out.add(extraRoleId);
  return out;
}

function pickHighestPrioritySanctionRoleId(
  rows: ReadonlyArray<{ role_id?: unknown; expires_at_ms?: unknown }>,
): string | null {
  const banRoleId = resolveConfiguredSanctionRoleId('ban');
  const muteRoleId = resolveConfiguredSanctionRoleId('mute');
  const arrestRoleId = resolveConfiguredSanctionRoleId('arrest');
  if (
    rows.some(
      (r) => Number(r.expires_at_ms ?? 0) === 0 || (banRoleId && String(r.role_id ?? '') === banRoleId),
    )
  ) {
    return banRoleId || String(rows.find((r) => Number(r.expires_at_ms ?? 0) === 0 && r.role_id)?.role_id ?? '') || null;
  }
  if (muteRoleId && rows.some((r) => String(r.role_id ?? '') === muteRoleId)) {
    return muteRoleId;
  }
  if (arrestRoleId && rows.some((r) => String(r.role_id ?? '') === arrestRoleId)) {
    return arrestRoleId;
  }
  const first = rows.find((r) => Boolean(r.role_id))?.role_id;
  return first ? String(first) : null;
}

/**
 * Strips all removable non-sanction roles from a sanctioned member so no custom role's
 * channel ALLOW overwrite can bypass `刑務所` / `終身刑`, persisting the removed role IDs
 * in SQLite so they are cleanly restored once all active sanctions end or are lifted.
 */
async function stripAndSaveOtherMemberRoles(
  storage: PolityStorage,
  guildId: string,
  targetUserId: string,
  guild: { id?: string; members?: { me?: { roles?: { highest?: { position?: number } } } | null } },
  member: {
    id?: string;
    roles?: {
      cache?: { values?: () => Iterable<{ id: string; managed?: boolean; position?: number }> };
      remove?: (roles: string | string[], reason?: string) => Promise<unknown>;
    };
  },
  keepRoleIds: ReadonlySet<string>,
  now: number,
  reason: string,
): Promise<string[]> {
  if (!member.roles?.cache || typeof member.roles.cache.values !== 'function' || typeof member.roles.remove !== 'function') {
    return [];
  }
  const botHighestPos = guild.members?.me?.roles?.highest?.position;
  const toStrip: string[] = [];
  for (const role of member.roles.cache.values()) {
    if (!role || !role.id) continue;
    if (role.id === guildId) continue; // @everyone
    if (role.managed) continue; // Booster / integration / bot roles cannot be removed
    if (keepRoleIds.has(role.id)) continue;
    if (typeof botHighestPos === 'number' && typeof role.position === 'number' && role.position >= botHighestPos) {
      continue;
    }
    toStrip.push(role.id);
  }
  if (toStrip.length === 0) return [];

  const removed: string[] = [];
  try {
    await member.roles.remove(toStrip, reason);
    removed.push(...toStrip);
  } catch {
    for (const rid of toStrip) {
      const ok = await member.roles
        .remove(rid, reason)
        .then(() => true)
        .catch(() => false);
      if (ok) removed.push(rid);
    }
  }

  if (removed.length > 0) {
    const sanctionIds = getAllSanctionRoleIdSet();
    const restorableRemoved = removed.filter((rid) => !sanctionIds.has(rid));
    if (restorableRemoved.length > 0) {
      const kvKey = strippedRolesKvKey(guildId, targetUserId);
      const existing = storage.getLawKv<{ roleIds?: string[] }>('police', kvKey);
      const merged = [...new Set([...(Array.isArray(existing?.roleIds) ? existing.roleIds : []), ...restorableRemoved])];
      storage.setLawKv('police', kvKey, { roleIds: merged, savedAtMs: now }, now);
    }
  }
  return removed;
}

/**
 * Restores previously stripped roles once ALL active sanctions for `(guildId, targetUserId)`
 * have expired, been cancelled, acquitted, or lifted.
 */
async function restoreStrippedMemberRolesIfClear(
  storage: PolityStorage,
  guildId: string,
  targetUserId: string,
  guild: {
    id?: string;
    roles?: { cache?: { size?: number; get?: (id: string) => { id: string; managed?: boolean; position?: number } | undefined } };
    members?: { me?: { roles?: { highest?: { position?: number } } } | null };
  },
  member: {
    id?: string;
    roles?: { add?: (roles: string | string[], reason?: string) => Promise<unknown> };
  },
  now: number,
  reason: string,
): Promise<string[]> {
  const remainingAny = storage.polityDb
    .prepare(
      `SELECT COUNT(*) AS cnt FROM law_sanctions
       WHERE guild_id = ? AND target_user_id = ? AND kind = 'role'
         AND status = 'active' AND (expires_at_ms = 0 OR expires_at_ms > ?)`,
    )
    .get(guildId, targetUserId, now) as { cnt?: number } | undefined;
  if (Number(remainingAny?.cnt ?? 0) > 0) return [];

  const kvKey = strippedRolesKvKey(guildId, targetUserId);
  const saved = storage.getLawKv<{ roleIds?: string[] }>('police', kvKey);
  const savedIds = Array.isArray(saved?.roleIds) ? saved.roleIds.filter((id): id is string => typeof id === 'string' && id.length > 0) : [];
  if (savedIds.length === 0) return [];

  storage.setLawKv('police', kvKey, null, now);
  if (typeof member.roles?.add !== 'function') return [];

  const sanctionIds = getAllSanctionRoleIdSet();
  const botHighestPos = guild.members?.me?.roles?.highest?.position;
  const hasRoleCache = Boolean(guild.roles?.cache && Number(guild.roles.cache.size ?? 0) > 0 && typeof guild.roles.cache.get === 'function');
  const restorable = savedIds.filter((rid) => {
    if (rid === guildId || sanctionIds.has(rid)) return false;
    if (hasRoleCache) {
      const r = guild.roles!.cache!.get!(rid);
      if (!r || r.managed) return false;
      if (typeof botHighestPos === 'number' && typeof r.position === 'number' && r.position >= botHighestPos) {
        return false;
      }
    }
    return true;
  });
  if (restorable.length === 0) return [];

  const restored: string[] = [];
  try {
    await member.roles.add(restorable, reason);
    restored.push(...restorable);
  } catch {
    for (const rid of restorable) {
      const ok = await member.roles
        .add(rid, reason)
        .then(() => true)
        .catch(() => false);
      if (ok) restored.push(rid);
    }
  }
  return restored;
}

/**
 * After revoking or expiring one role sanction row, preserve any remaining active
 * (finite or indefinite) sanction for the same `(guildId, targetUserId, roleId)`
 * instead of prematurely removing the Discord role, and restore previously stripped
 * roles once ZERO active sanctions remain.
 */
async function reconcileDiscordSanctionOnClear(
  client: Client,
  storage: PolityStorage,
  guildId: string,
  targetUserId: string,
  roleId: string | null,
  now: number,
  reason: string,
): Promise<void> {
  // Expiry and acquittal must still release people during a pause. Only new
  // restrictions are suspended. Otherwise a real role can outlive its DB row.
  if (!roleId) return;
  const guild = await client.guilds.fetch(guildId).catch(() => null);
  const member = guild ? await guild.members.fetch(targetUserId).catch(() => null) : null;
  if (!guild || !member) return;

  const remaining = storage.polityDb
    .prepare(
      `SELECT COUNT(*) AS cnt FROM law_sanctions
       WHERE guild_id = ? AND target_user_id = ? AND kind = 'role' AND role_id = ?
         AND status = 'active' AND (expires_at_ms = 0 OR expires_at_ms > ?)`,
    )
    .get(guildId, targetUserId, roleId, now) as { cnt?: number } | undefined;
  if (Number(remaining?.cnt ?? 0) === 0) {
    await member.roles.remove(roleId, reason).catch(() => {});
  }
  const remainingOther = storage.polityDb
    .prepare(
      `SELECT role_id, expires_at_ms FROM law_sanctions
       WHERE guild_id = ? AND target_user_id = ? AND kind = 'role'
         AND status = 'active' AND (expires_at_ms = 0 OR expires_at_ms > ?)`,
    )
    .all(guildId, targetUserId, now) as Array<{ role_id?: string | null; expires_at_ms?: number | null }>;
  if (remainingOther.length > 0) {
    const activeRoleId = pickHighestPrioritySanctionRoleId(remainingOther);
    if (!resolvePoliceDryRun() && activeRoleId && activeRoleId !== roleId && typeof member.roles?.add === 'function') {
      await member.roles.add(activeRoleId, reason).catch(() => {});
    }
    return;
  }
  await restoreStrippedMemberRolesIfClear(storage, guildId, targetUserId, guild, member, now, reason);
}

interface ReportAssessment {
  readonly arrestNeeded: boolean;
  readonly arrestReason: string;
  readonly arrestRuleId?: string;
  readonly arrestCriterionIndex?: number;
  readonly arrestEvidence?: string;
  readonly severity: PoliceCase['severity'];
  readonly reason: string;
}

export interface InitialReportVerdict extends ReportAssessment {
  /** Legacy wire name: true means referral to trial, never a conviction. */
  readonly guilty: boolean | null;
}

function assessReport(args: Record<string, unknown>, refer: boolean, observedText = ''): ReportAssessment {
  const arrestCriterionIndex = Number.isSafeInteger(args.arrestCriterionIndex) ? Number(args.arrestCriterionIndex) : undefined;
  const arrestEvidence = typeof args.arrestEvidence === 'string' ? args.arrestEvidence.trim().slice(0, 300) : undefined;
  // Member reports have no statutory rule ID unless a specific law is selected;
  // unknown/missing law therefore cannot authorize pre-trial detention.
  const arrestRuleId = typeof args.arrestRuleId === 'string' ? args.arrestRuleId : undefined;
  const arrestReason = detentionReason(refer && args.arrestNeeded, arrestRuleId, arrestCriterionIndex, arrestEvidence, observedText);
  return {
    severity: args.severity === 'low' || args.severity === 'high' ? args.severity : 'medium',
    arrestNeeded: Boolean(arrestReason),
    arrestReason,
    ...(arrestReason ? { arrestRuleId, arrestCriterionIndex, arrestEvidence } : {}),
    reason: typeof args.reason === 'string' ? args.reason.trim().slice(0, 400) : '',
  };
}

const SHARED_CASE_INVESTIGATION_TOOLS: readonly AiToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'read_message_context',
      description: '公開チャンネルで対象発言の前後の会話を読む。',
      parameters: {
        type: 'object',
        properties: {
          channelId: { type: 'string' },
          messageId: { type: 'string' },
          limit: { type: 'integer' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_user_case_history',
      description: '対象ユーザーの過去案件・処分履歴を確認する。',
      parameters: { type: 'object', properties: { limit: { type: 'integer' } } },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_rule_code',
      description: '現行の条文・手続・検知コード・解説を読む。',
      parameters: ruleFileParameters,
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_archive',
      description: '公開ログアーカイブをキーワード検索して当事者の主張や事実関係を裏取りする。',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string' }, limit: { type: 'integer' } },
        required: ['query'],
      },
    },
  },
  ...JAPAN_LAW_TOOLS,
];

/** Prosecution stage ONLY decides whether to indict and whether pre-trial arrest is strictly necessary (never sentences!). */
const PROSECUTION_ADJUDICATION_TOOLS: readonly AiToolDefinition[] = [
  ...SHARED_CASE_INVESTIGATION_TOOLS,
  {
    type: 'function',
    function: {
      name: 'indict_or_dismiss',
      description: '通報の審査結果を記録する。',
      parameters: {
        type: 'object',
        properties: {
          guilty: { type: 'boolean', description: '裁判に送る場合は true、不問なら false。' },
          severity: { type: 'string', enum: ['low', 'medium', 'high'] },
          ...detentionFields,
          reason: { type: 'string', description: '公開用の理由（該当条文と事実、120文字以内）' },
        },
        required: ['guilty', 'reason'],
      },
    },
  },
];

/** Independent Trial / Appeal Court ONLY decides guilt and proportional sanction (never arrests!). */
const TRIAL_ADJUDICATION_TOOLS: readonly AiToolDefinition[] = [
  ...SHARED_CASE_INVESTIGATION_TOOLS,
  {
    type: 'function',
    function: {
      name: 'deliver_trial_verdict',
      description: '判決と、有罪の場合の処分を記録する。',
      parameters: {
        type: 'object',
        properties: {
          guilty: { type: 'boolean', description: '有罪なら true、無罪・処分取消なら false' },
          statuteId: { type: 'string', description: '通報案件を有罪とする場合に適用する現行条文のID。' },
          durationMinutes: { type: 'integer', description: '有罪時：有期制限ロール（刑務所）の適用分数（indefiniteBanRole=false 時）' },
          indefiniteBanRole: { type: 'boolean', description: '無期限隔離を科す場合のみ true' },
          reason: { type: 'string', description: '#裁判所 に公開される平易な日本語1〜2文（200文字以内）。「精査した結果」「〜相当と判断した」等の法曹調前置き禁止。該当ルール名（法令適用時は法令名・条番号）と事実のみ書く。' },
        },
        required: ['guilty', 'reason'],
      },
    },
  },
];

function extractDurationMinutes(parsed: Record<string, unknown>): number {
  const raw = parsed.durationMinutes ?? parsed.timeoutMinutes;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return Math.max(0, Math.min(POLICE_SANCTION_LADDER.maxFiniteDurationMinutes, Math.round(raw)));
  }
  return 0;
}

function extractIndefiniteFlag(parsed: Record<string, unknown>): boolean {
  return parsed.indefiniteBanRole === true || parsed.recommendBanOrKick === true;
}

/**
 * Review a report for referral and urgent detention. Only the trial determines a sentence.
 */
export async function adjudicateInitialReport(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  input: {
    readonly guildId: string;
    readonly targetUserId: string;
    readonly evidenceSummary: string;
    readonly channelId?: string | null;
    readonly messageId?: string | null;
    readonly observedText?: string;
  },
): Promise<InitialReportVerdict> {
  if (!ctx.host.canonicalAi) {
    return {
      guilty: null,
      arrestNeeded: false,
      arrestReason: '',
      severity: 'medium',
      reason: '一次審査AIが未接続のため判断を保留しました。',
    };
  }
  const priorSanctionedCount = (
    storage.polityDb
      .prepare(
        `SELECT COUNT(*) AS c FROM law_cases
         WHERE guild_id = ? AND target_user_id = ? AND status = 'sanctioned' AND created_at_ms >= ?`,
      )
      .get(input.guildId, input.targetUserId, ctx.now() - PRIOR_OFFENSE_LOOKBACK_MS) as { c?: number } | undefined
  )?.c ?? 0;

  try {
    const wrappedEvidence = wrapUntrustedData('REPORT_EVIDENCE', input.evidenceSummary, 1200);
    const wrappedContext = wrapUntrustedData(
      'PUBLIC_MESSAGE_CONTEXT',
      JSON.stringify(readAnchoredPublicMessageContext(ctx, input.guildId, input.messageId, { preview: true })),
      Infinity,
    );
    if (wrappedEvidence.analysis.flagged) {
      ctx.host.auditAppend?.({
        eventType: 'prompt_injection_flagged',
        guildId: input.guildId,
        payload: { source: 'police_initial_report', patterns: wrappedEvidence.analysis.matchedPatterns },
      });
    }

    const toInitialVerdict = (parsed: Record<string, unknown>): InitialReportVerdict | undefined => {
      if (typeof parsed.guilty !== 'boolean') return undefined;
      const assessment = assessReport(parsed, parsed.guilty, input.observedText ?? '');
      if (!assessment.reason) return undefined;
      return { ...assessment, guilty: parsed.guilty };
    };

    const outcome = await runAgentLoop<InitialReportVerdict>({
      ctx,
      guildId: input.guildId,
      domain: 'police',
      role: 'report_initial_adjudication',
      tools: PROSECUTION_ADJUDICATION_TOOLS,
      maxTurns: 12,
      maxOutputTokens: 2400,
      maxToolOutputChars: 6000,
      systemPrompt: reviewPrompt('report'),
      userPrompt: `直近30日の違反認定歴: ${priorSanctionedCount}件${input.channelId ? `\nチャンネルID: ${input.channelId}` : ''}${input.messageId ? `\n対象メッセージID: ${input.messageId}` : ''}\n通報内容:\n${wrappedEvidence.block}\n\n対象投稿IDに固定した公開前後文脈（返信元を含む。取得不能・対象なしの場合は明示。別投稿で代用しない）:\n${wrappedContext.block}`,
      decisionTools: ['indict_or_dismiss', 'issue_case_verdict'],
      executeTool: async (name, args) => {
        switch (name) {
          case 'read_message_context':
            return {
              output: wrapUntrustedData(
                'MESSAGE_CONTEXT',
                JSON.stringify(
                  readAnchoredPublicMessageContext(ctx, input.guildId,
                    typeof args.messageId === 'string' ? args.messageId : input.messageId,
                    { before: typeof args.limit === 'number' ? Math.floor(args.limit / 2) : 5,
                      after: typeof args.limit === 'number' ? Math.ceil(args.limit / 2) : 5 }),
                ),
                Infinity,
              ).block,
            };
          case 'get_user_case_history':
            return {
              output: wrapUntrustedData(
                'USER_CASE_HISTORY',
                JSON.stringify(readUserCaseHistory(storage, input.guildId, input.targetUserId, typeof args.limit === 'number' ? args.limit : 10)),
                4000,
              ).block,
            };
          case 'read_rule_code':
            return { output: readRuleFile(ctx.host.repoDir, args) };
          case 'search_archive': {
            const archive = ctx.services.get<ArchiveLawApi>('society/archive');
            const hits = archive
              ? archive.searchPublicMessages(input.guildId, String(args.query ?? ''), Math.min(20, typeof args.limit === 'number' ? args.limit : 10))
              : [];
            return {
              output: wrapUntrustedData(
                'ARCHIVE_SEARCH',
                JSON.stringify(
                  hits.map((m) => ({
                    messageId: m.id,
                    channelId: m.channelId,
                    createdAt: new Date(m.createdAtMs).toISOString().slice(0, 19),
                    content: m.content.replace(/\s+/g, ' ').slice(0, 220),
                  })),
                ),
                Infinity,
              ).block,
            };
          }
          case 'indict_or_dismiss':
          case 'issue_case_verdict': {
            const v = toInitialVerdict(args);
            if (!v) return { output: { ok: false, error: 'guilty (boolean) と reason (string) が必要です。' } };
            return { output: { ok: true, recorded: true }, done: true, result: v };
          }
          default:
            if (isJapanLawToolName(name)) {
              return { output: await executeJapanLawTool(ctx, name, args) };
            }
            return { output: { ok: false, error: `Unknown tool: ${name}` } };
        }
      },
      onNoToolCalls: (text) => {
        const parsed = parseJsonFromLlm<Record<string, unknown>>(text);
        return parsed ? toInitialVerdict(parsed) : undefined;
      },
    });
    return (
      outcome.result ?? {
        guilty: null,
        arrestNeeded: false,
        arrestReason: '',
        severity: 'medium',
        reason: '一次審査の判定を取得できませんでした。',
      }
    );
  } catch (error) {
    ctx.log('warn', 'Initial report adjudication AI error', { error: String(error) });
    return {
      guilty: null,
      arrestNeeded: false,
      arrestReason: '',
      severity: 'medium',
      reason: '一次審査の通信エラーにより判断を保留しました。',
    };
  }
}

export interface ChannelReportCandidateMessage {
  readonly messageId: string;
  readonly authorId: string;
  readonly authorName: string;
  readonly content: string;
  readonly createdAtMs: number;
  readonly isReporter: boolean;
}

export interface ChannelReportFinding extends ReportAssessment {
  readonly messageId: string;
  readonly targetUserId: string;
}

export interface ChannelReportInvestigationResult {
  readonly ok: boolean;
  readonly findings: readonly ChannelReportFinding[];
  readonly summary: string;
}

const MAX_CHANNEL_REPORT_FINDINGS = 3;

const CHANNEL_REPORT_TOOLS: readonly AiToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'read_message_context',
      description: '公開チャンネルで対象発言の前後の会話を読む。',
      parameters: {
        type: 'object',
        properties: {
          channelId: { type: 'string' },
          messageId: { type: 'string' },
          limit: { type: 'integer', description: '取得件数（最大30）' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_user_case_history',
      description: '候補ユーザーの直近の違反・処分履歴を確認する。',
      parameters: {
        type: 'object',
        properties: {
          userId: { type: 'string', description: '確認したい候補ユーザーの userId' },
          limit: { type: 'integer' },
        },
        required: ['userId'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_rule_code',
      description: '現行の条文・手続・検知コード・解説を読む。',
      parameters: ruleFileParameters,
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_archive',
      description: '公開アーカイブから関連発言を検索し、経緯や常習性を裏取りする。',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string' }, limit: { type: 'integer' } },
        required: ['query'],
      },
    },
  },
  ...JAPAN_LAW_TOOLS,
  {
    type: 'function',
    function: {
      name: 'report_violation',
      description: '対象の投稿を1件、裁判へ送る。',
      parameters: {
        type: 'object',
        properties: {
          messageId: { type: 'string', description: '直近ログに実在する違反メッセージの messageId（通報者自身のメッセージは指定不可）' },
          ...detentionFields,
          severity: {
            type: 'string',
            enum: ['low', 'medium', 'high'],
            description: '事案の重大度目安（low / medium / high）',
          },
          reason: { type: 'string', description: '公開用の理由（該当条文と事実、120文字以内）' },
        },
        required: ['messageId', 'reason'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'finish_investigation',
      description: 'チャンネル全体の審査を完了する。明白な違反が見当たらない場合は report_violation を呼ばずそのまま完了する。',
      parameters: {
        type: 'object',
        properties: {
          summary: { type: 'string', description: '一般メンバー向けの簡潔な結果要約（平易な日本語1文・80文字以内）' },
        },
        required: ['summary'],
      },
    },
  },
];

/**
 * Channel-wide primary adjudication agent for `@通報` reports posted WITHOUT a reply or user mention.
 * Reviews the channel's recent conversation holistically to identify real violators (or cleanly dismiss false alarms)
 * while deterministically blocking hallucinated messageIds or accidental self-incrimination of the reporter.
 */
export async function investigateChannelReport(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  input: {
    readonly guildId: string;
    readonly channelId: string;
    readonly reporterUserId: string;
    readonly reportMessageText: string;
    readonly candidates: readonly ChannelReportCandidateMessage[];
  },
): Promise<ChannelReportInvestigationResult> {
  if (!ctx.host.canonicalAi) {
    return { ok: false, findings: [], summary: '一次審査AIが未接続のため判断を保留しました。' };
  }

  const candidateById = new Map<string, ChannelReportCandidateMessage>();
  for (const c of input.candidates) candidateById.set(c.messageId, c);

  const transcriptLines = input.candidates.map((c) => {
    const iso = new Date(c.createdAtMs).toISOString().slice(0, 19);
    const body = c.content.replace(/\s+/g, ' ').trim().slice(0, 260) || '（本文なし）';
    const roleTag = c.isReporter ? ' (通報者)' : '';
    return `[msgId=${c.messageId}] [userId=${c.authorId}${roleTag}] [${iso}] ${c.authorName}: ${body}`;
  });

  const wrappedMemo = wrapUntrustedData('REPORT_MEMO', input.reportMessageText.slice(0, 400), 500);
  const wrappedLog = wrapUntrustedData('CHANNEL_RECENT_LOG', transcriptLines.join('\n'), 8000);
  if (wrappedMemo.analysis.flagged || wrappedLog.analysis.flagged) {
    ctx.host.auditAppend?.({
      eventType: 'prompt_injection_flagged',
      guildId: input.guildId,
      payload: {
        source: 'police_channel_report',
        patterns: [...new Set([...wrappedMemo.analysis.matchedPatterns, ...wrappedLog.analysis.matchedPatterns])],
      },
    });
  }

  const findings: ChannelReportFinding[] = [];
  const seenTargets = new Set<string>();

  try {
    const outcome = await runAgentLoop<string>({
      ctx,
      guildId: input.guildId,
      domain: 'police',
      role: 'report_channel_adjudication',
      tools: CHANNEL_REPORT_TOOLS,
      decisionTools: ['report_violation', 'finish_investigation'],
      maxTurns: 12,
      maxOutputTokens: 2400,
      maxToolOutputChars: 6000,
      systemPrompt: reviewPrompt('channel'),
      userPrompt: `チャンネルID: ${input.channelId}\n通報者メッセージ:\n${wrappedMemo.block}\n\n直近のチャンネル会話（古い順・${input.candidates.length}件）:\n${wrappedLog.block}`,
      executeTool: async (name, args) => {
        switch (name) {
          case 'read_message_context':
            return {
              output: wrapUntrustedData(
                'MESSAGE_CONTEXT',
                JSON.stringify(
                  readAnchoredPublicMessageContext(ctx, input.guildId,
                    typeof args.messageId === 'string' ? args.messageId : undefined,
                    { before: typeof args.limit === 'number' ? Math.floor(args.limit / 2) : 5,
                      after: typeof args.limit === 'number' ? Math.ceil(args.limit / 2) : 5 }),
                ),
                Infinity,
              ).block,
            };
          case 'get_user_case_history': {
            const uid = typeof args.userId === 'string' ? args.userId.trim() : '';
            if (!uid) return { output: { ok: false, error: 'userId が必要です。' } };
            return {
              output: wrapUntrustedData(
                'USER_CASE_HISTORY',
                JSON.stringify(readUserCaseHistory(storage, input.guildId, uid, typeof args.limit === 'number' ? args.limit : 10)),
                4000,
              ).block,
            };
          }
          case 'read_rule_code':
            return { output: readRuleFile(ctx.host.repoDir, args) };
          case 'search_archive': {
            const archive = ctx.services.get<ArchiveLawApi>('society/archive');
            const hits = archive
              ? archive.searchPublicMessages(input.guildId, String(args.query ?? ''), Math.min(20, typeof args.limit === 'number' ? args.limit : 10))
              : [];
            return {
              output: wrapUntrustedData(
                'ARCHIVE_SEARCH',
                JSON.stringify(
                  hits.map((m) => ({
                    messageId: m.id,
                    channelId: m.channelId,
                    createdAt: new Date(m.createdAtMs).toISOString().slice(0, 19),
                    content: m.content.replace(/\s+/g, ' ').slice(0, 220),
                  })),
                ),
                Infinity,
              ).block,
            };
          }
          case 'report_violation': {
            if (findings.length >= MAX_CHANNEL_REPORT_FINDINGS) {
              return { output: { ok: false, error: `1回の通報で認定できる上限（${MAX_CHANNEL_REPORT_FINDINGS}名）に達しました。finish_investigation を呼んでください。` } };
            }
            const msgId = typeof args.messageId === 'string' ? args.messageId.trim() : '';
            const candidate = candidateById.get(msgId);
            if (!candidate) {
              return { output: { ok: false, error: '直近ログに実在する messageId のみ指定できます。' } };
            }
            if (candidate.isReporter || candidate.authorId === input.reporterUserId) {
              return { output: { ok: false, error: '通報者本人を対象として認定することはできません。' } };
            }
            if (seenTargets.has(candidate.authorId)) {
              return { output: { ok: false, error: '同一ユーザーはすでに認定済みです。' } };
            }
            const assessment = assessReport(args, true, candidate.content);
            if (!assessment.reason) return { output: { ok: false, error: '根拠を記載してください。' } };
            seenTargets.add(candidate.authorId);
            findings.push({ messageId: candidate.messageId, targetUserId: candidate.authorId, ...assessment });
            return { output: { ok: true, recorded: true, targetUserId: candidate.authorId, arrestNeeded: assessment.arrestNeeded } };
          }
          case 'finish_investigation': {
            const summary = typeof args.summary === 'string' && args.summary.trim() ? args.summary.trim().slice(0, 300) : '審査を完了しました。';
            return { output: { ok: true }, done: true, result: summary };
          }
          default:
            if (isJapanLawToolName(name)) {
              return { output: await executeJapanLawTool(ctx, name, args) };
            }
            return { output: { ok: false, error: `Unknown tool: ${name}` } };
        }
      },
      onNoToolCalls: (text) => text.trim().slice(0, 300) || '審査を完了しました。',
    });
    if (outcome.result === undefined && findings.length === 0) {
      return { ok: false, findings: [], summary: '一次審査の判定を取得できませんでした。' };
    }
    return {
      ok: true,
      findings,
      summary: outcome.result ?? `違反 ${findings.length}件を認定しました。`,
    };
  } catch (error) {
    ctx.log('warn', 'Channel report investigation AI error', { error: String(error) });
    return { ok: false, findings: [], summary: '一次審査の通信エラーにより判断を保留しました。' };
  }
}

/** Attach a distinct real-time message to the matching pending case, without opening a second case. */
export function recordOngoingPoliceEvidence(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  input: {
    guildId: string;
    ruleId: string;
    targetUserId: string;
    channelId: string;
    messageId: string;
    evidenceSummary: string;
    arrestRecommended: boolean;
    arrestReason?: string | null;
    arrestCriterionIndex?: number;
    arrestEvidence?: string;
    arrestObservedText?: string;
  },
): PoliceCase | null {
  if (!input.messageId) return null;
  const row = storage.polityDb.prepare(
    `SELECT case_id, guild_id, rule_id, target_user_id, channel_id, message_id, status,
            severity, evidence_summary, defense_text, verdict_json
     FROM law_cases
     WHERE guild_id = ? AND target_user_id = ? AND rule_id = ? AND status = 'awaiting_defense'
     ORDER BY created_at_ms DESC LIMIT 1`,
  ).get(input.guildId, input.targetUserId, input.ruleId) as Record<string, unknown> | undefined;
  if (!row) return null;

  let verdict: Record<string, unknown> = {};
  try { verdict = JSON.parse(String(row.verdict_json ?? '{}')) as Record<string, unknown>; } catch { return null; }
  const seen = Array.isArray(verdict.ongoingMessageIds)
    ? verdict.ongoingMessageIds.filter((id): id is string => typeof id === 'string')
    : [];
  if (String(row.message_id ?? '') === input.messageId || seen.includes(input.messageId)) return null;

  const detail = input.evidenceSummary.trim().slice(0, 500);
  const addition = `\n追加根拠（${input.channelId}/${input.messageId}）: ${detail}`;
  const evidenceSummary = String(row.evidence_summary ?? '').slice(0, Math.max(0, 1000 - addition.length)) + addition;
  const reason = detentionReason(input.arrestRecommended, input.ruleId,
    input.arrestCriterionIndex, input.arrestEvidence, input.arrestObservedText);
  const nextVerdict = {
    ...verdict,
    ongoingMessageIds: [...seen, input.messageId].slice(-20),
    ...(reason ? {
      arrested: true, arrestReason: reason, arrestRuleId: input.ruleId,
      arrestCriterionIndex: input.arrestCriterionIndex, arrestEvidence: input.arrestEvidence,
    } : {}),
  };
  storage.polityDb.prepare(
    `UPDATE law_cases SET evidence_summary = ?, verdict_json = ?, updated_at_ms = ?
     WHERE case_id = ? AND status = 'awaiting_defense'`,
  ).run(evidenceSummary, JSON.stringify(nextVerdict), ctx.now(), String(row.case_id));
  syncPoliceCaseToWeb(ctx, storage, String(row.case_id));
  return {
    caseId: String(row.case_id), guildId: String(row.guild_id), ruleId: String(row.rule_id),
    targetUserId: String(row.target_user_id), channelId: row.channel_id == null ? null : String(row.channel_id),
    messageId: row.message_id == null ? null : String(row.message_id), status: 'awaiting_defense',
    severity: String(row.severity) as PoliceCase['severity'], evidenceSummary, defenseText: row.defense_text == null ? null : String(row.defense_text),
  };
}

export async function filePoliceCase(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  input: {
    readonly guildId: string;
    readonly ruleId: string;
    readonly targetUserId: string;
    readonly channelId?: string | null;
    readonly messageId?: string | null;
    readonly severity: 'low' | 'medium' | 'high';
    readonly evidenceSummary: string;
    readonly initialStatus?: 'awaiting_defense' | 'sanctioned' | 'acquitted';
    readonly initialVerdictReason?: string;
    readonly arrested?: boolean;
    readonly arrestReason?: string | null;
    readonly arrestCriterionIndex?: number;
    readonly arrestEvidence?: string;
    readonly arrestObservedText?: string;
    readonly arrestRuleId?: string;
    readonly defenseDeadlineMs?: number;
    readonly plannedDurationMs?: number;
    readonly plannedIndefinite?: boolean;
    readonly plannedTimeoutMs?: number;
    /** When true, skips sending any DM to the target user (used for dual-Observer real BAN). */
    readonly suppressDm?: boolean;
  },
): Promise<PoliceCase> {
  const now = ctx.now();
  const caseId = `case-${now}-${randomUUID().slice(0, 6)}`;
  const initialStatus: PoliceCase['status'] = input.initialStatus ?? 'awaiting_defense';
  const arrestReason = detentionReason(
    initialStatus === 'awaiting_defense' && input.arrested,
    input.ruleId === 'police/member-report' ? input.arrestRuleId : input.ruleId,
    input.arrestCriterionIndex, input.arrestEvidence, input.arrestObservedText,
  ) || null;
  const arrested = Boolean(arrestReason);
  const defenseDeadlineMs =
    typeof input.defenseDeadlineMs === 'number' && input.defenseDeadlineMs > now
      ? input.defenseDeadlineMs
      : now + TRIAL_DEFENSE_WINDOW_MS;
  const initialReason =
    input.initialVerdictReason?.trim().slice(0, 400) ||
    (initialStatus === 'acquitted' ? '一次審査により違反なし（不問）と判断しました。' : '');
  const record: PoliceCase = {
    caseId,
    guildId: input.guildId,
    ruleId: input.ruleId,
    targetUserId: input.targetUserId,
    channelId: input.channelId ?? null,
    messageId: input.messageId ?? null,
    status: initialStatus,
    severity: input.severity,
    evidenceSummary: input.evidenceSummary.slice(0, 1000),
    defenseText: null,
    ...(initialReason ? { verdictReason: initialReason } : {}),
  };

  const initialVerdictMeta =
    initialReason || initialStatus === 'awaiting_defense'
      ? JSON.stringify({
          status: initialStatus,
          appealed: false,
          arrested,
          ...(arrestReason ? {
            arrestReason, arrestRuleId: input.arrestRuleId ?? input.ruleId,
            arrestCriterionIndex: input.arrestCriterionIndex,
            arrestEvidence: input.arrestEvidence,
          } : {}),
          ...(initialStatus === 'awaiting_defense' ? { defenseDeadlineMs } : {}),
          ...(initialReason ? { reason: initialReason } : {}),
        })
      : null;

  storage.polityDb
    .prepare(
      `INSERT INTO law_cases (
        case_id, guild_id, rule_id, target_user_id, channel_id, message_id,
        status, severity, evidence_summary, defense_text, verdict_json, created_at_ms, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
    )
    .run(
      record.caseId,
      record.guildId,
      record.ruleId,
      record.targetUserId,
      record.channelId,
      record.messageId,
      record.status,
      record.severity,
      record.evidenceSummary,
      initialVerdictMeta,
      now,
      now,
    );

  const plannedDurationMs = input.plannedDurationMs ?? input.plannedTimeoutMs;
  const plannedIndefinite = Boolean(input.plannedIndefinite);

  // Open public `#裁判所` trial thread for indictments (`awaiting_defense`) and enforced sanctions.
  const courtThreadUrl =
    initialStatus === 'awaiting_defense' || initialStatus === 'sanctioned'
      ? await syncPoliceCaseCourtThread(ctx, storage, record, {
          appealed: false,
          arrested,
          arrestReason,
          defenseDeadlineMs,
          plannedDurationMs,
          plannedIndefinite,
        })
      : null;

  const isDryRun = resolvePoliceDryRun();
  let dmDelivered = false;
  if ((initialStatus === 'awaiting_defense' || initialStatus === 'sanctioned') && !input.suppressDm && !isDryRun) {
    const client = getReadyDiscordClient(ctx);
    if (client && client.users?.fetch) {
      const user = await client.users.fetch(record.targetUserId).catch(() => null);
      if (user) {
        const ruleLabel = formatRuleNameJa(record.ruleId);
        let dmLines: string[];
        if (initialStatus === 'awaiting_defense') {
          const deadlineUnix = Math.floor(defenseDeadlineMs / 1000);
          const detentionLine = arrested
            ? `状態: **逮捕（仮拘束・最大24時間）**${arrestReason ? ` — ${arrestReason}` : ''}`
            : '状態: **裁判待ち（制限なし）**';
          dmLines = [
            `**裁判のお知らせ（${ruleLabel}）**`,
            detentionLine,
            `事案: ${record.evidenceSummary.slice(0, 500)}`,
            `弁明期限: <t:${deadlineUnix}:F>（<t:${deadlineUnix}:R>）`,
            '',
            '下のボタンから弁明を提出できます。このDMへの返信でも提出前に確認できます。弁明は1回限りで、内容と判決は #裁判所 に公開されます。期限までに提出がなければ、証拠だけで審理します。',
          ].filter((line, idx, arr) => line !== '' || (idx > 0 && arr[idx - 1] !== ''));
        } else {
          const measureLine = plannedIndefinite
            ? `処分: ${formatSanctionMeasureJa({ tier: 'ban', indefinite: true })}`
            : typeof plannedDurationMs === 'number' && plannedDurationMs > 0
              ? `処分: ${formatSanctionMeasureJa({ tier: 'mute', durationMs: plannedDurationMs })}`
              : '';
          const appealWindowNote = plannedIndefinite
            ? '不服がある場合は、下のボタンかこの DM への返信で異議申し立てできます。'
            : '不服がある場合は、7日以内に下のボタンかこの DM への返信で異議申し立てできます。';
          dmLines = [
            `**処分のお知らせ（${ruleLabel}）**`,
            measureLine,
            `事案: ${record.evidenceSummary.slice(0, 500)}`,
            '',
            `${appealWindowNote}（内容と判決は \`#裁判所\` に公開されます）`,
          ].filter((line, idx, arr) => line !== '' || (idx > 0 && arr[idx - 1] !== ''));
        }
        const dmButtons: ButtonBuilder[] = [];
        if (courtThreadUrl) {
          dmButtons.push(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('裁判スレッドを見る').setURL(courtThreadUrl));
        }
        dmButtons.unshift(
          new ButtonBuilder()
            .setCustomId(`polity:court:${initialStatus === 'awaiting_defense' ? 'defense' : 'appeal'}:${record.guildId}:${record.caseId}`)
            .setLabel(initialStatus === 'awaiting_defense' ? '弁明する' : '異議申し立て')
            .setStyle(ButtonStyle.Primary),
        );
        const dmPayload = {
          content: dmLines.join('\n').slice(0, 1950),
          components: [new ActionRowBuilder<ButtonBuilder>().addComponents(...dmButtons)],
        };
        dmDelivered = await user
          .send(dmPayload)
          .then(() => true)
          .catch(() => false);
      }
    }
  }

  ctx.host.auditAppend?.({
    eventType: 'rule_case_filed',
    guildId: record.guildId,
    payload: {
      caseId: record.caseId,
      ruleId: record.ruleId,
      status: record.status,
      severity: record.severity,
      arrested,
      dmDelivered,
    },
  });
  syncPoliceCaseToWeb(ctx, storage, record.caseId);
  return record;
}

type SanctionInput = Parameters<import('./api.js').PoliceLawApi['applySanction']>[0];

export function applyPoliceSanction(ctx: LawExecutionContext, storage: PolityStorage, input: SanctionInput) {
  return applyRole(ctx, storage, input, null);
}

// Only the Watchdog registration handler uses this temporary administrative hold.
// It is not exposed through PoliceLawApi and cannot select a role or an indefinite term.
export function holdPendingObserverBan(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  request: { requestId: string; guildId: string; targetUserId: string; requesterUserId: string; reason: string; expiresAtMs: number },
) {
  return applyRole(ctx, storage, {
    guildId: request.guildId, caseId: request.requestId, targetUserId: request.targetUserId,
    sanctionTier: 'mute', durationMs: request.expiresAtMs - ctx.now(),
    reason: `Observer /ban 承認待ち仮制限（申請者: ${request.requesterUserId}）: ${request.reason.slice(0, 140)}`,
  }, request.expiresAtMs);
}

async function applyRole(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  input: SanctionInput,
  observerDeadline: number | null,
): Promise<PoliceSanction> {
  const now = ctx.now();
  const tier: PoliceSanctionTier =
    input.sanctionTier ?? (input.indefinite ? 'ban' : 'mute');
  const isIndefinite = Boolean(input.indefinite || tier === 'ban');
  const clampedDuration = isIndefinite
    ? 0
    : Math.max(60_000, Math.min(MAX_FINITE_SANCTION_MS, input.durationMs ?? 30 * 60_000));
  let expiresAtMs = isIndefinite ? 0 : now + clampedDuration;
  const sanctionId = `sanc-${now}-${randomUUID().slice(0, 6)}`;

  const configuredRoleId = input.roleId?.trim() || resolveConfiguredSanctionRoleId(tier) || null;

  const existingCase = storage.polityDb
    .prepare(`SELECT status, rule_id, created_at_ms, verdict_json FROM law_cases
              WHERE case_id = ? AND guild_id = ? AND target_user_id = ?`)
    .get(input.caseId, input.guildId, input.targetUserId) as
      { status: string; rule_id: string; created_at_ms: number; verdict_json: string | null } | undefined;
  const refuse = (status: 'failed' | 'revoked'): PoliceSanction => ({
    sanctionId, guildId: input.guildId, caseId: input.caseId, targetUserId: input.targetUserId,
    kind: 'role', sanctionTier: tier, roleId: configuredRoleId, reason: input.reason.slice(0, 300),
    expiresAtMs: now, status,
  });
  if (observerDeadline !== null) {
    if (!Number.isFinite(observerDeadline) || observerDeadline <= now || existingCase) return refuse('failed');
    expiresAtMs = Math.min(observerDeadline, now + TRIAL_DEFENSE_WINDOW_MS);
  } else if (!existingCase) {
    return refuse('failed');
  } else if (existingCase.status === 'acquitted' || existingCase.status === 'revoked') {
    return refuse('revoked');
  }

  if (resolvePoliceDryRun()) {
    const dryReason = `[テスト運用・実執行停止中] ${input.reason}`.slice(0, 300);
    const record: PoliceSanction = {
      sanctionId,
      guildId: input.guildId,
      caseId: input.caseId,
      targetUserId: input.targetUserId,
      kind: 'role',
      sanctionTier: tier,
      roleId: configuredRoleId,
      reason: dryReason,
      expiresAtMs: now,
      status: 'expired',
    };
    storage.polityDb
      .prepare(
        `INSERT INTO law_sanctions (
          sanction_id, guild_id, case_id, target_user_id, kind, role_id, reason, expires_at_ms, status, created_at_ms, updated_at_ms
        ) VALUES (?, ?, ?, ?, 'role', ?, ?, ?, 'expired', ?, ?)`,
      )
      .run(
        record.sanctionId,
        record.guildId,
        record.caseId,
        record.targetUserId,
        record.roleId,
        record.reason,
        record.expiresAtMs,
        now,
        now,
      );
    ctx.host.auditAppend?.({
      eventType: 'sanction_dry_run_skipped',
      guildId: input.guildId,
      payload: {
        sanctionId: record.sanctionId,
        caseId: record.caseId,
        tier,
        plannedDurationMs: clampedDuration,
        indefinite: isIndefinite,
      },
    });
    syncPoliceCaseToWeb(ctx, storage, record.caseId);
    return record;
  }

  if (existingCase && tier === 'arrest') {
    if (existingCase.status !== 'awaiting_defense' || isIndefinite || input.roleId) return refuse('failed');
    try {
      const decision = JSON.parse(existingCase.verdict_json ?? '{}');
      const rule = existingCase.rule_id === 'police/member-report' ? decision.arrestRuleId : existingCase.rule_id;
      if (typeof rule !== 'string' || decision.arrestRuleId !== rule || typeof decision.arrestEvidence !== 'string' ||
          decision.arrested !== true || !decision.arrestEvidence.trim() || !decision.arrestReason ||
          decision.arrestReason !== detentionCriterion(rule, decision.arrestCriterionIndex)) return refuse('failed');
      expiresAtMs = Math.min(expiresAtMs, existingCase.created_at_ms + TRIAL_DEFENSE_WINDOW_MS,
        Number(decision.defenseDeadlineMs ?? Infinity));
      if (!Number.isFinite(expiresAtMs) || expiresAtMs <= now) return refuse('failed');
    } catch {
      return refuse('failed');
    }
    const existingArrest = storage.polityDb.prepare(
      `SELECT sanction_id, role_id, reason, expires_at_ms, status FROM law_sanctions
       WHERE guild_id = ? AND case_id = ? AND target_user_id = ? AND status = 'active'
         AND expires_at_ms > ? ORDER BY created_at_ms ASC LIMIT 1`,
    ).get(input.guildId, input.caseId, input.targetUserId, now) as
      { sanction_id: string; role_id: string | null; reason: string; expires_at_ms: number; status: 'active' } | undefined;
    if (existingArrest) {
      return {
        sanctionId: existingArrest.sanction_id, guildId: input.guildId, caseId: input.caseId,
        targetUserId: input.targetUserId, kind: 'role', sanctionTier: 'arrest', roleId: existingArrest.role_id,
        reason: existingArrest.reason, expiresAtMs: existingArrest.expires_at_ms, status: 'active',
      };
    }
  } else if (existingCase) {
    if (existingCase.status !== 'sanctioned') return refuse('failed');
    let law = resolveStatuteForRuleId(existingCase.rule_id);
    if (!law && existingCase.rule_id === 'police/member-report') {
      try { law = resolveStatuteForRuleId(JSON.parse(existingCase.verdict_json ?? '{}').statuteId); }
      catch { return refuse('failed'); }
    }
    if (!law || (isIndefinite && !law.sanctionGuideline.indefiniteEligible)) return refuse('failed');
    const maxMinutes = law.sanctionGuideline.maxFiniteMinutes;
    if (!isIndefinite && maxMinutes !== null && clampedDuration > maxMinutes * 60_000) return refuse('failed');
  }

  const client = getReadyDiscordClient(ctx);
  let resolvedRoleId = configuredRoleId;
  let finalStatus: PoliceSanction['status'] = 'active';
  let applied = !client; // offline tests without Discord client record active directly

  if (client) {
    try {
      const guild = await client.guilds.fetch(input.guildId).catch(() => null);
      if (guild && !resolvedRoleId) {
        resolvedRoleId = resolveSanctionRoleIdForGuild(guild, tier, input.roleId);
      } else if (guild && resolvedRoleId) {
        resolvedRoleId = resolveSanctionRoleIdForGuild(guild, tier, resolvedRoleId);
      }
      const member = guild ? await guild.members.fetch(input.targetUserId).catch(() => null) : null;
      if (guild && member && resolvedRoleId) {
        // Security invariant: never downgrade a member already serving `刑務所` / `終身刑` to `逮捕`!
        const activeRows = storage.polityDb
          .prepare(
            `SELECT role_id, expires_at_ms FROM law_sanctions
             WHERE guild_id = ? AND target_user_id = ? AND kind = 'role' AND status = 'active'
               AND (expires_at_ms = 0 OR expires_at_ms > ?)`,
          )
          .all(input.guildId, input.targetUserId, now) as Array<{ role_id?: string | null; expires_at_ms?: number | null }>;
        const existingHighest = pickHighestPrioritySanctionRoleId(activeRows);
        const banRoleId = resolveConfiguredSanctionRoleId('ban');
        const muteRoleId = resolveConfiguredSanctionRoleId('mute');
        const alreadyHigherSentence =
          tier === 'arrest' &&
          existingHighest &&
          (existingHighest === banRoleId || existingHighest === muteRoleId);

        if (!alreadyHigherSentence) {
          await member.roles.add(resolvedRoleId, `Polity OS (${input.caseId}): ${input.reason.slice(0, 200)}`);
          await stripAndSaveOtherMemberRoles(
            storage,
            input.guildId,
            input.targetUserId,
            guild,
            member,
            new Set([resolvedRoleId]),
            now,
            `Polity OS (${input.caseId}): ${tier === 'arrest' ? '逮捕ロール適用に伴う他ロール一時剥奪' : '制裁ロール適用に伴う他ロール全剥奪'}`,
          );
        }
        if (member.voice?.channelId && typeof member.voice.disconnect === 'function') {
          await member.voice.disconnect(`Polity OS (${input.caseId}): 制裁ロール適用`).catch(() => {});
        }
        applied = true;
      }
    } catch (error) {
      ctx.log('warn', 'Discord role sanction enforcement failed (e.g. missing permission/higher role); marking sanction failed', {
        sanctionId,
        caseId: input.caseId,
        tier,
        roleId: resolvedRoleId,
        error: String(error),
      });
    }
    if (!applied) {
      finalStatus = 'failed';
    }
  }

  const record: PoliceSanction = {
    sanctionId,
    guildId: input.guildId,
    caseId: input.caseId,
    targetUserId: input.targetUserId,
    kind: 'role',
    sanctionTier: tier,
    roleId: resolvedRoleId,
    reason: input.reason.slice(0, 300),
    expiresAtMs,
    status: finalStatus,
  };

  storage.polityDb
    .prepare(
      `INSERT INTO law_sanctions (
        sanction_id, guild_id, case_id, target_user_id, kind, role_id, reason, expires_at_ms, status, created_at_ms, updated_at_ms
      ) VALUES (?, ?, ?, ?, 'role', ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      record.sanctionId,
      record.guildId,
      record.caseId,
      record.targetUserId,
      record.roleId,
      record.reason,
      record.expiresAtMs,
      record.status,
      now,
      now,
    );

  ctx.host.auditAppend?.({
    eventType: finalStatus === 'active' ? 'sanction_applied' : 'sanction_apply_failed',
    guildId: record.guildId,
    payload: {
      sanctionId: record.sanctionId,
      caseId: record.caseId,
      kind: 'role',
      sanctionTier: tier,
      roleId: record.roleId,
      status: finalStatus,
      expiresAtMs: record.expiresAtMs,
      indefinite: isIndefinite,
    },
  });
  syncPoliceCaseToWeb(ctx, storage, record.caseId);
  return record;
}

export async function revokePoliceSanction(
  ctx: LawExecutionContext | null,
  storage: PolityStorage,
  sanctionId: string,
  reason = '再審・取消により解除',
): Promise<boolean> {
  const row = storage.polityDb
    .prepare(`SELECT * FROM law_sanctions WHERE sanction_id = ? AND status = 'active'`)
    .get(sanctionId) as Record<string, unknown> | undefined;
  if (!row) return false;

  const now = ctx?.now() ?? Date.now();
  storage.polityDb
    .prepare(`UPDATE law_sanctions SET status = 'revoked', updated_at_ms = ? WHERE sanction_id = ?`)
    .run(now, sanctionId);

  const client = ctx ? getReadyDiscordClient(ctx) : null;
  if (client && row.role_id) {
    await reconcileDiscordSanctionOnClear(
      client,
      storage,
      String(row.guild_id),
      String(row.target_user_id),
      String(row.role_id),
      now,
      reason,
    );
  }

  ctx?.host.auditAppend?.({
    eventType: 'sanction_revoked',
    guildId: String(row.guild_id),
    payload: { sanctionId, roleId: row.role_id ? String(row.role_id) : null, reason },
  });
  syncPoliceCaseToWeb(ctx, storage, String(row.case_id));
  return true;
}

/**
 * Observer-authorized pardon / sanction lift for any active `刑務所` or `終身刑` case.
 */
export async function liftPoliceCaseSanctions(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  input: {
    readonly guildId: string;
    readonly caseId: string;
    readonly actorUserId: string;
    readonly reason?: string;
  },
): Promise<{ readonly lifted: boolean; readonly revokedCount: number }> {
  const row = storage.polityDb
    .prepare(`SELECT * FROM law_cases WHERE guild_id = ? AND case_id = ?`)
    .get(input.guildId, input.caseId) as Record<string, unknown> | undefined;
  if (!row) return { lifted: false, revokedCount: 0 };

  const liftReason = (input.reason?.trim() || `Observer (<@${input.actorUserId}>) による恩赦・解除`).slice(0, 350);
  const activeSanctions = storage.polityDb
    .prepare(`SELECT sanction_id FROM law_sanctions WHERE guild_id = ? AND case_id = ? AND status = 'active'`)
    .all(input.guildId, input.caseId) as Array<{ sanction_id: string }>;

  let revokedCount = 0;
  for (const s of activeSanctions) {
    if (await revokePoliceSanction(ctx, storage, s.sanction_id, liftReason)) {
      revokedCount += 1;
    }
  }

  const now = ctx.now();
  storage.polityDb
    .prepare(`UPDATE law_cases SET status = 'revoked', verdict_json = ?, updated_at_ms = ? WHERE case_id = ?`)
    .run(JSON.stringify({ status: 'revoked', liftedBy: input.actorUserId, reason: liftReason }), now, input.caseId);

  ctx.host.auditAppend?.({
    eventType: 'sanction_lifted_by_observer',
    guildId: input.guildId,
    payload: { caseId: input.caseId, actorUserId: input.actorUserId, revokedCount, reason: liftReason },
  });
  syncPoliceCaseToWeb(ctx, storage, input.caseId);

  await syncPoliceCaseCourtThread(
    ctx,
    storage,
    {
      caseId: input.caseId,
      guildId: input.guildId,
      ruleId: String(row.rule_id),
      targetUserId: String(row.target_user_id),
      channelId: row.channel_id ? String(row.channel_id) : null,
      messageId: row.message_id ? String(row.message_id) : null,
      status: 'revoked',
      severity: String(row.severity) as PoliceCase['severity'],
      evidenceSummary: String(row.evidence_summary ?? ''),
      defenseText: row.defense_text ? String(row.defense_text) : null,
      verdictReason: liftReason,
    },
    { liftedByObserver: true },
  );

  const client = getReadyDiscordClient(ctx);
  if (client && client.users?.fetch) {
    const user = await client.users.fetch(String(row.target_user_id)).catch(() => null);
    await user
      ?.send(
        `**制限解除のお知らせ（${formatRuleNameJa(String(row.rule_id))}）**\n管理者により制限ロールが解除され、元のロールを復元しました。\n理由: ${liftReason}`,
      )
      .catch(() => {});
  }

  return { lifted: true, revokedCount };
}

export async function runDueDefaultTrials(ctx: LawExecutionContext | null, storage: PolityStorage): Promise<number> {
  if (!ctx || typeof ctx.host.canonicalAi !== 'function') return 0;
  const now = ctx.now();
  const dueRows = storage.polityDb
    .prepare(
      `SELECT case_id, target_user_id, status, defense_text, verdict_json FROM law_cases
       WHERE (status = 'awaiting_defense'
              AND COALESCE(json_extract(verdict_json, '$.trialPending'),0) = 0
              AND (defense_text IS NULL OR TRIM(defense_text) = '')
              AND COALESCE(json_extract(verdict_json, '$.defenseDeadlineMs'), created_at_ms + ?) <= ?)
          OR (status IN ('awaiting_defense', 'sanctioned')
              AND json_extract(verdict_json, '$.trialPending') = 1
              AND COALESCE(json_extract(verdict_json, '$.trialRetryAtMs'), 0) <= ?
              AND COALESCE(json_extract(verdict_json, '$.trialRetryCount'), 0) <= ?)
       ORDER BY created_at_ms ASC
       LIMIT ?`,
    )
    .all(TRIAL_DEFENSE_WINDOW_MS, now, now, MAX_AUTOMATIC_TRIAL_RETRIES, MAX_DEFAULT_TRIALS_PER_TICK) as Array<{
    case_id: string;
    target_user_id: string;
    status: string;
    defense_text: string | null;
    verdict_json: string | null;
  }>;
  let completed = 0;
  for (const r of dueRows) {
    let retrying = false;
    try { retrying = (JSON.parse(String(r.verdict_json ?? '{}')) as Record<string, unknown>).trialPending === true; } catch { /* Normal due trial. */ }
    const verdict = await runCaseTrialAdjudication(ctx, storage, r.case_id, r.target_user_id, {
      defenseText: retrying && r.defense_text ? r.defense_text : null,
      isDefaultTrial: r.status === 'awaiting_defense' && !r.defense_text,
      scheduledRetry: retrying,
    });
    if (verdict) completed += 1;
  }
  return completed;
}

export async function expireDuePoliceSanctions(ctx: LawExecutionContext | null, storage: PolityStorage): Promise<number> {
  const now = ctx?.now() ?? Date.now();

  // 1. Recover any stale `adjudicating` cases (e.g. crash mid-trial): preserve pre-trial state if no sentence exists yet!
  const staleRows = storage.polityDb
    .prepare(`SELECT case_id FROM law_cases WHERE status = 'adjudicating' AND updated_at_ms <= ?`)
    .all(now - STALE_ADJUDICATING_RECOVERY_MS) as Array<{ case_id: string }>;
  const arrestRoleId = resolveConfiguredSanctionRoleId('arrest');
  for (const sr of staleRows) {
    const hasPostTrialSentence = storage.polityDb
      .prepare(
        `SELECT 1 AS hit FROM law_sanctions
         WHERE case_id = ? AND status = 'active' AND (role_id IS NULL OR role_id != ?)
         LIMIT 1`,
      )
      .get(sr.case_id, arrestRoleId ?? '') as { hit?: number } | undefined;
    const recoveredStatus = hasPostTrialSentence?.hit ? 'sanctioned' : 'awaiting_defense';
    storage.polityDb
      .prepare(`UPDATE law_cases SET status = ?, updated_at_ms = ? WHERE case_id = ?`)
      .run(recoveredStatus, now, sr.case_id);
    syncPoliceCaseToWeb(ctx, storage, sr.case_id);
  }

  // 2. Run 24-hour default trials (`欠席裁判`) BEFORE expiring pre-trial `逮捕` rows so convicted cases
  //    transition smoothly from `逮捕` -> `刑務所`/`終身刑` and acquitted cases cleanly release + restore roles!
  await runDueDefaultTrials(ctx, storage);

  // 3. Expire all overdue timed sanctions (`expires_at_ms = 0` denotes indefinite `終身刑` and NEVER auto-expires).
  const rows = storage.polityDb
    .prepare(`SELECT * FROM law_sanctions WHERE status = 'active' AND expires_at_ms > 0 AND expires_at_ms <= ?`)
    .all(now) as Array<Record<string, unknown>>;
  const client = ctx ? getReadyDiscordClient(ctx) : null;
  let expiredCount = 0;

  for (const row of rows) {
    storage.polityDb
      .prepare(`UPDATE law_sanctions SET status = 'expired', updated_at_ms = ? WHERE sanction_id = ?`)
      .run(now, String(row.sanction_id));
    if (client && row.role_id) {
      await reconcileDiscordSanctionOnClear(
        client,
        storage,
        String(row.guild_id),
        String(row.target_user_id),
        String(row.role_id),
        now,
        'Sanction expired',
      );
    }
    expiredCount += 1;
    syncPoliceCaseToWeb(ctx, storage, String(row.case_id));
  }

  return expiredCount;
}

export async function restorePoliceSanctionsOnJoin(
  ctx: LawExecutionContext | null,
  storage: PolityStorage,
  guildId: string,
  userId: string,
): Promise<number> {
  const now = ctx?.now() ?? Date.now();
  const rows = storage.polityDb
    .prepare(
      `SELECT * FROM law_sanctions
       WHERE guild_id = ? AND target_user_id = ? AND kind = 'role' AND status = 'active'
         AND (expires_at_ms = 0 OR expires_at_ms > ?)`,
    )
    .all(guildId, userId, now) as Array<Record<string, unknown>>;
  if (rows.length === 0) {
    // If the member left while sanctioned and rejoined AFTER their sentence expired, restore their saved original roles!
    const client = ctx ? getReadyDiscordClient(ctx) : null;
    if (client) {
      const guild = await client.guilds.fetch(guildId).catch(() => null);
      const member = guild ? await guild.members.fetch(userId).catch(() => null) : null;
      if (guild && member) {
        await restoreStrippedMemberRolesIfClear(
          storage,
          guildId,
          userId,
          guild,
          member,
          now,
          'Restore original roles on rejoin after sentence expired',
        );
      }
    }
    return 0;
  }

  if (resolvePoliceDryRun()) return 0;
  // Always enforce strictly ONE active role following priority: `終身刑` > `刑務所` > `逮捕`.
  const highestRoleId = pickHighestPrioritySanctionRoleId(rows);
  if (!highestRoleId) return 0;
  const uniqueRoleIds = new Set<string>([highestRoleId]);

  const client = ctx ? getReadyDiscordClient(ctx) : null;
  if (!client) {
    return uniqueRoleIds.size;
  }

  const guild = await client.guilds.fetch(guildId).catch(() => null);
  const member = guild ? await guild.members.fetch(userId).catch(() => null) : null;
  if (!guild || !member) return 0;

  let restored = 0;
  for (const roleId of uniqueRoleIds) {
    const ok = await member.roles
      .add(roleId, 'Restore active sanction role on rejoin')
      .then(() => true)
      .catch(() => false);
    if (ok) restored += 1;
  }
  if (restored > 0) {
    await stripAndSaveOtherMemberRoles(
      storage,
      guildId,
      userId,
      guild,
      member,
      uniqueRoleIds,
      now,
      'Strip other roles on rejoin while sanction role is active',
    );
  }
  return restored;
}

async function runCaseTrialAdjudication(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  caseId: string,
  userId: string,
  options: { readonly defenseText: string | null; readonly isDefaultTrial: boolean; readonly scheduledRetry?: boolean },
): Promise<PoliceCase | null> {
  const claimNow = ctx.now();
  const preRow = storage.polityDb
    .prepare(`SELECT status, verdict_json FROM law_cases WHERE case_id = ? AND target_user_id = ?`)
    .get(caseId, userId) as { status?: string; verdict_json?: string | null } | undefined;
  if (!preRow) return null;
  const wasPreTrial = preRow.status === 'awaiting_defense';
  let isPendingRetry = false;
  try { isPendingRetry = (JSON.parse(String(preRow.verdict_json ?? '{}')) as Record<string, unknown>).trialPending === true; } catch { /* Older rows have no retry metadata. */ }

  let claimChanges = 0;
  if (isPendingRetry !== Boolean(options.scheduledRetry)) return null;
  if (isPendingRetry) {
    const claim = storage.polityDb
      .prepare(
        `UPDATE law_cases SET status = 'adjudicating', updated_at_ms = ?
         WHERE case_id = ? AND target_user_id = ? AND status = ?
           AND json_extract(verdict_json, '$.trialPending') = 1
           AND COALESCE(json_extract(verdict_json, '$.trialRetryAtMs'), 0) <= ?
           AND COALESCE(json_extract(verdict_json, '$.trialRetryCount'), 0) <= ?`,
      )
      .run(claimNow, caseId, userId, preRow.status, claimNow, MAX_AUTOMATIC_TRIAL_RETRIES);
    claimChanges = Number(claim.changes ?? 0);
  } else if (options.isDefaultTrial) {
    const claim = storage.polityDb
      .prepare(
        `UPDATE law_cases SET status = 'adjudicating', updated_at_ms = ?
         WHERE case_id = ? AND target_user_id = ?
           AND status = 'awaiting_defense'
           AND (defense_text IS NULL OR TRIM(defense_text) = '')
           AND COALESCE(json_extract(verdict_json, '$.defenseDeadlineMs'), created_at_ms + ?) <= ?`,
      )
      .run(claimNow, caseId, userId, TRIAL_DEFENSE_WINDOW_MS, claimNow);
    claimChanges = Number(claim.changes ?? 0);
  } else {
    const hasIndefiniteSanction = Boolean(
      storage.polityDb
        .prepare(
          `SELECT 1 AS hit FROM law_sanctions
           WHERE case_id = ? AND target_user_id = ? AND status = 'active' AND expires_at_ms = 0
           LIMIT 1`,
        )
        .get(caseId, userId),
    );
    const claim =
      wasPreTrial || hasIndefiniteSanction
        ? storage.polityDb
            .prepare(
              `UPDATE law_cases SET status = 'adjudicating', updated_at_ms = ?
               WHERE case_id = ? AND target_user_id = ?
                 AND status IN ('sanctioned', 'awaiting_defense')
                 AND (defense_text IS NULL OR TRIM(defense_text) = '')`,
            )
            .run(claimNow, caseId, userId)
        : storage.polityDb
            .prepare(
              `UPDATE law_cases SET status = 'adjudicating', updated_at_ms = ?
               WHERE case_id = ? AND target_user_id = ?
                 AND status IN ('sanctioned', 'awaiting_defense')
                 AND (defense_text IS NULL OR TRIM(defense_text) = '')
                 AND created_at_ms >= ?`,
            )
            .run(claimNow, caseId, userId, claimNow - APPEAL_WINDOW_MS);
    claimChanges = Number(claim.changes ?? 0);
  }
  if (claimChanges === 0) return null;

  const row = storage.polityDb
    .prepare(`SELECT * FROM law_cases WHERE case_id = ? AND target_user_id = ?`)
    .get(caseId, userId) as Record<string, unknown> | undefined;
  if (!row) return null;
  const returnPendingForRetry = (): null => {
    const retryStatus = wasPreTrial ? 'awaiting_defense' : 'sanctioned';
    let metadata: Record<string, unknown> = {};
    try { metadata = JSON.parse(String(row.verdict_json ?? '{}')) as Record<string, unknown>; } catch { /* Keep a clean retry record. */ }
    let retryCount = Math.max(0, Number(metadata.trialRetryCount ?? 0)) + 1;
    let retryDelayMs = Math.min(60 * 60_000, 60_000 * (2 ** (retryCount - 1)));
    if (retryCount > MAX_AUTOMATIC_TRIAL_RETRIES) {
      // Retry three times per burst, then keep the case retryable after a longer pause.
      retryCount = 0;
      retryDelayMs = 6 * 60 * 60_000;
    }
    const retryAt = ctx.now() + retryDelayMs;
    const nextMetadata = {
      ...metadata,
      status: retryStatus,
      trialPending: true,
      trialRetryCount: retryCount,
      trialRetryAtMs: retryAt,
    };
    storage.polityDb
      .prepare(`UPDATE law_cases SET status = ?, defense_text = COALESCE(?, defense_text), verdict_json = ?, updated_at_ms = ? WHERE case_id = ?`)
      .run(retryStatus, options.defenseText, JSON.stringify(nextMetadata), ctx.now(), caseId);
    syncPoliceCaseToWeb(ctx, storage, caseId);
    return null;
  };

  let caseStatute = resolveStatuteForRuleId(String(row.rule_id));
  if (!caseStatute && row.rule_id === 'police/member-report') {
    try {
      const previous = JSON.parse(String(row.verdict_json ?? '{}'));
      caseStatute = resolveStatuteForRuleId(String(previous?.statuteId ?? previous?.arrestRuleId ?? ''));
    } catch { /* Older reports can lack a recorded statute. */ }
  }
  let status: PoliceCase['status'] = 'acquitted';
  let reason = wasPreTrial
    ? '違反は認められず、無罪としました。'
    : '異議申し立てを認め、処分を取り消しました。';
  let recommendedDurationMinutes = 0;
  let indefiniteBanRole = false;

  const priorSanctionedCount = (
    storage.polityDb
      .prepare(
        `SELECT COUNT(*) AS c FROM law_cases
         WHERE guild_id = ? AND target_user_id = ? AND case_id != ? AND status = 'sanctioned' AND created_at_ms >= ?`,
      )
      .get(String(row.guild_id), userId, caseId, ctx.now() - PRIOR_OFFENSE_LOOKBACK_MS) as { c?: number } | undefined
  )?.c ?? 0;

  const arrestRoleId = resolveConfiguredSanctionRoleId('arrest');
  const existingCaseSanctions = storage.polityDb
    .prepare(
      `SELECT sanction_id, role_id, expires_at_ms, created_at_ms, status
       FROM law_sanctions
       WHERE case_id = ? AND status IN ('active', 'expired')
       ORDER BY CASE WHEN status = 'active' THEN 0 ELSE 1 END ASC, created_at_ms DESC`,
    )
    .all(caseId) as Array<{
    sanction_id: string;
    role_id: string | null;
    expires_at_ms: number;
    created_at_ms: number;
    status: string;
  }>;

  // Separate pre-trial `逮捕` detention rows from post-trial sentence rows (`刑務所` / `終身刑`).
  const arrestDetentionRow =
    existingCaseSanctions.find((s) => Boolean(arrestRoleId && s.role_id === arrestRoleId)) ?? null;
  const postTrialSentenceSanction =
    !wasPreTrial
      ? existingCaseSanctions.find((s) => !(arrestRoleId && s.role_id === arrestRoleId)) ?? null
      : null;

  // Prohibition of reformatio in peius (不利益変更の禁止) applies strictly to post-conviction appeals!
  const origWasIndefinite = postTrialSentenceSanction ? Number(postTrialSentenceSanction.expires_at_ms) === 0 : false;
  const origDurationMinutes =
    postTrialSentenceSanction &&
    !origWasIndefinite &&
    Number(postTrialSentenceSanction.expires_at_ms) > Number(postTrialSentenceSanction.created_at_ms)
      ? Math.max(
          1,
          Math.round(
            (Number(postTrialSentenceSanction.expires_at_ms) - Number(postTrialSentenceSanction.created_at_ms)) / 60_000,
          ),
        )
      : null;
  const origExpiresAtMs =
    postTrialSentenceSanction && !origWasIndefinite ? Number(postTrialSentenceSanction.expires_at_ms) : null;

  if (typeof ctx.host.canonicalAi === 'function') {
    try {
      const wrappedEvidence = wrapUntrustedData('REPORT_EVIDENCE', String(row.evidence_summary ?? ''), 1000);
      if (wrappedEvidence.analysis.flagged) {
        ctx.host.auditAppend?.({
          eventType: 'prompt_injection_flagged',
          guildId: String(row.guild_id),
          payload: { source: 'police_report_evidence', caseId, patterns: wrappedEvidence.analysis.matchedPatterns },
        });
      }
      const wrappedDefense =
        options.defenseText !== null ? wrapUntrustedData('APPEAL_STATEMENT', options.defenseText, 2000) : null;
      if (wrappedDefense?.analysis.flagged) {
        ctx.host.auditAppend?.({
          eventType: 'prompt_injection_flagged',
          guildId: String(row.guild_id),
          payload: { source: 'police_appeal_statement', caseId, patterns: wrappedDefense.analysis.matchedPatterns },
        });
      }

      const floorPlan = computeEscalatedSanction(String(row.severity) as 'low' | 'medium' | 'high', priorSanctionedCount, caseStatute?.id);
      const rawFloorMinutes = Math.max(
        POLICE_SANCTION_LADDER.minGuiltyDurationMinutes,
        Math.round((floorPlan.durationMs || POLICE_SANCTION_LADDER.thirdOffenseMs) / 60_000),
      );
      const floorMinutes = origDurationMinutes !== null ? Math.min(rawFloorMinutes, origDurationMinutes) : rawFloorMinutes;


      const citations = new Set<string>();
      const guildIdStr = String(row.guild_id);
      const caseChannelId = row.channel_id ? String(row.channel_id) : null;
      const caseMessageId = row.message_id ? String(row.message_id) : null;

      const wrappedContext = wrapUntrustedData(
        'PUBLIC_MESSAGE_CONTEXT',
        JSON.stringify(readAnchoredPublicMessageContext(ctx, guildIdStr, caseMessageId, { preview: true })),
        Infinity,
      );

      const outcome = await runAgentLoop<Record<string, unknown>>({
        ctx,
        guildId: guildIdStr,
        domain: 'police',
        role: 'case_adjudication',
        tools: TRIAL_ADJUDICATION_TOOLS,
        decisionTools: ['deliver_trial_verdict', 'issue_case_verdict'],
        maxTurns: 12,
        maxOutputTokens: 2400,
        maxToolOutputChars: 16_000,
        systemPrompt: reviewPrompt(wasPreTrial ? 'trial' : 'appeal', caseStatute ?? undefined),
        userPrompt: [
          `手続種別: ${wasPreTrial ? (options.isDefaultTrial ? '一審（欠席裁判）' : '一審裁判') : '控訴・再審'}`,
          `ルール: ${formatRuleNameJa(String(row.rule_id))}`,
          `重大度: ${String(row.severity)}`,
          `直近30日の有罪確定歴: ${priorSanctionedCount}件`,
          wasPreTrial
            ? `裁判前の仮拘束（逮捕）: ${arrestDetentionRow ? 'あり（逮捕ロール適用中）' : 'なし（在宅起訴）'}`
            : postTrialSentenceSanction
              ? `原判決: ${origWasIndefinite ? '終身刑（無期限）' : `刑務所 ${origDurationMinutes}分`}`
              : '',
          caseChannelId ? `チャンネルID: ${caseChannelId}` : '',
          caseMessageId ? `対象メッセージID: ${caseMessageId}` : '',
          `起訴・事案概要:\n${wrappedEvidence.block}`,
          `対象投稿IDに固定した公開前後文脈（返信元を含む。取得不能・対象なしの場合は明示。別投稿で代用しない）:\n${wrappedContext.block}`,
          wrappedDefense
            ? `当事者の弁明・異議申し立て:\n${wrappedDefense.block}`
            : '当事者の弁明: 期限内の提出なし',
        ]
          .filter(Boolean)
          .join('\n'),
        executeTool: async (name, args) => {
          switch (name) {
            case 'read_message_context':
              return {
                output: wrapUntrustedData(
                  'MESSAGE_CONTEXT',
                  JSON.stringify(
                    readAnchoredPublicMessageContext(ctx, guildIdStr,
                      typeof args.messageId === 'string' ? args.messageId : caseMessageId,
                      { before: typeof args.limit === 'number' ? Math.floor(args.limit / 2) : 5,
                        after: typeof args.limit === 'number' ? Math.ceil(args.limit / 2) : 5 }),
                  ),
                  Infinity,
                ).block,
              };
            case 'get_user_case_history':
              return {
                output: wrapUntrustedData(
                  'USER_CASE_HISTORY',
                  JSON.stringify(readUserCaseHistory(storage, guildIdStr, userId, typeof args.limit === 'number' ? args.limit : 10)),
                  4000,
                ).block,
              };
            case 'read_rule_code':
              return { output: readRuleFile(ctx.host.repoDir, args) };
            case 'search_archive': {
              const archive = ctx.services.get<ArchiveLawApi>('society/archive');
              const hits = archive
                ? archive.searchPublicMessages(guildIdStr, String(args.query ?? ''), Math.min(20, typeof args.limit === 'number' ? args.limit : 10))
                : [];
              return {
                output: wrapUntrustedData(
                  'ARCHIVE_SEARCH',
                  JSON.stringify(
                    hits.map((m) => ({
                      messageId: m.id,
                      channelId: m.channelId,
                      createdAt: new Date(m.createdAtMs).toISOString().slice(0, 19),
                      content: m.content.replace(/\s+/g, ' ').slice(0, 220),
                    })),
                  ),
                  Infinity,
                ).block,
              };
            }
            case 'deliver_trial_verdict':
            case 'issue_case_verdict':
              if (typeof args.guilty !== 'boolean') {
                return { output: { ok: false, error: 'guilty (boolean) が必要です。' } };
              }
              return { output: { ok: true, recorded: true }, done: true, result: args };
            default:
              if (isJapanLawToolName(name)) {
                const result = await executeJapanLawTool(ctx, name, args);
                return { output: result, onPresented: () => {
                  for (const citation of verifiedArticleCitations(name, result)) citations.add(citation);
                } };
              }
              return { output: { ok: false, error: `Unknown tool: ${name}` } };
          }
        },
        onNoToolCalls: (text) => parseJsonFromLlm<Record<string, unknown>>(text) ?? undefined,
      });

      const parsed = outcome.result;
      if (typeof parsed?.guilty !== 'boolean') throw new Error('Invalid verdict from adjudication agent');
      const grounds = typeof parsed.reason === 'string' ? parsed.reason.trim().slice(0, 400) : '';
      if (!caseStatute && row.rule_id === 'police/member-report' && typeof parsed.statuteId === 'string') {
        caseStatute = resolveStatuteForRuleId(parsed.statuteId);
      }
      const missingArticle = caseStatute?.sanctionGuideline.japanLawVerifyRequired && !citations.size;
      status = parsed.guilty === true && grounds && caseStatute && !missingArticle ? 'sanctioned' : 'acquitted';
      if (parsed.guilty === true && status === 'acquitted') {
        reason = !caseStatute ? '適用できる条文を確認できなかったため、無罪としました。' : missingArticle ? '根拠となる法令の条文を確認できなかったため、無罪としました。'
          : '違反と判断する理由が示されなかったため、無罪としました。';
      } else if (grounds) {
        reason = grounds;
        if (status === 'sanctioned' && citations.size) {
          const sources = [...citations].slice(0, 3).join('、');
          reason = `${grounds.slice(0, Math.max(1, 390 - sources.length))}（参照条文　${sources}）`.slice(0, 400);
        }
      }
      if (status === 'sanctioned') {
        if (postTrialSentenceSanction && !origWasIndefinite && origDurationMinutes !== null) {
          // Strict reformatio-in-peius cap on post-conviction appeal: finite sentence can NEVER worsen.
          indefiniteBanRole = false;
          const requestedMin = extractDurationMinutes(parsed);
          const minAllowed = Math.min(POLICE_SANCTION_LADDER.minGuiltyDurationMinutes, origDurationMinutes);
          recommendedDurationMinutes =
            requestedMin > 0
              ? Math.max(minAllowed, Math.min(requestedMin, origDurationMinutes))
              : origDurationMinutes;
        } else {
          indefiniteBanRole = extractIndefiniteFlag(parsed) || (floorPlan.indefinite && extractDurationMinutes(parsed) === 0);
          if (caseStatute && !caseStatute.sanctionGuideline.indefiniteEligible) {
            indefiniteBanRole = false;
          }
          if (!indefiniteBanRole) {
            recommendedDurationMinutes = extractDurationMinutes(parsed);
            // First-instance trial allows proportional sentencing down to 30m (doesn't force harsh repeat floor over judge's discretion).
            const minFloor = wasPreTrial || origWasIndefinite ? POLICE_SANCTION_LADDER.minGuiltyDurationMinutes : floorMinutes;
            if (recommendedDurationMinutes < minFloor) {
              recommendedDurationMinutes = Math.min(POLICE_SANCTION_LADDER.maxFiniteDurationMinutes, minFloor);
            }
          }
        }
      }
    } catch (error) {
      ctx.log('warn', 'Trial adjudication incomplete; preserving case for retry', {
        caseId,
        isDefaultTrial: options.isDefaultTrial,
        error: String(error),
      });
      return returnPendingForRetry();
    }
  } else {
    return returnPendingForRetry();
  }

  const now = ctx.now();
  if (caseStatute) {
    const limit = caseStatute.sanctionGuideline.maxFiniteMinutes;
    if (limit !== null) recommendedDurationMinutes = Math.min(recommendedDurationMinutes, limit);
  }
  let timeServedRelease = false;
  let effectiveFiniteDurationMs = 0;

  if (status === 'sanctioned' && !indefiniteBanRole && recommendedDurationMinutes > 0) {
    const requestedDurationMs = recommendedDurationMinutes * 60_000;
    if (wasPreTrial && arrestDetentionRow) {
      // Credit pre-trial `逮捕` detention time toward the finite `刑務所` sentence (未決勾留期間の通算).
      const detainedMs = Math.max(0, now - Number(arrestDetentionRow.created_at_ms));
      const remainingMs = requestedDurationMs - detainedMs;
      if (remainingMs <= 0) {
        timeServedRelease = true;
        effectiveFiniteDurationMs = 0;
      } else {
        effectiveFiniteDurationMs = remainingMs;
      }
    } else if (origExpiresAtMs !== null) {
      // Reformatio-in-peius clock guard on appeal: never push expiry later than original finite deadline.
      effectiveFiniteDurationMs =
        origExpiresAtMs <= now ? 0 : Math.min(requestedDurationMs, Math.max(60_000, origExpiresAtMs - now));
    } else {
      effectiveFiniteDurationMs = requestedDurationMs;
    }
  }

  const persistedDefense = options.defenseText !== null ? options.defenseText.slice(0, 2000) : null;
  storage.polityDb
    .prepare(`UPDATE law_cases SET status = ?, defense_text = COALESCE(?, defense_text), verdict_json = ?, updated_at_ms = ? WHERE case_id = ?`)
    .run(
      status,
      persistedDefense,
      JSON.stringify({
        status,
        appealed: !wasPreTrial,
        trialCompleted: true,
        statuteId: caseStatute?.id,
        defaultTrial: options.isDefaultTrial,
        arrested: Boolean(arrestDetentionRow),
        timeServedRelease,
        reason,
        recommendedDurationMinutes,
        indefiniteBanRole,
      }),
      now,
      caseId,
    );

  if (status === 'acquitted') {
    const activeSanctions = storage.polityDb
      .prepare(`SELECT sanction_id FROM law_sanctions WHERE case_id = ? AND status = 'active'`)
      .all(caseId) as Array<{ sanction_id: string }>;
    for (const s of activeSanctions) {
      await revokePoliceSanction(
        ctx,
        storage,
        s.sanction_id,
        wasPreTrial ? `Case ${caseId} acquitted at trial` : `Case ${caseId} acquitted on appeal`,
      );
    }
  } else if (status === 'sanctioned' && (indefiniteBanRole || recommendedDurationMinutes > 0)) {
    // End any pre-trial `逮捕` or superseded sanction rows for this case before executing the final sentence.
    const priorForCase = storage.polityDb
      .prepare(`SELECT sanction_id, role_id FROM law_sanctions WHERE case_id = ? AND status = 'active'`)
      .all(caseId) as Array<{ sanction_id: string; role_id: string | null }>;
    storage.polityDb
      .prepare(`UPDATE law_sanctions SET status = 'expired', updated_at_ms = ? WHERE case_id = ? AND status = 'active'`)
      .run(now, caseId);

    if (indefiniteBanRole || effectiveFiniteDurationMs > 0) {
      const appliedSanction = await applyPoliceSanction(ctx, storage, {
        guildId: String(row.guild_id),
        caseId,
        targetUserId: userId,
        kind: 'role',
        sanctionTier: indefiniteBanRole ? 'ban' : 'mute',
        indefinite: indefiniteBanRole,
        durationMs: indefiniteBanRole ? 0 : effectiveFiniteDurationMs,
        reason,
      });

      const client = getReadyDiscordClient(ctx);
      if (client) {
        for (const old of priorForCase) {
          if (old.role_id && old.role_id !== appliedSanction.roleId) {
            await reconcileDiscordSanctionOnClear(
              client,
              storage,
              String(row.guild_id),
              userId,
              old.role_id,
              now,
              wasPreTrial ? 'Transitioned from pre-trial arrest to trial sentence' : 'Superseded by appeal verdict sanction tier',
            );
          }
        }
      }

      if (indefiniteBanRole) {
        const thRef = storage.getLawKv<{ threadId?: string }>('police', `police_court_thread:${caseId}`);
        const thUrl = thRef?.threadId
          ? `https://discord.com/channels/${encodeURIComponent(String(row.guild_id))}/${encodeURIComponent(thRef.threadId)}`
          : null;
        await notifySevereSanctionToObservers(ctx, String(row.guild_id), {
          caseId,
          targetUserId: userId,
          ruleId: String(row.rule_id),
          reason,
          courtThreadUrl: thUrl,
        });
      }
    } else if (priorForCase.length > 0) {
      // Pre-trial detention already covered the sentence (or original sentence expired during appeal): release & restore roles!
      const client = getReadyDiscordClient(ctx);
      if (client) {
        for (const old of priorForCase) {
          if (old.role_id) {
            await reconcileDiscordSanctionOnClear(
              client,
              storage,
              String(row.guild_id),
              userId,
              old.role_id,
              now,
              timeServedRelease
                ? 'Sentence served via pre-trial arrest credit; releasing and restoring roles'
                : 'Original finite sentence already expired during appeal',
            );
          }
        }
      }
    }
  }

  ctx.host.auditAppend?.({
    eventType: 'rule_case_adjudicated',
    guildId: String(row.guild_id),
    payload: {
      caseId,
      status,
      wasPreTrial,
      isDefaultTrial: options.isDefaultTrial,
      recommendedDurationMinutes,
      indefiniteBanRole,
      timeServedRelease,
    },
  });
  syncPoliceCaseToWeb(ctx, storage, caseId);

  const adjudicatedCase: PoliceCase = {
    caseId,
    guildId: String(row.guild_id),
    ruleId: String(row.rule_id),
    targetUserId: userId,
    channelId: row.channel_id ? String(row.channel_id) : null,
    messageId: row.message_id ? String(row.message_id) : null,
    status,
    severity: String(row.severity) as PoliceCase['severity'],
    evidenceSummary: String(row.evidence_summary),
    defenseText: persistedDefense ?? (row.defense_text ? String(row.defense_text) : null),
    verdictReason: reason,
  };
  const verdictThreadUrl = await syncPoliceCaseCourtThread(ctx, storage, adjudicatedCase, {
    appealed: !wasPreTrial,
    trialCompleted: true,
    defaultTrial: options.isDefaultTrial,
    arrested: Boolean(arrestDetentionRow),
    timeServedRelease,
    recommendedDurationMinutes:
      !indefiniteBanRole && effectiveFiniteDurationMs > 0
        ? Math.max(1, Math.round(effectiveFiniteDurationMs / 60_000))
        : recommendedDurationMinutes,
    recommendedIndefinite: indefiniteBanRole,
  });

  // On automatic 24h default trial, DM the defendant with the verdict (and appeal path if convicted) unless dry-run.
  if ((options.isDefaultTrial || options.scheduledRetry) && !resolvePoliceDryRun()) {
    const client = getReadyDiscordClient(ctx);
    if (client && client.users?.fetch) {
      const user = await client.users.fetch(userId).catch(() => null);
      if (user) {
        const ruleLabel = formatRuleNameJa(String(row.rule_id));
        const dmText =
          status === 'acquitted'
            ? `**判決: 無罪（解除）**（${ruleLabel}）\n審理が完了しました。\n理由: ${reason}`
            : [
                `**判決: 有罪確定**（${ruleLabel}）`,
                timeServedRelease
                  ? '処分: 仮拘束時間を含め刑期満了（解除済み）'
                  : indefiniteBanRole
                    ? `処分: ${formatSanctionMeasureJa({ tier: 'ban', indefinite: true })}`
                    : `処分: ${formatSanctionMeasureJa({ tier: 'mute', durationMs: effectiveFiniteDurationMs })}`,
                `理由: ${reason}`,
                '',
                ...(options.isDefaultTrial ? ['不服がある場合は、下のボタンかこの DM への返信から1回限り再審を申し立てできます（元の処分より重くなりません）。'] : []),
              ].join('\n');
        const dmBtns: ButtonBuilder[] = [];
        if (verdictThreadUrl) {
          dmBtns.push(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('裁判スレッドを見る').setURL(verdictThreadUrl));
        }
        if (status === 'sanctioned' && options.isDefaultTrial) {
          dmBtns.unshift(
            new ButtonBuilder()
            .setCustomId(`polity:court:appeal:${String(row.guild_id)}:${caseId}`)
              .setLabel('異議申し立て')
              .setStyle(ButtonStyle.Primary),
          );
        }
        await user
          .send({
            content: dmText.slice(0, 1950),
            ...(dmBtns.length > 0 ? { components: [new ActionRowBuilder<ButtonBuilder>().addComponents(...dmBtns)] } : {}),
          })
          .catch(() => {});
      }
    }
  }

  return adjudicatedCase;
}

export async function adjudicatePrivateDefense(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  caseId: string,
  userId: string,
  defenseText: string,
): Promise<PoliceCase | null> {
  return runCaseTrialAdjudication(ctx, storage, caseId, userId, {
    defenseText,
    isDefaultTrial: false,
  });
}

export function getPoliceCaseStats(storage: PolityStorage, guildId: string): PoliceRuleStat[] {
  return storage.polityDb
    .prepare(`SELECT rule_id AS ruleId, status, COUNT(*) AS count FROM law_cases WHERE guild_id = ? GROUP BY rule_id, status`)
    .all(guildId) as PoliceRuleStat[];
}
