# Basalt 0.2.40

- 在“模型市场”下方新增“插件市场”，提供 skills.sh、Skillstore、LobeHub MCP、SkillsMP、Skills Hub 五个来源。
- 插件市场采用与模型市场接近的布局：顶部搜索框，下方选择来源、插件类型和安装状态，再下方展示插件卡片。
- 点击插件标题进入软件内详情页，点击“下载安装”后后台直接安装，无确认弹窗；安装进度和错误在页面内显示。
- 支持 ZIP 导入、技能脚本和参考附件，安装后立即加入软件技能库，并同步给智能体。
- 可直接安装的 MCP 配置同时接入智能体工具，随对应技能停用或移除。需要额外密钥或配置的插件会显示实际要求。
- 推理引擎按确认后的 14 个去重条目展示，KoboldCpp 仅保留一次。设置、首次运行和模型加载选择共用引擎清单。
- 引擎选择显示“引擎名 · 简短特点”，不兼容当前模型格式的条目保留展示并禁用。
- 增加独立引擎的本机服务地址、服务模型 ID 和可选密钥；连接时验证准确模型 ID，并读取服务返回的上下文上限。
- 支持识别 Safetensors 与 WARP 模型目录；服务引擎的模型加载、量化、硬件和上下文设置仍在其部署环境完成。
- 保留 0.2.39 的监控、下载、更新、模型参数及浏览器 API 接口修复。

## 引擎列表

| 引擎 | 选择菜单中的特点 | 接入方式 | 来源 |
| --- | --- | --- | --- |
| Strata | 低显存混合推理，原生模型包 | 客户端管理启动程序 | [官方仓库](https://github.com/Niko1221/Strata) |
| llama.cpp | 通用 GGUF，CPU 与多种显卡 | 客户端管理启动程序 | [官方仓库](https://github.com/ggml-org/llama.cpp) |
| Ollama | 本机模型管理，开箱即用 | 客户端管理启动程序 | [官方仓库](https://github.com/ollama/ollama) |
| KoboldCpp | 单文件运行，聊天与创作 | 客户端管理启动程序 | [官方仓库](https://github.com/LostRuins/koboldcpp) |
| Basalt | 专家缓存与卸载，原生模型包 | 客户端管理启动程序 | [官方仓库](https://github.com/jesdga95/basalt) |
| KTransformers | CPU/GPU 协同，超大 MoE | 本机 OpenAI 兼容服务 | [官方仓库](https://github.com/kvcache-ai/ktransformers) |
| SGLang | 前缀缓存，高并发推理 | 本机 OpenAI 兼容服务 | [官方仓库](https://github.com/sgl-project/sglang) |
| ExLlamaV3 | EXL3 低比特量化，消费级显卡 | 本机 OpenAI 兼容服务 | [官方仓库](https://github.com/turboderp-org/exllamav3) |
| LMDeploy | TurboMind 加速，量化与多模态 | 本机 OpenAI 兼容服务 | [官方仓库](https://github.com/InternLM/lmdeploy) |
| Radiance | 官方仓库暂不可访问，待核实 | 本机 OpenAI 兼容服务 | [官方仓库](https://github.com/radiance-ai/radiance) |
| PowerInfer | 激活稀疏，CPU/GPU 协同 | 本机 OpenAI 兼容服务 | [官方仓库](https://github.com/SJTU-IPADS/PowerInfer) |
| WARP | 磁盘专家流式加载，节省内存 | 本机 OpenAI 兼容服务 | [官方仓库](https://github.com/sqliteai/warp) |
| Zwaan Inference | 硬件自适应，分层内存管理 | 本机 OpenAI 兼容服务 | [官方仓库](https://github.com/zwaan-labs/zwaan-inference) |
| Cheetah | 显存/内存/磁盘分层，CPU/Vulkan | 本机 OpenAI 兼容服务 | [官方仓库](https://github.com/DA3M0/Cheetah) |

## 已知范围

Radiance 的指定仓库在核对时返回 HTTP 404，特点与格式暂无法验证，页面已明确标注。PowerInfer 需使用适配其稀疏模型的 OpenAI 兼容服务；ExLlamaV3 使用官方推荐的 TabbyAPI。独立服务引擎不会在 Windows 中被当作 llama.cpp EXE 启动，也不会被此安装包伪装为已安装的 GPU 运行环境。断开服务连接会保留服务进程运行。

站点目录可能变更或临时限流，错误会显示在页面内。插件市场只安装技能文件与 MCP 配置，不运行 ZIP 内安装脚本。

## 验证

已对五个来源分别执行真实列表与详情读取，并在隔离目录完成 skills.sh 的 find-skills、Skillstore 的 human-writer、SkillsMP 的 pdf、Skills Hub 的 code-review 和 LobeHub 的 Playwright MCP 安装。

界面验证覆盖五个来源、一键安装无弹窗、技能库即时显示、设置中的 14 个引擎，以及模型选择中的 14 条特点介绍。新增服务连接使用受控服务验证模型匹配、密钥传递和断开连接；未在本机对九个新增引擎逐一安装完整 GPU 环境或运行真实模型性能测试。
