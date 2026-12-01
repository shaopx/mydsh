# 个人工作记录 Markdown v1

从[渠道逾期任务](examples/task-7bd2.md)开始阅读。按表 id 打开同目录的表卡，可看到“读到了字段”和“已确认业务含义”的区别。所有资料均为虚构样例。桌面采集和查询接入在后续开发项中交付。

| kind | 正文描述的对象 | 关联方式 |
|---|---|---|
| task | 问题、动作、结果、未决事项、人工补充 | tables 列出表 id、用途和字段，metrics 指向具体指标版本 |
| table | 单一环境中的物理表及字段 | identity 保存数据源、环境、方言、命名空间各段、原始名称和引用标志 |
| metric | 单一修订的业务口径 | 每次口径变更新建 id，revision 递增，supersedes 指向前一版 |
| topic | 跨任务的专题沿革 | tasks 指向任务 |
| preference | 用户明确表达的约定 | evidence 至少引用一条原始证据 |
| evidence | 能在授权 Session 中定位的证据 | session、turn、seq 及可选 callId |

每份 UTF-8 文件以两行独立的三个短横线界定 YAML，随后是 Markdown 正文。必填公共字段为 version、kind、id、title、date 和 scope。scope 包含用户、工作区和数据环境。date 使用日历日期。解析器保留扩展键和正文空白，重新序列化 YAML 时可能改变排版；人工新增的正文段落原样保留。使用方通过 facts 为具体陈述附上范围、日期、证据和状态。observed 表示观察所得，confirmed 表示已确认，二者均要求证据 id。inferred 表示推断，pending 表示待确认，unknown 表示未知。可空字段用 null 表示暂无值，缺少可选键表示尚未登记；空列表表示本记录列出了零项。

默认相对路径按种类分目录，任务再按年、月分层。文件名用稳定 id 加清理后的显示名，修改标题或移动文件后仍按头部 id 关联。id 为类型前缀和 4–64 位小写 ASCII 字母数字；创建者须保证唯一性。表 id 对结构化限定名的 JSON 数组计算 SHA-256，取前 128 位；适配器先按方言取得目录中的实际拼写，再传入 tableId。不同数据库、环境和引号信息均参与计算。scope 同时约束查找权限。

[编码与校验实现](../../../scripts/analyst-records/protocol.mjs)与[解析快照](examples/parsed.json)可独立复核。未知正整数版本保留原文只读，语法错误、重复键、非法 id 和不一致的表身份均报错。有效 YAML 不代表拥有读取其他范围记录的权限。仓储层负责权限、目标根目录、文档间引用以及写入前的版本核对。

从仓库根目录执行 `node --test scripts/analyst-records/protocol.test.mjs`。对照 [examples](examples/) 中七份文件可验证一次完整的任务、表、指标、专题、约定与证据关联。

## 文件仓储

[仓储接口](../../../scripts/analyst-records/repository.mjs)接收已确认的专用目录、用户、工作区和环境。仅在显式启用时打开。read、list 每次从 Markdown 重建索引，能识别手工移动的文件。put 的第二个参数是读取时的 SHA-256，首次创建传 null。后台更新只能指定需要更新的头部字段和带标记的生成段落。remove 先持久化范围内的删除标记；以后同 id 的投递返回 deleted。

预期版本过时时，.state/drafts 保存带原始版本号的待审稿；.state/history 保存替换前的版本。普通编辑器不参与文件锁，最后一次检查和原子替换之间仍有极短的竞争窗口。请在用户独占管理的本地目录使用；不要把可被其他主体重新挂载或替换的目录作为根目录。删除的恢复版本和待审稿清理属于第 05 项桌面删除流程。

运行 `node --import tsx/esm --test scripts/analyst-records/repository.test.mjs` 可验证文件移动、竞争写入、关闭范围、失效锁、外部编辑和故障恢复。只读文件系统和磁盘满使用写入层故障注入。
