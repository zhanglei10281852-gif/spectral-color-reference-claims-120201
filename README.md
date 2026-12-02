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
