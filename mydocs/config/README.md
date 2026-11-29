# 本地 Ollama

ollama-32k.patch.yml 使用本机已有的 mycodex-qwen3-coder-32k:latest（Qwen3 Coder 30B，Ollama num_ctx=32768），连接 http://127.0.0.1:11434/v1。模型使用纯文本，普通输出上限 4096，摘要上限 2048，并单独配置小窗口压缩。Ollama 服务需要先运行。

已安装到本仓库桌面开发 home 的 cordis.patch.yml：apps/desktop/.desktop-dev/home/cordis.patch.yml。桌面 Host 使用开发 project 作为 profile，所以使用 home 级 patch 确保加载。重启桌面后新会话默认使用本机模型。另保留 profiles/desktop 下同一配置，供通过 CLI 启动该 profile 使用。

其他安装可将此配置合并到对应 DSH_HOME/cordis.patch.yml。已有相同 id 的配置时合并 providers 和 modelPolicies，保留其他字段。Authorization 是供适配器使用的占位标头，Ollama 无需真实密钥。
