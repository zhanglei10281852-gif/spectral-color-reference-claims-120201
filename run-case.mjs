// 对案例资料办理完整时间线并输出可检查的 JSON 报告。
// 用法：node run-case.mjs [case.json]

import { readFile } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ClaimsEngine } from './claims-engine.mjs';
import { binSums } from './spectral.mjs';

const bundled = fileURLToPath(new URL('./inputs/case.json', import.meta.url));

const INVENTORY_EVENTS = new Set(['ship', 'checkout', 'returnRef', 'returnedGoods', 'receive']);
const CUSTOMER_EVENTS = new Set(['loanAsk', 'changeLight']);

export function roleForEvent(engine, event) {
  const head = event[0];
  if (engine.hasReader(head) || head === 'checkRef') return 'inspector';
  if (INVENTORY_EVENTS.has(head)) return 'inventory';
  if (CUSTOMER_EVENTS.has(head)) return 'customer';
  throw new Error('无法识别的事件：' + JSON.stringify(event));
}

export function applyEvent(engine, event, role = roleForEvent(engine, event)) {
  const [head, ...args] = event;
  if (engine.hasReader(head)) {
    const [goods, face, light, ref, values] = args;
    return engine.recordReading(role, { reader: head, goods, face, light, ref, values });
  }
  switch (head) {
    case 'checkRef': {
      const [reader, ref, time, values] = args;
      return engine.checkRef(role, { reader, ref, time, values });
    }
    case 'ship': {
      const [goods, order, time] = args;
      return engine.ship(role, { goods, order, time });
    }
    case 'checkout': {
      const [ref, holder, time] = args;
      return engine.checkout(role, { ref, holder, time });
    }
    case 'loanAsk': {
      const [ref, order, time] = args;
      return engine.loanAsk(role, { ref, order, time });
    }
    case 'returnRef': {
      const [ref, holder, time] = args;
      return engine.returnRef(role, { ref, holder, time });
    }
    case 'returnedGoods': {
      const [goods, time] = args;
      return engine.returnedGoods(role, { goods, time });
    }
    case 'receive': {
      const [goods, order, time] = args;
      return engine.receive(role, { goods, order, time });
    }
    case 'changeLight': {
      const [order, goods, light] = args;
      return engine.changeLight(role, { order, goods, light });
    }
    default:
      throw new Error('无法识别的事件：' + JSON.stringify(event));
  }
}

function step(engine, event) {
  const role = roleForEvent(engine, event);
  try {
    return { event, role, ok: true, result: applyEvent(engine, event, role) };
  } catch (error) {
    return { event, role, ok: false, error: error.message };
  }
}

export function runCase(caseData) {
  const engine = new ClaimsEngine(caseData);
  const inputs = caseData.inputs ?? {};
  const controls = caseData.controls ?? {};
  const report = { history: [], inputs: {}, controls: {}, final: null };

  for (const event of caseData.history ?? []) report.history.push(step(engine, event));

  const runInput = name => {
    if (Array.isArray(inputs[name])) report.inputs[name] = step(engine, inputs[name]);
  };
  const runControl = name => {
    if (Array.isArray(controls[name])) report.controls[name] = step(engine, controls[name]);
  };

  // 时间线：更改灯型 → 借用冲突（t3）→ 实际归还与零位卡（t5）→ 原片返还（t6）→ 精测 → 换货（t8）
  runInput('ask');
  const askResult = report.inputs.ask?.ok ? report.inputs.ask.result : null;
  if (askResult?.evaluation?.verdict === 'undetermined') {
    // 质检员按未决结论提交复测计划（需要测哪一段、用哪台读数器）
    askResult.retestPlan = engine.planRetest('inspector', inputs.ask[1]);
  }
  runInput('tryBorrow');
  runControl('again'); // 同一时刻另一客户的取样申请
  runInput('returned');
  runInput('priorReferenceRead');
  runInput('goodsReturn');
  runControl('wrongFace'); // 背面读数只归档，不进入正面结论
  runInput('newReading');
  runInput('replacement');
  runInput('officeOther');
  runInput('exchange');

  // 控制项：候选光谱的三通道读数应与留存值一致
  if (Array.isArray(controls.sameRGB) && caseData.possibleSpectra) {
    const readerId = Object.keys(engine.readers)
      .find(id => engine.readers[id].bins.length === controls.sameRGB.length);
    if (readerId) {
      const spectra = Object.fromEntries(Object.entries(caseData.possibleSpectra)
        .map(([name, spectrum]) => [name, binSums(spectrum, engine.readers[readerId].bins)]));
      const holds = Object.values(spectra)
        .every(values => values.length === controls.sameRGB.length
          && values.every((value, index) => value === controls.sameRGB[index]));
      report.controls.sameRGB = { reader: readerId, expected: [...controls.sameRGB], spectra, holds };
    }
  }

  // 控制项：背面读数不得混入正面结论
  const wrongFace = report.controls.wrongFace;
  if (wrongFace?.ok) {
    const { seq, goods, light } = wrongFace.result;
    const order = Object.values(engine.orders).find(item => item.goods === goods && item.light === light);
    const front = engine.evaluate(goods, light, { allow: order?.allow ?? 0 });
    wrongFace.excludedFromFrontFace = !front.evidence.some(item => item.seq === seq);
    wrongFace.frontFaceVerdict = front.verdict;
  }

  const evaluations = {};
  for (const orderId of Object.keys(engine.orders)) evaluations[orderId] = engine.evaluateOrder(orderId);
  report.final = {
    evaluations,
    claimable: Object.keys(evaluations)
      .filter(id => engine.orders[id].status === 'open' && evaluations[id].verdict === 'pass'),
    ...engine.snapshot(),
  };
  return report;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    if (process.argv.length > 3) throw new Error('用法：node ' + basename(process.argv[1]) + ' [case.json]');
    const text = await readFile(process.argv[2] ?? bundled, 'utf8');
    const report = runCase(JSON.parse(text));
    console.log(JSON.stringify(report, null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
