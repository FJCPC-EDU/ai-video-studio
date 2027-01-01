# 工程搜索与切换

## 使用方式

点击顶部工程名称，在「搜索工程」中输入名称片段，支持中文和英文，忽略英文大小写与首尾空格。默认按最近保存顺序显示，也可按名称排序；数字按自然顺序排列，例如工程 2 在工程 10 之前。

列表独立滚动，搜索框、排序和底部的新建、复制操作始终可见。没有匹配结果时，可清空搜索或直接新建工程。

打开面板后自动聚焦搜索框。按 Esc 关闭并返回工程按钮，点击面板外或通过 Tab 移出面板也会关闭。当前工程带有选中标记。

## 保存与性能

搜索与排序使用启动时获取的轻量工程列表，不下载时间线，也不发送额外查询。只有选择工程才读取其最新内容。新建、复制和保存后同步更新列表；最近保存顺序以成功保存为准。

切换、新建、复制沿用未保存修改保护；失败时保留当前工程。搜索与排序不修改工程或素材。

工程列表查询使用更新时间索引。AI 创作、设置与助手界面首次打开时加载各自代码，减少首次连接所需的 JavaScript。

若 AI 界面代码下载失败，面板显示错误提示；关闭面板或返回剪辑台后仍可继续编辑。检查服务连接，确认工程已保存后重新载入工作室再试。

## 回归范围

覆盖中文和英文搜索、自然排序、空结果、长列表滚动、键盘和焦点、窄屏与主题、保存后顺序、切换失败、复制和新建；同时执行剪辑与字幕单元测试、Rust 测试，以及导入、保存、复制、服务重启和导出的两阶段冒烟测试。

## 本地复验

使用项目声明的 Node 24、Rust 与 FFmpeg/ffprobe，先安装现有前端依赖，再执行：

~~~sh
npm run build
npm test
cargo test --all-targets
cargo build --release --bin studio
npm run test:local-smoke
~~~

Windows 可使用 Edge 运行浏览器回归，并为核心服务指定媒体工具目录：

~~~powershell
$env:STUDIO_TOOLS = Split-Path (Get-Command ffmpeg).Source
$env:BROWSER_CHANNEL = 'msedge'
npm.cmd run test:local-smoke
~~~

Linux 默认使用 Playwright Chromium，需要先运行 npx playwright-core install --with-deps chromium。FFmpeg 与 ffprobe 也需要在 PATH 中。验收脚本自动创建临时数据目录、分配回环端口，以同一数据目录重启服务后验证恢复和导出，结束时停止服务并清理夹具。

## 2027-01-02 验证结果

- Windows 本地使用 Node 26.15.1、Edge、Rust 与 FFmpeg，前端生产构建通过，10 项前端单元测试与 15 项 Rust 测试全部通过。
- fresh/recover 两阶段回归通过，验证媒体导入、时间线与字幕编辑、工程复制与独立保存、服务重启、H.264/AAC 导出、时长与解码帧颜色。
- 工程菜单专项覆盖 46 个临时工程、同名工程、120 字名称、中文与英文搜索、数字自然排序、空结果新建、独立滚动、Esc/Tab 焦点、输入法 Esc、360/390/768 像素布局、切换失败及保存期间的新建/切换/复制保护。
- 请求断言确认搜索和排序不额外下载时间线；首次连接仅读取当前工程。AI 面板首次打开才请求代码；注入创作面板代码下载失败后仍能回到时间线。
- 相同本地依赖与构建方式下，入口 JavaScript 从 257.22 kB 降至 231.62 kB，约减少 10.0%；gzip 从 83.25 kB 降至 75.70 kB，约减少 9.1%。这是构建体积对比，不代表所有设备的启动耗时。
- SQLite 测试确认旧表可增加索引、重复初始化无副作用、同毫秒保存时顺序稳定，查询计划使用 projects_updated 且不产生临时排序树。
- GitHub 的 Node 24 与 Linux/Windows/macOS 检查结果见 [PR #4](https://github.com/FJCPC-EDU/ai-video-studio/pull/4/checks)。

macos-latest 的 ARM 托管运行器曾因容量不足未能接取任务，重跑后仍排队。CI 的 macOS 检查固定为 macos-15-intel，保持相同依赖安装、前端构建与桌面 cargo check 命令；本轮 macOS 编译验证覆盖 Intel，未覆盖 Apple Silicon。

本轮未验证真实付费模型调用、桌面安装包和签名。Rust 仍有一处原有的未使用赋值警告，前端测试在本地 Node 26 下仍提示未声明 package type；均不影响本轮构建和回归结果。
