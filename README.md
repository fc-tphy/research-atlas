# Research Atlas

Research Atlas 是一款在 Mac 上管理文献、运行科研代码、撰写论文和记录想法的本地工作台。你可以把一个课题与多篇文献、多个写作项目关联起来，边读原文边记笔记，也可以对照计算结果修改论文。已有项目可以直接打开本地文件夹。

## 功能

| 工作区 | 可以做什么 |
| --- | --- |
| 文献 | 导入 PDF 和书目信息，按多套目录整理馆藏，检索全文，预览文内引用，添加批注，导出 BibTeX。 |
| 研究 | 打开本地或 SSH 服务器上的项目，选择运行环境，编辑脚本，按单元格运行 Jupyter 笔记本，在终端查看结果。 |
| 写作 | 并排编辑 LaTeX 和预览 PDF，编译稿件，双击在源码与排版结果之间定位，插入图片和参考文献。 |
| 探索 | 用 Markdown 和数学公式记录推导，打开伴读笔记，引用原文并跳回对应页。 |

四个工作区都支持分屏、标签组和 AI 对话。可以分别配置对话与后台分析使用的模型，管理文件读写、Git 和网站操作权限。

## 使用说明

### 安装 Mac 测试版

1. 在使用 Apple 芯片、运行 macOS 26 或更高版本的 Mac 上，打开 [下载页](https://github.com/fc-tphy/research-atlas/releases/tag/v1.6.111)，下载 DMG 和同名的 `.sha256` 校验文件。
2. 在两个文件所在目录打开终端，运行 `shasum -a 256 -c Research-Atlas-1.6.111-arm64.dmg.sha256`。确认显示 `OK` 后，打开 DMG 并将 Research Atlas 拖到「应用程序」。
3. 这个测试版未经 Apple 公证。若 macOS 阻止打开，请先确认下载来源，再按 [Apple 的应用打开说明](https://support.apple.com/zh-cn/102445) 操作。

### 开始使用

- **阅读论文**　把 PDF 拖进馆藏，双击条目打开原文。选中文字或框选区域后，右键即可添加批注或引用到笔记。
- **运行代码**　在研究工作区打开项目文件夹，双击脚本或笔记本，选择对应的解释器或内核，再运行文件或单元格。
- **编译论文**　在写作工作区打开稿件文件夹，打开主 `.tex` 文件并点击编译。请先在本机安装所需的 TeX 工具链。
- **记录想法**　在探索工作区打开文件夹并新建 `.md` 文件。关联资料后可以并排阅读和编辑。
- **接入 AI**　在「模型与连接」添加自己的 CLI 或 API，检测并选择模型。发送前请检查当前工作区的 AI 权限，获准使用的资料可能会发往所选服务商。
- **管理数据**　在 Settings 中切换界面语言、主题和字号。Mac 版默认资料库位于 `~/Library/Application Support/Research Atlas/Workspace/data`，可通过「文件 → 在 Finder 中显示资料库」查看。外部项目文件保留在原目录，请单独备份。

### 从源码运行

在 Apple 芯片 Mac 上准备 Python 3.12、Node.js 24 和 pnpm 11，在仓库根目录执行以下命令。

```sh
python3.12 -m venv .venv
.venv/bin/python -m pip install -r requirements.lock
(cd web && pnpm install --frozen-lockfile --ignore-scripts && pnpm run build)
chmod u+x atlasctl
./atlasctl start
```

打开终端打印的本机地址。源码版默认使用仓库内的 `data/`，运行 `./atlasctl stop` 可停止服务。

如需自行生成 Mac 测试版，安装 Xcode 命令行工具，完成上述依赖安装和前端构建后运行以下命令。生成的应用和磁盘映像位于 `release/`。

```sh
.venv/bin/python macos/build.py --download --tools .runtime/mac-tools
```
