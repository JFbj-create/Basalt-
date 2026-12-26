Basalt 的桌面客户端基于 Niko1221/Strata v0.2.34，使用 MIT 许可证。完整上游许可见 LICENSE。

Node.js v24.12.0 随运行组件分发，其完整许可与第三方声明保存在运行组件的 node/LICENSE。

DeepSeek Harness 0.2.1-alpha.3 及其生产依赖随运行组件分发，源码提交为 571902028a75c64c1d767f4ae5fd099485f0ddf0。完整许可与第三方声明保存在 harness/LICENSE、harness/THIRD_PARTY_NOTICES.md 及依赖目录中的 LICENSE 文件。组件构建说明与上游补丁摘要见 harness/BUNDLE.json。

React、Vite、Tauri 及其他客户端依赖按 package-lock.json 与 Cargo.lock 固定。相关许可保留在各依赖发行包中。Basalt 推理引擎独立从 jesdga95/basalt 下载，使用该引擎随包提供的许可。

本仓库保留上游品牌 SVG 及来源清单供溯源，应用运行时使用 host/public/brand/basalt-* 图形。Basalt 字母 B 图形为本分支新增。

0.2.37 随安装器分发 ggml-org/llama.cpp b13504 Windows CPU 组件，其 MIT 许可证置于 engines/llama.cpp/LICENSE-llama.cpp.txt，源码副本为 third-party/llama.cpp-LICENSE.txt。随安装器分发 Niko1221/Strata 0.1.84 CUDA 13 引擎及 Control 运行组件，其许可和依赖声明保留于 engines/strata/components/engine/*/licenses 和 engines/strata/control 中。CUDA cuBLAS DLL 来自 Strata 官方组件，随包的 NVIDIA 许可文本保留。具体附件与 SHA-256 见 engines-manifest.json。

Ollama、KoboldCpp 和 Basalt 引擎由用户按需独立安装，适用各自上游许可证。模型由用户选择下载，适用对应仓库的模型许可。

ComfyUI 引擎不内置，用户勾选或在软件中点击联网安装后下载 Comfy-Org/ComfyUI 官方便携版，适用其随包许可证。WAN 2.1 本地文生视频示例来自 Comfy-Org/workflow_templates 的 templates/text_to_video_wan.json，仅翻译节点标题；MIT 许可证全文保存在 host/server/workflows/LICENSE-ComfyUI-templates.txt，原始来源保存在工作流 extra.basaltSource。示例不包含模型权重。

SwiftFetch v3.0.0 来源 https://github.com/JFbj-create/SwiftFetch ，固定提交 1088e2cbc4a7ea6721bdb192b69c83ff0ad10e5c。当前该上游提交未附独立 LICENSE 文件，本次按用户指定仓库集成并提供源码来源与补丁，不将其声明为 Strata 的 MIT 代码。分发的下载器及其第三方 Rust 依赖仍适用各自权利与许可，源码构建记录见 swiftfetch-manifest.json 和 scripts/Get-SwiftFetch.ps1。
