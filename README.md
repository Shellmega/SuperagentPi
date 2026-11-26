# SuperAgentPi 工作台

SuperAgentPi 把一组反馈整理成可以逐条回查原文的 Markdown 清单。每次提交成为独立事项，可以从看板重新打开、查看交付记录并下载结果。回执中断时，事项里的重试按钮会沿用原请求。

## Windows 快速开始

1. 在 [v0.1.0 下载页](https://github.com/Shellmega/SuperagentPi/releases/tag/v0.1.0) 下载 `SuperAgentPi-v0.1.0-windows-x64.zip`，将整个 ZIP 解压到一个固定目录。
2. 双击 `start.cmd`。启动器会运行包内的 Node.js 和本机 Act 服务，并用 Edge 打开工作台。如果没有检测到 Edge，可以把窗口里的完整地址复制到浏览器。
3. 在主对话贴入反馈材料并发送。从「看板」打开事项，点「查看原文」核对引用，或点「下载结果 Markdown」。
4. 在启动窗口按 Ctrl+C 停服。下次从同一目录启动，用同一浏览器配置文件可以重开事项并下载原结果。

运行平台为 Windows x64。完整 ZIP 内含 Node.js 和 Act 依赖，可离线启动。默认使用本机规则处理反馈，外部模型默认关闭。启用已配置的外部 agent 时，提交的材料会发送到配置的模型服务。浏览器保存事项索引，Act 数据默认保存在 `%LOCALAPPDATA%\SuperAgentPi\Act`。可用 `SAP_ACT_DATA` 指定另一个目录。

## 从源码运行

安装 Node.js 24.19.0 和 pnpm 11.21.0，在仓库根目录运行：

~~~powershell
pnpm --dir Act/impl install --prod --frozen-lockfile
.\start.cmd
~~~

工作台单文件已构建。若要开发或运行 Desktop 测试，在 `desktop-lab` 目录执行 `npm ci`，然后执行 `npm test`。Act 宿主在 `desktop-lab/service`，运行时在 `Act/impl`。公开源码随附可独立运行的单元测试。原始验收批次使用的内部材料留在本地。

## 版本依据

v0.1.0 对应本地已验收提交 `f1b1a47a2fdddb29063b1e755fe907e8dfb2d687`。该版本的真实 Edge 走查通过 33/33，Desktop 测试通过 177/177。产品页 SHA-256 为 `9edcdd5eb1fc1e7ac16b86515a44a38096864f3b84e48a47676e3f4628f6fe61`。Release 附件的 SHA-256 见同页的 `SHA256SUMS.txt`。
