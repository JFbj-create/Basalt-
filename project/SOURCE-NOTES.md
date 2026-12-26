Basalt 客户端使用 Strata v0.2.34 的 React 前端、Node App Host 和 Tauri 桌面外壳作为源码基线。

- 上游仓库为 https://github.com/Niko1221/Strata 。
- 上游标签为 v0.2.34，对应提交 `eb6613fa60b2cf8ce565bd240950988ff67baf22`。
- 标签对象为 `dcfc26ac607f8c44bc1d4879bd8611eaa8d5c231`。
- `UPSTREAM-SHA256.json` 保留导入时的文件摘要。本分支已进行品牌和适配修改，当前文件可与该摘要对比。
- 上游 MIT 许可证和版权声明保存在 `LICENSE` 与 `LICENSE-Strata.txt`。

本分支将应用名称、标志和图标改为 Basalt，增加 jesdga95/basalt 推理适配，0.2.37 又加入可选择的原版 Strata、llama.cpp、Ollama 和 KoboldCpp。`host/server/basalt-control.mjs` 负责模型启动、旧服务连接和指标映射。`basalt-bootstrap.mjs` 负责独立配置与旧对话导入。`basalt-updates.mjs` 负责客户端与引擎的独立发布检查、引擎下载校验及独立安装。

客户端使用自己的 Tauri 更新公钥和本仓库的发布清单。更新安装沿用 Strata 的界面及桌面桥接实现，并改为静默安装。第三方下载加速仅用于传输，安装包继续验证签名，引擎包继续验证 SHA-256。引擎更新完成后供下一次模型加载使用。

为兼容已有配置，保留内部 `STRATA_*` 环境变量、数据字段、部分模块名和 `%APPDATA%\BasaltLauncher\strata` 数据目录。保留这些名称不会使更新检查转向上游 Strata 仓库。

模型包、用户配置、聊天、API 密钥、日志、签名私钥和本机构建缓存均不纳入源码发布。运行组件通过独立的、固定哈希的发布附件获取。

0.2.36 修复了被固定错误占位的本地文件扫描，添加 .basalt 与 .gguf 元数据识别、分卷检查、模型库注册和逐模型参数编辑。GGUF 需要先转换为 .basalt 才能由 Basalt 引擎加载。本次还恢复调优路由，并重制网页和 Windows 图标。

仓库初始化提交 `24242b23d3a43f30e751e629b078d9f5dc8ab2f8` 的历史已保留，其中的 CC0 1.0 文本另存为 `LICENSE-REPOSITORY-INITIAL.txt`。Strata 源码的 MIT 许可证和版权声明继续保存在 `LICENSE` 与 `LICENSE-Strata.txt`。

0.2.37 增加 GGUF 的真实独立引擎运行、多引擎设置、三页首次配置、模型主文件与辅助文件识别、缺失文件状态、实时模型市场及带官方摘要的后台下载。内置 Strata 0.1.84 CUDA 13、原版 Control 运行组件与 llama.cpp b13504 CPU 版，二进制通过 engines-manifest.json 和 scripts/Get-Engines.ps1 固定获取。修复安装器硬编码标题和更新快捷方式图标缓存，客户端保持原版 Strata 的卡片、对话框、图标组件和布局风格。

此前 0.2.36 的“GGUF 需要转换”描述仅适用于 Basalt 引擎。0.2.37 的 GGUF 默认交由 llama.cpp，原始文件保持不变。内部 Strata 名称和 .strata 原生格式为兼容所需，并保留上游归属声明。

0.2.38 固定 SwiftFetch 提交 1088e2cbc4a7ea6721bdb192b69c83ff0ad10e5c 并从源码构建。补丁保留手动并发设置并将默认设为 128，来源及二进制摘要见 swiftfetch-manifest.json。模型市场、引擎与客户端更新下载接入此内核，Tauri 更新签名验证保持使用原库。增加中文逐模型选项与上下文预设，自动识别同目录附件和已有 Strata 准备配置。

2026-12-25：GGUF → Basalt 转换使用 jesdga95/basalt v0.11.0 官方 Python 源码，保留 engines/converters/basalt/LICENSE；来源、源码归档 SHA-256 与逐文件摘要见 engines/converters/basalt-source.json。Strata 使用已有 Niko1221/Strata v0.2.41 的官方工具生成引擎准备包；这不等同于原生 .strata 单文件重新量化。
