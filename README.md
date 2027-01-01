# <img src="https://raw.githubusercontent.com/ivy-lyy/dsh-unfinished-inbox/main/docs/icon.png" width="44" alt="未竟待办图标"> 未竟待办 · Unfinished Inbox

**聊过的事情，别让它消失在聊天记录里。**

未竟待办是一款为 DeepSeek Harness（DSH）设计的插件，帮你从历史对话中找回那些还没拍板、还没落实、后来没了下文的事情。

看看上次聊到了哪一步，找到今天最值得处理的事，点一下「接着做」，回到原对话继续。

`找回遗漏` `优先事项` `回到原对话` `手动纠正` `深浅色适配`

> 🔒 首次整理由你确认范围，自动整理默认关闭。待办结果保存在本机，整理时会使用你在 DSH 中配置的模型服务，可能产生费用。

[快速安装](#快速安装) · [隐私与费用](#隐私与费用) · [使用详解](https://github.com/ivy-lyy/dsh-unfinished-inbox/blob/main/docs/DETAIL.zh-CN.md) · [English guide](https://github.com/ivy-lyy/dsh-unfinished-inbox/blob/main/docs/DETAIL.en.md) · [更新记录](https://github.com/ivy-lyy/dsh-unfinished-inbox/blob/main/CHANGELOG.md) · [反馈问题](https://github.com/ivy-lyy/dsh-unfinished-inbox/issues)

![未竟待办浅色预览：DSH 桌面侧边栏与待办收件箱，优先事项显示简短依据，可从清单直接回到原对话](https://raw.githubusercontent.com/ivy-lyy/dsh-unfinished-inbox/main/docs/screenshot-light.png)

界面、桌面侧边栏、工作区会话名与待办均使用虚构示例数据。[查看深色模式](https://raw.githubusercontent.com/ivy-lyy/dsh-unfinished-inbox/main/docs/screenshot-dark.png)

## 快速安装

适用于 DeepSeek Harness 0.4（`>=0.4.0-rc.1 <0.5.0`）。

1. 打开 DSH 插件管理器，添加 npm 包 `dsh-unfinished-inbox`。[查看 npm 包](https://www.npmjs.com/package/dsh-unfinished-inbox)。如果搜索列表里暂时没出现，直接输入完整包名即可，npm 搜索索引可能有延迟。
2. 从侧栏打开「未竟待办」。第一次可以选一个小项目，核对模型和对话数量，在「查看并选择本次要整理的对话」里排除私人对话。
3. 点「开始整理我的对话」。选一条待办，点「接着做」，原对话打开后，待办就会转为进行中。

取消勾选的对话以后也会被排除，直到你手动恢复。只想看看上下文时，点「打开原对话」即可保留待办状态。

插件市场收录后，也可以直接在插件市场搜索「未竟待办」安装；目前请先使用上面的方式。

<details>
<summary>其他安装方式</summary>

- GitHub 安装时，把 <https://github.com/ivy-lyy/dsh-unfinished-inbox> 交给 DSH 插件管理器添加。
- 本地安装时，选择插件源码或发布目录。开发源码使用本地包名 `@local/dsh-unfinished-inbox`。

</details>

## 哪些事值得找回来？

下面是几个虚构场景和可能的整理结果。模型可能漏掉事项或判断有误。

| 你当时说 | 可能出现的待办 | 可能的线索 / 优先依据 |
| --- | --- | --- |
| “印刷厂在等我确认封面，确认了他们才能开印。” | 确认封面版本 | 优先：印刷在等确认 |
| “周六去露营，记得提醒我周五晚上前把装备收好。” | 收好露营装备 | 优先：周五晚上前 |
| “这两个设计方案我还没想好，回头再选。” | 确认最终设计方案 | 等你拍板 |
| “上次那个接口问题还没解决，下次继续排查。” | 继续排查接口问题 | 还没下文 |
| “等我有空，想给自己的小网站换个配色。” | 调整个人网站配色 | 可稍后处理 |

- **先看急事**：点「只看优先」，卡片红标旁会直接显示短依据，在「···」里查看完整依据和原话。活动日期和完成期限会分开判断。
- **自己拍板**：可以手动设为优先或普通，之后重新整理也会保留。改错了可以撤销。
- **接着上次做**：切换到「按对话」，展开「上次聊到哪」回顾进度。即使已经设置了提醒，只要事情仍需要你亲自完成，它也可能继续保留在待办里。

## 隐私与费用

- **发给谁？** 整理使用 DSH 配置的模型服务，优先使用辅助模型，回退到默认主模型。发送内容包含符合范围的对话文本及时间信息。归档、被排除和正在运行的对话跳过。
- **能停止吗？** 可以随时点「停止整理」。尚未开始的对话不会继续发送，已发出的请求无法撤回。开启自动整理后，后台会按设置的频率检查变化。
- **会花多少钱？** 取决于模型计费和处理的文本量。已成功保存且没有变化的对话通常会跳过。「整理详情」可看调用次数和服务商返回的用量，未知用量不代表免费。
- **本机保留什么？** 包括待办摘要、原文短摘录、优先依据、处理状态、设置、排除记录和用量统计。插件不另存整段聊天，不改写聊天记录。卸载后状态文件仍会保留，位置为 `$DSH_HOME/unfinished-inbox/state.json`，默认是 `~/.dsh/unfinished-inbox/state.json`。

[详细规则、数据处理与使用边界](https://github.com/ivy-lyy/dsh-unfinished-inbox/blob/main/docs/DETAIL.zh-CN.md)

## 反馈与开发

[提交问题或建议](https://github.com/ivy-lyy/dsh-unfinished-inbox/issues/new)时，请附上系统、DSH 和插件版本、复现步骤、预期与实际结果。公开反馈请用虚构对话或打码截图，避免上传真实待办、聊天记录、状态文件或密钥。也欢迎直接给仓库提交 Pull Request：<https://github.com/ivy-lyy/dsh-unfinished-inbox/pulls>。

<details>
<summary>开发自检与发布说明</summary>

需要 Node.js 和 DSH 0.4 运行时。重新渲染预览图还需要 Chrome 或 Edge。

```powershell
node --check index.js
node --check client.js
npm test
node scripts/build-release.mjs
node scripts/render-demo.mjs
```

`npm test` 覆盖十二组自动测试；测试和模拟场景不代表真实模型验收通过，详见 [模拟测试与真实模型验收记录](https://github.com/ivy-lyy/dsh-unfinished-inbox/blob/main/docs/ACCEPTANCE.zh-CN.md)。维护者发布流程见 [发布说明](https://github.com/ivy-lyy/dsh-unfinished-inbox/blob/main/docs/PUBLISHING.zh-CN.md)。

</details>

[MIT](https://github.com/ivy-lyy/dsh-unfinished-inbox/blob/main/LICENSE) © 2026 Ivy
