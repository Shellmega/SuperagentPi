# Geist Mono Regular

预构建工作台已内嵌字体。首次从源码重新构建工作台时，在仓库根目录执行以下 PowerShell 命令取得上游的固定版本。字体采用本目录的 OFL 许可。

~~~powershell
$path = 'desktop-lab/public/fonts/geist-mono/GeistMono-Regular.woff2'
Invoke-WebRequest 'https://raw.githubusercontent.com/justhil/pi-app/5753545a3f1d9f793e94b85573b1856263426568/src/renderer/public/fonts/geist-mono/GeistMono-Regular.woff2' -OutFile $path
if ((Get-FileHash -LiteralPath $path).Hash -ne 'E4507FB4FB5F832FBBB6C06AEA4206274BA3083007F23FA8CBC0E87A10ACF95B') { throw 'Font digest mismatch' }
~~~
