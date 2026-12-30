# Computer Use：桌面观察与操作

## 使用方式

用户打开会话的 **Computer Use** 开关，通过自然语言提出观察或操作任务。不需要独立的窗口授权、只读观察或额外工具入口。该开关允许桌面观察和操作；“只观察，不操作”由本轮用户指令限定，并非系统级只读隔离。桌面截图和控件文字可能发送给当前模型，应在测试前关闭敏感窗口。

桌面目标与具名窗口均可使用，不限于某个应用或验收页面。指定目标窗口不代表本轮只能看到该窗口；用户应通过对话明确任务范围，必要时先关闭无关窗口。

## 动作与核验

`ComputerUseToolProvider` 在模型请求前采集当前画面和控件信息，每次请求最多执行一个 Computer Use 动作。可用动作包括观察、列出和聚焦窗口、鼠标操作、文本输入、按键和等待。Windows 助手通过标准输入接收请求，操作具名窗口前校验窗口句柄、进程、线程和进程启动时间。

动作回执不能证明任务已完成。模型应根据后续画面和控件核对结果；读回失败时不能把动作当成已验证成功，也不应盲目重放输入。用户可通过桌面 HUD、目标窗口边框和会话状态条了解进度，通过 Codey 停止当前任务。停止不能回滚已经执行的操作。

## 回归测试

不再向用户提供独立只读窗口授权、固定记事本操作、外部编辑器试验或隔离练习入口。回归测试直接覆盖正式接口：

- `node node_modules/vitest/vitest.mjs run tests/computer-use-provider.test.ts tests/windows-computer-use-desktop.test.ts tests/computer-use-agent.test.ts tests/computer-use-overlay.test.ts`：检查工具调用、模拟编辑与控件读回、读回失败不重放、排队取消、窗口校验和状态提示。Windows 原生助手的无效目标测试不向用户窗口输入。
- `node scripts/test-computer-use-composer.mjs`：在离屏 Electron 中挂载真实界面，模拟 preload，检查「+」菜单、两种截图模式、图片选择入口，以及 Computer Use 开关的启停。
- `node scripts/test-regression.mjs`：以上两组测试均已纳入项目回归。

模拟控件测试不能证明真实应用中的输入、焦点或模型判断正确。需要检查端到端效果时，按[用户验收清单](computer-use-acceptance.md)在测试桌面运行。
