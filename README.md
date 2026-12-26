
# Basalt 0.2.45

本次修订修复模型市场翻页后不回到顶部的问题，并包含新版组件选择页面、桌面与开始菜单快捷方式、完整卸载清理。安装包与源码归档请到本仓库 **Releases** 下载；完整累计更新见 [更新说明.md](更新说明.md)。

正常卸载会删除聊天、设置及 `%APPDATA%\BasaltLauncher` 缓存；升级替换保留个人数据。安装目录外的独立模型库与系统共享工具保留。


> 仓库布局：应用与安装器源码在 [`project/`](project)，Basalt 原生引擎（v0.11.0）源码在 [`native/basalt-0.11.0/`](native/basalt-0.11.0)，重建脚本在 [`build/rebuild.ps1`](build/rebuild.ps1)。0.2.45 更新内容见 [更新说明.md](更新说明.md)，归档文件清单见 [source-files.json](source-files.json)。

<p align="center"><img src="project/host/public/brand/basalt-lockup-light.svg" alt="Basalt" width="280"></p>


Basalt 是直接基于 [Strata v0.2.34 客户端源码](https://github.com/Niko1221/Strata/tree/v0.2.34) 修改的 Windows 本地 AI 客户端。保留原版 React 界面、Node App Host、Tauri 桌面外壳及 MIT 许可证。本分支将品牌与默认模型管理改为 Basalt，接入 [Basalt 引擎](https://github.com/jesdga95/basalt)，并增加可选推理引擎。感谢 Strata 与各引擎的原作者和贡献者。

## 安装与首次使用

运行 `Basalt-0.2.45-windows-x64-setup.exe`。安装器、开始菜单与桌面快捷方式均使用 Basalt 名称和图标。首次启动依次选择模型目录、默认引擎、完成设置。这些设置可在以后修改。无需再次下载内置的 llama.cpp CPU 引擎与 Strata CUDA 13 引擎。

在模型页点击“添加本地模型”，填写文件夹或完整文件路径后扫描。一个文件夹有多个模型时会列出各个主模型，PLE、Engram、MTP、视觉投影器和后续分片单独显示。添加原文件不会改扩展名，也不会移动或转换权重。删除或移动文件后，模型库会标明缺失并禁止再次加载。

上下文提供 8K、32K、64K、128K、192K、256K、384K、512K、1M 预设，也可读取已有配置的词元数。在图片识别开关上方选择模型加载引擎。上下文、视觉投影器、引擎选项按模型保存，重新加载时生效。默认推荐由格式决定，也尊重兼容的默认引擎设置。

| 模型格式 | 推荐引擎 | 其他选择与要求 |
| --- | --- | --- |
| `.gguf` | llama.cpp | 可选择 Strata、Ollama、KoboldCpp，具体模型架构须由对应引擎支持 |
| `.basalt` | Basalt | 使用 Basalt 原生模型包，显卡和架构支持以引擎上游文档为准 |
| `.strata` | Strata | 使用 Strata 官方原生模型包，不能通过修改文件后缀转换格式 |

内置 llama.cpp b13504 CPU 版可直接运行兼容的 GGUF。需要 GPU 加速时，在“设置 → 关于 → 推理引擎”选择本机完整 CUDA 或 Vulkan 包中的 `llama-server.exe`，再修改 GPU 层数。内置 Strata 0.1.84 为 Windows x64 CUDA 13 版，需要兼容 NVIDIA GPU 与驱动，其主引擎通过原版 Strata Control 启动。模型准备可能创建缓存，资源占用和支持的架构以该引擎为准。

Ollama 和 KoboldCpp 提供独立下载、EXE 配置和更新入口。Ollama 默认连接本机服务，也可由客户端启动独立服务。GGUF 导入 Ollama 会创建一份权重副本，需要额外空间。当前导入链路不支持为 Ollama 单独绑定 mmproj，请关闭图片识别或选择支持此方式的其他引擎。Strata 的辅助权重由它自己的准备流程处理，文件识别并不意味着任意 PLE/MTP 都能与主模型搭配。

## 下载引擎与更新兼容

下载内核使用 [SwiftFetch](https://github.com/JFbj-create/SwiftFetch) v3.0.0，由本项目从固定源码提交构建。默认 128 个网络并发连接，设置左侧的“下载引擎设置”可调整并发、同时下载文件数、重试、无进展超时和代理。实际连接数取决于分块数量与站点限流，网络并发不等同于操作系统工作线程。

SwiftFetch 用于模型市场、推理引擎更新和客户端更新附件。客户端的发布签名仍由 Tauri 的标准更新库验证。推理引擎更新先检查必需加载参数，缺少参数时保留原版本和设置。llama.cpp 可选择 CPU、CUDA 12、CUDA 13、Vulkan 更新包，CUDA 运行库一同获取。Strata 可选择通用或 Qwen4 专用组件。

同目录的 PLE、Engram、MTP 与视觉文件自动识别并提供下拉选择。旧模型记录启动时刷新，不需要删除模型重加。若目录已有有效的 Strata 已准备配置、模型包及分词器，会生成私有运行配置复用这些数据；原配置不覆盖。Qwen4 专用准备配置需要相应专用引擎，可复用本机安装或在引擎设置中安装。引擎对架构和量化格式的支持不能仅通过改变文件后缀获得。

逐模型界面增加中文参数，包括处理器线程、批量、小批量、注意力加速、缓存精度、文件映射、混合专家放置，以及 Strata 的预填充、显存预留、词嵌入表读取和推测解码。只显示对应引擎的参数，保存后重新加载生效。

## 模型市场

左侧模型入口下方、下载入口上方增加“模型市场”。支持 Hugging Face 的 hf-mirror.com 国内镜像与 ModelScope 国内站点，可搜索、读取站点任务分类、查看仓库模型文件并后台下载。

分类取自站点接口。Hugging Face 支持下载量、收藏、更新时间和推荐排序，翻页使用站点游标。ModelScope 使用站点综合排序。下载优先国内来源，核对站点提供的文件大小与 SHA-256，多分片 GGUF 自动补全同组分片。默认最多同时两个下载，可在下载引擎设置中调整。下载不覆盖已有文件。主模型下载完成后自动弹出配置窗口，可选择引擎、上下文、图像识别和逐模型参数，保存后进入模型页面。市场下载进度显示在模型市场下方，也会出现在侧栏“下载”面板中。

当前支持公开的 GGUF、Basalt 和 Strata 文件。需要授权的仓库可能拒绝下载，没有可信摘要的文件不会提供下载按钮。这里同步的是搜索、分类和文件数据，网站本身的完整页面与账号体系不在客户端内复刻。

## 对话、API 与更新

保留本地对话、推理内容、回答速度和上下文显示、监控、API 服务，以及 DeepSeek Harness 的工具授权与问题卡片。通用引擎仅显示可读取的真实运行信息，部分 Basalt 专用监控指标在其他引擎中不可用。

API 地址以软件“API 服务”页为准，默认基础地址为 `http://127.0.0.1:47831/v1`。软件及模型服务运行时该地址才可使用。

客户端检查 [JFbj-create/Basalt-](https://github.com/JFbj-create/Basalt-) 的发布清单，各引擎分别检查对应官方仓库。GitHub 文件下载优先第三方国内加速服务，失败后尝试官方来源。客户端保留更新签名验证，引擎和模型保留 SHA-256 校验。客户端更新等待当前任务完成后静默安装，引擎采用独立目录安装，在下次加载时使用。第三方镜像与上游接口的可用性会变化。

现有资料仍保存在 `%APPDATA%\BasaltLauncher`，本分支沿用内部 `strata` 子目录以兼容旧对话和设置。正常卸载清理独立安装目录中的软件和组件、当前用户的聊天、设置与缓存；安装器调用本版卸载器升级时保留个人数据。外部独立模型库与系统共享工具保留。首次配置向导独立记录完成状态，旧配置也会获得此次三步设置。

## 本版验证范围

已用真实 TinyStories 15M GGUF 完成软件界面导入、内置 llama.cpp CPU 加载、经软件 `/v1/chat/completions` 返回文本、卸载和删除后拒绝加载测试。已验证两个市场的实时搜索、分类与文件列表，并通过 Hugging Face 国内镜像完成约 19 MB、ModelScope 完成约 16 MB 的 GGUF 下载与摘要校验，完成任务在侧栏下载面板可见。

Ollama 与 KoboldCpp 通过接口模拟测试覆盖创建、加载、参数和卸载流程；Strata 完整组件通过发现与命令检查。当前没有对这三个引擎进行真实大模型生成验收，也未完成所有 GGUF 架构与多模态模型测试。该说明不保证任意来源的模型都能加载。

## 从源码构建

需要 Windows x64、Node.js 24.12 或更新版本、Rust MSVC、Visual Studio C++ 构建工具和 WebView2。源码不包含模型、用户数据、签名私钥或第三方大型引擎二进制。

```powershell
powershell -ExecutionPolicy Bypass -File .\build.ps1 -RuntimeArchive C:\Downloads\Basalt-runtime-windows-x64.zip -Installer
```

`runtime-manifest.json` 固定 Node 与 Harness 组件摘要，`engines-manifest.json` 固定内置 Strata、Control 与 llama.cpp 官方附件摘要。构建脚本自动下载并核对推理引擎，并按 swiftfetch-manifest.json 与 third-party/swiftfetch-basalt.patch 编译下载引擎。SwiftFetch 手动并发设置经过本分支补丁调整，会在自动网络分类后继续保留。若运行组件尚未上传到仓库 Release，请用 `-RuntimeArchive` 指定随本版提供的运行组件 ZIP；仅下载源码无法从未发布的链接取得该附件。

构建安装器前须先完成网页构建，打包期间保持 `host/dist` 不变。安装包输出至 `package`。正式自动更新需要设置 `TAURI_SIGNING_PRIVATE_KEY` 与 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`，私钥应保存在仓库外。

```powershell
cd host
npm ci
npm run typecheck
node --test tests/basalt-adapter.test.mjs tests/basalt-migration.test.mjs tests/basalt-updates.test.mjs tests/basalt-model-files.test.mjs tests/basalt-platform.test.mjs tests/basalt-download-engine.test.mjs
npm run build
```

准备安装器与同名 `.sig` 后，使用 `scripts/New-ReleaseManifest.ps1` 生成 `latest.json`，将它们放入同一版本 Release。仓库尚未发布附件时，在线检查更新不会凭空取得本地安装包。

## 许可与来源

Strata 界面基线为 v0.2.34，客户端版本为 0.2.45，各引擎版本独立显示。来源与修改说明见 [SOURCE-NOTES.md](project/SOURCE-NOTES.md)，许可证见 [LICENSE](project/LICENSE)，分发依赖说明见 [THIRD-PARTY-NOTICES.md](project/THIRD-PARTY-NOTICES.md)。原版 Strata 自动调优与回滚接口尚未移植到所有引擎，工具效果取决于模型能力和上下文容量。

0.2.42 恢复 Strata 监控、预填充进度与系统传感器，增加浏览器对话入口，统一检查客户端和全部推理引擎更新。模型市场可选择下载位置，按主模型文件名建立子文件夹，支持 SwiftFetch 分段暂停续传、速度与剩余时间、移除任务和选择删除下载文件。

客户端与安装器保留上游 MIT 许可证及署名，详见 [project/LICENSE](project/LICENSE)。原仓库 CC0 文本存档于 [LICENSE-REPOSITORY-INITIAL.txt](LICENSE-REPOSITORY-INITIAL.txt)，不会取代第三方代码许可证。原生引擎及其他组件分别遵循各自目录中的许可。
