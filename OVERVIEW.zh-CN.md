# 清空归档回收站

在 Paseo 的命令面板（Command Center）`Archived` 标签页中提供一键彻底清空已归档会话与已归档工作区的功能。

## 工作原理

在桌面端和网页端，切换到命令面板的 `Archived` 标签页时，底部会显示一条回收站栏，展示已归档工作区与会话数量，并在最右侧提供 **Empty Archive** 按钮。点击后先弹出内联二次确认，防止误删。

在 iOS 和 Android 移动端，可通过命令面板打开 **Empty Archive Trash** 专属页面查看统计并执行清空。

确认清空后，服务端通过本地 Paseo 后台 WebSocket 的原生 `delete_agent_request` 删除已归档会话，并清理孤立的已归档会话文件；若存在已归档工作区，会先完整备份 `projects/` 目录，再以原子写入方式从最高版本的 `workspaces.v*.json`（或 `workspaces.json`）中移除已归档记录并执行回读校验，最后触发后台 worker 平滑重载以刷新列表。

## 环境与兼容

需要 Paseo 0.22.3 及以上版本，无需外部工具、账号或 API 密钥。支持 Windows、macOS、Linux 主机及桌面端、网页端、iOS、Android 客户端。

## 数据访问、权限与安全保护

- 仅读写本地 Paseo 数据目录（`projects/workspaces.v*.json`、`agents/`、`paseo.pid` 及可选的 `local-credential`），并仅通过本机回环 WebSocket（`127.0.0.1`）发送删除会话与重载请求。
- 绝不删除任何活跃工作区、活跃会话或本地代码仓库文件。
- 当需要重载后台清空已归档工作区时，只要存在正在运行或初始化中的活跃会话，清空操作会被自动拦截。
- 重写工作区列表前会在 `<PASEO_HOME>-backups/archive-trash-latest` 保留滚动备份，回读校验任一不变量失败都会自动还原备份。
- 不发起任何外部网络请求，不在运行时下载或安装任何软件。
