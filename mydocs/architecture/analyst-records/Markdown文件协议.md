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

预期版本过时时，.state/drafts 保存带原始版本号的待审稿；.state/history 保存替换前的版本。普通编辑器不参与文件锁，最后一次检查和原子替换之间仍有极短的竞争窗口。请在用户独占管理的本地目录使用；不要把可被其他主体重新挂载或替换的目录作为根目录。删除时先写删除标记，再清摘录缓存和当前用户、工作区及环境内归属于该 id 的待审稿，见[桌面操作](#桌面操作)。

运行 `node --import tsx/esm --test scripts/analyst-records/repository.test.mjs` 可验证文件移动、竞争写入、关闭范围、失效锁、外部编辑和故障恢复。只读文件系统和磁盘满使用写入层故障注入。

## 归档队列

[队列](../../../scripts/analyst-records/archive.mjs)不进入对话主循环。宿主在轮次结束后提交 `sessionId`、轮次、结束序号、时间和结束原因类别；归纳、标题和压缩等内部用途直接忽略。队列文件位于 `.state/archive/`，按用户、工作区、数据环境分开。首次启用时间会写入该文件，更早的轮次默认不收，除非同时给出工作区和起止时间做历史导入。

管理接口把脱敏后的归档输入与待办一起落盘，重启后可继续处理。旧待办可通过注入的 readTurn 回读对应会话轮次；来源不可用时保留待办。同一引用只保留一条待办。笔记写入完成后才把该引用标为已完成并前移会话游标；任务已落盘而进程在游标写入前退出时，重新打开会按同一 id 覆盖写入，不会多出一份证据。单次处理有数量上限，超出的轮次留在队列里。模型离线或笔记文件无法写入时保留待办，达到尝试上限后等待人工重试。关闭队列会取消正在执行的归档。

出现版本冲突时保留待审稿路径，状态为 needs-review。该会话后续轮次等待复核，其他会话可继续。任务 id 和游标随归档成功一起落盘。

运行 `node --import tsx/esm --test scripts/analyst-records/archive.test.mjs`。

## 任务草稿

[草稿](../../../scripts/analyst-records/draft.mjs)在没有归纳模型时，根据问题、动作成败、助手文本和结束原因写成短笔记。同一会话默认续写同一任务；手改过的标题不会被下一轮覆盖。另起、合并和拆分分别生成新任务、把事实并入目标并把来源标为取消，或按整条事实拆出去。

查询失败、助手声称完成但没有成功的工具结果、改完尚未现场验证，都不会写成已证实。出现“怀疑”时，事实状态保持待确认。电话、长数字、口令和引号中的字面值会在落盘前换成“已省略”。模型摘要必须引用本轮证据 id，不能把没有成功证据的结果说成已完成。

运行 `node --import tsx/esm --test scripts/analyst-records/draft.test.mjs`。

## 桌面操作

[桌面操作](../../../scripts/analyst-records/manage.mjs)保存记录根目录、工作区的关闭／仅标题／详细三种模式，以及时间线、打开文件、另起、结束、合并、拆分和显式约定。未列入允许名单的工作区不会写笔记。仅标题模式也会先去掉电话和口令。删除说明只覆盖个人记录，不宣称会话日志被删。路径规则同时检查 POSIX 绝对路径和 Windows 保留名；重新打开同一目录即可离线看到上次的笔记。客户端上的原生选目录窗口还没有接上。

运行 `node --import tsx/esm --test scripts/analyst-records/manage.test.mjs`。

## 查询回执

[查询回执](../../../scripts/analyst-records/query.mjs)接受虚构回执。输出区分提及、只见 SQL、失败和已执行，并给出可解析的表、CTE、视图和列。成功执行只表示访问过这张表。shell 粘贴和 Excel 不记成数据库成功。动态 SQL 和多表同名的未限定列保持未知。连接口令、字面值和结果行不会进入输出。真实查询工具尚未接入。

运行 `node --import tsx/esm --test scripts/analyst-records/query.test.mjs`。

## 表卡与指标卡

[表卡与指标卡](../../../scripts/analyst-records/cards.mjs)能从没有注释的 DDL 生成待核实草稿。人工确认过的字段说明不会被下一次结构同步改掉。口径冲突并列保留。新指标版本使用新 id，旧任务仍指向旧 id。未给出的分子和分母保持空白。

运行 `node --import tsx/esm --test scripts/analyst-records/cards.test.mjs`。

## 本地检索

[本地检索](../../../scripts/analyst-records/search.mjs)先按用户、工作区和环境过滤，再按标题、别名和标签匹配。确认过的口径和已完成案例只提高已经命中的结果，不会单独命中无关问题。索引可以删掉再从正文重建。不访问网络。

运行 `node --import tsx/esm --test scripts/analyst-records/search.test.mjs`。

## 步前引用

[步前引用](../../../scripts/analyst-records/cite.mjs)默认只引用人工点选的记录，也可改为自动，最多 3 条、合计约 1,500 个估算 token，并服从剩余预算。搜索结果仅提供 id。规划器通过当前仓储重新读取笔记并核对用户、工作区及环境。预算按包含说明、id、换行和正文的整条消息计算，估算按 UTF-8 字节数除以 4。关闭、无权、缺失、超限和没有命中都只留下原因码，不附带被排除的正文。写入 `.state/traces/` 的是当时的摘录；之后改磁盘上的卡片，旧痕迹不变。这段痕迹还不是会话事件。

运行 `node --import tsx/esm --test scripts/analyst-records/cite.test.mjs`。

## 专题整理

[专题整理](../../../scripts/analyst-records/topic.mjs)默认每新增 5 项已完成任务整理一次，也可以手动运行。失败任务不计数。同一批任务再整理不会追加同一句结论。旧结论留在文中。手改或来源被删时标为待审。整理结果是专题，不是新的任务。约定文件不在这里改。

运行 `node --import tsx/esm --test scripts/analyst-records/topic.test.mjs`。

## 端到端样例

[端到端样例](../../../scripts/analyst-records/workflow.test.mjs)用虚构分析师走完记录、手改、重启、按环境检索、关闭引用和删除。哨兵字符串不得出现在笔记、状态文件和引用痕迹里。内网模型和真实数据库没有参与这次验收。

运行 `node --import tsx/esm --test scripts/analyst-records/workflow.test.mjs`。
