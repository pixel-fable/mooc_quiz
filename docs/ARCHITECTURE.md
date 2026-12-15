# Architecture

**Document Type**: Explanation

> 把浏览器自动化当作软 PLC 系统来组织：页面是现场设备，CDP 是 I/O 总线，端口是现场层，Runner/FSM 是执行层，Controller 是控制层，SafetyGate 是独立的安全联锁。

## 1. 设计目标

- **可回读**：每个阶段都要有页面/DOM/平台回读证据，不把点击成功当作完成。
- **安全默认拒绝**：不知道、未授权、结果不确定时停，不自动重试不可逆动作。
- **可分层复用**：能力（capabilities）、站点绑定（site）、宿主传输（hosts）、策略（safety/policy）分开。
- **可审计**：运行事件、证据、授权、API 用量都有记录。
- **站点可替换**：新增平台优先写站点端口，而不是把选择器塞进 `quizauto`。

## 2. 分层

| 层 | 目录 | 职责 |
|---|---|---|
| 安全联锁 | `packages/safety/` | 默认拒绝的高风险动作、规则表、实例化 gate |
| 控制面 | `packages/control/` | Controller、租约、心跳、Worker、事件 journal、命令队列、报警、Permit、read-model |
| 执行框架 | `packages/core/` | FSM、Middleware、Runner、Reconcile、配额、状态、题干指纹、actual 对账 |
| 能力/站点/宿主 | `packages/capabilities/`、`packages/site-icourse163/`、`packages/hosts/` | 能力契约与能力卡、站点端口、CDP/扩展等宿主适配 |
| 浏览器运行时 | `quizauto/` | 页面内模块（18 个）、输入拟人化、答题、弹窗处理与测试床 |
| 入口/运维 | `bin/`、`tools/` | CLI、HMI/API server、mock 站点、定位与文档工具 |

## 3. 执行模型

1. **Controller** 负责 task/run 的调度、租约与单写者约束；Worker 只执行持租约的任务。
2. **Runner** 把任务交给 FSM，每步可以经过 Middleware（日志、重试、超时、事件）。
3. **SafetyGate** 是危险动作的独立出口：规则不满足就拒绝或降级为人工状态。
4. **Ports** 把执行动作映射为 locate / read / answer / fill / submit / verify 等站点工序。
5. **Verify/Reconcile** 用页面回读或平台接口结果对账状态，不依赖 `learned` 等弱信号。

事件按 task 生命周期输出，read-model 和 HMI 只读观察运行状态。

## 4. 安全边界

- 普通路径：`quiz.start` 永远拒绝；单元测验默认 manual；考试默认拒绝自动开始/提交。
- `testrun.*`（ADR-0014）：绑定账号、课程、runId、有效期、动作，一次使用；不影响普通路径。
- 速率限制弹窗按可见文本识别，关闭后递增退避；不把限流弹窗的确认当作成功证据。
- 不可逆动作结果不确定时不重试。

## 5. 能力注册表

`features/` 中每张卡片包含 id、能力、接口、runtime、站点、来源、测试、状态和证据；新功能应先写卡再实现。状态：

- `verified`：有真机证据；
- `ported`：实现已移植；
- `dry-run`：离线/干跑路径；
- `planned`：仅设计。

## 6. 站点端口

`packages/site-icourse163/` 包括：`ports.mjs`（随堂与通用端口）、`unitquiz.mjs`（单元测验）、`discuss.mjs`（讨论）、`review.mjs`（互评）、`assignment-submit.mjs`（作业）、`exam.mjs`（考试）、`popup-guard.mjs`（并发限制弹窗）、`cdp.mjs`（CDP 原语）。

新增站点时，优先新增 `packages/site-<name>/`，让 `packages/core` 与 `quizauto` 不绑定具体 URL。

## 7. 数据与答案

答案来源应当可插拔：AI 独立作答 → 与用户题库对比 → 题库兜底。公开仓库中的 `answer_bank.json` 只是最小测试样例；真实题库、考试题库与个人数据不入库。
