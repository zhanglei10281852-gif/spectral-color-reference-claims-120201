// 合成读数、灯型与仓库换货的本地核验引擎。
//
// 事实分层：
// - 读数与零位卡是质检员提交的设备记录，逐条记下片材、面、实际照明与参照色标；
// - 记录一旦入档不改写：换面或换色标之前的记录仍按之前的灯型解释；
// - 借用（checkout / loanAsk）与实际退回（returnRef）是不同事实；
// - 发货证明、换货资格与接收回执由库存方签发，签发后按原用途可查。

import {
  binSums,
  checkScaleVector,
  fitsReading,
  isNonNegativeNumber,
  lightResponse,
  readingRange,
  resolvesBands,
  unresolvedBins,
} from './spectral.mjs';

const ROLE_NAMES = { inspector: '质检员', inventory: '库存方', customer: '客户' };
const LOCATIONS = new Set(['customer', 'store']);

export class ClaimsEngine {
  constructor(config = {}) {
    const lights = config.lights ?? {};
    if (!Object.keys(lights).length) throw new Error('项目至少需要一个灯型');
    this.dim = null;
    this.lights = {};
    for (const [id, weights] of Object.entries(lights)) {
      if (this.dim === null) this.dim = Array.isArray(weights) ? weights.length : 0;
      this.lights[id] = [...checkScaleVector('灯型 ' + id, weights, this.dim)];
    }
    if (!this.dim) throw new Error('灯型刻度维度不能为空');

    this.readers = {};
    for (const [id, reader] of Object.entries(config.readers ?? {})) {
      this.readers[id] = { bins: this.#checkBins(reader?.bins) };
    }

    this.refs = {};
    for (const [id, ref] of Object.entries(config.refs ?? {})) {
      if (!ref || typeof ref.serial !== 'string' || !ref.serial) {
        throw new Error('参照 ' + id + ' 须注明实物编号 serial');
      }
      if (!Number.isInteger(ref.capacity) || ref.capacity < 1) {
        throw new Error('参照 ' + id + ' 的容量应为正整数');
      }
      this.refs[id] = {
        serial: ref.serial,
        capacity: ref.capacity,
        profile: [...checkScaleVector('参照 ' + id + ' 的 profile', ref.profile, this.dim)],
      };
    }
    const refIds = Object.keys(this.refs);
    if (!refIds.length) throw new Error('项目至少需要一片参照色标');
    this.primaryRef = refIds[0];

    this.goods = {};
    for (const [id, item] of Object.entries(config.goods ?? {})) {
      this.goods[id] = this.#initGoods(id, item);
    }
    this.orders = {};
    for (const [id, order] of Object.entries(config.orders ?? {})) {
      this.orders[id] = this.#initOrder(id, order);
    }

    this.possibleSpectra = {};
    for (const [name, spectrum] of Object.entries(config.possibleSpectra ?? {})) {
      this.possibleSpectra[name] = [...checkScaleVector('候选光谱 ' + name, spectrum, this.dim)];
    }

    this.orderRules = { ...(config.orderRules ?? {}) };
    for (const light of Object.keys(this.orderRules)) {
      if (!this.lights[light]) throw new Error('orderRules 引用了未知灯型 ' + light);
    }

    // 入档事实，只追加不改写
    this.readings = [];     // {reader, goods, face, light, ref, values, time}
    this.refChecks = [];    // {reader, ref, values, time, match}
    this.loans = [];        // {ref, holder, out, back}
    this.certs = [];        // 发货证明 / 换货资格 / 接收回执
    this.retestPlans = [];  // 质检员提交的复测计划
    this.events = [];       // 已受理事件日志
  }

  // ---- 基础校验 ----

  #checkBins(bins) {
    if (!Array.isArray(bins) || !bins.length) throw new Error('读数器波段应为非空数组');
    const seen = new Set();
    for (const bin of bins) {
      if (!Array.isArray(bin) || !bin.length) throw new Error('读数器合并段不能为空');
      for (const band of bin) {
        if (!Number.isInteger(band) || band < 0 || band >= this.dim) {
          throw new Error('波段 ' + band + ' 超出 0..' + (this.dim - 1));
        }
        if (seen.has(band)) throw new Error('波段 ' + band + ' 在读数器中重复');
        seen.add(band);
      }
    }
    return bins.map(bin => [...bin]);
  }

  #initGoods(id, item = {}) {
    if (typeof item.face !== 'string' || !item.face) throw new Error('片材 ' + id + ' 须注明当前面');
    if (!LOCATIONS.has(item.current)) throw new Error('片材 ' + id + ' 的位置须为 customer 或 store');
    let spectrum = null;
    if (item.spectrum !== undefined) {
      spectrum = [...checkScaleVector('合成片 ' + id, item.spectrum, this.dim)];
    }
    return { face: item.face, location: item.current, returnedAt: null, retained: false, assignment: null, spectrum };
  }

  #initOrder(id, order = {}) {
    if (!this.goods[order.goods]) throw new Error('订单 ' + id + ' 引用了未知片材 ' + order.goods);
    if (!this.lights[order.light]) throw new Error('订单 ' + id + ' 引用了未知灯型 ' + order.light);
    if (!isNonNegativeNumber(order.allow)) throw new Error('订单 ' + id + ' 的 allow 应为非负有限数');
    return { goods: order.goods, light: order.light, allow: order.allow, status: 'open', lightHistory: [] };
  }

  #needRole(role, expected, action) {
    if (role !== expected) {
      throw new Error(action + '须由' + ROLE_NAMES[expected] + '提交（当前：' + (ROLE_NAMES[role] ?? role) + '）');
    }
  }

  #log(type, role, detail) {
    this.events.push({ seq: this.events.length, type, role, detail });
  }

  #lightWeights(id) {
    const weights = this.lights[id];
    if (!weights) throw new Error('未知灯型 ' + id);
    return weights;
  }

  #readerDef(id) {
    const reader = this.readers[id];
    if (!reader) throw new Error('未知读数器 ' + id);
    return reader;
  }

  #refDef(id) {
    const ref = this.refs[id];
    if (!ref) throw new Error('未知参照 ' + id);
    return ref;
  }

  #goodsState(id) {
    const goods = this.goods[id];
    if (!goods) throw new Error('未知片材 ' + id);
    return goods;
  }

  #orderState(id) {
    const order = this.orders[id];
    if (!order) throw new Error('未知订单 ' + id);
    return order;
  }

  hasReader(id) { return Boolean(this.readers[id]); }
  hasLight(id) { return Boolean(this.lights[id]); }
  hasRef(id) { return Boolean(this.refs[id]); }
  hasGoods(id) { return Boolean(this.goods[id]); }
  hasOrder(id) { return Boolean(this.orders[id]); }

  // ---- 质检员：设备记录 ----

  // 每条读数记下片材、面、实际照明与参照色标，入档后不改写
  recordReading(role, { reader, goods, face, light, ref, values, time = null }) {
    this.#needRole(role, 'inspector', '提交设备读数');
    const readerDef = this.#readerDef(reader);
    this.#goodsState(goods);
    this.#lightWeights(light);
    this.#refDef(ref);
    if (typeof face !== 'string' || !face) throw new Error('读数须注明片材的哪一面');
    checkScaleVector('读数值', values, readerDef.bins.length);
    const record = { reader, goods, face, light, ref, values: [...values], time };
    this.readings.push(record);
    const seq = this.readings.length - 1;
    const fulfilledPlans = [];
    for (const plan of this.retestPlans) {
      if (plan.status !== 'open') continue;
      if (plan.goods !== goods || plan.face !== face || plan.light !== light) continue;
      if (!resolvesBands(readerDef.bins, plan.bands)) continue;
      plan.status = 'fulfilled';
      plan.fulfilledBy = seq;
      fulfilledPlans.push(plan.seq);
    }
    this.#log('reading', role, { seq, reader, goods, face, light, ref });
    return { seq, ...record, fulfilledPlans };
  }

  // 零位卡：仅通过 currentRef 的测量可跨测台对照
  checkRef(role, { reader, ref, values, time = null }) {
    this.#needRole(role, 'inspector', '提交零位卡记录');
    const readerDef = this.#readerDef(reader);
    const refDef = this.#refDef(ref);
    checkScaleVector('零位卡读数', values, readerDef.bins.length);
    const expected = binSums(refDef.profile, readerDef.bins);
    const match = expected.every((value, index) => value === values[index]);
    const record = { reader, ref, values: [...values], time, match };
    this.refChecks.push(record);
    this.#log('checkRef', role, { ref, reader, match });
    return { seq: this.refChecks.length - 1, ...record, expected };
  }

  refStatus(refId) {
    this.#refDef(refId);
    let latest = null;
    for (const check of this.refChecks) if (check.ref === refId) latest = check;
    return latest
      ? { checked: true, match: latest.match, at: latest.time }
      : { checked: false, match: null, at: null };
  }

  // 质检员提交复测计划（仅当指定灯型下结论未定）
  planRetest(role, orderId) {
    this.#needRole(role, 'inspector', '提交复测计划');
    const order = this.#orderState(orderId);
    const evaluation = this.evaluateOrder(orderId);
    if (evaluation.verdict !== 'undetermined') {
      throw new Error('订单 ' + orderId + ' 当前结论为 ' + evaluation.verdict + '，无需复测');
    }
    const plan = {
      seq: this.retestPlans.length,
      order: orderId,
      goods: order.goods,
      face: evaluation.face,
      light: evaluation.light,
      bands: evaluation.needed.bands,
      readers: evaluation.needed.suggestReaders,
      status: 'open',
      fulfilledBy: null,
    };
    this.retestPlans.push(plan);
    this.#log('retestPlan', role, { order: orderId, bands: plan.bands });
    return plan;
  }

  // ---- 推断 ----

  // 指定片材（某一面）在指定灯型下的结论。
  // 宽带读数只约束被观察到的组合：结论分"针对该灯的确定结论"与"需要测哪一段"。
  evaluate(goodsId, lightId, { allow = 0, face, narrowUse = false } = {}) {
    const goods = this.#goodsState(goodsId);
    const weights = this.#lightWeights(lightId);
    const useFace = face ?? goods.face;
    if (!isNonNegativeNumber(allow)) throw new Error('allow 应为非负有限数');

    const evidence = [];
    this.readings.forEach((reading, seq) => {
      if (reading.goods !== goodsId || reading.face !== useFace) return;
      const status = this.refStatus(reading.ref);
      evidence.push({
        seq,
        reader: reading.reader,
        light: reading.light,
        ref: reading.ref,
        values: [...reading.values],
        time: reading.time,
        refChecked: status.checked,
        refMatch: status.match,
      });
    });

    const refsUsed = [...new Set(evidence.map(item => item.ref))];
    const refId = refsUsed[0] ?? this.primaryRef;
    const refResponse = lightResponse(this.refs[refId].profile, weights);
    const refStat = this.refStatus(refId);

    let min = 0;
    let max = null;
    const covered = new Set();
    const neededBands = new Set();
    const neededDetails = [];
    for (const item of evidence) {
      const reading = this.readings[item.seq];
      const reader = this.readers[reading.reader];
      reader.bins.forEach(bin => bin.forEach(band => covered.add(band)));
      const range = readingRange(reading.values, reader.bins, weights);
      min = Math.max(min, range.min);
      if (range.max !== null) max = max === null ? range.max : Math.min(max, range.max);
      for (const entry of unresolvedBins(reader.bins, weights)) {
        entry.bands.forEach(band => neededBands.add(band));
        neededDetails.push({ seq: item.seq, reader: reading.reader, bin: entry.bin, bands: entry.bands });
      }
    }
    for (let band = 0; band < this.dim; band += 1) {
      if (evidence.length && !covered.has(band) && weights[band] !== 0) neededBands.add(band);
    }
    if (!evidence.length && !goods.spectrum) {
      for (let band = 0; band < this.dim; band += 1) if (weights[band] !== 0) neededBands.add(band);
    }

    // 合成片：光谱为精确已知，响应直接确定
    let synthetic = false;
    if (goods.spectrum) {
      synthetic = true;
      const exact = lightResponse(goods.spectrum, weights);
      min = Math.max(min, exact);
      max = max === null ? exact : Math.min(max, exact);
    }

    // 项目声明的候选光谱：逐条核对是否符合全部观测
    const candidates = [];
    for (const [name, spectrum] of Object.entries(this.possibleSpectra)) {
      const fits = evidence.every(item => {
        const reading = this.readings[item.seq];
        return fitsReading(spectrum, this.readers[reading.reader].bins, reading.values);
      }) && (!goods.spectrum || spectrum.every((value, index) => value === goods.spectrum[index]));
      const candidateResponse = lightResponse(spectrum, weights);
      candidates.push({
        name,
        fits,
        response: candidateResponse,
        withinAllow: Math.abs(candidateResponse - refResponse) <= allow,
      });
    }

    // 区间结论：对任意符合观测的光谱成立
    const within = value => Math.abs(value - refResponse) <= allow;
    let intervalVerdict;
    let reason = null;
    if (!evidence.length && !goods.spectrum) {
      intervalVerdict = 'undetermined';
      reason = '无适用读数';
    } else if (max !== null && within(min) && within(max)) {
      intervalVerdict = 'pass';
    } else if (min - refResponse > allow || (max !== null && refResponse - max > allow)) {
      intervalVerdict = 'fail';
      reason = '响应超出允许上界';
    } else {
      intervalVerdict = 'undetermined';
      reason = '多种光谱可能符合观测';
    }
    if (refsUsed.length > 1) {
      intervalVerdict = 'undetermined';
      reason = '读数参照不一致';
    }

    // 候选结论：在项目声明的可能光谱内成立（须有实际观测，空证据不算符合）
    const fitting = candidates.filter(candidate => candidate.fits);
    let candidateVerdict = null;
    if ((evidence.length || goods.spectrum) && fitting.length) {
      candidateVerdict = fitting.every(candidate => candidate.withinAllow) ? 'pass'
        : fitting.every(candidate => !candidate.withinAllow) ? 'fail'
        : 'undetermined';
    }

    let verdict = intervalVerdict;
    let basis = 'interval';
    if (verdict === 'undetermined' && candidateVerdict && candidateVerdict !== 'undetermined') {
      verdict = candidateVerdict;
      basis = 'candidates';
      reason = null;
    }

    const bands = [...neededBands].sort((a, b) => a - b);
    const suggestReaders = bands.length
      ? Object.keys(this.readers).filter(id => resolvesBands(this.readers[id].bins, bands))
      : [];

    const result = {
      goods: goodsId,
      face: useFace,
      light: lightId,
      allow,
      ref: refId,
      refResponse,
      refChecked: refStat.checked,
      refMatch: refStat.match,
      evidence,
      synthetic,
      range: { min, max },
      passInterval: [refResponse - allow, refResponse + allow],
      candidates,
      intervalVerdict,
      candidateVerdict,
      verdict,
      basis,
      reason,
      needed: { bands, details: neededDetails, suggestReaders },
      narrowUse: null,
    };

    // 是否可先给窄用途证明（如办公室用途）
    if (narrowUse) {
      for (const [light, rule] of Object.entries(this.orderRules)) {
        if (rule !== 'narrow use' || light === lightId || !this.lights[light]) continue;
        const sub = this.evaluate(goodsId, light, { allow, face: useFace });
        if (sub.verdict === 'pass') {
          result.narrowUse = { light, rule, verdict: 'pass', range: sub.range, refResponse: sub.refResponse };
          break;
        }
      }
    }
    return result;
  }

  evaluateOrder(orderId) {
    const order = this.#orderState(orderId);
    const result = this.evaluate(order.goods, order.light, { allow: order.allow, narrowUse: true });
    return { order: orderId, status: order.status, ...result };
  }

  // ---- 库存方：发货、借用、换货 ----

  ship(role, { goods, order, time = null }) {
    this.#needRole(role, 'inventory', '签发发货');
    const orderState = this.#orderState(order);
    const goodsState = this.#goodsState(goods);
    if (orderState.goods !== goods) {
      throw new Error('订单 ' + order + ' 的片材是 ' + orderState.goods + '，与 ' + goods + ' 不符');
    }
    if (orderState.status !== 'open') {
      throw new Error('订单 ' + order + ' 当前状态 ' + orderState.status + '，不能重复发货');
    }
    if (goodsState.retained) throw new Error('片材 ' + goods + ' 已留原件，不能发给另一单');
    if (goodsState.assignment !== null && goodsState.assignment !== order) {
      throw new Error('片材 ' + goods + ' 已发给订单 ' + goodsState.assignment);
    }
    const evaluation = this.evaluateOrder(order);
    if (evaluation.verdict !== 'pass') {
      throw new Error('订单 ' + order + ' 在 ' + orderState.light + ' 下证据不足（' + evaluation.verdict + '），不能发货');
    }
    const cert = {
      seq: this.certs.length,
      kind: 'ship',
      order,
      goods,
      light: orderState.light,
      allow: orderState.allow,
      verdict: 'pass',
      range: evaluation.range,
      refResponse: evaluation.refResponse,
      evidence: evaluation.evidence.map(item => item.seq),
      time,
    };
    this.certs.push(cert);
    orderState.status = 'shipped';
    this.#log('ship', role, { order, goods, cert: cert.seq });
    return { ...cert };
  }

  checkout(role, { ref, holder, time = null }) {
    this.#needRole(role, 'inventory', '办理参照借出');
    const refDef = this.#refDef(ref);
    if (typeof holder !== 'string' || !holder) throw new Error('须注明借出对象');
    const outstanding = this.loans.filter(loan => loan.ref === ref && loan.back === null);
    if (outstanding.length >= refDef.capacity) {
      throw new Error('参照 ' + ref + ' 已借出（' + outstanding.map(loan => loan.holder).join('、') + '），容量 ' + refDef.capacity);
    }
    const loan = { ref, holder, out: time, back: null };
    this.loans.push(loan);
    this.#log('checkout', role, { ref, holder });
    return { ...loan };
  }

  // 实际退回须对应未还的借出：旧借用和实际退回是不同事实
  returnRef(role, { ref, holder, time = null }) {
    this.#needRole(role, 'inventory', '办理参照退回');
    this.#refDef(ref);
    const loan = this.loans.find(item => item.ref === ref && item.holder === holder && item.back === null);
    if (!loan) throw new Error('没有 ' + holder + ' 持有 ' + ref + ' 的未还借出，退回与旧借用是不同事实');
    if (time !== null && loan.out !== null && time < loan.out) throw new Error('退回时间早于借出时间');
    loan.back = time;
    this.#log('returnRef', role, { ref, holder });
    return { ...loan };
  }

  loanAsk(role, { ref, order, time = null }) {
    this.#needRole(role, 'customer', '申请取样借用');
    const refDef = this.#refDef(ref);
    this.#orderState(order);
    const outstanding = this.loans.filter(loan => loan.ref === ref && loan.back === null);
    if (outstanding.length >= refDef.capacity) {
      const result = {
        granted: false,
        ref,
        order,
        time,
        reason: '参照 ' + ref + ' 已借出，须实际归还或确认再借',
        holders: outstanding.map(loan => ({ holder: loan.holder, out: loan.out })),
      };
      this.#log('loanAsk', role, { ref, order, granted: false });
      return result;
    }
    const loan = { ref, holder: order, out: time, back: null };
    this.loans.push(loan);
    this.#log('loanAsk', role, { ref, order, granted: true });
    return { granted: true, ref, order, time, loan: { ...loan } };
  }

  loanStatus(refId) {
    const refDef = this.#refDef(refId);
    const outstanding = this.loans
      .filter(loan => loan.ref === refId && loan.back === null)
      .map(loan => ({ holder: loan.holder, out: loan.out }));
    return { ref: refId, capacity: refDef.capacity, outstanding, available: refDef.capacity - outstanding.length };
  }

  returnedGoods(role, { goods, time = null }) {
    this.#needRole(role, 'inventory', '办理片材退回');
    const state = this.#goodsState(goods);
    if (state.location !== 'customer') throw new Error('片材 ' + goods + ' 不在客户处，无法登记退回');
    state.location = 'store';
    state.returnedAt = time;
    this.#log('returnedGoods', role, { goods });
    return { goods, location: state.location, returnedAt: time };
  }

  // 换货：原片须实际返还，换货片须在库、未留原件、未发给另一单，且在订单灯型下通过
  receive(role, { goods, order, time = null }) {
    this.#needRole(role, 'inventory', '签发换货资格与接收回执');
    const orderState = this.#orderState(order);
    const replacement = this.#goodsState(goods);
    if (goods === orderState.goods) throw new Error('换货片不能是原片');
    if (orderState.status === 'exchanged') throw new Error('订单 ' + order + ' 已经换走，不能重复换货');
    const original = this.goods[orderState.goods];
    if (original.location !== 'store' || original.returnedAt === null) {
      throw new Error('原片 ' + orderState.goods + ' 未实际返还，不能换货');
    }
    const originalEvaluation = this.evaluate(orderState.goods, orderState.light, { allow: orderState.allow });
    if (originalEvaluation.verdict === 'pass') {
      throw new Error('原片 ' + orderState.goods + ' 仍满足订单用途，无需换货');
    }
    if (replacement.retained) throw new Error('片材 ' + goods + ' 已留原件，不能发给另一单');
    if (replacement.assignment !== null) throw new Error('片材 ' + goods + ' 已发给订单 ' + replacement.assignment);
    if (replacement.location !== 'store') throw new Error('片材 ' + goods + ' 不在库中');
    const evaluation = this.evaluate(goods, orderState.light, { allow: orderState.allow });
    if (evaluation.verdict !== 'pass') {
      throw new Error('换货片 ' + goods + ' 在 ' + orderState.light + ' 下未通过（' + evaluation.verdict + '）');
    }
    const eligibility = {
      seq: this.certs.length,
      kind: 'exchangeEligibility',
      order,
      from: orderState.goods,
      to: goods,
      light: orderState.light,
      allow: orderState.allow,
      verdict: 'pass',
      range: evaluation.range,
      refResponse: evaluation.refResponse,
      evidence: evaluation.evidence.map(item => item.seq),
      time,
    };
    this.certs.push(eligibility);
    const receipt = {
      seq: this.certs.length,
      kind: 'receipt',
      order,
      goods,
      time,
      note: '订单 ' + order + ' 原片 ' + orderState.goods + ' 留原件，换发 ' + goods,
    };
    this.certs.push(receipt);
    replacement.assignment = order;
    replacement.location = 'customer';
    original.retained = true;
    orderState.status = 'exchanged';
    this.#log('receive', role, { order, goods, eligibility: eligibility.seq, receipt: receipt.seq });
    return { eligibility: { ...eligibility }, receipt: { ...receipt } };
  }

  // ---- 客户 ----

  // 更改使用灯型：旧出货证明仍按原用途可查
  changeLight(role, { order, goods, light }) {
    this.#needRole(role, 'customer', '更改使用灯型');
    const orderState = this.#orderState(order);
    if (orderState.goods !== goods) {
      throw new Error('订单 ' + order + ' 的片材是 ' + orderState.goods + '，与 ' + goods + ' 不符');
    }
    this.#lightWeights(light);
    const previous = orderState.light;
    orderState.lightHistory.push({ light: previous });
    orderState.light = light;
    const evaluation = this.evaluateOrder(order);
    this.#log('changeLight', role, { order, previous, light });
    return { order, previous, light, evaluation, certificates: this.certificates({ order }) };
  }

  // ---- 测量面变更：之前的记录仍按之前的面与灯型解释 ----

  setFace(role, { goods, face }) {
    this.#needRole(role, 'inspector', '变更测量面');
    const state = this.#goodsState(goods);
    if (typeof face !== 'string' || !face) throw new Error('须注明新测量面');
    const previous = state.face;
    state.face = face;
    this.#log('setFace', role, { goods, previous, face });
    return { goods, previous, face };
  }

  // ---- 项目扩展：新增灯型、读数器、参照、合成片和需求后照常办理 ----

  addLight(id, weights) {
    if (this.lights[id]) throw new Error('灯型 ' + id + ' 已存在');
    this.lights[id] = [...checkScaleVector('灯型 ' + id, weights, this.dim)];
    this.#log('addLight', 'project', { light: id });
    return { light: id };
  }

  addReader(id, bins) {
    if (this.readers[id]) throw new Error('读数器 ' + id + ' 已存在');
    this.readers[id] = { bins: this.#checkBins(bins) };
    this.#log('addReader', 'project', { reader: id });
    return { reader: id };
  }

  addRef(id, { serial, capacity, profile }) {
    if (this.refs[id]) throw new Error('参照 ' + id + ' 已存在');
    if (typeof serial !== 'string' || !serial) throw new Error('参照 ' + id + ' 须注明实物编号 serial');
    if (!Number.isInteger(capacity) || capacity < 1) throw new Error('参照 ' + id + ' 的容量应为正整数');
    this.refs[id] = { serial, capacity, profile: [...checkScaleVector('参照 ' + id + ' 的 profile', profile, this.dim)] };
    this.#log('addRef', 'project', { ref: id });
    return { ref: id };
  }

  addGoods(id, item) {
    if (this.goods[id]) throw new Error('片材 ' + id + ' 已存在');
    this.goods[id] = this.#initGoods(id, item);
    this.#log('addGoods', 'project', { goods: id });
    return { goods: id };
  }

  addOrder(id, order) {
    if (this.orders[id]) throw new Error('订单 ' + id + ' 已存在');
    this.orders[id] = this.#initOrder(id, order);
    this.#log('addOrder', 'project', { order: id });
    return { order: id };
  }

  // ---- 查询 ----

  certificates({ order, goods, kind } = {}) {
    return this.certs
      .filter(cert => (order === undefined || cert.order === order)
        && (goods === undefined || cert.goods === goods || cert.to === goods || cert.from === goods)
        && (kind === undefined || cert.kind === kind))
      .map(cert => ({ ...cert }));
  }

  snapshot() {
    const goods = Object.fromEntries(Object.entries(this.goods)
      .map(([id, state]) => [id, { ...state, spectrum: state.spectrum ? [...state.spectrum] : null }]));
    const orders = Object.fromEntries(Object.entries(this.orders)
      .map(([id, state]) => [id, { ...state, lightHistory: state.lightHistory.map(entry => ({ ...entry })) }]));
    const loans = {};
    for (const id of Object.keys(this.refs)) loans[id] = this.loanStatus(id);
    return {
      goods,
      orders,
      loans,
      certificates: this.certificates(),
      retestPlans: this.retestPlans.map(plan => ({ ...plan })),
      events: this.events.map(event => ({ ...event })),
    };
  }
}
