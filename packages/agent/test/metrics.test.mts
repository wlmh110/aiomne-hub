import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import os from 'node:os';
import { test, type TestContext } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import si from 'systeminformation';
import { getStaticInfo, MetricsSampler } from '../src/metrics.js';

function windows(t: TestContext) {
  const state = { now: 100_000, tick: 0 };
  interface Probe {
    args: string[];
    opts: childProcess.ExecFileOptions;
    done: (error: Error | null, stdout: string) => void;
  }
  const calls: Probe[] = [];
  t.mock.method(os, 'platform', () => 'win32');
  t.mock.method(Date, 'now', () => state.now);
  t.mock.method(os, 'version', () => 'Windows');
  t.mock.method(os, 'release', () => '10.0');
  t.mock.method(os, 'totalmem', () => 1000);
  t.mock.method(os, 'freemem', () => 200);
  t.mock.method(os, 'cpus', () => [10, 30].map(user => ({
    model: 'CPU',
    times: {
      user: state.tick * user, sys: state.tick * 10,
      irq: state.tick * 5, idle: state.tick * (90 - user), nice: 0,
    },
  })));
  t.mock.method(childProcess, 'execFile', (_file: string, args: string[], opts: Probe['opts'], done: Probe['done']) => {
    calls.push({ args, opts, done });
  });
  const methods = ['mem', 'osInfo', 'cpu', 'currentLoad', 'networkStats', 'fsSize', 'battery', 'cpuTemperature'] as const;
  const probes = methods.map(name => t.mock.method(si, name, async () => null));
  t.after(() => {
    for (const probe of probes) assert.equal(probe.mock.callCount(), 0);
  });
  return { state, calls, sampler: new MetricsSampler() };
}

test('Windows CPU and RAM are ready before spawning the optional metrics process', async t => {
  const { state, calls, sampler } = windows(t);
  assert.deepEqual(await getStaticInfo(), { cpuModel: 'CPU', cpuCount: 2, memTotal: 1000, osRelease: 'Windows 10.0' });
  state.tick = 1;
  const [a, b] = await Promise.all([sampler.sample(), sampler.sample()]);
  assert.equal(a, b);
  assert.equal(sampler.latest(), a);
  assert.equal(calls.length, 0);
  assert.deepEqual(a.cpu, { usage: 30, perCore: [20, 40] });
  assert.deepEqual(a.mem, { total: 1000, used: 800, free: 200, usage: 80 });
  assert.deepEqual(a.disks, []);
  assert.equal(a.battery, null);
  assert.equal(a.tempC, null);
  await nextTurn();
  assert.equal(calls.length, 1);
  const { opts, args, done } = calls[0]!;
  assert.equal(opts.windowsHide, true);
  assert.ok(opts.timeout! > 0 && opts.timeout! < 15_000);
  assert.ok(opts.maxBuffer! <= 64 * 1024);
  assert.match(args.at(-1)!, /DriveType -eq 'Fixed'/);
  state.now += 50;
  assert.equal(await sampler.sample(), a);
  state.now += 20_000;
  state.tick++;
  assert.deepEqual((await sampler.sample()).cpu, a.cpu);
  await nextTurn();
  assert.equal(calls.length, 1, 'slow process still pending, no second process');
  done(null, JSON.stringify({
    disks: [{ mount: 'C:', size: 800, used: 200 }, { mount: 'Z:', size: 2 ** 63, used: 10 }],
    rx: 99, tx: 42, swaptotal: 500, swapused: 33, percent: 75, charging: true, tempC: 61.93,
  }));
  await nextTurn();
  state.now += 1000;
  const warm = await sampler.sample();
  assert.deepEqual(warm.net, { rxBps: 99, txBps: 42 });
  assert.deepEqual(warm.disks, [{ mount: 'C:', total: 800, used: 200, usage: 25 }]);
  assert.deepEqual(warm.swap, { total: 500, used: 33 });
  assert.deepEqual(warm.battery, { percent: 75, charging: true });
  assert.equal(warm.tempC, 61.9);
});

test('Windows background probes are throttled and stale counters expire after failed refreshes', async t => {
  const { state, calls, sampler } = windows(t);
  await sampler.sample();
  await nextTurn();
  calls[0]!.done(null, '{"disks":[{"mount":"C:","size":500,"used":300}]}');
  await nextTurn();
  state.now += 14_000;
  assert.equal((await sampler.sample()).disks.length, 1);
  await nextTurn();
  assert.equal(calls.length, 1);
  state.now += 1_000;
  await sampler.sample();
  await nextTurn();
  calls[1]!.done(new Error('timeout'), '');
  await nextTurn();
  state.now += 15_000;
  assert.equal((await sampler.sample()).disks.length, 1);
  await nextTurn();
  calls[2]!.done(null, 'invalid');
  await nextTurn();
  state.now += 30_000;
  assert.deepEqual((await sampler.sample()).disks, []);
  await nextTurn();
  calls[3]!.done(null, '{"disks":[],"rx":42}');
  await nextTurn();
  state.now += 1_000;
  assert.equal((await sampler.sample()).net.rxBps, 42);
  assert.equal(calls.length, 4);
});

test('other platforms retain SI sampling and compute rates from cumulative counters', async t => {
  t.mock.method(os, 'platform', () => 'darwin');
  let now = 1_000;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(si, 'currentLoad', async () => ({ currentLoad: 12, cpus: [{ load: 12 }] }));
  t.mock.method(si, 'mem', async () => ({ total: 100, used: 25, free: 75 }));
  t.mock.method(si, 'fsSize', async () => [{ mount: '/', size: 50, used: 10 }]);
  t.mock.method(si, 'networkStats', async () => [{ rx_bytes: now, tx_bytes: now * 2 }]);
  t.mock.method(si, 'battery', async () => ({ hasBattery: false }));
  t.mock.method(si, 'cpuTemperature', async () => ({ main: 40 }));
  t.mock.method(si, 'time', () => ({ uptime: 600 }));
  const sampler = new MetricsSampler();
  const first = await sampler.sample();
  assert.deepEqual(first.cpu, { usage: 12, perCore: [12] });
  assert.equal(first.mem.usage, 25);
  assert.equal(first.disks[0]?.usage, 20);
  assert.equal(first.uptimeSec, 600);
  assert.deepEqual(first.net, { rxBps: 0, txBps: 0 });
  now += 1000;
  assert.deepEqual((await sampler.sample()).net, { rxBps: 1000, txBps: 2000 });
});
