import { charterText } from '../shared/charter-text.js';
import { randomUUID } from 'node:crypto';
import { INITIAL_CONSTITUTION } from '../../constitution/charter.js';
import type { AiToolDefinition, LawExecutionContext } from '../../constitution/types.js';
import { UNTRUSTED_DATA_SYSTEM_RULE, wrapUntrustedData } from '../../host/physics/prompt-guard.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import type { SandboxDevCheckName } from '../../host/watchdog/dev-env.js';
import { ProposalSandboxSession, type SandboxVerifyCommand } from '../../host/watchdog/sandbox.js';
import { runAgentLoop } from '../shared/agent-loop.js';
import { getReadyDiscordClient } from '../shared/discord.js';
import type { AmendmentPlan, GovernanceActionRecord, ProposalRecord } from './api.js';
import { SANDBOX_CODING_TOOLS, proposalTextFields } from './legislator.js';
import { createPlannerToolExecutor, PLANNER_TOOLS } from './planner-tools.js';
import {
  evaluateAndFinalizeSandboxSubmission,
  MAX_PROPOSAL_SUBMIT_ATTEMPTS,
  persistRejectedDraftSnapshot,
  type RejectedDraftSnapshot,
} from './submission-gate.js';

export interface PlannerOutput {
  readonly summary: string;
  readonly actions: GovernanceActionRecord[];
  readonly amendmentPlans: AmendmentPlan[];
  readonly proposals: ProposalRecord[];
}

// Runaway infinite-loop fuse only (physical daily AI budget is the real economic brake)
const MAX_PARLIAMENT_TURNS = 500;

const PARLIAMENT_UNIFIED_TOOLS: readonly AiToolDefinition[] = [
  ...PLANNER_TOOLS,
  ...SANDBOX_CODING_TOOLS,
  {
    type: 'function',
    function: {
      name: 'submit_proposal',
      description: '編集・検証済みパッチを提出する（テスト → 独立法案評価 → Jev 市民開票が即座に走り、差し戻し理由が返るため同環境で修正再提出できる）。タイトルと要約は必ず一般メンバーが一目で分かる平易な日本語にすること。',
      parameters: {
        type: 'object',
        properties: {
          ...proposalTextFields,
          evidenceSummary: { type: 'string', description: '根拠資料・議論・申立ての要点。確認できた資料と未確認の範囲を分ける。' },
          deliberationId: { type: 'string' },
          petitionId: { type: 'string' },
        },
        required: ['title', 'summary'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'reset_sandbox',
      description: '未提出の編集を破棄してクリーンな状態に戻す。',
      parameters: { type: 'object', properties: {} },
    },
  },
];

/**
 * Unified Autonomous Parliament Agent (`laws/governance/planner.ts`).
 *
 * Pure Agent Loop (`runAgentLoop`) with full legislative separation-of-powers toolset:
 *   - Survey tools: guild state, chronicle, citizen contexts {C(u)}, archive, `#話し合い` deliberations, `#裁判所` rulings.
 *   - Direct sandbox coding & live submission tools: edit/write/test/verify and call `submit_proposal`
 *     directly in the SAME thought loop — receiving live Court & Design X Jev Ballot feedback and refining if needed!
 *   - `queue_amendment` remains available when a Tier 1 patch triggers an immediate slot switch and additional
 *     follow-up amendments should continue cleanly on the next slot.
 */
export async function runGovernancePlanner(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  guildId: string,
  reason: string,
  options: { readonly verifyCommand?: SandboxVerifyCommand } = {},
): Promise<PlannerOutput> {
  const actions: GovernanceActionRecord[] = [];
  const amendmentPlans: AmendmentPlan[] = [];
  const proposals: ProposalRecord[] = [];
  let summary = '今回は新しい改正案を出さず、現行ルールのままにしました。';

  const client = getReadyDiscordClient(ctx);
  const guild = client ? await client.guilds.fetch(guildId).catch(() => null) : null;
  if (guild) {
    await guild.channels.fetch().catch(() => null);
    await guild.roles.fetch().catch(() => null);
  }

  const executeSurveyTool = createPlannerToolExecutor({ ctx, storage, guildId, guild, reason, actions, amendmentPlans });

  // Lazily create a sandbox worktree only if the Parliament Agent decides to edit/test code directly
  let activeSession: ProposalSandboxSession | null = null;
  let activeProposalId = '';
  let submitAttemptsOnCurrent = 0;
  let lastRejected: RejectedDraftSnapshot | null = null;
  let enactedSlotSwitch = false;

  const ensureSandbox = (): ProposalSandboxSession => {
    if (!activeSession) {
      activeProposalId = `p-${ctx.now()}-${randomUUID().slice(0, 6)}`;
      submitAttemptsOnCurrent = 0;
      lastRejected = null;
      activeSession = new ProposalSandboxSession({
        repoDir: ctx.host.repoDir,
        baseCommit: ctx.host.activeCommit,
        proposalId: activeProposalId,
      });
    }
    return activeSession;
  };

  const closeSandbox = (): void => {
    if (activeSession) {
      activeSession.close();
      activeSession = null;
      activeProposalId = '';
      submitAttemptsOnCurrent = 0;
    }
  };

  const savedPolicy = storage.getLawKv<{ direction?: string; updatedAtMs?: number }>('governance', `policy_direction:${guildId}`);
  const currentDirectionText = savedPolicy?.direction?.trim() || '未策定';

  const plannerSpec = {
    ...INITIAL_CONSTITUTION.canonicalLawModel,
    reasoningEffort:
      INITIAL_CONSTITUTION.canonicalLawModel.provider === 'openai'
        ? ('high' as const)
        : INITIAL_CONSTITUTION.canonicalLawModel.reasoningEffort,
  };

  try {
    // Put the current institutional state in the first request, including
    // unresolved rulings even on cycles where no member raised a new issue.
    const overview = await Promise.all(['inspect_state', 'inspect_legal_landscape'].map(async name => {
      try {
        const result = await executeSurveyTool(name, {});
        return result.length <= 12_000 ? result : `${name} は長いため、ツールで取得してください。`;
      } catch {
        return `${name} の取得に失敗しました。必要な資料は再取得してください。`;
      }
    }));
    const outcome = await runAgentLoop<string>({
      ctx,
      spec: plannerSpec,
      guildId,
      domain: 'governance',
      role: 'periodic_governance_planner',
      tools: PARLIAMENT_UNIFIED_TOOLS,
      maxTurns: MAX_PARLIAMENT_TURNS,
      maxOutputTokens: 10_000,
      maxToolOutputChars: 11_000,
      systemPrompt: [
        UNTRUSTED_DATA_SYSTEM_RULE,
        'コミュニティに必要なルールと機能を見直す。制度の概要を踏まえ、必要な根拠を白書・市民の方針・元の会話から確認する。',
        '未是正の違憲判決を優先する。直近の要望に表れない基本的な法の不足も調べ、現行制度で解決できない問題と変更の影響を示す。',
        '意見が分かれる場合は open_public_deliberation で議論する。既存議案の重複や、要望・是正に基づかない内部保守だけの提案は避ける。',
        'ルールは laws/police/statutes.ts の公開文と判断基準を揃え、対象と対象外を検証する。日本の法令は原文を確認する。',
        '改正が必要なら実装し、git_diff と run_verify で確認して submit_proposal に進む。基本方針の変更は set_policy_direction に記録する。変更不要なら finish_cycle で理由を示す。',
        charterText(),
      ].join('\n\n'),
      userPrompt: [wrapUntrustedData('DELIBERATION_CONTEXT', `審議のきっかけ　${reason}\n現在の基本方針　${currentDirectionText}`, 4000).block, ...overview].join('\n\n'),
      executeTool: async (name, args) => {
        if (name === 'finish_cycle') {
          const finalSummary = String(args.summary ?? summary).slice(0, 800);
          return { output: { ok: true }, done: true, result: finalSummary };
        }

        // Sandbox coding & live submission tools
        if (name === 'list_files') {
          const s = activeSession;
          if (s) return { output: { files: s.listFiles(typeof args.dir === 'string' ? args.dir : '.') } };
          const rawOut = await executeSurveyTool('list_repo_files', args);
          return { output: rawOut };
        }
        if (name === 'read_file') {
          if (activeSession) {
            return {
              output: activeSession.readFile(
                String(args.path ?? ''),
                typeof args.startLine === 'number' ? args.startLine : 1,
                typeof args.endLine === 'number' ? args.endLine : 300,
              ),
            };
          }
          const rawOut = await executeSurveyTool('read_code', args);
          return { output: rawOut };
        }
        if (name === 'search_code') {
          const s = ensureSandbox();
          return { output: s.searchCode(String(args.query ?? ''), typeof args.dir === 'string' ? args.dir : '.') };
        }
        if (name === 'edit_file') {
          if (enactedSlotSwitch) {
            return {
              output: {
                ok: false,
                error: '既に Tier 1 改正が即時発効しスロット切替待機中です。追加改正は queue_amendment で次スロットへ引き継いでください。',
              },
            };
          }
          const s = ensureSandbox();
          return {
            output: s.editFile(
              String(args.path ?? ''),
              String(args.target ?? ''),
              String(args.replacement ?? ''),
              Boolean(args.replaceAll),
            ),
          };
        }
        if (name === 'write_file') {
          if (enactedSlotSwitch) {
            return {
              output: {
                ok: false,
                error: '既に Tier 1 改正が即時発効しスロット切替待機中です。追加改正は queue_amendment で次スロットへ引き継いでください。',
              },
            };
          }
          const s = ensureSandbox();
          return { output: s.writeFile(String(args.path ?? ''), String(args.content ?? '')) };
        }
        if (name === 'delete_file') {
          if (enactedSlotSwitch) {
            return {
              output: {
                ok: false,
                error: '既に Tier 1 改正が即時発効しスロット切替待機中です。追加改正は queue_amendment で次スロットへ引き継いでください。',
              },
            };
          }
          const s = ensureSandbox();
          return { output: s.deleteFile(String(args.path ?? '')) };
        }
        if (name === 'git_diff') {
          if (!activeSession) return { output: { changedFiles: [], diffText: '', note: 'まだ編集はありません。' } };
          return { output: activeSession.getStatusAndDiff(typeof args.path === 'string' ? args.path : undefined) };
        }
        if (name === 'run_check') {
          const s = ensureSandbox();
          const checkName = String(args.check ?? 'full_verify') as SandboxDevCheckName;
          return {
            output:
              checkName === 'full_verify' && options.verifyCommand
                ? s.runVerify(options.verifyCommand)
                : s.runDevCheck(checkName),
          };
        }
        if (name === 'run_test_file') {
          const s = ensureSandbox();
          return { output: s.runTestFile(String(args.path ?? '')) };
        }
        if (name === 'run_verify') {
          const s = ensureSandbox();
          return { output: options.verifyCommand ? s.runVerify(options.verifyCommand) : s.runSmartVerify() };
        }
        if (name === 'reset_sandbox') {
          closeSandbox();
          return { output: { ok: true, reset: true } };
        }
        if (name === 'submit_proposal') {
          if (!activeSession) {
            return { output: { ok: false, error: '先に edit_file または write_file で変更を作成してください。' } };
          }
          submitAttemptsOnCurrent += 1;
          const title = String(args.title ?? '法改正案').trim().slice(0, 120) || '法改正案';
          const propSummary = String(args.summary ?? title).trim().slice(0, 600) || title;
          const deliberationId = typeof args.deliberationId === 'string' && args.deliberationId.trim() ? args.deliberationId.trim() : undefined;
          const petitionId = typeof args.petitionId === 'string' && args.petitionId.trim() ? args.petitionId.trim() : undefined;

          const gate = await evaluateAndFinalizeSandboxSubmission(ctx, storage, {
            session: activeSession,
            proposalId: activeProposalId,
            guildId,
            title,
            summary: propSummary,
            evidenceSummary: String(args.evidenceSummary ?? '').trim().slice(0, 1200) || undefined,
            baseCommit: ctx.host.activeCommit,
            verifyCommand: options.verifyCommand,
            deliberationId,
            petitionId,
            attemptNumber: submitAttemptsOnCurrent,
            maxAttempts: MAX_PROPOSAL_SUBMIT_ATTEMPTS,
          });
          if (gate.rejectedSnapshot) lastRejected = gate.rejectedSnapshot;
          if (gate.finalized && gate.record) {
            lastRejected = null;
            proposals.push(gate.record);
            actions.push({
              tool: 'legislate_amendment',
              target: gate.record.proposalId,
              ok:
                gate.record.status === 'enacted_post_veto' ||
                gate.record.status === 'finalized' ||
                gate.record.status === 'voting_window' ||
                gate.record.status === 'awaiting_watchdog',
              detail: `${gate.record.title} (${gate.record.status})`,
              atMs: ctx.now(),
            });
            if (gate.enactedNow) enactedSlotSwitch = true;
            closeSandbox();
          }
          return { output: gate.feedback };
        }

        // Standard survey / deliberation / queue tools
        const out = await executeSurveyTool(name, args);
        return { output: out };
      },
      onNoToolCalls: (text) => (text.trim() ? text.trim().slice(0, 800) : summary),
    });

    if (outcome.result) summary = outcome.result;
    // If the agent stopped after a retryable Court/Ballot rejection without a passing revision, persist the final rejected record transparently.
    if (lastRejected) {
      const rec = await persistRejectedDraftSnapshot(ctx, storage, lastRejected);
      proposals.push(rec);
      actions.push({
        tool: 'legislate_amendment',
        target: rec.proposalId,
        ok: false,
        detail: `${rec.title} (${rec.status})`,
        atMs: ctx.now(),
      });
    }
  } finally {
    closeSandbox();
  }

  return { summary, actions, amendmentPlans, proposals };
}
