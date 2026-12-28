// In-memory ACP transport only. No DSH process, local profiles or real sessions.
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { DshAcpControl, acpUpdateEvents } from '../src/ai/dsh-acp.js';

const a = JSON.stringify(['one', 'shared']);
const b = JSON.stringify(['two', 'shared']);
const sid = 'acp-test';
const options = (currentValue = a, effort = 'precise') => [
  { id: 'model', type: 'select', currentValue, options: [
    { group: 'one', name: 'One', options: [
      { value: a, name: 'Shared', description: 'never forwarded' }, { value: 'malformed' }, { value: b },
    ] },
    { group: 'two', name: 'Two', options: [{ value: b, name: 'Shared' }] },
  ] },
  { id: 'reasoning_effort', type: 'select', currentValue: effort, options: [
    { value: '', name: 'Provider default' },
    ...(currentValue === a ? [{ value: 'precise', name: '精确' }] :
      [{ value: 'quiet', name: 'Quiet' }, { value: 'extra-depth', name: '更深入' }]),
  ] },
];
function setup(t: TestContext) {
  const control = new DshAcpControl({ kind: 'cmd' }, { onUpdate() {}, onClosed() {} });
  t.after(() => control.dispose());
  const calls: any[] = [];
  const fake = {
    async request(method: string, args: any): Promise<unknown> {
      if (method === 'session/new' || method === 'session/resume') return { sessionId: sid, configOptions: options() };
      if (method === 'session/close') return {};
      assert.equal(method, 'session/set_config_option');
      calls.push(args);
      return { configOptions: options(b, args.configId === 'model' ? 'quiet' : args.value) };
    },
    async notify() {},
  };
  control['connection'] = fake;
  const update = (configOptions: unknown, id = sid) => control['onUpdate'](id, { sessionUpdate: 'config_option_update', configOptions });
  return { control, fake, calls, update };
}

test('a model read cannot create, resume or adopt a session and exposes only validated catalog fields', async t => {
  const { control, calls, update } = setup(t);
  update(options());
  assert.equal(control.modelOptions(sid), undefined);
  await assert.rejects(control.setModel(sid, b), { code: 'UNSUPPORTED' });
  assert.equal(await control.newSession('/fixture'), sid);
  const models = control.modelOptions(sid)!;
  assert.deepEqual(models, [
    { id: a, name: 'One · Shared', isCurrent: true, efforts: ['precise'], effortNames: { precise: '精确' } },
    { id: b, name: 'Two · Shared', efforts: [] },
  ]);
  models[0]!.id = 'injected';
  await assert.rejects(control.setModel(sid, 'injected'), { code: 'BAD_REQUEST' });
  await assert.rejects(control.setModel(sid, a, 'wrong'), { code: 'BAD_REQUEST' });
  assert.deepEqual(await control.setModel(sid, a), { model: a, effort: 'precise' });
  assert.deepEqual(await control.setModel(sid, a, ''), { model: a, effort: 'precise' });
  assert.deepEqual(calls, []);
  await control.close(sid);
  update(options());
  assert.equal(control.modelOptions(sid), undefined);
});

test('switches route before the dependent effort, keeps sessions isolated, refreshes on config changes', async t => {
  const { control, calls, update } = setup(t);
  await control.resume(sid, '/fixture');
  await control.resume('other', '/fixture');
  assert.deepEqual(await control.setModel(sid, b, 'extra-depth'), { model: b, effort: 'extra-depth' });
  assert.deepEqual(control.currentModel(sid), { model: b, effort: 'extra-depth' });
  assert.deepEqual(calls, [
    { sessionId: sid, configId: 'model', value: b },
    { sessionId: sid, configId: 'reasoning_effort', value: 'extra-depth' },
  ]);
  assert.deepEqual(control.modelOptions(sid)![1]?.efforts, ['quiet', 'extra-depth']);
  assert.equal(control.modelOptions('other')![0]?.isCurrent, true);
  update([options()[0]]);
  assert.deepEqual(control.currentModel(sid), { model: a });
  assert.equal(control.modelOptions(sid)![0]?.isCurrent, true);
  assert.deepEqual(control.modelOptions(sid)![0]?.efforts, []);
  const event = acpUpdateEvents({ sessionUpdate: 'config_option_update', configOptions: options() })[0]!;
  assert.equal(event.kind, 'session.meta');
  assert.equal(event.control!.provider, 'one');
  assert.equal(event.control!.model, 'shared');
  update([]);
  assert.equal(control.modelOptions(sid), undefined);
  assert.equal(control.currentModel(sid), undefined);
  control.dispose();
  assert.equal(control.modelOptions('other'), undefined);
});

test('no silent partial success, provider error leakage or replay after a missing acknowledgement', async t => {
  const { control, calls, fake, update } = setup(t);
  await control.resume(sid, '/fixture');
  await assert.rejects(control.setModel(sid, b, 'precise'), { code: 'BAD_REQUEST', message: /已切换模型/ });
  assert.equal(calls.length, 1);
  assert.equal(control.modelOptions(sid)![1]?.isCurrent, true);
  fake.request = async () => ({ configOptions: options(b, 'quiet') });
  await assert.rejects(control.setModel(sid, b, 'extra-depth'), /推理强度/);
  await assert.rejects(control.setModel(sid, a), /未确认/);
  let attempts = 0;
  fake.request = async () => { attempts++; throw new Error('private provider detail'); };
  await assert.rejects(control.setModel(sid, a), (e: Error) => !e.message.includes('private'));
  assert.equal(control.modelOptions(sid), undefined);
  assert.equal(attempts, 1);
  update(options());
  assert.equal(control.modelOptions(sid)![0]?.isCurrent, true);
});

test('denies concurrent changes or prompts, discards acknowledgements superseded by refresh or close', async t => {
  const { control, fake, update } = setup(t);
  await control.resume(sid, '/fixture');
  control['activePrompts'].add(sid);
  await assert.rejects(control.setModel(sid, b), { code: 'BUSY' });
  control['activePrompts'].delete(sid);
  let finish!: () => void;
  fake.request = async method => method === 'session/close' ? {} : new Promise(resolve => {
    finish = () => resolve({ configOptions: options(b, 'quiet') });
  });
  const pending = control.setModel(sid, b);
  await assert.rejects(control.setModel(sid, b), { code: 'BUSY' });
  await assert.rejects(control.prompt(sid, 'never sent'), { code: 'BUSY' });
  update(options(a));
  finish();
  await assert.rejects(pending, /未确认/);
  assert.equal(control.modelOptions(sid)![0]?.isCurrent, true);
  const closing = control.setModel(sid, b);
  await control.close(sid);
  finish();
  await assert.rejects(closing, /未确认/);
  assert.equal(control.modelOptions(sid), undefined);
});
