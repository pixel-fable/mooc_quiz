# Validation — 2026-12-15

**Document Type**: Reference

> 本页是公开摘要。账号 ID、昵称、课程答案库与原始截图/抓包不随仓库发布。

## 1. 环境

- Windows + Microsoft Edge（CDP 9222） + Node.js。
- 主框架 `quizauto` 测试与 `packages/` 测试在干净 `npm ci` 后通过。
- 真实机测试使用一个独立测试账号（标识已移除）；不涉及作者的其他账号。

## 2. 离线回归

| 命令 | 结果 |
|---|---|
| `npm --prefix quizauto run verify` | typecheck + 全部测试 + build，通过 |
| `npm run backend:test` | 10 项通过 |
| mock server | 可启动，页面 200 |

## 3. 2026-12-15 真机回归摘要

| 项目 | 结果 |
|---|---|
| 随堂测验（前一日全量） | 23/23 |
| 单元测验 | U2–U9 各 1 次，均 100；U1/U10 开始前剩余 0 次，未尝试（保持 85/95） |
| AI 独立作答 vs 题库 | 160 题中 145 一致，15 条差异；最终由题库兜底后 8 个单元均 100 |
| 课程考试 | 1 次；20 题；提交成功；成绩待平台 2027-01-11 公布 |
| 作业 | 8/8 提交成功并回读 |
| 讨论/自赞 | 1 条自然英文评论 + 自赞成功（1 赞；3 赞需要其他账号） |
| 并发限制弹窗 | 真机触发过，按文本识别、关闭并退避 2000ms 后继续作答 |
| DeepSeek API | 12 次调用，共 57,090 tokens（测试账号当轮） |

## 4. 这次回归修复/覆盖的工程点

- 新框架 `popup-guard`：文本识别 + 叶子按钮点击 + 多层关闭 + 关闭后退避；注册到 ports 的 locate/read/answer/fill/submit/verify。
- `testrun` 一次性授权：账号/课程/runId/有效期/动作绑定，原子消费；旧 SafetyGate 默认路径不变。
- 考试端口、作业诚信声明 opt-in、选项文本精确匹配优先（避免包含关系误选）。
- 测试新增 popup-guard、testrun-permit、fill-choice、exam 等。

## 5. 明确的缺口

- 互评在验证时未开放；`social.review` 仍为 ported。
- OCR / 翻译 / media harvest 仍为 dry-run；`video.watch`、`interactive.question` 为 planned。
- 全站 mock E2E 与多标签并行 E2E 未完成；Controller/Worker 并发只有离线测试。
- 真实考试只此一次，成绩公布后才能最终确认。
- 未创建多账号来刷点赞；3 赞目标未完成。

## 6. 可复现命令

```powershell
cd quizauto
npm ci
npm run verify
cd ..
npm run backend:test
```
