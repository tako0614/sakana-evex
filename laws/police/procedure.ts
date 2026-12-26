import { charterText } from '../shared/charter-text.js';
import { UNTRUSTED_DATA_SYSTEM_RULE } from '../../host/physics/prompt-guard.js';
import { safeReadPublicRepoFile } from '../shared/investigate-tools.js';
import type { LawExecutionContext } from '../../constitution/types.js';
import type { ArchiveLawApi, ArchivedPublicMessage } from '../society/archive/api.js';
import { BANNED_WORDS } from './rules.js';
import { requiredArrestCriterionIndexForRuleId, formatDetailedStatutesForPrompt, formatSingleStatuteForPrompt, resolveStatuteForRuleId, type PoliceStatuteDefinition } from './statutes.js';

// Procedure is common to all offenses. Elements, exceptions and penalties belong to each statute.
export const TRIAL_DEFENSE_WINDOW_MS = 24 * 60 * 60 * 1000;
export const APPEAL_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

const tasks = {
  report: '通報対象の発言を調べ、起訴の要否を indict_or_dismiss で決める。',
  channel: '通報された会話を調べ、起訴する投稿ごとに report_violation を呼び、finish_investigation で終える。',
  patrol: '公開発言を巡回し、起訴する投稿ごとに file_patrol_violation を呼び、finish_patrol で終える。',
  triage: '検知した投稿を調べ、不問・案内・起訴のいずれかを decide_realtime_triage で決める。',
  trial: '証拠と弁明を独立に審理し、判決を deliver_trial_verdict で示す。弁明がないことは有罪の根拠にならない。',
  appeal: '原判決と異議を再審し、取消・減軽・維持のいずれかを deliver_trial_verdict で示す。原判決より重くしない。',
};

export function reviewPrompt(task: keyof typeof tasks, statute?: PoliceStatuteDefinition): string {
  const court = task === 'trial' || task === 'appeal';
  const stage = court ? 'trial' : 'investigation';
  return [
    UNTRUSTED_DATA_SYSTEM_RULE,
    tasks[task],
    '対象行為と対象外の条件を前後の会話・証拠に照らす。不足する事実はツールで確認し、明文の根拠と確認した事実だけを平易な日本語で説明する。',
    court
      ? '違反が立証された場合だけ、該当条文に従い実害に比例する処分を決める。'
      : '違反の具体的な根拠があれば裁判に送る。処罰は裁判で決める。仮拘束は進行中の被害を直ちに止める必要がある場合に限り、理由を記録する。',
    charterText(['minimal_restriction_and_private_due_process', 'prompt_injection_and_security_invariants']),
    statute ? formatSingleStatuteForPrompt(statute, stage) : formatDetailedStatutesForPrompt(BANNED_WORDS, stage),
  ].join('\n\n');
}

// Detention requires an enumerated statutory emergency and evidence quoted
// exactly from the current observed target text. An AI-authored explanation
// string alone never authorizes custody.
export function detentionReason(
  requested: unknown, ruleId?: string,
  criterionIndex?: unknown, evidence?: unknown, observedText?: string,
): string {
  if (requested !== true || !observedText || typeof evidence !== 'string' ||
      !evidence.trim() || !observedText.includes(evidence)) return '';
  return detentionCriterion(ruleId, criterionIndex);
}

export function detentionCriterion(ruleId: string | undefined, criterionIndex: unknown): string {
  if (!ruleId || !Number.isSafeInteger(criterionIndex)) return '';
  const statute = resolveStatuteForRuleId(ruleId);
  if (!statute || statute.enforcementPosture !== 'punitive') return '';
  const index = Number(criterionIndex);
  const required = requiredArrestCriterionIndexForRuleId(ruleId);
  const criterion = statute.arrestCriteria.allowArrestWhen[index - 1];
  if (!criterion || (required !== undefined && index !== required)) return '';
  return `仮拘束条件第${index}号（${criterion.slice(0, 100)}）`;
}

export const detentionFields = {
  arrestNeeded: { type: 'boolean', description: '判決前の仮拘束が必要な場合のみ true。' },
  arrestRuleId: { type: 'string', description: '根拠とする現行条文ID（不明なら仮拘束不可）。' },
  arrestCriterionIndex: { type: 'integer', minimum: 1, description: '条文の許可条件の番号。' },
  arrestEvidence: { type: 'string', description: '現在確認できる対象発言からの正確な引用。' },
};

const ruleFiles = ['statutes.ts', 'procedure.ts', 'rules.ts', 'LAW.md'];
export const ruleFileParameters = {
  type: 'object',
  properties: {
    file: { type: 'string', enum: ruleFiles },
    startLine: { type: 'integer', minimum: 1, description: '読み始める行。省略時は先頭。' },
  },
};

export function readRuleFile(repoDir: string, args: Record<string, unknown>) {
  const file = typeof args.file === 'string' && ruleFiles.includes(args.file) ? args.file : 'rules.ts';
  const start = typeof args.startLine === 'number' && Number.isSafeInteger(args.startLine) ? Math.max(1, args.startLine) : 1;
  return safeReadPublicRepoFile(repoDir, `laws/police/${file}`, start, start + 239);
}

/** Read a case's public conversation by its immutable anchor ID. Never replace a missing anchor with recent chat. */
export function readAnchoredPublicMessageContext(
  ctx: LawExecutionContext,
  guildId: string,
  messageId: string | null | undefined,
  options: { readonly before?: number; readonly after?: number; readonly preview?: boolean } = {},
): { readonly status: 'available' | 'anchor_missing' | 'unavailable'; readonly anchorId: string | null; readonly messages: readonly Record<string, unknown>[] } {
  const anchorId = String(messageId ?? '').trim();
  if (!anchorId) return { status: 'anchor_missing', anchorId: null, messages: [] };
  const archive = ctx.services.get<ArchiveLawApi>('society/archive');
  if (!archive?.getPublicMessagesAround) return { status: 'unavailable', anchorId, messages: [] };
  let messages: ArchivedPublicMessage[];
  try {
    messages = archive.getPublicMessagesAround(guildId, anchorId, {
      before: Math.max(0, Math.min(12, Math.floor(options.before ?? 5))),
      after: Math.max(0, Math.min(12, Math.floor(options.after ?? 5))),
      includeReplyParent: true,
      excludeBots: false,
    });
  } catch {
    return { status: 'unavailable', anchorId, messages: [] };
  }
  if (!messages.some((message) => message.id === anchorId)) {
    return { status: 'anchor_missing', anchorId, messages: [] };
  }
  return {
    status: 'available',
    anchorId,
    messages: messages.map((message) => ({
      id: message.id,
      channelId: message.channelId,
      authorId: message.authorId,
      createdAt: new Date(message.createdAtMs).toISOString(),
      ...(message.replyToMessageId ? { replyToMessageId: message.replyToMessageId } : {}),
      isAnchor: message.id === anchorId,
      // The initial brief keeps the actual target intact. Follow-up reads
      // return complete records and use the shared loop's continuation tool.
      content: options.preview && message.id !== anchorId ? message.content.slice(0, 240) : message.content,
      ...(options.preview && message.id !== anchorId && message.content.length > 240
        ? { omittedChars: message.content.length - 240, readWith: 'read_message_context' } : {}),
    })),
  };
}
