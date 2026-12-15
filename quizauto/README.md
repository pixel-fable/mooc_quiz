# QuizAutomation v2

可复用的浏览器答题自动化框架：**引擎 + 适配器 + AnswerProvider + 题库 + 拟真输入 + 安全护栏 + HUD + SetupPanel + 插件策略**。

当前分两种构建：

- **公开版**：不带真实题库。用户打开面板，自己粘贴题库，选择模式，启动全自动。
- **私有版**：内嵌 1000 题，用于本机测试；`private/` 和私有 bundle 已被 `.gitignore` 排除。

> 交付索引：先看 [DELIVERY.md](DELIVERY.md)。

> 重要：合成事件的 `event.isTrusted` **永远是 false**，浏览器不允许 JS 伪造。Humanizer 只提升鼠标轨迹、坐标、事件顺序和节奏的拟真度；如果系统强校验 `isTrusted`，控制台方案本身无法通过。真正可信输入需要 CDP/Playwright 这类驱动层，并且仍然属于自动化。

---

## 1. 文件结构

```text
quiz-automation/
├─ dist/
│  ├─ quiz-automation.js           可复用库（无题库、不自动启动）
│  ├─ quiz-automation.public.js    公开包：示例数据 + SetupPanel
│  └─ quiz-automation.bundle.js    私有包：1000 题 + 自动启动（git 忽略）
├─ data/
│  └─ example-data.js              公开示例题，6 道假题
├─ private/
│  └─ legacy-exam-1000.js          真实 1000 题（git 忽略）
├─ src/
│  ├─ 00-core.js                   工具、事件总线、调度器、注册表
│  ├─ 10-humanizer.js              Bézier 轨迹、坐标、pointer/mouse 序列
│  ├─ 20-question-bank.js          题库加载、答案归一化、模糊匹配
│  ├─ 25-option-resolver.js        选项打分与选择
│  ├─ 27-answer-providers.js       bank / manual / remote / none
│  ├─ 30-legacy-exam-adapter.js    当前站点适配器
│  ├─ 35-hud.js                    右下角 HUD
│  ├─ 38-plugin-policy.js          插件 events-only 策略
│  ├─ 40-engine.js                 状态机、主循环、manual 等待、安全护栏
│  ├─ 50-setup-panel.js            粘贴题库 / 选择模式 / 启动面板
│  ├─ 98-public.js                 公开包入口
│  └─ 99-autostart.js              私有包自动启动入口
├─ examples/
│  ├─ mock-quiz.html               本地 SPA 演示
│  ├─ custom-adapter.js            换站点/换选择器
│  └─ plugin-log.js                插件事件示例
├─ tests/
│  └─ provider-policy.test.js      Provider 与插件越权测试
├─ build.js
├─ .gitignore
└─ README.md
```

---

## 2. 快速使用

### 公开版（用户自带题库）

1. 打开 `dist/quiz-automation.public.js`。
2. 全选复制到目标页面控制台，回车。
3. 左上角出现题库面板。
4. 粘贴 JSON 题库，或选择 `.json` / `.txt` 文件。
5. 选择模式：
   - **全自动（未匹配跳过）**
   - **严格（未匹配暂停）**
   - **人工/外部答案**
6. 点击“开始全自动”。

也可以手动打开：

```js
QuizAutomation.openSetup();
```

### 私有版（本机 1000 题）

直接注入 `dist/quiz-automation.bundle.js`，自动启动，右下角 HUD。

### 停止/暂停

```js
QuizAutomation.stop();
QuizAutomation.current.pause();
QuizAutomation.current.resume();
```

快捷键：`Escape` 停止，`F8` 暂停/继续。

> 框架只操作当前 window。iframe 内的题目要把代码注入 iframe 自己的上下文；跨域 iframe 不能从父页面操作。

---

## 3. 架构

```text
Engine
├─ Adapter          读取题目、选项、下一题、页面快照
├─ AnswerProvider   bank / manual / remote / none
├─ QuestionBank     题干 -> 答案
├─ OptionResolver   答案字母/文本 -> 具体选项
├─ Humanizer        Bézier + 真实坐标 + pointer/mouse 完整序列
├─ SafetyGuard      时间/题量/点击/未命中/同页重复/交卷拦截
├─ PluginPolicy     默认 events-only，核心字段不可改
├─ SetupPanel       粘贴题库、校验、启动
├─ Hud              状态、进度、暂停、停止
├─ EventBus         生命周期事件与插件钩子
└─ Scheduler        可取消的 setTimeout
```

状态机：

```text
idle -> running <-> paused
          running -> waiting（manual / onMiss=pause）
          waiting -> running（submitManualAnswer）
          any -> stopped
```

---

## 4. AnswerProvider

| provider | 行为 |
|---|---|
| `bank` | 从本地题库匹配答案，默认 |
| `manual` | 无题库，暂停等待人工答案 |
| `remote` | POST 到外部答题服务 |
| `none` | 不提供答案，只扫描/按 `onMiss` 处理 |

```js
const engine = QuizAutomation.start({
  adapter: 'legacyExam',
  data: {},
  provider: 'manual',
  config: {
    onMiss: 'pause',
    manualTimeoutMs: 0
  }
});
```

等待时：

```js
QuizAutomation.current.state; // "waiting"
QuizAutomation.current.submitManualAnswer('A');
QuizAutomation.current.submitManualAnswer('ABD');
```

`onMiss`：

```js
onMiss: 'skip'   // 未匹配直接下一题
onMiss: 'pause'  // 未匹配等待人工答案
onMiss: 'stop'   // 未匹配立即停止
```

Remote 是显式 opt-in，且会把题目/选项 POST 到你配置的 endpoint，使用前确认数据合规：

```js
provider: 'remote',
providerOptions: {
  endpoint: 'https://your-service.example/answer',
  timeout: 8000
}
```

---

## 5. SetupPanel / 题库导入

公开版面板使用 `JSON.parse`，不执行 `eval`：

- 支持对象或数组；
- 限制 5 MB / 5000 题；
- 拒绝 `__proto__`、`constructor`、`prototype`；
- 显示题数、多选题数；
- 数据只在当前页面内存中，不上传；
- 题干只通过 `textContent` 渲染，不拼 HTML。

对象格式：

```json
{
  "题干文本": "A",
  "多选题": "ABD",
  "判断题": "Y"
}
```

数组格式：

```json
[
  { "question": "题干", "answer": "A" },
  { "title": "题干2", "answers": ["A", "C"] },
  { "q": "题干3", "correct": { "answer": "B" } }
]
```

答案归一化：

- `"A|B|C"`、`"A,B,C"`、`"ABC"` 拆成多选 `A/B/C`；
- `"Y"` / `"N"` 保留，映射到第 1/第 2 个选项；
- 选项匹配优先文本/输入值，其次字母/位置兜底；
- 题干匹配先精确，再包含，再 Dice 相似度（阈值 0.72）。

公开仓库只带 `data/example-data.js` 的 6 道假题；真实 1000 题在 `private/`，不提交。

---

## 6. 可复用 API

```js
const engine = QuizAutomation.start({
  preset: 'balanced',              // fast | balanced | stealth
  adapter: 'legacyExam',
  provider: 'bank',
  data: myQuestionObject,
  hud: true,
  config: {
    maxQuestions: 200,
    maxRuntimeMs: 30 * 60 * 1000,
    noSubmit: true,
    onMiss: 'skip'
  }
});

engine.pause();
engine.resume();
engine.stop('手动停止');
engine.status();
engine.report();
```

- `QuizAutomation.create(options)`：创建不启动。
- `QuizAutomation.start(options)`：创建并启动，会停掉 `QuizAutomation.current`。
- `QuizAutomation.current`：当前引擎。
- `QuizAutomation.stop()`：停止当前引擎。
- `QuizAutomation.openSetup()`：打开公开版题库面板。
- `QuizAutomation.bootstrap(options)`：私有包专用。
- `QuizAutomation.bootstrapPublic()`：公开包专用，打开面板。

### 事件

```js
engine.on('question', ctx => console.log(ctx.question.text));
engine.on('answer', ctx => console.log('clicked', ctx.option.text));
engine.on('manualRequired', ctx => console.log('等待答案', ctx.question.text));
engine.on('stop', ctx => console.log('stopped:', ctx.reason));
```

可用事件：`start`、`question`、`match`、`noMatch`、`noOption`、`beforeAnswer`、`answer`、`manualRequired`、`manualAnswer`、`beforeNext`、`next`、`page`、`pause`、`resume`、`stop`、`log`。

---

## 7. 换站点 / 自定义适配器

优先复用 `LegacyExamAdapter`：

```js
QuizAutomation.registerAdapter('mySite', options =>
  new QuizAutomation.LegacyExamAdapter({
    question: ['.exam-question'],
    title: ['.stem'],
    options: ['.choices'],
    option: ['.choice'],
    toolbar: ['.actions'],
    next: ['.next']
  })
);
```

完整适配器接口：

```js
getQuestion() -> { text, element, titleEl, id }
getOptions(question) -> [{ text, value, target, element, index, disabled }]
signature(question, options) -> string
snapshot() -> { url, text, titleEl, signature, optionEls }
hasChanged(before) -> boolean
findNext() -> Element | null
isSubmit(el) -> boolean
isBlockingModal() -> Element | null
```

示例见 `examples/custom-adapter.js`。

---

## 8. 预设与配置

| 预设 | 答题后延迟 | 翻页后延迟 | 鼠标步进 |
|---|---:|---:|---:|
| `fast` | 150–300 ms | 150–300 ms | 2–6 ms |
| `balanced` | 700–1400 ms | 180–420 ms | 6–16 ms |
| `stealth` | 1800–3200 ms | 700–1600 ms | 10–28 ms |

```js
config: {
  answerDelay: [150, 300],
  nextDelay: [150, 300],
  multiDelay: [30, 80],
  poll: 80,
  maxQuestions: 1000,
  maxRuntimeMs: 2 * 60 * 60 * 1000,
  maxClicks: 6000,
  maxMisses: 15,
  maxSameSignature: 3,
  manualTimeoutMs: 0,
  onMiss: 'skip',
  stopOnModal: true,
  noSubmit: true,
  dryRun: false,
  hud: true,
  hotkeys: true
}
```

`humanize`：

```js
humanize: {
  stepDelay: [2, 6],
  pathSteps: [4, 9],
  hoverPause: [6, 18],
  hold: [12, 32],
  pointerEvents: true,
  overshootChance: 0.22,
  jitterX: 0.24,
  jitterY: 0.24
}
```

`dryRun: true` 只打印将要点击的目标，不真正派发事件。

---

## 9. 安全机制

- **不自动交卷**：`noSubmit: true`，适配器只返回“下一题”，引擎再做一次交卷/提交文本检查。
- **最大题量**：`maxQuestions`，默认 1000。
- **最大运行时间**：`maxRuntimeMs`，默认 2 小时。
- **最大点击次数**：`maxClicks`。
- **连续未命中**：`maxMisses`。
- **同页重复保护**：`maxSameSignature`。
- **弹窗保护**：`stopOnModal`。
- **人工等待**：`manual` provider / `onMiss=pause`，HUD 显示等待状态。
- **手动急停**：`Escape`、HUD、`QuizAutomation.stop()`。
- **暂停**：`F8` 或 HUD。
- **报告**：`QuizAutomation.current.report()`。

停止只保证不再继续操作，**不会撤销已经派发的点击**；是否保存/作废取决于目标系统。

---

## 10. PluginPolicy

默认插件是 **events-only**，拿到的是受限代理，不是完整 engine：

```js
engine.use({
  name: 'timing-report',
  install(scope) {
    scope.on('answer', ctx => console.log(ctx.option.text));
    // scope.resolver = {};  // 抛错
  }
});
```

默认禁止：

- 覆盖 `resolver / humanizer / bank / adapter`
- 修改 `config`
- 删除/定义 engine 属性

需要高权限插件时显式开启：

```js
QuizAutomation.start({
  config: {
    pluginPolicy: {
      allowElevated: true,
      allowedPlugins: ['my-core-plugin']
    }
  }
});

engine.use(plugin, { elevated: true });
```

注意：这不是沙箱。插件仍然运行在页面主上下文，恶意代码可以通过 `window` 绕过前端限制。`PluginPolicy` 只防误覆盖和 API 破坏；真正的安全边界是“只加载可信插件”。

---

## 11. 拟真输入的边界

Humanizer 会：

- 二次 Bézier 随机轨迹；
- `pointermove` / `mousemove`；
- `pointerover`、`pointerenter`、`mouseover`、`mouseenter`；
- 元素矩形内随机 `clientX/clientY/screenX/screenY`；
- 概率过冲再回拉；
- 按下/抬起随机停顿；
- `pointerdown -> mousedown -> pointerup -> mouseup -> click`。

但它**不能改变 `isTrusted`**。强校验可信事件、设备指纹、服务端节奏或行为模型的系统，不保证通过。

---

## 12. 构建与测试

```bash
node build.js
node --check dist/quiz-automation.js
node --check dist/quiz-automation.public.js
# 有私有 bundle 时再检查：
node --check dist/quiz-automation.bundle.js
node tests/provider-policy.test.js
```

构建规则：

- `dist/quiz-automation.js`：始终生成。
- `dist/quiz-automation.public.js`：始终生成，带示例数据 + 面板。
- `dist/quiz-automation.bundle.js`：只有存在 `private/legacy-exam-1000.js` 时才生成。
- 公开仓库没有 `private/` 时，构建会跳过私有 bundle，不报错。

已验证：

- Node：`ABD` 多选、`Y` 判断、数组答案解析、插件越权拒绝。
- Headless Chrome：
  - 公开版面板加载 1 题并自动选 A；
  - 私有版加载 1000 题，第 1 题 A、第 2 题 B；
  - 最后一页保留“交卷”且未点击；
  - manual provider 进入 `waiting`，`submitManualAnswer('A')` 后继续答题。

---

## 13. GitHub 发布清单

公开：

- `src/`
- `dist/quiz-automation.js`
- `dist/quiz-automation.public.js`
- `data/example-data.js`
- `examples/`
- `tests/provider-policy.test.js`
- `README.md`
- `build.js`
- `.gitignore`

不要公开：

- `private/legacy-exam-1000.js`
- `dist/quiz-automation.bundle.js`
- 任何包含真实题库的旧 `quiz_auto_runner.js`

`.gitignore` 已经排除 `private/` 和私有 bundle。  
如果真实题库曾经提交过，删文件不够，需要重写 Git 历史。

发布前用命令行检查一次，不要直接网页拖拽整个文件夹：

```bash
git status --short
git check-ignore -v private/legacy-exam-1000.js dist/quiz-automation.bundle.js
```

`private/` 或私有 bundle 出现在 `git status` 里，就不要提交。
