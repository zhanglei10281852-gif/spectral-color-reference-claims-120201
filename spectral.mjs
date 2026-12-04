// 光谱、读数与灯型响应的纯函数。
// 色光为抽象四维非负刻度；量值是本地刻度中的精确合成输入，一致性判断一律用精确相等。

export function isNonNegativeNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

export function checkScaleVector(name, value, dim) {
  if (!Array.isArray(value) || value.length !== dim || !value.every(isNonNegativeNumber)) {
    throw new Error(name + ' 应为长度 ' + dim + ' 的非负有限数数组');
  }
  return value;
}

// 读数 = 光谱在各合并段的段内和（宽带读数只约束被实际观察到的组合）
export function binSums(spectrum, bins) {
  return bins.map(bin => bin.reduce((total, band) => total + spectrum[band], 0));
}

// 灯型响应 = 各波段的线性组合
export function lightResponse(spectrum, weights) {
  let total = 0;
  for (let band = 0; band < weights.length; band += 1) total += weights[band] * spectrum[band];
  return total;
}

// 一条读数在某灯型下约束出的响应区间。
// 合并段内灯重恒定则该段响应确定；不恒定则按非负光谱取段内最值。
// 返回 { min, max }；max 为 null 表示存在未覆盖且灯重非零的波段，上界无界。
export function readingRange(values, bins, weights) {
  let min = 0;
  let max = 0;
  let unbounded = false;
  const covered = new Set();
  bins.forEach((bin, index) => {
    let lo = Infinity;
    let hi = -Infinity;
    for (const band of bin) {
      covered.add(band);
      lo = Math.min(lo, weights[band]);
      hi = Math.max(hi, weights[band]);
    }
    min += lo * values[index];
    max += hi * values[index];
  });
  for (let band = 0; band < weights.length; band += 1) {
    if (!covered.has(band) && weights[band] !== 0) unbounded = true;
  }
  return { min, max: unbounded ? null : max };
}

// 在某灯型下，读数器哪些合并段内部灯重不一致（即需要单独测量的波段）
export function unresolvedBins(bins, weights) {
  const out = [];
  bins.forEach((bin, index) => {
    let lo = Infinity;
    let hi = -Infinity;
    for (const band of bin) {
      lo = Math.min(lo, weights[band]);
      hi = Math.max(hi, weights[band]);
    }
    if (lo !== hi) out.push({ bin: index, bands: [...bin] });
  });
  return out;
}

// 候选光谱是否与一条读数精确一致
export function fitsReading(spectrum, bins, values) {
  const sums = binSums(spectrum, bins);
  return sums.every((value, index) => value === values[index]);
}

// 读数器能否把指定波段全部单独分出
export function resolvesBands(bins, bands) {
  return bands.every(band => bins.some(bin => bin.length === 1 && bin[0] === band));
}
