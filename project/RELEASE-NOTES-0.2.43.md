# Basalt 0.2.44 — 单 EXE 可选安装

- 改为单个 EXE，无须旁置 `.payload.bin`。构建时强制检查不超过 **900,000,000 字节**；主程序使用 64 MiB 字典的 solid LZMA 压缩。
- 新增中文组件勾选界面。检查实际版本与启动能力，兼容工具显示“已安装，将跳过”，不重复下载、解压或安装。未勾选项不安装。
- 主程序、Strata、llama.cpp CPU、PowerInfer CPU 随包安装。Python 3.11 / pip、Sculta CLI / MCP、PowerShell 7.6.6 以压缩包内置，只有选中且缺少时才解压。
- CUDA 13.5 / 12.8、Rust / Cargo、MSVC Build Tools、Visual Studio Community，以及 llama.cpp CUDA / Vulkan、Ollama、KoboldCpp、Radiance Windows 按选择联网安装。联网文件核对固定 SHA-256，微软安装器另核对微软签名。
- 新装工具放在软件目录 `tools` 下。复用现有工具时保存实际路径并传给模型，不为复用而复制或重装一套。Sculta MCP 自动接入。
- 修复 MSVC 安装路径含空格时无法导入开发环境的问题，模型工具进程可继承 C++ 头文件、链接库与 SDK 路径。
- 主程序及普通私有工具无需管理员权限；仅缺少且选中的微软工具申请 Windows UAC，之后静默执行官方安装器。不会自动重启系统。
- VS/MSVC 主安装路径在软件 `tools` 内；微软共享组件、安装服务与缓存仍可能使用系统目录，不能保证所有微软文件都位于软件根目录。
- 保留 GPU 自动分层与 CPU / 手动选择，Ollama 自动模式不强制 `num_gpu:0`。
- 修复 PowerInfer 遇到空 GGUF 词条时退出的问题，保留 token ID，将空槽标记为 UNUSED。新增文本兼容接口，实测生成、SSE 流式输出和卸载通过；当前仅 CPU，不支持图片、工具调用或完整聊天模板渲染。
- 保留 Radiance 真实上游与 Brilliance Windows 适配、`.rad` 文件头校验，以及新版 KoboldCpp 启动参数修复。

## 引擎验收范围

| 引擎 | 本次状态 |
| --- | --- |
| llama.cpp、Ollama、KoboldCpp | RTX 5050 上真实模型加载、生成、卸载通过 |
| PowerInfer | Windows AVX2 CPU 上真实 GGUF 文本生成、SSE 和卸载通过；图片、工具请求明确拒绝 |
| Strata | 运行组件随包保留；此次未完成适配模型的完整真实推理验收 |
| Radiance / Brilliance | 可选 Windows 包及启动适配已接入；缺少 AMD 卡和适配 `.rad` 模型，未完成真实推理验收 |
| Basalt | 保留已有引擎发现和独立更新能力；精简 EXE 不携带旧包的独立 Python / Basalt 环境，未完成此版真实 `.basalt` 推理验收 |
| KTransformers、Zwaan、SGLang、ExLlamaV3、LMDeploy、WARP、Cheetah | 仍是独立环境服务连接，本版未实现自动部署、启动和真实推理验收 |

本次没有把源码、下载成功或能看到模型列表直接当成“所有引擎开箱即用”。缺少原生 Windows 环境、硬件或适配模型的项目仍有明确缺项。

## 静默参数

```powershell
.\Basalt-0.2.44-windows-x64-setup.exe /S --select=python,sculta,powershell /D=D:\Strata\BasaltLauncher
```

`--select` 使用逗号分隔。不传时默认仅选 `python,sculta,powershell`，兼容的已有工具自动跳过。其他可选 ID：`cuda13,cuda12,rust,msvc,vscommunity,llama-cuda13,llama-vulkan,ollama,koboldcpp,radiance`。`/D=...` 放在最后。

日志：`%TEMP%\Basalt-0.2.44-compact-install.log`；安装结果：软件目录 `tools\installation-report.json`；复用工具路径：`tools\installed-tools.json`。
