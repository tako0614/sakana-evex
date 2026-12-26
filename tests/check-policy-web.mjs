import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

import { renderContextView } from '../worker/src/polity/views/context.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const base = {
  guildId: 'guild-1',
  session: { name: 'テスト市民' },
  myEvals: [],
  saved: false,
  returnTo: '/guild-1/context',
};

const empty = renderContextView({ ...base, row: null });
assert.match(empty, /投票権: 棄権/);
assert.match(empty, /方針がないため棄権中です。文章を保存すると採決に参加します。/);
assert.match(empty, /<details class="context-eligibility-help">/);
assert.match(empty, /方針を消去すると棄権になり、自動更新も停止します。/);
assert.match(empty, /name="action" value="auto" class="btn">発言から作成して自動更新を開始/);

const fixed = renderContextView({
  ...base,
  row: {
    human_text: '落ち着いた議論を大切にします。',
    auto_draft: '',
    effective_text: '落ち着いた議論を大切にします。',
    auto_update_enabled: 0,
    is_active_voter: 1,
    active_voter_reason: 'active',
    max_chars: 2000,
    updated_at_ms: 123,
  },
});
assert.match(fixed, /保存済みの方針で参加中です。文章は自動で変わりません。/);
assert.match(fixed, /変更を保存/);
assert.doesNotMatch(fixed, /name="action" value="lock"/);
assert.doesNotMatch(fixed, /発言から更新/);

const active = renderContextView({
  ...base,
  row: {
    human_text: '落ち着いた議論を大切にします。',
    auto_draft: '',
    effective_text: '落ち着いた議論を大切にします。',
    auto_update_enabled: 1,
    is_active_voter: 1,
    active_voter_reason: 'active',
    max_chars: 2000,
    updated_at_ms: 123,
  },
});
assert.match(active, /参加中です。公開発言をもとに方針を自動更新します。/);
assert.match(active, /name="autoUpdate"/);
assert.match(active, /value="save"/);

const client = await readFile(resolve(ROOT, 'worker/src/polity/client.ts'), 'utf8');
assert.match(client, /contextHasPendingEdits/);
assert.match(client, /未保存の編集は画面に残しています/);
assert.match(client, /ctxForm\.checkValidity\(\)/);

console.log('[PASS] My Policy states, controls, and pending-edit refresh protection');
