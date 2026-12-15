# QuizAutomation 交付索引

这是当前最终版。旧卡片里的 `quiz_auto_runner.js`、`quiz_auto_runner.txt` 和旧 `data/legacy-exam-1000.js` 都是历史版本；真实题库已迁到 `private/`，公开仓库只保留示例题。

## 直接用

| 用途 | 文件 | 说明 |
|---|---|---|
| 公开版：用户自己粘贴题库 | `dist/quiz-automation.public.js` | 自动打开 SetupPanel，不带真实题库 |
| 可复用库 | `dist/quiz-automation.js` | 不自动启动，接自己的 adapter / data / provider |
| 私有版：本机 1000 题 | `dist/quiz-automation.bundle.js` | 内嵌真实题库，只能自用，不要提交 |
| 完整说明 | `README.md` | 架构、API、Provider、PluginPolicy、GitHub 发布清单 |
| 公开示例题 | `data/example-data.js` | 6 道假题，GitHub 可公开 |
| 测试 | `tests/provider-policy.test.js` | Provider 与插件越权测试 |
| 本地演示 | `examples/mock-quiz.html` | 公开示例 SPA，验证自动选题和不点交卷 |

## 两种压缩包

- `quiz-automation-public.zip`：公开仓库版本，不含 `private/`、不含真实题库、不含私有 bundle。
- `quiz-automation-private.zip`：本机完整版，包含 `private/legacy-exam-1000.js` 和私有 bundle。**不要上传 GitHub。**

## 已整合/已更新

- 1000 题从 `data/` 移到 `private/`，公开版只剩 `example-data.js`。
- 新增 `AnswerProvider`：`bank / manual / remote / none`。
- 新增 `onMiss`：`skip / pause / stop`。
- 新增 `SetupPanel`：粘贴 JSON/文件、校验、模式选择、启动、人工答案输入。
- 新增 `PluginPolicy`：默认 events-only，核心字段冻结，高权限需显式开启。
- 新增 `manual` 等待状态和 `submitManualAnswer()`。
- 新增公开/私有两套构建。
- 新增 `.gitignore` 和 GitHub 发布检查清单。
- 旧 1000 题 bundle 不再作为公开入口。

## 最快验证

```bash
node build.js
node tests/provider-policy.test.js
```

打开 `examples/mock-quiz.html` 看 HUD 和自动答题；需要真实 1000 题时使用私有 bundle。
