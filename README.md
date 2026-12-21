# Research Atlas

[English](#english) · [简体中文](#简体中文) · [User guide](docs/guide.md) · [操作手册](docs/guide.zh-CN.md) · [Mac download / Mac 下载](https://github.com/fc-tphy/research-atlas/releases)

## English

Research Atlas is a desktop workspace for reading papers, running scientific code, writing in LaTeX and keeping Markdown notes. Open a paper beside a notebook, follow a quotation back to its page, and use the resulting figure in a manuscript. You can work with your own folders and choose which projects share material.

**A workflow to try**

Drop a PDF into **Library**. Mark a result and cite it in a note. In **Research**, link the paper's folder to a project and run a calculation. In **Writing**, open a TeX folder, insert the plot and compile. Use **Explore** to keep a longer derivation beside the paper. The [walkthrough](docs/guide.md) includes a small example you can run without an AI account.

### Workspaces

| Workspace | What you can do |
| --- | --- |
| **Library** | Collect PDFs and bibliographic records, organize one paper under several classification schemes, search text and notes, and copy BibTeX. Read side by side, follow references, preview supported figures and equations, annotate a passage and return to the page from a note. |
| **Research** | Open a local or SSH folder. Edit scripts, run notebook cells, select interpreters and kernels, manage Python environments, inspect packages and use a terminal. Compare results across files and check execution time and resource use where available. |
| **Writing** | Edit TeX and BibTeX, navigate the outline, insert figures by dropping files, configure build targets and inspect diagnostics. Keep the compiled PDF beside the source and double-click to navigate in either direction with SyncTeX. |
| **Explore** | Write Markdown with LaTeX math, images and links. Switch between editing, source and preview. Keep a companion note next to the original, quote passages and link material from the library or other projects. |

### Tools across the app

- **Arrange your desk.** Drag tabs into groups or split the view horizontally or vertically. Resize panes, hide distractions in focus mode, and use global search to find material across workspaces.
- **Connect projects.** Link library folders, research projects, manuscripts and notes when they belong together. Linking gives you a route to the originals. External project files stay in their own folders.
- **Bring your own AI.** Connect a local CLI, a model API or Ollama. Select the chat model by workspace and the background model separately. Attach multiple files, passages or PDF regions, follow tool activity and review requests in chat. Available controls depend on the provider.
- **Choose what to share.** Configure document access, file permissions and connected website accounts. With approval, a compatible agent can work on project files, run tools, interact with Atlas, use Git or operate supported web pages. Remote model services receive the context you allow.
- **Manage background work.** Inspect downloads, document processing, analysis, builds and chat tasks. Review failures, usage and cleanup settings. Automatic paper analysis is optional.
- **Personalize and back up.** Choose English or Chinese, adjust fonts, icons, PDF paper and themes, and manage library locations, original-file inventories and backups. The running app’s Dock icon follows the active theme. Day and Eye comfort use the black hole, Night uses the white hole, and System follows macOS. You can use the native Mac sharing menu for files.

### Install on Mac

The [test build](https://github.com/fc-tphy/research-atlas/releases) targets **Apple silicon (arm64) and macOS 26 or later**. It is **not notarized by Apple**.

1. Open the release and download the `.dmg` and matching `.dmg.sha256` under **Assets**.
2. In the directory containing both files, run the command below. For a different build, use its checksum filename.
3. Check for `OK`. Open the disk image and drag **Research Atlas** into **Applications**. If macOS blocks launch, verify the source before following [Apple's guidance](https://support.apple.com/en-us/102445).

```sh
shasum -a 256 -c Research-Atlas-1.6.124-arm64.dmg.sha256
```

Reading, local notes and basic editing work without AI. Bring the interpreters, compilers, TeX distribution or server access you need for your projects. Some tools require a separate license or account. See the [user guide](docs/guide.md) for setup, data locations, backups and troubleshooting.

## 简体中文

Research Atlas 是一款科研桌面工作台，把读文献、跑计算、写论文和记笔记放在同一个应用里。可以把论文和代码并排打开，从笔记跳回原文，再把计算结果用到稿件里。项目沿用自己的文件夹，需要时再互相关联。

**可以从一篇论文开始**

把 PDF 拖进「文献」，标出一个想复现的结果，引用到笔记。在「研究」里关联这篇论文所在的目录，运行计算。在「写作」里打开 TeX 项目，把结果图拖进正文并编译。需要展开推导时，在「探索」里对照原文写笔记。[操作手册](docs/guide.zh-CN.md)提供了一个不用接入 AI 就能跑通的小例子。

### 四个工作区

| 工作区 | 主要功能 |
| --- | --- |
| **文献** | 导入 PDF 和书目，在多套分类标准下整理同一篇论文，搜索全文与笔记，复制 BibTeX。支持分屏阅读、参考文献跳转、图表和公式预览、高亮与批注、从笔记回到原文。预览效果取决于原文结构和识别结果。 |
| **研究** | 打开本机或 SSH 服务器上的文件夹，编辑脚本、运行笔记本单元格，选择解释器和内核，管理 Python 环境，查看依赖包和终端。可对照多个文件，在支持的运行方式下查看耗时和资源占用。 |
| **写作** | 编辑 TeX 和 BibTeX，按大纲浏览，拖入图片，配置编译目标，查看报错位置。源码与编译后的 PDF 可并排显示，支持通过 SyncTeX 双击双向定位。 |
| **探索** | 用 Markdown 记录公式、图片、链接与推导，在编辑、源码和预览间切换。可在原文旁打开伴读笔记，摘引原文，关联馆藏、课题和稿件。 |

### 通用功能

- **窗口与检索**　拖动标签分组、上下或左右分屏，调整各栏宽度，进入专注模式，或通过全局搜索查找资料。
- **项目关联**　按需关联文献目录、研究项目、稿件和笔记。可以从关联入口访问原有资料，外部项目的文件仍保存在原文件夹。
- **模型与连接**　接入本机 CLI、模型 API 或 Ollama。各工作区可自行选择对话模型，后台任务单独设置。支持发送多个附件、文字选段和 PDF 区域，在对话中查看进度和操作请求。可选功能以具体连接为准。
- **权限与账号**　管理文献可见范围、文件读写权限和网站账号。经授权，支持相应工具的 AI 可处理项目文件、运行程序、操作 Atlas 界面、使用 Git 或与网页交互。获准使用的内容可能发送到所选的远程模型服务。
- **任务与用量**　查看下载、文档处理、文献分析、编译和对话任务，处理失败项，查看用量，设置记录清理。自动分析文献可以关闭。
- **外观与数据**　切换中英文、字体、图标大小、PDF 纸张和主题，管理资料库位置、原件清单与备份。Mac 版运行时，Dock 图标随外观切换。白天和护眼显示黑洞，黑夜显示白洞，选择「跟随系统」可同步 macOS 的明暗变化。右键点击文件可使用系统分享菜单。

### 安装 Mac 版

[下载页](https://github.com/fc-tphy/research-atlas/releases)提供适用于 **Apple 芯片（arm64）、macOS 26 及以上** 的测试版。此版本**未经 Apple 公证**。

1. 在发布页的 **Assets** 中下载 `.dmg` 和同名的 `.dmg.sha256` 校验文件。
2. 在两个文件所在的目录打开终端，执行以下命令。若下载的是其他版本，请替换校验文件名。
3. 确认结果为 `OK`，打开磁盘映像，把 **Research Atlas** 拖到「应用程序」。若系统阻止打开，请先确认下载来源，再参阅 [Apple 官方说明](https://support.apple.com/zh-cn/102445)。

```sh
shasum -a 256 -c Research-Atlas-1.6.124-arm64.dmg.sha256
```

阅读、本地笔记和基本编辑无需 AI 账号。计算和编译需按项目准备相应的解释器、编译器、TeX 发行版或服务器环境，部分引擎需要单独的许可。详见[中文操作手册](docs/guide.zh-CN.md)。

## Run from source / 从源码运行

On an Apple silicon Mac, prepare Python 3.12, Node.js 24 and pnpm 11. Run these commands from the repository root.

在 Apple 芯片 Mac 上准备 Python 3.12、Node.js 24 和 pnpm 11，在仓库根目录运行以下命令。

```sh
python3.12 -m venv .venv
.venv/bin/python -m pip install -r requirements.lock
(cd web && pnpm install --frozen-lockfile --ignore-scripts && pnpm run build)
chmod u+x atlasctl
./atlasctl start
```

Open the local URL printed by the command. This setup uses `data/` in the repository by default. Run `./atlasctl stop` to stop the service. Use the Mac app for native windows, macOS sharing and browser account sessions.

打开终端显示的本机地址。源码版默认使用仓库内的 `data/`，运行 `./atlasctl stop` 可停止服务。原生窗口、系统分享和网站账号会话等桌面功能请使用 Mac 版。

To build a Mac app and DMG, install Xcode Command Line Tools and complete the dependency and web build steps above. Output goes to `release/`.

如需自行生成 Mac 应用和 DMG，请先安装 Xcode 命令行工具，完成上述依赖安装和前端构建，再执行下面的命令。产物位于 `release/`。

```sh
.venv/bin/python macos/build.py --download --tools .runtime/mac-tools
```
