import type { AiToolDefinition, LawExecutionContext } from '../../constitution/types.js';
import { wrapUntrustedData } from '../../host/physics/prompt-guard.js';
import type { ArchiveLawApi } from '../society/archive/api.js';
import { readPublicMessageContext } from '../shared/investigate-tools.js';

export const PUBLIC_EVIDENCE_TOOLS: readonly AiToolDefinition[] = [
  {
    type: 'function', function: {
      name: 'search_archive',
      description: '公開発言を検索。抜粋だけでは判断できないときは messageId で元の会話を読む。',
      parameters: { type: 'object', properties: { query: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 20 } }, required: ['query'] },
    },
  },
  {
    type: 'function', function: {
      name: 'read_message_context',
      description: '指定した公開発言と前後の会話、取得できる返信元を確認する。',
      parameters: { type: 'object', properties: { messageId: { type: 'string' }, channelId: { type: 'string' } }, required: ['messageId'] },
    },
  },
];

export function publicEvidence(ctx: LawExecutionContext, guildId: string, name: string, args: Record<string, unknown>) {
  const archive = ctx.services.get<ArchiveLawApi>('society/archive');
  if (!archive) return { ok: false, error: '公開ログを取得できません。' };
  if (name === 'search_archive') {
    const query = String(args.query ?? '').trim();
    if (!query) return { ok: false, error: '検索語を指定してください。' };
    const limit = typeof args.limit === 'number' ? Math.max(1, Math.min(20, Math.floor(args.limit))) : 10;
    const hits = archive.searchPublicMessages(guildId, query, limit);
    return wrapUntrustedData('ARCHIVE_SEARCH', JSON.stringify(hits.map(m => ({
      messageId: m.id, channelId: m.channelId, createdAt: new Date(m.createdAtMs).toISOString(),
      excerpt: m.content.slice(0, 200), truncated: m.content.length > 200,
    }))), Infinity).block;
  }
  const messageId = String(args.messageId ?? '').trim();
  if (!messageId) return { ok: false, error: '対象の messageId を指定してください。' };
  const messages = readPublicMessageContext(ctx, guildId, {
    messageId, channelId: typeof args.channelId === 'string' ? args.channelId : undefined, limit: 16, fullText: true,
  });
  if (!messages.some(m => m.id === messageId)) return { ok: false, error: '公開範囲で対象発言を確認できません。' };
  const people = new Map<string, number>();
  return wrapUntrustedData('PUBLIC_CONVERSATION', JSON.stringify(messages.map(({ authorId, ...m }) => {
    if (!people.has(authorId)) people.set(authorId, people.size + 1);
    return { ...m, speaker: people.get(authorId) };
  })), Infinity).block;
}
