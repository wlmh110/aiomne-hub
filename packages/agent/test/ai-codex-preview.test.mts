// Local fixtures only. No Codex process, network or real conversation.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';

const tmp = fs.realpathSync(os.tmpdir());
const home = fs.mkdtempSync(path.join(tmp, 'aiomne-codex-preview-'));
process.env.HOME = process.env.USERPROFILE = home;
process.env.CODEX_HOME = path.join(home, '.codex');
process.env.AIOMNE_CODEX_DISABLE = '1';
process.env.AIOMNE_CODEX_APP_SERVER_DISABLE = '1';
const root = process.env.CODEX_HOME;
const dir = path.join(root, 'sessions');
fs.mkdirSync(dir, { recursive: true });
assert.equal(os.homedir(), home);
const { createCodexAdapter, latestCodexMessages } = await import('../src/ai/codex.js');
const { handleOp } = await import('../src/ops.js');
const { aiRegistry } = await import('../src/ai/index.js');
const id = randomUUID(), other = randomUUID();
const db = new DatabaseSync(path.join(root, 'state_5.sqlite'));
db.exec('CREATE TABLE threads (id TEXT, name TEXT, thread_source TEXT)');
for (const tid of [id,other]) db.prepare('INSERT INTO threads VALUES (?,?,?)').run(tid, 'fixture','user');
db.close();
const hist = new DatabaseSync(path.join(root, 'thread_history_1.sqlite'));
hist.exec('CREATE TABLE thread_history_projection_state (thread_id TEXT, next_rollout_ordinal INTEGER, next_rollout_byte_offset INTEGER)');
for (const tid of [id,other]) hist.prepare('INSERT INTO thread_history_projection_state VALUES (?,?,?)').run(tid,0,0);
hist.close();
const file = path.join(dir, 'rollout-' + id + '.jsonl');
const row = (type: string, ordinal: number, payload: unknown) => JSON.stringify({timestamp:'2026-12-28T00:00:00Z', type, ordinal, payload}) + '\n';
const message = (ordinal: number, type: string, text: string, thread_id = id) =>
  row('event_msg', ordinal, {type:'item_completed',thread_id,turn_id:'t',item:{id:'m'+ordinal,type,content:[{type:'text',text}]}});
const large = row('world_state',1,{pad:'x'.repeat(4*1024*1024)});
fs.writeFileSync(file, row('session_meta',0,{id,history_mode:'paginated'}) + large +
  message(2,'AgentMessage','older') + message(3,'UserMessage','my prompt') + message(4,'AgentMessage','newest') +
  row('response_item',5,{type:'message',role:'user',content:[{type:'input_text',text:'private instructions'}]}) +
  row('response_item',6,{type:'function_call_output',output:'raw tool content'}));
fs.writeFileSync(path.join(dir,'rollout-'+other+'.jsonl'),row('session_meta',0,{id:other}));
after(() => {
  assert.equal(path.dirname(fs.realpathSync(home)), tmp);
  assert.match(path.basename(home), /^aiomne-codex-preview-/);
  fs.rmSync(home, { recursive:true });
});
const args = {provider:'codex',id,tail:true,withRaw:false,limit:2,kinds:['message.user','message.assistant']};
const read = async (more: object) => await handleOp({type:'cmd',id:'preview-test',to:'agent',op:'ai.session',args:{...args,...more}}, {mode:'plan'} as any) as any;

test('preview has no cursor side effects, shares one full parse, and skips unrelated turn validation', async t => {
  const adapter = aiRegistry.getAdapter('codex') as ReturnType<typeof createCodexAdapter>;
  const refresh = t.mock.method(adapter['turnTail'], 'refresh');
  const parse = t.mock.method(adapter as any, 'parse');
  const preview = await read({acceptPreview:true});
  assert.equal(preview.preview,true);
  assert.deepEqual(preview.events.map((e:any)=>e.text),['my prompt','newest']);
  assert.ok(!JSON.stringify(preview).match(/private instructions|raw tool content|rawRef/));
  assert.equal(refresh.mock.callCount(),0);
  const full = await read({});
  assert.equal(full.preview,undefined);
  assert.equal(parse.mock.callCount(),1);
  assert.deepEqual([full.total,full.offset,full.hasMore],[3,1,false]);
  assert.deepEqual(full.events.map((e:any)=>e.seq),[3,4]);
  assert.equal(refresh.mock.callCount(),1);
  assert.equal(refresh.mock.calls[0]!.arguments[0],file);
  const warm = await read({acceptPreview:true});
  assert.equal(warm.preview,undefined);
  assert.deepEqual(warm.events,full.events);
  fs.appendFileSync(file,message(7,'UserMessage','next prompt'));
  assert.equal((await read({acceptPreview:true})).events.at(-1).text,'next prompt');
});

test('normal detail and count reads never get a preview',async () => {
  for(const patch of [{limit:1},{tail:false},{withRaw:true},{kinds:['message.user'] as const}]) {
    const adapter = createCodexAdapter();
    try {
      const full=await adapter.getSession(id,{...args,kinds:['message.user','message.assistant'],acceptPreview:true,...patch});
      assert.equal(full.preview,undefined);
    } finally {adapter.dispose();}
  }
});

test('rejects mismatched threads, partial lines, missing projections and unbounded previews',async () => {
  const target = path.join(home,'other.jsonl');
  const header = row('session_meta',0,{id,history_mode:'paginated'});
  fs.writeFileSync(target,header+large+message(2,'AgentMessage','foreign',other)+message(3,'AgentMessage','partial').trimEnd());
  assert.deepEqual(await latestCodexMessages(target,id),[]);
  assert.deepEqual(await latestCodexMessages(target,other),[]);
  fs.writeFileSync(target,row('session_meta',0,{id})+large+message(2,'AgentMessage','legacy'));
  assert.deepEqual(await latestCodexMessages(target,id),[]);
  fs.writeFileSync(target,header+large+message(2,'AgentMessage','m'.repeat(60_000)));
  const events = await latestCodexMessages(target,id);
  assert.equal(events[0]?.text?.length,16_385);
});
