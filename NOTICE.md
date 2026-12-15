# NOTICE · 第三方代码与许可声明

本项目（mooc_quiz）以 MIT 许可发布，但包含**移植自第三方**的代码。按 MIT 许可要求保留以下声明。

## 1. ChinaMOOC-Auto（随堂测验模块）

- **来源**：https://github.com/weiy02/ChinaMOOC-Auto
- **作者**：weiy02
- **许可**：MIT License
- **移植范围**：quizauto/src/35-quiz-lite.js（原 main.js 第 22–4295 行，机械切片，逻辑未改动）
- **我们的改动**：3 处，均在源码内以 [我们的微调] 标注
  1. lqContext 的 courseKey 正则增加 /learn/ 兜底（本课路径无 /mooc/ 前缀）
  2. lqContext 的 unitId 兼容 URL 里的 cid 参数
  3. lqSetBlank 增加 focus / input / blur（原实现只 setNativeValue + change，Vue 模型不更新）
- **移植形态**：外层 IIFE + 门面由本项目编写；切片本体字节级保留

另移植其弹题拦截思路（quizauto/src/34-popup-guard.js），同样 MIT。

## 2. mooc-peer-review-helper（作业互评 / 自评页内助手）

- **来源**：https://github.com/jiyeguang25/mooc-peer-review-helper
- **作者**：极夜光 (jiyeguang25)
- **许可**：MIT License
- **移植范围**：`packages/site-icourse163/review-helper.js`（按上游 v3.5.0 的互评/自评流程改写为 headless API；去掉浮动面板/UI，保留选区、评语、提交确认、下一份/返回列表与停止规则）
- **我们的改动**：
  1. 去掉 userscript 面板与手动按钮，暴露 `window.__moocReviewHelper`；
  2. 提供 `runReview({ mode, peerCount, selfCount, comment, goBack })`；
  3. 保留 `task.live=true` 前置门（见 `packages/site-icourse163/review.mjs`）；缺省不提交；
  4. 增加离线 happy-dom 测试 `quizauto/tests/review-helper.test.mjs`。
- **移植形态**：页面侧脚本，仍由 CDP 注入；不是自动启动的 userscript。
- **许可证全文**：`LICENSES/jiyeguang25-mooc-peer-review-helper-MIT.txt`（上游 commit `57f36e9`）。

## 3. 其他参考（仅学习，未复制代码）

| 项目 | 许可 | 用途 |
|---|---|---|
| ocsjs/ocsjs | MIT | 架构参考（三层 IO 映射、题型注册表） |
| Scwizard/jiangsu-safety-platform-skip | Apache-2.0 | 题干指纹思路、答案文本键 |
| GaryBeijing/HomeworkKiller4BJTU | Apache-2.0 | 插件包模型、失败截图 |
| ginnnnnncc/GinsMooc | **无 LICENSE** | 仅调用其公开 HTTP 接口，**未复制代码** |
| CodFrm/cxmooc-tools | MIT | 题库/作业答题思路参考；未复制代码 |
| DuckSoft/AutoRate4iCourse163 | MIT | 互评自动评分老脚本参考；未复制代码 |
| E011011101001/icourse163-auto-mark | MIT | 互评自动评分极简脚本参考；未复制代码 |
| whale4113/mooc-helper | MIT | 单元测验/作业/考试答案查询参考；未复制代码 |
| XenoAmess/icourse163_auto_full_score_review | **无 LICENSE** | 互评脚本只读参考；未复制代码 |

## 4. 运行时依赖

运行时**零第三方依赖**（只用 Node 内置模块）。开发期依赖见 quizauto/package.json 的 devDependencies
（happy-dom、typescript、c8）。

---

MIT License 全文见 https://opensource.org/licenses/MIT
