import { TRIAL_DEFENSE_WINDOW_MS, detentionReason, detentionFields, readRuleFile, reviewPrompt, ruleFileParameters } from './procedure.js';
import { INITIAL_SERVER_STATUTES } from './statutes.js';
import { resolvePoliceDryRun } from '../../config.js';
import { INITIAL_CONSTITUTION } from '../../constitution/charter.js';
import type { AiToolDefinition, LawExecutionContext } from '../../constitution/types.js';
import { detectPromptInjection, wrapUntrustedData } from '../../host/physics/prompt-guard.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import { runAgentLoop } from '../shared/agent-loop.js';
import { getReadyDiscordClient, isPublicTextChannel } from '../shared/discord.js';
import { readPublicMessageContext, readUserCaseHistory } from '../shared/investigate-tools.js';
import { executeJapanLawTool, isJapanLawToolName, JAPAN_LAW_TOOLS } from '../shared/japan-law-tools.js';
import { formatRuleNameJa } from '../shared/polity-utils.js';
import type { ArchiveLawApi, ArchivedPublicMessage } from '../society/archive/api.js';
import type { PolicePatrolResult } from './api.js';
import { applyPoliceSanction, filePoliceCase } from './cases.js';
import { formatSanctionMeasureJa } from './roles-sync.js';
import { scanRealtimeRiskSignals } from './signals.js';

/**
 * Investigative Quiet Patrol Agent (`laws/police/patrol.ts`).
 *
 * Runs as a real investigative Agent Loop (`runAgentLoop`) with read-only context tools:
 * - $0 skip when fewer than `patrolMinNewMessages` new substantive public messages arrived.
 * - Inspects surrounding channel conversation (`read_message_context`), target's prior offense history
 *   (`get_user_case_history`), and live rule code (`read_police_rules`) BEFORE deciding whether to act.
 * - Refers cases to court and can request temporary detention when needed.
 */

const MAX_PATROL_TURNS = 24;
const MAX_PATROL_CASES = 3;
const PATROL_USER_DEDUP_WINDOW_MS = 30 * 60_000;

// The patrol can refer only to statutes that permit prosecution without a prior nudge.
export const PATROL_RULE_IDS = INITIAL_SERVER_STATUTES
  .filter((s) => s.enforcementPosture === 'punitive')
  .flatMap((s) => [`police/${s.id}`, ...s.detectorRuleIds.filter((id) => id.startsWith('police/patrol-'))]);

export const PATROL_TOOLS: readonly AiToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'read_message_context',
      description: '公開チャンネルで対象発言の前後の会話を読む。',
      parameters: {
        type: 'object',
        properties: {
          messageId: { type: 'string', description: '確認したい発言の messageId' },
          limit: { type: 'integer', description: '前後合計の取得件数（最大30）' },
        },
        required: ['messageId'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_user_case_history',
      description: '対象ユーザーの直近の処分・違反履歴を確認し、偶発的な発言か常習的荒らしかを把握する。',
      parameters: {
        type: 'object',
        properties: { userId: { type: 'string' } },
        required: ['userId'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_police_rules',
      description: '現行の条文・手続・検知コード・解説を読む。',
      parameters: ruleFileParameters,
    },
  },
  ...JAPAN_LAW_TOOLS,
  {
    type: 'function',
    function: {
      name: 'file_patrol_violation',
      description: '巡回対象の投稿を1件、裁判へ送る。',
      parameters: {
        type: 'object',
        properties: {
          messageId: { type: 'string', description: '対象メッセージの実在する messageId（入力一覧に存在するもののみ）' },
          ruleId: {
            type: 'string',
            enum: PATROL_RULE_IDS,
          },
          severity: { type: 'string', enum: ['low', 'medium', 'high'] },
          ...detentionFields,
          reason: { type: 'string', description: '公開用の理由（該当条文と事実、120文字以内）' },
        },
        required: ['messageId', 'ruleId', 'severity', 'reason'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'finish_patrol',
      description: '巡回パトロールを終了する。通常の会話だけで問題がなければ、他のツールを呼ばず即座にこれを呼ぶ。',
      parameters: {
        type: 'object',
        properties: { summary: { type: 'string', description: '簡潔な結果要約（1文・80文字以内）' } },
        required: ['summary'],
      },
    },
  },
];

let patrolInFlight = false;

export async function runPolicePatrol(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  guildId: string,
  options: { readonly force?: boolean } = {},
): Promise<PolicePatrolResult> {
  if (patrolInFlight) {
    return { ran: false, skippedReason: 'in_flight', scannedMessages: 0, casesFiled: 0, actionsTaken: 0, summary: 'パトロール実行中' };
  }
  if (!ctx.host.canonicalAi) {
    return { ran: false, skippedReason: 'no_ai', scannedMessages: 0, casesFiled: 0, actionsTaken: 0, summary: 'AI未接続' };
  }
  const archive = ctx.services.get<ArchiveLawApi>('society/archive');
  if (!archive) {
    return { ran: false, skippedReason: 'no_archive', scannedMessages: 0, casesFiled: 0, actionsTaken: 0, summary: 'アーカイブ未接続' };
  }

  patrolInFlight = true;
  try {
    const now = ctx.now();
    const cursorKey = `patrol_last_cursor_ms:${guildId}`;
    const storedCursor = storage.getLawKv<number>('police', cursorKey) ?? 0;
    const sinceMs = storedCursor > 0 ? storedCursor : Math.max(0, now - INITIAL_CONSTITUTION.patrolIntervalMs);

    const rawRecent = archive.getRecentPublicMessages(guildId, {
      sinceMs,
      limit: 80,
      excludeBots: true,
    });
    const recent = rawRecent.filter((m) => m.createdAtMs >= sinceMs && m.content.trim().length >= 4);
    const minNew = options.force ? 1 : INITIAL_CONSTITUTION.patrolMinNewMessages;
    if (recent.length < minNew) {
      return {
        ran: false,
        skippedReason: 'insufficient_new_messages',
        scannedMessages: recent.length,
        casesFiled: 0,
        actionsTaken: 0,
        summary: `新着公開発言 ${recent.length}件（閾値 ${minNew}件未満のためスキップ）`,
      };
    }

    const msgById = new Map<string, ArchivedPublicMessage>();
    let maxMsgTs = sinceMs;
    for (const m of recent) {
      msgById.set(m.id, m);
      if (m.createdAtMs > maxMsgTs) maxMsgTs = m.createdAtMs;
    }

    const client = getReadyDiscordClient(ctx);
    const guild = client ? await client.guilds.fetch(guildId).catch(() => null) : null;
    if (guild && typeof guild.channels?.fetch === 'function') {
      await guild.channels.fetch().catch(() => null);
    }

    const chNameById = new Map<string, string>();
    if (guild && typeof guild.channels?.cache?.values === 'function') {
      for (const ch of guild.channels.cache.values()) {
        if (isPublicTextChannel(ch, guild)) chNameById.set(ch.id, ch.name);
      }
    }

    const formattedMsgs = recent
      .slice(-60)
      .map((m) => {
        const inj = detectPromptInjection(m.content);
        const sig = scanRealtimeRiskSignals({ channelId: m.channelId, content: m.content });
        const tags: string[] = [];
        if (inj.flagged) tags.push(`インジェクション候補:${inj.matchedPatterns.join(',')}`);
        if (sig && sig.signalKind !== 'ai-injection') tags.push(`シグナル:${sig.signalKind}`);
        const flagTag = tags.length > 0 ? ` [検知候補:${tags.join(' / ')}]` : '';
        return `[msgId=${m.id} ch=${chNameById.get(m.channelId) ?? m.channelId} author=${m.authorId}]${flagTag} ${m.content.replace(/\s+/g, ' ').slice(0, 220)}`;
      })
      .join('\n');
    const wrappedMsgs = wrapUntrustedData('RECENT_PUBLIC_MESSAGES', formattedMsgs, 9000);

    let casesFiled = 0;
    let summary = 'パトロール異常なし（介入不要）。';

    const outcome = await runAgentLoop<string>({
      ctx,
      guildId,
      domain: 'police',
      role: 'periodic_patrol',
      tools: PATROL_TOOLS,
      maxTurns: MAX_PATROL_TURNS,
      maxOutputTokens: 3000,
      maxToolOutputChars: 6000,
      systemPrompt: reviewPrompt('patrol'),
      userPrompt: `直近の公開発言 ${recent.length} 件を巡回してください。\n【新着公開発言】\n${wrappedMsgs.block}`,
      executeTool: async (name, args) => {
        switch (name) {
          case 'read_message_context': {
            const messageId = String(args.messageId ?? '').trim();
            const msg = msgById.get(messageId);
            const around = readPublicMessageContext(ctx, guildId, {
              channelId: msg?.channelId ?? null,
              messageId: messageId || null,
              limit: typeof args.limit === 'number' ? args.limit : 16,
            });
            return { output: wrapUntrustedData('MESSAGE_CONTEXT', JSON.stringify(around), 5000).block };
          }
          case 'get_user_case_history': {
            const userId = String(args.userId ?? '').trim();
            if (!userId) return { output: { ok: false, error: 'userId が必要です' } };
            return { output: wrapUntrustedData('USER_CASE_HISTORY', JSON.stringify(readUserCaseHistory(storage, guildId, userId, 10)), 4000).block };
          }
          case 'read_police_rules':
            return { output: readRuleFile(ctx.host.repoDir, args) };
          case 'file_patrol_violation': {
            if (casesFiled >= MAX_PATROL_CASES) {
              return { output: { ok: false, error: `1回のパトロール案件上限（${MAX_PATROL_CASES}件）に達しました` } };
            }
            const messageId = String(args.messageId ?? '').trim();
            const msg = msgById.get(messageId);
            if (!msg) {
              return { output: { ok: false, error: '指定された messageId が今回の巡回対象に存在しません' } };
            }
            const dupMsg = storage.polityDb
              .prepare(`SELECT case_id FROM law_cases WHERE guild_id = ? AND message_id = ? LIMIT 1`)
              .get(guildId, messageId) as { case_id?: string } | undefined;
            const dupUser = storage.polityDb
              .prepare(
                `SELECT case_id FROM law_cases
                 WHERE guild_id = ? AND target_user_id = ? AND status IN ('sanctioned', 'awaiting_defense', 'adjudicating') AND created_at_ms >= ?
                 LIMIT 1`,
              )
              .get(guildId, msg.authorId, now - PATROL_USER_DEDUP_WINDOW_MS) as { case_id?: string } | undefined;
            if (dupMsg?.case_id || dupUser?.case_id) {
              return { output: { ok: false, error: '既に案件化済みまたは審理中のため重複起票しません' } };
            }

            const ruleId = String(args.ruleId ?? '').trim();
            if (!PATROL_RULE_IDS.includes(ruleId)) {
              return { output: { ok: false, error: '巡回で起訴できる現行条文を指定してください。' } };
            }
            const severity: 'low' | 'medium' | 'high' =
              args.severity === 'high' || args.severity === 'low' ? args.severity : 'medium';
            const reasonText = String(args.reason ?? 'パトロール検知').trim().slice(0, 220);
            const arrestReason = detentionReason(args.arrestNeeded, ruleId, args.arrestCriterionIndex, args.arrestEvidence, msg.content);
            const arrestNeeded = Boolean(arrestReason);

            // Only delete the message immediately before trial when arrest is necessary to stop ongoing harm (and not in dry-run).
            if (arrestNeeded && !resolvePoliceDryRun() && guild && guild.channels?.cache && isPublicTextChannel(guild.channels.cache.get(msg.channelId), guild)) {
              const ch = guild.channels.cache.get(msg.channelId);
              if (ch && ch.isTextBased() && 'messages' in ch) {
                const rawDiscordMsg = await ch.messages.fetch(messageId).catch(() => null);
                await rawDiscordMsg?.delete().catch(() => {});
              }
            }

            const filed = await filePoliceCase(ctx, storage, {
              guildId,
              ruleId,
              targetUserId: msg.authorId,
              channelId: msg.channelId,
              messageId,
              severity,
              evidenceSummary: `${reasonText}\n対象発言: ${msg.content.trim().slice(0, 500)}`.slice(0, 950),
              initialStatus: 'awaiting_defense',
              initialVerdictReason: reasonText,
              arrested: arrestNeeded,
              arrestReason,
              arrestCriterionIndex: Number.isSafeInteger(args.arrestCriterionIndex) ? Number(args.arrestCriterionIndex) : undefined,
              arrestEvidence: typeof args.arrestEvidence === 'string' ? args.arrestEvidence.trim().slice(0, 300) : undefined,
              arrestObservedText: msg.content,
              defenseDeadlineMs: now + TRIAL_DEFENSE_WINDOW_MS,
            });
            if (arrestNeeded) {
              await applyPoliceSanction(ctx, storage, {
                guildId,
                caseId: filed.caseId,
                targetUserId: msg.authorId,
                kind: 'role',
                sanctionTier: 'arrest',
                durationMs: TRIAL_DEFENSE_WINDOW_MS,
                reason: (arrestReason || reasonText).slice(0, 200),
              });
            }
            casesFiled += 1;
            return {
              output: {
                ok: true,
                caseId: filed.caseId,
                indicted: true,
                arrested: arrestNeeded,
                status: 'awaiting_defense',
              },
            };
          }
          case 'finish_patrol': {
            const s = String(args.summary ?? summary).slice(0, 400);
            return { output: { ok: true }, done: true, result: s };
          }
          default:
            if (isJapanLawToolName(name)) {
              return { output: await executeJapanLawTool(ctx, name, args) };
            }
            return { output: { ok: false, error: `Unknown tool: ${name}` } };
        }
      },
      onNoToolCalls: (text) => (text.trim() ? text.trim().slice(0, 400) : summary),
    });

    if (outcome.result) summary = outcome.result;
    storage.setLawKv('police', cursorKey, maxMsgTs + 1, now);
    if (casesFiled > 0) {
      ctx.host.auditAppend?.({
        eventType: 'police_patrol_completed',
        guildId,
        payload: { scannedMessages: recent.length, casesFiled, summary: summary.slice(0, 240) },
      });
    }
    return {
      ran: true,
      scannedMessages: recent.length,
      casesFiled,
      actionsTaken: casesFiled,
      summary,
    };
  } finally {
    patrolInFlight = false;
  }
}
