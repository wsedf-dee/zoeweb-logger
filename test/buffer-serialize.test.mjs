import test from 'node:test';
import assert from 'node:assert/strict';
import { RingBuffer } from '../js/logger/buffer.js';
import { samplesToCsv, eventsToCsv, toJsonl, csvField, suggestFileName, SAMPLE_COLUMNS } from '../js/logger/serialize.js';

test('RingBuffer keeps the newest N items and counts drops', () => {
  const b = new RingBuffer(3);
  for (let i = 1; i <= 5; i++) b.push(i);
  assert.deepEqual(b.toArray(), [3, 4, 5]);
  assert.deepEqual([...b], [3, 4, 5]);
  assert.equal(b.size, 3);
  assert.equal(b.dropped, 2);
  assert.equal(b.total, 5);
  b.clear();
  assert.equal(b.size, 0);
  assert.throws(() => new RingBuffer(0), RangeError);
  assert.throws(() => new RingBuffer(1.5), RangeError);
});

test('csvField escapes quotes, separators, newlines and formula prefixes', () => {
  assert.equal(csvField('a,b'), '"a,b"');
  assert.equal(csvField('say "hi"'), '"say ""hi"""');
  assert.equal(csvField('x\ny'), '"x\ny"');
  assert.equal(csvField('=SUM(A1)'), "'=SUM(A1)");
  assert.equal(csvField('-12.5'), '-12.5');
  assert.equal(csvField(-12.5), '-12.5');
  assert.equal(csvField(NaN), '');
  assert.equal(csvField(null), '');
  assert.equal(csvField(true), 'true');
});

const sample = (over = {}) => ({
  seq: 1, t: Date.UTC(2026, 11, 8, 10, 0, 0, 123), tMono: 12.3456, timeBasis: 'decode', source: 'demo', profile: 'charging',
  ecu: 'EVC', sid: '7ec.623203.24', name: 'Traction battery voltage', value: 371.5, raw: 743, unit: 'V',
  quality: 'ok', fresh: true, job: 'd:7ec.223203', error: null, ...over,
});

test('samplesToCsv writes a header and one row per sample with source on every row', () => {
  const csv = samplesToCsv([sample(), sample({ seq: 2, timeBasis: 'job_end', value: null, raw: null, quality: 'error', fresh: false, error: 'CAN ERROR, car asleep' })]);
  const lines = csv.trim().split('\r\n');
  assert.equal(lines[0], SAMPLE_COLUMNS.join(','));
  assert.equal(lines.length, 3);
  assert.equal(lines[1], '1,2026-12-08T10:00:00.123Z,1796724000123,12.346,decode,demo,charging,EVC,7ec.623203.24,Traction battery voltage,371.5,743,V,ok,true,d:7ec.223203,');
  assert.match(lines[2], /^2,[^,]+,\d+,[\d.]+,job_end,demo,/);
  assert.match(lines[2], /,error,false,d:7ec\.223203,"CAN ERROR, car asleep"$/);
});

test('eventsToCsv and toJsonl serialize manifest, samples and events in time order', () => {
  const events = [{ seq: 1, t: 1, tMono: 0, source: 'demo', type: 'start', profile: 'charging' },
    { seq: 2, t: 3, tMono: 20, source: 'demo', type: 'stop' }];
  const ecsv = eventsToCsv(events).trim().split('\r\n');
  assert.equal(ecsv.length, 3);
  assert.match(ecsv[1], /,start,"\{""profile"":""charging""\}"$/);
  const jsonl = toJsonl({ format: 'zoeweb-log', sources: ['demo'] }, [sample({ value: NaN })], events);
  const rows = jsonl.trim().split('\n').map(l => JSON.parse(l));
  assert.deepEqual(rows.map(r => r.record), ['manifest', 'event', 'sample', 'event']);
  assert.deepEqual([rows[1].type, rows[3].type], ['start', 'stop']);
  assert.equal(rows[0].sources[0], 'demo');
  assert.equal(rows[2].value, null);
  assert.equal(rows[2].source, 'demo');
});

test('suggestFileName tags demo and simulated logs', () => {
  const t = Date.UTC(2026, 11, 8, 10, 15, 0);
  assert.equal(suggestFileName({ profile: 'charging', sources: ['demo'], startedAt: t }, 'csv'), 'zoeweb-charging-DEMO-20261208T101500Z.csv');
  assert.equal(suggestFileName({ profile: 'battery', sources: ['vehicle'], startedAt: t }, 'jsonl'), 'zoeweb-battery-20261208T101500Z.jsonl');
  assert.match(suggestFileName({ profile: 'x', sources: ['simulated'], startedAt: t }, 'csv'), /-SIMULATED-/);
  assert.equal(suggestFileName({ profile: 'charging', sources: ['vehicle'], startedAt: t, incomplete: true }, 'csv'), 'zoeweb-charging-INCOMPLETE-20261208T101500Z.csv');
});
