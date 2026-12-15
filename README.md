<div align="center">

<img src="assets/banner.svg" alt="mooc_quiz banner" width="100%" />

# mooc_quiz

**把中国大学 MOOC（icourse163）的浏览器自动化，按一套软 PLC 的控制架构来做。**

[![CI](https://github.com/pixel-fable/mooc_quiz/actions/workflows/verify.yml/badge.svg)](https://github.com/pixel-fable/mooc_quiz/actions/workflows/verify.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Release](https://img.shields.io/github/v/release/pixel-fable/mooc_quiz?display_name=tag&sort=semver)](https://github.com/pixel-fable/mooc_quiz/releases)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20Edge%20CDP-blue)](https://www.icourse163.org)

</div>

> **浏览器是执行终端，页面是现场设备。**
> SafetyGate 负责联锁，Controller 负责调度与租约，FSM / Reconcile / Middleware 负责执行与对账，Ports 负责站点与 CDP 适配。
> 这个项目的目标不是写一个能点的脚本，而是把 **安全、可回读、可恢复、可验证** 做进每一层。

> 仅用于个人学习与自动化研究。使用前请确认你的课程和平台规则；见 [Responsible use](docs/RESPONSIBLE_USE.md)。

---

## 它能做什么

- **随堂测验 / 单元测验 / 考试**：在页面真实作答、回读、预检、提交；支持选择、判断、填空。
- **视频与文档**：推进视频进度、下载课件并转成文本，作为答题材料。
- **讨论 / 互评 / 作业**：讨论回复、互评、文本/附件/录音作业提交；含音频合成后的上传链路。
- **AI 优先、题库兜底**：先让 AI 独立作答，再与自己的题库逐题对比，最后用题库兜底并保留差异报告。
- **安全控制**：SafetyGate、IL 规则、Controller/Worker/租约、Permit、HMI/read-model、一次性 testrun 授权。
- **浏览器端运行时**：`quizauto` 提供页面内答题引擎、拟人化输入、弹窗处理和测试床。
- **真实机适配**：CDP 连接 Microsoft Edge；站点端口在 `packages/site-icourse163`。

## 2026-12-15 全功能回归

在**独立测试账号**上完成的一次全量验证（账号、昵称、课程题库不在公开仓库中）：

| 项目 | 结果 |
|---|---|
| 随堂测验 | 23/23（2026-12-14） |
| 单元测验 | U2–U9 各 1 次，均 **100**；U1/U10 开始前已 0 剩余次数，保持 85/95 |
| AI 独立作答 vs 题库 | 160 题中 **145/160 一致**；15 条差异由题库兜底纠正，最终 8/8 单元满分 |
| 课程考试 | 唯一一次，20 题作答并**提交成功**（成绩 2027-01-11 公布） |
| 作业 | **8/8 已提交**（含文本、翻译、合成语音附件与重交） |
| 讨论 | U9 教师帖发一条自然英文评论 + 自赞；1/3 赞，3 赞需其他账号 |
| 并发限制弹窗 | 真机 U5 作答中触发，自动关闭并退避 2000ms 后继续；最终 100 |
| DeepSeek API | 12 次调用，57,090 tokens（仅测试账号的那一轮） |
| 离线 | `npm run verify` exit 0；`backend:test` 10/10；`acceptance` 7/7 |

详细过程、AI 原始答案与题库差异、失败与限制见 [docs/VALIDATION.md](docs/VALIDATION.md)。

尚未完成：互评（平台 2026-12-21 才开放）；OCR / 翻译 / media harvest 仍是 dry-run；`video.watch` 与 `interactive.question` 仍是 planned。

## 架构

```mermaid
flowchart TB
    CLI["bin/mooc.mjs · CLI"] --> Controller["Controller / lease / heartbeat"]
    Controller --> Worker["Worker"]
    Worker --> Runner["Runner: Reconcile / FSM / Middleware"]
    Runner --> Safety["SafetyGate · IL rules · permits"]
    Runner --> Core["packages/core"]
    Runner --> Caps["packages/capabilities + features"]
    Runner --> Site["packages/site-icourse163"]
    Site --> CDP["CDP / Edge"] --> Page["icourse163 DOM"]
    HMI["HMI / API server"] --> Controller
```

三层思路：**控制面**（Controller、租约、Worker、HMI）→ **执行面**（Reconcile、FSM、Middleware、SafetyGate）→ **现场面**（站点端口、CDP、页面 DOM）。

- `packages/safety`：默认拒绝的安全规则；`quiz.start` 和 `exam.start/exam.submit` 默认走拒绝路径，只有显式、绑定的 testrun 许可才可放行。
- `packages/control`：Controller、租约、心跳、Worker、journal、命令队列、read-model、报警、Permit。
- `packages/core`：流程、状态、配额、题干指纹、actual 对账、观察者。
- `packages/site-icourse163`：随堂、单元测验、讨论、互评、作业、考试端口；并发限制弹窗识别与退避。
- `quizauto/`：浏览器页内运行时（18 个模块）与假 DOM 测试床。

## 快速开始

```powershell
git clone https://github.com/pixel-fable/mooc_quiz.git
cd mooc_quiz/quizauto
npm ci
npm run verify          # typecheck + 全部测试 + build
cd ..
node bin/mooc.mjs help
```

要求：Node.js 22+；Microsoft Edge 以 CDP 调试端口 `9222` 启动；部分遗留 Python 脚本需要 Python 3.13。

常用环境变量：

```powershell
$env:DEEPSEEK_API_KEY = "your-key"   # 只在需要 AI 作答时使用；仓库不内置任何 Key
```

**关于答案库**：仓库只附带一个用于测试的最小 `answer_bank.json` 样例。真实使用请替换为你自己的题库；原作者的课程题库、考试题库、浏览器 profile 与个人运行证据均未上传。

## 能力注册表

`features/` 是本项目的功能卡注册表（13 张），状态含义：`verified`（真机证据）/ `ported`（实现已移植）/ `dry-run`（离线/干跑）/ `planned`（设计）。

| capability | status |
|---|---|
| `assignment.submit` | verified |
| `doc.read` | verified |
| `quiz.attempt` | verified |
| `social.reply` | verified |
| `text.transcribe` | verified |
| `video.complete` | verified |
| `answer.lookup` | ported |
| `social.review` | ported |
| `media.harvest` | dry-run |
| `text.ocr` | dry-run |
| `text.translate` | dry-run |
| `interactive.question` | planned |
| `video.watch` | planned |

## 安全模型

- 默认 **manual**：单元测验和作业提交本来都有人工确认边界；代码里的 SafetyGate 默认不自动开始、不自动提交。
- `testrun.*` 是 ADR-0014 定义的**本次运行/指定账号** opt-in 许可：账号、课程、runId、有效期、动作绑定，一次性使用；不会影响普通路径。
- 弹窗按**文本**识别（并发限制 / 请稍后再试 / 操作过于频繁 / 请求过于频繁 / 系统繁忙），关闭后**退避**；不把限流当成功。
- 所有真实提交都保留回读证据；未知结果不重试，避免重复消耗机会。
- 禁止把 API Key、Cookie、答案库、个人证据写入提交。

## 仓库结构

```text
bin/            CLI 入口
packages/       safety / control / core / capabilities / hosts / site-icourse163
quizauto/       浏览器页内运行时 + 测试
features/       能力注册表与功能卡
tools/          离线模拟站、UIA、会话分析与运维工具
courses/        示例课程配置
fixtures/       测试夹具
tests/          后端 / API 测试
docs/           架构、验证、责任使用说明
```

## 测试与验收

```powershell
cd quizauto && npm run verify    # typecheck + 全套测试 + build
cd .. && npm run backend:test    # 后端与互赞 API 测试
```

最近一次公开快照在干净目录重建 `node_modules` 后：`npm run verify` 通过，`backend:test` 10/10 通过。

## 文档

- [架构说明](docs/ARCHITECTURE.md)
- [验证记录（2026-12-15）](docs/VALIDATION.md)
- [Responsible use / 使用边界](docs/RESPONSIBLE_USE.md)
- [贡献指南](CONTRIBUTING.md)
- [变更记录](CHANGELOG.md)

## 贡献与许可

欢迎提 issue / PR，尤其是站点选择器健壮性、测试夹具、安全规则和跨平台支持。提交前请确保不包含任何账号信息、API Key、答案库或真实课程数据。

本项目以 MIT 许可发布。第三方代码与灵感来源见 [NOTICE.md](NOTICE.md) 与 `LICENSES/`。

## Acknowledgements

感谢这些上游项目与作者：`weiy02/ChinaMOOC-Auto`（MIT，随堂测验模块）、`jiyeguang25/mooc-peer-review-helper`（MIT，互评助手）。还有 OpenPLC / XState / Kubernetes controller-runtime / Temporal / Erlang OTP / TLA+ / fast-check 等只借思想、不引依赖的设计参考。

---

<sub>English: mooc_quiz is a browser-automation project for icourse163, built with soft-PLC ideas: SafetyGate interlocks, Controller leases and workers, a reconcile/FSM/middleware runner, CDP-backed site ports, and a capability registry. Answer banks, credentials, and personal evidence are not included.</sub>
