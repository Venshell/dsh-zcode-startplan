# Contributors

感谢所有为这个项目报告问题、提供证据、提出建议和提交代码的人。以下按 GitHub issue 与 PR 的作者整理。

## 维护者

- [Venshell](https://github.com/Venshell)

## 代码贡献

- [lehuaner](https://github.com/lehuaner) — 修复推理端点版本闸门导致的零内容误报（#10）、补齐 1.0.6 CHANGELOG 与版本同步（#12）、模型目录合并权益来源与分模型版本闸门（#16），并报告 npm 发布版本滞后问题（#11）、提出 billing 抖动挤出权益模型目录的修复（#20）。
- [Luckyre](https://github.com/Luckyre) — 报告上游版本闸门抬高导致 GLM-5.4 等模型静默无输出（#22），提供脱敏 A/B 消融证据，并提出将内置版本下限抬到 4.2.0（#23）；该下限已吸收进 #24 合并。
- [mojuan661](https://github.com/mojuan661) — 新增左侧栏入口「ZCode 账号池」全局面板（#28）。
- [stitanap](https://github.com/stitanap) — 提出领取 1004、balance 隐藏 plan、429 误报与 1004 冷却的修复（#15）。

## Issue 报告与建议

- [HAN102300](https://github.com/HAN102300) — 报告 DSH 0.4.0-rc.1 下插件因硬依赖 `timer`（宿主已改名 `std:timer`）无法激活，并给出根因与修复方案（#32）。
- [346865538](https://github.com/346865538) — 报告 API 路径图片被静默降级为占位文本，并提交修复 PR（#30、#31）。
- [qzy207926](https://github.com/qzy207926) — 报告回退通道终止失败块未脱敏（#2）、额度用尽时仍发请求并长时间挂起（#4）。
- [5464jmy](https://github.com/5464jmy) — 请求更新（#3），报告上游风控拦截（#5）与额度用尽报错（#9）。
- [Aress001](https://github.com/Aress001) — 实测 0.2.2-rc.3 并报告 imageRequestTarget 缺失、probe 误报、last_error 不清空等缺陷（#6）。
- [null-z](https://github.com/null-z) — 报告 3012 错误（#7）。
- [xlive2233](https://github.com/xlive2233) — 报告 `cannot get property "sessions" without inject`（#8）。
- [YIEMM](https://github.com/YIEMM) — 建议支持 ZCode 赠送的 GLM-5.4 模型（#14）。
