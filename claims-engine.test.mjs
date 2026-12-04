import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { ClaimsEngine } from './claims-engine.mjs';
import { applyEvent, runCase } from './run-case.mjs';

const caseData = JSON.parse(await readFile(new URL('./inputs/case.json', import.meta.url), 'utf8'));

const newEngine = () => new ClaimsEngine(caseData);
const withHistory = engine => {
  for (const event of caseData.history) applyEvent(engine, event);
  return engine;
};

test('三通道数值相同不能推断另一种灯下相同', () => {
  const engine = withHistory(newEngine());
  const office = engine.evaluateOrder('o1');
  assert.equal(office.verdict, 'pass');
  assert.deepEqual(office.range, { min: 10, max: 10 });

  const display = engine.evaluateOrder('o2');
  assert.equal(display.verdict, 'undetermined');
  assert.equal(display.reason, '多种光谱可能符合观测');
  assert.deepEqual(display.range, { min: 6, max: 14 });
  assert.equal(display.refResponse, 10);
  assert.deepEqual(display.passInterval, [9, 11]);
  // 需要测哪一段：rgb 的 R 合并段（波段 0、1）
  assert.deepEqual(display.needed.bands, [0, 1]);
  assert.deepEqual(display.needed.suggestReaders, ['spec']);
  // 多种光谱可能符合观测：same 通过、different 不通过
  const byName = Object.fromEntries(display.candidates.map(c => [c.name, c]));
  assert.deepEqual([byName.same.fits, byName.same.response, byName.same.withinAllow], [true, 10, true]);
  assert.deepEqual([byName.different.fits, byName.different.response, byName.different.withinAllow], [true, 6, false]);
  // 可先给窄用途证明（办公室）
  assert.equal(display.narrowUse.light, 'office');
  assert.equal(display.narrowUse.verdict, 'pass');
});

test('每条读数的面、实际照明与参照可核实；换面记录不混入正面结论', () => {
  const engine = withHistory(newEngine());
  const wrongFace = applyEvent(engine, caseData.controls.wrongFace);
  assert.equal(wrongFace.seq, 1);
  assert.deepEqual(
    [engine.readings[1].face, engine.readings[1].light, engine.readings[1].ref],
    ['back', 'display', 'R'],
  );
  // 正面结论仍只由正面读数支撑
  const front = engine.evaluate('K', 'display', { allow: 1, face: 'front' });
  assert.deepEqual(front.evidence.map(item => item.seq), [0]);
  assert.equal(front.verdict, 'undetermined');
  // 背面读数只约束背面
  const back = engine.evaluate('K', 'display', { allow: 1, face: 'back' });
  assert.deepEqual(back.evidence.map(item => item.seq), [1]);
  assert.equal(back.verdict, 'pass');
  // 换面后旧记录仍按旧面、旧灯型解释；当前面只由当前面的读数支撑
  engine.setFace('inspector', { goods: 'K', face: 'back' });
  assert.equal(engine.evaluate('K', 'office', { allow: 1, face: 'front' }).verdict, 'pass');
  const current = engine.evaluate('K', 'office', { allow: 1 });
  assert.deepEqual(current.evidence.map(item => item.seq), [1]);
  assert.equal(current.verdict, 'pass');
});

test('精测读数给出确定结论，并满足质检员的复测计划', () => {
  const engine = withHistory(newEngine());
  const ask = engine.changeLight('customer', { order: 'o2', goods: 'K', light: 'display' });
  assert.equal(ask.evaluation.verdict, 'undetermined');
  const plan = engine.planRetest('inspector', 'o2');
  assert.deepEqual(plan.bands, [0, 1]);
  assert.deepEqual(plan.readers, ['spec']);
  assert.equal(plan.status, 'open');

  const reading = applyEvent(engine, caseData.inputs.newReading);
  assert.deepEqual(reading.fulfilledPlans, [0]);
  assert.equal(engine.retestPlans[0].status, 'fulfilled');

  const display = engine.evaluateOrder('o2');
  assert.equal(display.verdict, 'fail');
  assert.deepEqual(display.range, { min: 6, max: 6 });
  assert.equal(display.candidateVerdict, 'fail');
  assert.throws(() => engine.planRetest('inspector', 'o2'), /无需复测/);

  const replacement = applyEvent(engine, caseData.inputs.replacement);
  assert.equal(replacement.seq, 2);
  assert.equal(engine.evaluate('M', 'display', { allow: 1 }).verdict, 'pass');
});

test('客户更改灯型后，旧出货证明按原用途可查', () => {
  const engine = withHistory(newEngine());
  engine.changeLight('customer', { order: 'o2', goods: 'K', light: 'display' });
  applyEvent(engine, caseData.inputs.newReading);
  const certs = engine.certificates({ order: 'o1' });
  assert.equal(certs.length, 1);
  assert.equal(certs[0].kind, 'ship');
  assert.equal(certs[0].light, 'office');
  assert.equal(certs[0].verdict, 'pass');
  assert.deepEqual(certs[0].evidence, [0]);
  assert.equal(engine.evaluateOrder('o1').verdict, 'pass');
});

test('借用与实际退回是不同事实；同时取样须归还或确认再借', () => {
  const engine = withHistory(newEngine());
  // R 已在 t2 借给 another，两个客户同时申请都被拒
  const ask1 = engine.loanAsk('customer', { ref: 'R', order: 'o2', time: 3 });
  const ask2 = engine.loanAsk('customer', { ref: 'R', order: 'o3', time: 3 });
  assert.equal(ask1.granted, false);
  assert.equal(ask2.granted, false);
  assert.deepEqual(ask1.holders, [{ holder: 'another', out: 2 }]);
  // 无对应借出的退回被拒绝
  assert.throws(
    () => engine.returnRef('inventory', { ref: 'R', holder: 'o2', time: 4 }),
    /不同事实/,
  );
  // 实际归还后才能再借；容量仍只有一份
  engine.returnRef('inventory', { ref: 'R', holder: 'another', time: 5 });
  assert.equal(engine.loanStatus('R').available, 1);
  assert.equal(engine.loanAsk('customer', { ref: 'R', order: 'o2', time: 6 }).granted, true);
  assert.equal(engine.loanAsk('customer', { ref: 'R', order: 'o3', time: 7 }).granted, false);
  engine.returnRef('inventory', { ref: 'R', holder: 'o2', time: 8 });
  assert.equal(engine.loanStatus('R').available, 1);
  // 重复借出受容量约束
  engine.checkout('inventory', { ref: 'R', holder: 'other', time: 9 });
  assert.throws(() => engine.checkout('inventory', { ref: 'R', holder: 'more', time: 10 }), /已借出/);
});

test('换货按片材状态办理：未返还不能换，留原件不能再发', () => {
  const engine = withHistory(newEngine());
  engine.changeLight('customer', { order: 'o2', goods: 'K', light: 'display' });
  // 样片还在客户处：不能换货
  assert.throws(
    () => engine.receive('inventory', { goods: 'M', order: 'o2', time: 6 }),
    /未实际返还/,
  );
  engine.returnedGoods('inventory', { goods: 'K', time: 6 });
  applyEvent(engine, caseData.inputs.newReading);
  applyEvent(engine, caseData.inputs.replacement);
  const { eligibility, receipt } = engine.receive('inventory', { goods: 'M', order: 'o2', time: 8 });
  assert.equal(eligibility.kind, 'exchangeEligibility');
  assert.equal(eligibility.from, 'K');
  assert.equal(eligibility.to, 'M');
  assert.equal(receipt.kind, 'receipt');
  assert.equal(engine.goods.K.retained, true);
  assert.equal(engine.goods.M.assignment, 'o2');
  assert.equal(engine.orders.o2.status, 'exchanged');
  // 同一片不能既留原件又发给另一单；已发出的也不能再发
  engine.addGoods('N', { face: 'front', current: 'customer' });
  engine.addOrder('oN', { goods: 'N', light: 'office', allow: 1 });
  engine.returnedGoods('inventory', { goods: 'N', time: 9 });
  assert.throws(() => engine.receive('inventory', { goods: 'K', order: 'oN', time: 10 }), /已留原件/);
  assert.throws(() => engine.receive('inventory', { goods: 'M', order: 'oN', time: 10 }), /已发给订单 o2/);
  assert.throws(() => engine.receive('inventory', { goods: 'M', order: 'o2', time: 11 }), /已经换走/);
  // 已留原件的片材也不能再发货
  engine.addOrder('oK', { goods: 'K', light: 'office', allow: 1 });
  assert.throws(() => engine.ship('inventory', { goods: 'K', order: 'oK', time: 12 }), /已留原件/);
});

test('角色分离：设备记录只能质检员提交，资格与回执只能库存方签发', () => {
  const engine = withHistory(newEngine());
  assert.throws(
    () => engine.recordReading('inventory', { reader: 'spec', goods: 'K', face: 'front', light: 'display', ref: 'R', values: [0, 4, 3, 3] }),
    /质检员/,
  );
  assert.throws(
    () => engine.checkRef('customer', { reader: 'spec', ref: 'R', values: [2, 2, 3, 3], time: 5 }),
    /质检员/,
  );
  assert.throws(
    () => engine.receive('inspector', { goods: 'M', order: 'o2', time: 8 }),
    /库存方/,
  );
  assert.throws(
    () => engine.loanAsk('inventory', { ref: 'R', order: 'o2', time: 3 }),
    /客户/,
  );
  assert.throws(
    () => engine.changeLight('inventory', { order: 'o2', goods: 'K', light: 'display' }),
    /客户/,
  );
});

test('零位卡记录决定参照的跨测台对照状态', () => {
  const engine = withHistory(newEngine());
  const ok = engine.checkRef('inspector', { reader: 'spec', ref: 'R', values: [2, 2, 3, 3], time: 5 });
  assert.equal(ok.match, true);
  assert.deepEqual(engine.refStatus('R'), { checked: true, match: true, at: 5 });

  const drifted = withHistory(newEngine());
  const bad = drifted.checkRef('inspector', { reader: 'spec', ref: 'R', values: [0, 0, 0, 0], time: 5 });
  assert.equal(bad.match, false);
  const evaluation = drifted.evaluateOrder('o1');
  assert.equal(evaluation.refChecked, true);
  assert.equal(evaluation.refMatch, false);
  assert.equal(evaluation.evidence[0].refMatch, false);
});

test('读数入档校验：面、灯型、参照、通道数与非负刻度', () => {
  const engine = newEngine();
  assert.throws(
    () => engine.recordReading('inspector', { reader: 'rgb', goods: 'K', face: 'front', light: 'office', ref: 'R', values: [4, 3] }),
    /长度/,
  );
  assert.throws(
    () => engine.recordReading('inspector', { reader: 'rgb', goods: 'K', face: 'front', light: 'office', ref: 'R', values: [4, -1, 3] }),
    /非负/,
  );
  assert.throws(
    () => engine.recordReading('inspector', { reader: 'rgb', goods: 'K', face: 'front', light: 'neon', ref: 'R', values: [4, 3, 3] }),
    /未知灯型/,
  );
  assert.throws(
    () => engine.recordReading('inspector', { reader: 'rgb', goods: 'K', face: 'front', light: 'office', ref: 'Q', values: [4, 3, 3] }),
    /未知参照/,
  );
  assert.throws(
    () => engine.changeLight('customer', { order: 'o2', goods: 'J', light: 'display' }),
    /不符/,
  );
});

test('新增灯型、参照、合成片和需求后仍可照常办理', () => {
  const engine = newEngine();
  engine.addLight('showcase', [1, 0, 2, 1]);
  engine.addRef('R2', { serial: 'physical-R2', capacity: 2, profile: [2, 2, 3, 3] });
  engine.addGoods('S', { face: 'front', current: 'store', spectrum: [2, 2, 3, 3] });
  engine.addOrder('o9', { goods: 'S', light: 'showcase', allow: 1 });
  engine.recordReading('inspector', { reader: 'spec', goods: 'S', face: 'front', light: 'showcase', ref: 'R2', values: [2, 2, 3, 3] });
  const evaluation = engine.evaluateOrder('o9');
  assert.equal(evaluation.verdict, 'pass');
  assert.equal(evaluation.refResponse, 11);
  const cert = engine.ship('inventory', { goods: 'S', order: 'o9', time: 1 });
  assert.equal(cert.kind, 'ship');
  assert.equal(cert.light, 'showcase');
  assert.throws(() => engine.addLight('showcase', [1, 1, 1, 1]), /已存在/);
});

test('runCase 汇总报告覆盖整条时间线', () => {
  const report = runCase(caseData);
  assert.equal(report.history.length, 3);
  assert.ok(report.history.every(item => item.ok));

  // 更改灯型：结论未定，给出复测计划与窄用途证明
  const ask = report.inputs.ask.result;
  assert.equal(ask.evaluation.verdict, 'undetermined');
  assert.deepEqual(ask.evaluation.needed.bands, [0, 1]);
  assert.equal(ask.evaluation.narrowUse.light, 'office');
  assert.deepEqual(ask.retestPlan.bands, [0, 1]);

  // 借用冲突与实际归还
  assert.equal(report.inputs.tryBorrow.result.granted, false);
  assert.equal(report.controls.again.result.granted, false);
  assert.equal(report.inputs.returned.ok, true);
  assert.equal(report.inputs.priorReferenceRead.result.match, true);

  // 背面读数被排除在正面结论之外
  assert.equal(report.controls.wrongFace.excludedFromFrontFace, true);
  assert.equal(report.controls.wrongFace.frontFaceVerdict, 'fail');

  // 精测满足复测计划；候选光谱三通道读数一致
  assert.deepEqual(report.inputs.newReading.result.fulfilledPlans, [0]);
  assert.equal(report.controls.sameRGB.holds, true);
  assert.deepEqual(report.controls.sameRGB.spectra.same, [4, 3, 3]);
  assert.deepEqual(report.controls.sameRGB.spectra.different, [4, 3, 3]);

  // 换货资格与接收回执
  assert.equal(report.inputs.exchange.ok, true);
  assert.equal(report.inputs.exchange.result.eligibility.kind, 'exchangeEligibility');
  assert.equal(report.inputs.exchange.result.receipt.kind, 'receipt');

  // 最终状态
  assert.equal(report.final.evaluations.o1.verdict, 'pass');
  assert.equal(report.final.evaluations.o2.verdict, 'fail');
  assert.equal(report.final.evaluations.o3.verdict, 'pass');
  assert.deepEqual(report.final.claimable, ['o3']);
  assert.equal(report.final.goods.K.retained, true);
  assert.equal(report.final.goods.M.assignment, 'o2');
  assert.equal(report.final.orders.o2.status, 'exchanged');
  assert.equal(report.final.loans.R.available, 1);
  const shipO1 = report.final.certificates.find(cert => cert.kind === 'ship' && cert.order === 'o1');
  assert.equal(shipO1.light, 'office');
});
