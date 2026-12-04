# 光谱比对台的参照换色与理赔取样

色光均为抽象四维非负刻度。rgb 的 R 合并第 0、1 段，G、B 各对应另一段。灯型 weights 用于该场景的响应。仅通过零位卡 currentRef 的测量可跨测台对照；checkout 为参照实物借出，returnRef 为实际退回。 灯型响应为各波段的线性组合，allow 是相对真参照响应差绝对值的允许上界。量值在本地刻度中是精确合成输入。旧借用和实际退回是不同事实。

资料目录 inputs 包含 case.json。资料入口只检查文件和 JSON 外层格式。

## 本地运行

使用 Node.js 22 和 npm 安装锁定环境、检查资料并运行测试。

```sh
npm ci --ignore-scripts --no-audit --no-fund
node inspect-inputs.mjs
npm test
```

可向检查入口传入另一个资料目录。输出包含相对文件名及字节数，错误会附上文件名。

## 理赔引擎与案例办理

- `spectral.mjs`：光谱、宽带读数与灯型响应的纯函数（响应区间、未决波段、候选光谱核对）。
- `claims-engine.mjs`：事件引擎。质检员提交设备读数、零位卡与复测计划；库存方签发发货证明、参照借出与退回、换货资格与接收回执；客户申请取样借用与更改使用灯型。记录入档不改写：换面或换色标之前的记录仍按之前的灯型解释，旧出货证明按原用途可查；借用与实际退回是不同事实；同一片不能既标作已留原件又发给另一单。
- `run-case.mjs`：对 `inputs/case.json` 办理完整时间线（历史 → 各命名输入 → 控制项），输出可检查的 JSON 报告。

```sh
node run-case.mjs               # 使用 inputs/case.json
node run-case.mjs 其他案例.json # 指定另一份案例
npm run case                    # 同上（内置资料）
```
