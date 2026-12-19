[README.md](https://github.com/user-attachments/files/36584824/README.md)
<p align="center"><img src="host/public/brand/basalt-lockup-light.svg" alt="Basalt" width="280"></p>

**Basalt 是直接基于 [Strata v0.2.34 客户端源码](https://github.com/Niko1221/Strata/tree/v0.2.34) 修改的 Windows 本地 AI 客户端，推理引擎已替换为 [Basalt](https://github.com/jesdga95/basalt)。** 保留 Strata 的 React 界面、Tauri 桌面外壳及 MIT 许可证，感谢原作者与贡献者。

客户端提供本地模型对话、推理内容、速度与上下文显示、模型加载、运行监控、API 服务，以及基于 DeepSeek Harness 的工具授权和问题卡片。本地导入会检查 `.basalt` 的 BASALTMF 头、元数据校验值和分卷，也会读取 `.gguf` 的架构、上下文与分片信息。两种格式都可添加到模型库并编辑调优参数。Basalt 引擎使用 `.basalt` 模型包，GGUF 需要先通过引擎上游工具转换，客户端不会自动转换或改写原文件。当前推理适配以 Qwen4 `.basalt` 模型包为主。模型与显卡支持范围以 Basalt 引擎上游说明为准。

[下载 Windows x64 安装包](https://github.com/JFbj-create/Basalt-/releases/latest) · [查看源码来源与修改](SOURCE-NOTES.md) · [反馈问题](https://github.com/JFbj-create/Basalt-/issues)

下载 Releases 中的 `Basalt-0.2.36-windows-x64-setup.exe`，双击安装后启动 Basalt。安装包包含桌面外壳、网页界面、Node 与 Harness 运行组件。模型文件和 Basalt 引擎单独管理，首次使用可在设置中检查并安装引擎，然后导入已有的 `.basalt` 模型文件。引擎需要兼容的 NVIDIA Blackwell 显卡、驱动及 CUDA 13 cuBLAS 环境，具体要求见引擎上游文档。

**客户端与引擎分别更新。** 设置中的客户端版本来自本仓库 `JFbj-create/Basalt-`，引擎版本来自 `jesdga95/basalt`。发现新版本时沿用 Strata 的更新提示和进度界面，点击更新后在后台下载。客户端校验发布签名，在当前任务结束后静默安装并重启。引擎校验 GitHub 官方发布信息中的 SHA-256，独立安装并检查运行环境，下次加载模型时生效。

下载优先使用第三方 GitHub 加速服务 `gh-proxy.com`，失败后尝试 GitHub 原始地址。第三方服务由独立提供方运营，可用性会变化。客户端更新包保留签名校验，引擎包保留哈希校验。首次准备 Python 环境可能需要额外下载依赖。

已有 Basalt Launcher 用户的数据继续保存到 `%APPDATA%\BasaltLauncher`。本分支沿用其 `strata` 子目录，首次启动可导入旧版配置中的对话和模型。卸载保留对话、设置、模型和引擎数据。程序运行时，API 地址请以软件的 API 服务页为准，默认基础地址为 `http://127.0.0.1:47831/v1`。

**从源码构建**需要 Windows x64、Node.js 24.12 或更高版本、Rust MSVC 工具链、Visual Studio C++ 构建工具和 WebView2。运行以下命令生成可移动的程序目录。

```powershell
powershell -ExecutionPolicy Bypass -File .\build.ps1
```

首次构建会按 `runtime-manifest.json` 获取并校验运行组件。也可以通过 `-RuntimeArchive` 指定已经下载的运行组件 ZIP。生成完整安装包时运行以下命令。

```powershell
powershell -ExecutionPolicy Bypass -File .\build.ps1 -Installer
```

`-Installer` 将完整安装程序及可用的更新签名输出到 `package`。正式发布和自动更新使用该安装程序安装的版本。直接通过 Cargo 构建的目录版用于本地开发测试。

维护者发布更新时需要设置 `TAURI_SIGNING_PRIVATE_KEY` 与 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`。私钥保存在仓库之外。发布文件包括安装 EXE、对应 `.sig`、`latest.json` 和 SHA-256 校验文件。`latest.json` 中的版本必须与安装包版本一致。未签名的本地构建可供测试，正式自动更新仅接受本项目公钥验证通过的安装包。

安装包及其同名 `.sig` 文件准备好后，可以生成对应的更新清单，再将这些文件上传到相同版本的 GitHub Release。

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\New-ReleaseManifest.ps1 -Installer .\package\Basalt_0.2.36_x64-setup.exe
```

```powershell
cd host
npm ci
npm run typecheck
node --test tests/basalt-adapter.test.mjs tests/basalt-migration.test.mjs tests/basalt-updates.test.mjs tests/basalt-model-files.test.mjs
npm run build
```

当前客户端版本为 0.2.36，上游界面基线为 Strata 0.2.34，引擎版本独立显示。Strata Control 的专用模型下载、自动调优及回滚接口尚未移植。工具调用效果取决于模型能力与实际上下文容量，本分支不保证每个模型都能完成完整工具任务。

代码遵循 [MIT 许可证](LICENSE)。上游版权声明完整保留。Node、DeepSeek Harness 及依赖项的许可证随运行组件分发，详见 [第三方说明](THIRD-PARTY-NOTICES.md)。
