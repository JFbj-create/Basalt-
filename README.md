# Basalt 0.2.46

Basalt Windows 本地 AI 客户端，保留 Strata 上游 MIT 许可证和来源记录。

本版修复模型下载一直估算、文件探测误返回网页、重复重试，以及 PolyStrata 等引擎的预填充、生成速度与冷启动状态采集。详细变更与验证范围见 [更新说明.md](更新说明.md)。

安装包与源码归档请到本仓库 Releases 下载。安装包只内置 Basalt、Strata、llama 三个核心引擎；其他引擎和工具可在中文资源选择页手动勾选安装。

源码位于 `project/`，原生修改位于 `native/`，构建入口位于 `build/`。运行库、模型、用户配置、聊天和编译输出不包含在源码归档中；SwiftFetch 修改通过 `project/third-party/swiftfetch-transport.patch` 保留。

正常卸载清理安装目录和当前用户的 `%APPDATA%\BasaltLauncher`；升级替换保留个人数据。安装目录外的独立模型库与系统共享工具保留。

客户端及各组件按各自许可证分发。详见 [project/LICENSE](project/LICENSE) 和 `project/SOURCE-NOTES.md`；原仓库 CC0 文本保留于 `LICENSE-CC0-original.txt`，不替代第三方许可证。
