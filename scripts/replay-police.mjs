// Run with node --import tsx. Only aggregate counters leave this process.
// No Discord client, production law DB, message callbacks, Web portal, or live clock.
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { PoliceRuleEngine } from '../laws/police/rules.ts';
import { scanRealtimeRiskSignals } from '../laws/police/signals.ts';
import { POLITY_CONFIG } from '../config.ts';

const { REPLAY_ARCHIVE, REPLAY_CHANNELS, REPLAY_UNTIL } = process.env;
const guild = POLITY_CONFIG.discord.primaryGuildId;
const ids = JSON.parse(REPLAY_CHANNELS || '[]');
assert.ok(ids.length && ids.every(id => /^\d{17,20}$/.test(id)));
const end = Number(REPLAY_UNTIL);
assert.ok(Number.isSafeInteger(end) && end > 0);
const since = end - 30 * 86400000;
process.env.POLITY_POLICE_DRY_RUN = '1';
for (const key of ['ARCHIVE_DB_PATH','POLITY_DB_PATH','DATABASE_PATH']) process.env[key] = ':memory:';
assert.ok(!process.env.DISCORD_TOKEN && !process.env.GOVERNANCE_LAW_API_TOKEN);
const archive = new Database(REPLAY_ARCHIVE, { readonly: true, fileMustExist: true });
archive.pragma('query_only = ON');
const query = archive.prepare(`SELECT m.message_id AS id,m.channel_id AS channelId,m.author_id AS authorId,
  m.content,m.reply_to AS reply,m.created_at AS createdAtMs FROM messages m JOIN channels c ON m.channel_id=c.channel_id
  WHERE m.guild_id=? AND c.guild_id=m.guild_id AND c.is_private=0 AND c.is_thread=0
  AND m.channel_id IN (SELECT value FROM json_each(?)) AND m.deleted=0 AND m.is_bot=0
  AND m.created_at >= ? AND m.created_at < ? AND m.content != '' AND (m.edited_at IS NULL OR m.edited_at < ?)
  ORDER BY m.created_at DESC, m.message_id DESC LIMIT 100000`);
const engine = new PoliceRuleEngine();
const counts = { messages:0, reports:0, detected:{}, signals:{}, repeated:0, detention:0 };
const candidates = [], history = new Map(), users = new Map();
const inc = (obj,k) => { obj[k]=(obj[k]??0)+1; };
const mask = text => text.replace(/https?:\/\/\S+/gi,'[URL]').replace(/[\w.+-]+@[\w.-]+|[A-Za-z0-9_./+=-]{24,}|[+\d][\d -]{6,}\d/g,'[redacted]');
const rows = query.all(guild,JSON.stringify(ids),since,end,end).reverse();
archive.close();
for (const m of rows) {
  counts.messages++;
  const hit = engine.evaluate({ ...m, guildId:guild, messageId:m.id, nowMs:m.createdAtMs });
  const sig = scanRealtimeRiskSignals(m);
  const report = /^(@通報|通報:)/.test(m.content.trim()) || m.content.includes('<@&'+POLITY_CONFIG.discord.reportRoleId+'>');
  if (hit) {
    inc(counts.detected,hit.ruleId);
    if (hit.suppressCase) counts.repeated++;
    if (hit.arrestRecommended) counts.detention++;
  } else if (report) counts.reports++;
  else if (sig) inc(counts.signals,sig.signalKind);
  if (!users.has(m.authorId)) users.set(m.authorId,'u'+users.size);
  const item = { authorId:users.get(m.authorId),id:'m'+counts.messages,channelId:'public',createdAtMs:m.createdAtMs,
    content:['credential-leak','pii-doxxing'].includes(sig?.signalKind)?'[redacted]':mask(m.content) };
  const recent = history.get(m.channelId) ?? [];
  recent.push(item);
  if (recent.length>24) recent.shift();
  history.set(m.channelId,recent);
  const key = hit?.ruleId ?? sig?.signalKind;
  if (key && !report && !hit?.suppressCase && item.content!=='[redacted]' && candidates.length < 20) {
    candidates.push([key,{item,hit,sig,recent:[...recent]}]);
  }
  if (report && recent.length>=6 && !m.content.includes('<@') && item.content!=='[redacted]' && !m.reply &&
      candidates.filter(([k])=>k==='report').length<3) {
    candidates.push(['report',{item,recent:[...recent]}]);
  }
}
console.log(JSON.stringify({from:rows[0]?.createdAtMs,to:rows.at(-1)?.createdAtMs,channels:history.size,users:users.size,...counts}));
if (process.argv.includes('--review-sample')) {
  const { PhysicsAiClient } = await import('../host/physics/ai.ts');
  const { JapanLawPhysicsClient } = await import('../host/physics/japan-law.ts');
  const { PolityStorage } = await import('../host/physics/storage.ts');
  const { triageRealtimeSignal } = await import('../laws/police/triage.ts');
  const { runPolicePatrol } = await import('../laws/police/patrol.ts');
  const { investigateChannelReport, filePoliceCase, runDueDefaultTrials, TRIAL_DEFENSE_WINDOW_MS } = await import('../laws/police/cases.ts');
  const window = [...history.values()].sort((a,b)=>b.at(-1).createdAtMs-a.at(-1).createdAtMs)[0];
  if (window) candidates.push(['patrol',{item:window.at(-1),recent:window}]);
  for (const [kind,{item,hit,sig,recent}] of candidates) {
    if (process.argv.includes('--procedures-only') && !['report','patrol'].includes(kind) && !hit) continue;
    let now=item.createdAtMs, calls=0, errors=0, warnings=0;
    const storage=new PolityStorage({polityDbPath:':memory:',databaseDbPath:':memory:',archiveDbPath:':memory:'});
    try {
      const ai=new PhysicsAiClient({storage});
      const ctx={ now:()=>now, log:level=>{if(['warn','error'].includes(level))warnings++},
        services:{get:name=>name==='society/archive'?{getRecentPublicMessages:()=>[...recent].reverse(),searchPublicMessages:()=>[]}:null},
        host:{discord:null,cloudflare:null,watchdog:null,repoDir:process.cwd(),japanLaw:new JapanLawPhysicsClient(),
          canonicalAi:async req=>{try{assert.ok(++calls<=16);return await ai.complete({...req,strictCanonical:true})}
            catch(e){errors++;throw e}}}};
      const fileCase=input=>filePoliceCase(ctx,storage,{...input,suppressDm:true});
      const base={guildId:'offline',messageId:item.id,channelId:item.channelId};
      let decision='detector',arrested=false;
      if(kind==='patrol') {
        const patrol=await runPolicePatrol(ctx,storage,'offline',{});
        decision=patrol.ran ? 'scanned:'+patrol.scannedMessages+',filed:'+patrol.casesFiled : 'skip:'+patrol.skippedReason;
      } else if(kind==='report') {
        const assessment=await investigateChannelReport(ctx,storage,{guildId:'offline',channelId:item.channelId,reporterUserId:item.authorId,
          reportMessageText:item.content,candidates:recent.slice(0,-1).map(m=>({...m,messageId:m.id,authorName:m.authorId,isReporter:m.authorId===item.authorId}))});
        decision=assessment.ok ? 'findings:'+assessment.findings.length : 'failed';
      } else if(hit) {
        await fileCase({...base,targetUserId:item.authorId,ruleId:hit.ruleId,severity:hit.severity,
          evidenceSummary:mask(hit.evidenceSummary),initialStatus:'awaiting_defense',defenseDeadlineMs:now+TRIAL_DEFENSE_WINDOW_MS});
      } else {
        const result=await triageRealtimeSignal(ctx,storage,{...base,authorId:item.authorId,content:item.content,signal:sig,
          api:{fileCase,applySanction:async()=>{arrested=true;return {status:'expired'}}}});
        decision=result.decision;
      }
      now+=TRIAL_DEFENSE_WINDOW_MS+1;
      const trials=await runDueDefaultTrials(ctx,storage);
      const verdict=storage.polityDb.prepare('SELECT status FROM law_cases LIMIT 1').get()?.status;
      assert.equal(storage.polityDb.prepare("SELECT COUNT(*) n FROM law_sanctions WHERE status='active'").get().n,0);
      console.log(JSON.stringify({kind,decision,arrested,trials,verdict,calls,errors,warnings}));
      if(errors || decision==='failed') process.exitCode=1;
    } finally {storage.close()}
  }
}
