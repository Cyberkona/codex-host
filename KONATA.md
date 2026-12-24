# CodexHost Konata 本地版

双击 `~/Applications/CodexHost Konata.app`。本地版将 Host 配置与映射保存在 `~/.codexhost-konata`。两个版本都可访问同一份 Claude Code 历史，请避免从两个客户端同时向同一会话发送消息。

在「导入会话」选择 Claude Code，点击「按工作区导入」。选好目录后，可导入该目录的全部候选，也可选择一个主会话。核对标题后提交。导入不复制原始会话文件。已经导入的会话会从候选列表消失。

在左侧点击主会话旁的箭头展开，超过五条时点击「显示更多」。选择一条子会话即可打开自己的对话。右侧 Subagents 用于只读查看后台任务。父子关系依赖本机的 Claude Desktop 元数据，单独的 CLI 记录可能缺少这些信息。

## 用 DMG 更新本机

等待当前任务完成后，从 Konata 版菜单栏托盘选择「完全退出 CodexHost」（Quit CodexHost & Stop Services）。双击 DMG，把应用拖到映像中的「拖到这里安装（个人应用程序）」快捷方式，选择「替换」。弹出映像，再从个人应用程序目录启动 Konata 版。

此映像按打包账号的个人应用程序路径制作，只在本机临时签名，未经 Apple 公证。应用和数据分开保存。替换应用会保留已有映射。原版应用及其设置保持独立。

## 会话树和未读

收起时，「详细」显示数量和状态，「简洁」使用图标外圈。蓝色表示完成未读，黄色表示待批准，青色表示运行中，灰色虚线表示没有待处理的状态。All read 是预览示例。可在「视图选项 → 会话树」修改。

打开一个独立子会话会清除它的蓝点。用箭头收起可保留未读。再次点击已选中的父会话标题收起，会按 Host 规则确认后代的未读提醒。导入时的未读根据 Claude Desktop 时间记录估算，查看后在当前客户端记为已读。实时审批和回复提示由 Host 产生。

## 重新构建

日常使用无需编译。本地版不自动跟随上游升级。修改源码后，在 Apple Silicon Mac 上使用项目版本相同的官方应用、Xcode 命令行工具和 npm。首次安装依赖或锁文件变更时运行 `npm ci`。

```sh
export PATH="/Applications/codexhost.app/Contents/Resources/runtime:$PATH"
npm ci
app="$(tools/konata-macos.sh | tee /dev/stderr | tail -n 1)"
tools/konata-dmg.sh "$app" "$PWD/build/CodexHost-Konata-$(date +%Y%m%d-%H%M%S).dmg"
```

脚本构建前后端和适配器，复用对应版本官方应用的 macOS 壳、启动程序与 Node 运行时，并执行本机临时签名验证。输出末行为应用路径。退出 Konata 版及其专用 Host 后，将新应用拷贝到 `~/Applications` 替换旧的 Konata 版即可。保留 `/Applications/codexhost.app`。
