# MyDSH 如何计算、压缩和恢复上下文

阅读基线为 `6d8c95a7f4`。本文沿标准桌面预设的一次文本请求展开。压缩由 compaction-basic 实现，发送前的输出预算以 llm-pi-ai 适配器为例。128K 示例按本地代码计算，内网服务使用的分词器和实际容量仍由部署决定。

## 1. 从一句追问到下一次模型请求

假设上一步模型调用 PowerShell，返回了几千字日志，你又问了一句“结果如何”。模型下一次看到的内容可能包括系统提示词、当前可用工具的参数定义、此前仍有效的对话、工具调用和结果，以及本步注入的运行时信息。即使用户只写几个字，输入也可能很大。一次用户发言还可能触发多个模型步骤，每个步骤都有独立的输入和输出。

MyDSH 在 Session 中按顺序保存事件，并维护一组当前有效的消息节点，源码称为 **surface**。追加摘要时，旧事件仍可供轨迹回放，后续请求则从替换后的节点派生消息。因此会话累计消耗可以一直增长，而当前上下文占用可以下降。Trace 单独列出的“上下文”行用来展示一份输入从哪里来，不能用行数推断模型调用次数。

| 时刻 | 代码读什么 | 得到什么 |
|---|---|---|
| 步骤开始前 | 已提交的请求头、当前有效消息、上次成功调用的用量 | token meter 估算压力，压缩插件决定是否处理历史 |
| 请求即将发出 | 适配器已经转换好的系统提示词、消息和工具定义 | llm-pi-ai 再估一次输入，决定本次提交的输出上限 |
| 模型返回后 | 服务端提供的 usage 和本次结束状态 | Trace 显示本次实际报告的用量，供后续步骤校准 |

[Agent 循环](../../packages/core/agent-loop/src/agent.ts) · [压缩监听器](../../packages/compaction/compaction-basic/src/index.ts) · [发送前预算](../../packages/llm/llm-pi-ai/src/output-budget.ts)

**对照源码**

一次工具调用返回后，下一步也要经过这个 waterfall。 [步骤入口 · agent.ts L301–308](https://github.com/shaopx/mydsh/blob/6d8c95a7f4d0fa49bf13d0632e788341baf55764/packages/core/agent-loop/src/agent.ts#L301-L308)

沿调用链找到真正启动生成的位置。 [模型分发 · agent.ts L496–496](https://github.com/shaopx/mydsh/blob/6d8c95a7f4d0fa49bf13d0632e788341baf55764/packages/core/agent-loop/src/agent.ts#L496-L496)

```ts
        const stream = preparedCall?.stream(request) ?? this.loopCtx.llm.stream(request)
```

## 2. 本地怎样估算 token

初次请求缺少服务端读数，本地按内容结构估算。下面的长度使用 JavaScript 字符串的 UTF-16 单元数。四个单元折算一 token 是经验值，中文、代码和工具 JSON 都可能和模型分词结果相差很多。

| 内容 | 基础计价方式 |
|---|---|
| 普通文本或推理文本块 | 向上取整（文本长度 ÷ 4），加 4；整条消息再加一次角色开销 4 |
| 工具调用块 | 工具名和参数字符串分别除以 4 向上取整，再加块开销；工具结果进入后续可见消息计价 |
| 非空系统消息 | 内容合并计长，除以 4 向上取整，再加角色开销 4 |
| 工具定义 | 对整组 schema 做 JSON 序列化，长度除以 4 向上取整，再加 4；没有工具时为 0 |

例如，一条只有 12 个 ASCII 字符、一个文本块的用户消息贡献约 11 token，即 3 个内容 token、4 个块开销和 4 个角色开销。文件按模型实际收到的句柄文本计价。支持视觉定价的路由另行计算图片成本。[基础估算函数](../../packages/llm/token-meter/src/estimate.ts) · [按路由计价](../../packages/llm/token-meter/src/route-pricing.ts)

**有成功请求以后怎样校准？** `measure()` 比较当前请求头和最近成功调用的请求头。模型、工具定义或调用配置有变化时，它重新估算当前全部内容。如果请求头匹配，就对当时的有效消息及助手回复重新估价。服务端归一化用量（输入、缓存读、缓存写、输出之和）至少达到这份本地估价时，才用它作基线，否则仍用本地估价。

接着按同一路由计算消息的增减，得到 `totalTokens = max(0, baseline.tokens + surfaceDeltaTokens)`。例如基线为 18,000，新增工具结果估算 2,000，当前压力就是 20,000；如果历史替换让节点净减少 5,000，则为 13,000。界面占用百分比是压力相对声明窗口的展示；压缩代码直接比较 token 数，因此屏幕显示 100% 本身不能证明服务端已拒绝请求。各分类的本地估价之和也可能与校准后的总量不同。[基线选择与增量公式](../../packages/llm/token-meter/src/index.ts) · [计量说明](../../packages/llm/token-meter/README.zh.md)

**对照源码**

先看文本和工具调用为何产生不同开销。 [内容块计价 · estimate.ts L46–54](https://github.com/shaopx/mydsh/blob/6d8c95a7f4d0fa49bf13d0632e788341baf55764/packages/llm/token-meter/src/estimate.ts#L46-L54)

```ts
      case 'text':
      case 'reasoning':
        tokens += Math.ceil(block.text.length / CHARS_PER_TOKEN) + BLOCK_OVERHEAD
        break
      case 'tool-call':
        tokens += Math.ceil(block.name.length / CHARS_PER_TOKEN)
          + Math.ceil(block.arguments.length / CHARS_PER_TOKEN)
          + BLOCK_OVERHEAD
        break
```

这里比较的是与同一个请求头匹配的整份用量和估价。 [选基线并计算差值 · index.ts L171–176](https://github.com/shaopx/mydsh/blob/6d8c95a7f4d0fa49bf13d0632e788341baf55764/packages/llm/token-meter/src/index.ts#L171-L176)

```ts
      // Signed heuristic deltas remain conservative only from an anchor
      // that is at least as large as the matching full heuristic price.
      baseline = usage !== null && usageTokens(usage) >= estimatedAnchorTokens
        ? { kind: 'usage', tokens: usageTokens(usage), usage }
        : { kind: 'estimated', tokens: estimatedAnchorTokens }
      surfaceDeltaTokens = surface.surfaceTokens - anchorSurfaceTokens
```

surfaceDeltaTokens 可以为负，因此替换后的压力可以下降。 [返回测量结果 · index.ts L188–195](https://github.com/shaopx/mydsh/blob/6d8c95a7f4d0fa49bf13d0632e788341baf55764/packages/llm/token-meter/src/index.ts#L188-L195)

## 3. 多大才算需要压缩

在普通步骤开始前，插件读取最新已提交路由。没有请求头或模型时，本次检查会跳过。它从适配器取该模型声明的窗口，先合并插件全局设置及精确匹配 provider/model 的覆盖项，再计算以下预算。这里所有数量均为 token。

| 符号 | 含义 |
|---|---|
| W | 声明窗口，如 131072。配置写 128000 时，按 128000 算 |
| O | 普通请求输出预留。优先请求头 maxTokens，其次模型默认值，两者皆无取 0 |
| M | 消息预算 W − O，必须大于 0 |
| r | thresholdRatio，默认 0.8 |
| H | 生效余量。显式 headroomTokens 原值使用且必须小于 M；默认取 min(65536, floor(M × (1 − r))) |
| T | 压缩检查阈值 floor(min(W × r, M − H)) |
| R | 保留近期历史的预算。显式 retainTokens 优先，否则 floor(M × retainRatio)，默认比例 0.16。要求 R 小于 T |

压力低于 T 时放行，**等于 T 就开始处理**。R 指挑选历史时希望原样留下的近期消息量。系统提示词、工具清单和新摘要本身还有开销，所以压缩后总占用可以高于 R。[预算公式与校验](../../packages/compaction/compaction-basic/src/config.ts) · [运行时比较与裁剪](../../packages/compaction/compaction-basic/src/index.ts)

**代入内网参数。** 假设 O 为 8192，下表使用当前 TypeScript 的运算与取整结果：

| W 和生效策略 | M | H | T | R |
|---|---:|---:|---:|---:|
| 22000，当前默认 | 13808 | 2761 | 11047 | 2209 |
| 128000，当前默认 | 119808 | 23961 | 95847 | 19169 |
| 131072，当前默认 | 122880 | 24575 | 98305 | 19660 |
| 131072，显式 r=0.5、H=1024、R=1500 | 122880 | 1024 | 65536 | 1500 |

旧提交 `b6dac458b0` 在 W=131072 时使用完整默认余量 65536，因此 T=57344。用同一台服务测试不同构建时，即使都显示 128K，触发点也会不同。标准桌面模式在预设内部挂载压缩插件，Web 应用层禁用了顶层同名插件。排查配置时，应将新请求记录的实际数字与表格核对。[标准预设](../../packages/bundle/web-app/presets/standard.patch.yml) · [应用层配置](../../packages/bundle/web-app/cordis.patch.yml)

**对照源码**

先定位 provider/model 精确覆盖。 [策略合并 · config.ts L119–142](https://github.com/shaopx/mydsh/blob/6d8c95a7f4d0fa49bf13d0632e788341baf55764/packages/compaction/compaction-basic/src/config.ts#L119-L142)

将上表中的 W、O、r 分别代入 contextWindow、reservedCompletionTokens、thresholdRatio。 [预算与保留量 · config.ts L187–197](https://github.com/shaopx/mydsh/blob/6d8c95a7f4d0fa49bf13d0632e788341baf55764/packages/compaction/compaction-basic/src/config.ts#L187-L197)

```ts
  const headroomTokens = policy.headroomIsDefault
    ? Math.min(policy.headroomTokens, Math.floor(messageBudgetTokens * (1 - policy.thresholdRatio)))
    : policy.headroomTokens
  const pressureBudgetTokens = messageBudgetTokens - headroomTokens
  const thresholdTokens = Math.floor(Math.min(
    contextWindow * policy.thresholdRatio,
    pressureBudgetTokens,
  ))
  const retainTokens = policy.retainTokens === undefined
    ? Math.floor(messageBudgetTokens * policy.retainRatio)
    : policy.retainTokens
```

## 4. 达到阈值以后，历史如何变成摘要

1. **先裁剪工具结果。** 挂载了工具结果裁剪器时，先尝试缩短符合条件的长结果并重新计量。标准预设配置的长度阈值是 8192 字符，首尾保留参数分别是 4096 和 1024 字符。裁剪后压力低于 T，整个步骤就省掉一次摘要模型请求。[工具裁剪器](../../packages/compaction/compaction-tool-result-pruner/README.zh.md)
2. **选择能整体替换的旧历史。** 从最新节点向前累计，尽量留够 R。若切点会拆开工具调用和对应结果，再向前移动边界。开头的系统消息单独保留。没有足够旧历史构成安全区间时，普通压力检查可能以 no-safe-range 结束。即使恢复时 R=0，选择器仍保留最新节点。[区间选择](../../packages/compaction/compaction-basic/src/region.ts)
3. **单独请求模型生成摘要。** 请求带上系统消息、工具定义、被选中的旧消息，并追加结构化摘要指令。近期保留部分不在待摘要区间内。显式配置的摘要模型优先，否则使用最近给出助手回复的路由，再回退到请求头和 Agent 配置。请求带有 purpose=compaction，因此轨迹中可以比普通回答多出一次模型调用。[摘要请求](../../packages/compaction/compaction-basic/src/summarizer.ts)
4. **控制摘要本身的输出。** 压缩插件 maxTokens 控制摘要；普通请求 maxTokens 决定前述 O。摘要模型窗口已知时，取配置的摘要上限、模型默认输出上限（若有）、max(1, floor(摘要模型窗口 × (1 − r))) 三者最小值，再交给适配器。摘要请求自身仍需容纳输入前缀与摘要指令，未知服务端硬限制或过大的单一输入都可能令它失败。
5. **检查后再替换。** 写入 compaction/start，模型返回后检查结束原因、有效文本、带包装的摘要是否比原区间小，并核对选区在等待期间是否仍有效。成功后写入 compaction/summary 和遮蔽旧区间的替换消息，以 compaction/end 结束。后续历史形如“系统提示词 → 摘要 → 近期原文”。普通压力检查重新计量，必要时再选一个区间；compactionRetries 是首次尝试后仍高于阈值时允许的额外次数，默认 1。[摘要事务及校验](../../packages/compaction/compaction-basic/src/region.ts)

**对照源码**

等于阈值时直接进入下一阶段。 [判定分支 · index.ts L407–411](https://github.com/shaopx/mydsh/blob/6d8c95a7f4d0fa49bf13d0632e788341baf55764/packages/compaction/compaction-basic/src/index.ts#L407-L411)

```ts
    if (measurement.totalTokens < spec.thresholdTokens) {
      report?.('below-threshold', facts)
      return null
    }
    report?.('threshold-reached', facts)
```

这个提前返回解释了为什么达到阈值后可以没有摘要请求。 [裁剪后复测 · index.ts L415–422](https://github.com/shaopx/mydsh/blob/6d8c95a7f4d0fa49bf13d0632e788341baf55764/packages/compaction/compaction-basic/src/index.ts#L415-L422)

```ts
    if (prune !== undefined) {
      prune.pruneSession(agent.session)
      measurement = meter.measure(agent.session, header)
    }
    if (measurement.totalTokens < spec.thresholdTokens) {
      report?.('below-threshold-after-pruning', { estimatedTokens: measurement.totalTokens, thresholdTokens: spec.thresholdTokens })
      return null
    }
```

由尾向前计量，碰到工具配对边界时调整切点。 [选择保留边界 · region.ts L134–157](https://github.com/shaopx/mydsh/blob/6d8c95a7f4d0fa49bf13d0632e788341baf55764/packages/compaction/compaction-basic/src/region.ts#L134-L157)

从当前有效节点还原摘要请求的前缀。 [构造摘要输入 · region.ts L545–564](https://github.com/shaopx/mydsh/blob/6d8c95a7f4d0fa49bf13d0632e788341baf55764/packages/compaction/compaction-basic/src/region.ts#L545-L564)

这里查询的是本次撰写摘要的模型。 [摘要输出上限 · summarizer.ts L143–151](https://github.com/shaopx/mydsh/blob/6d8c95a7f4d0fa49bf13d0632e788341baf55764/packages/compaction/compaction-basic/src/summarizer.ts#L143-L151)

```ts
  const modelInfo = await ctx.llm.resolveModelInfo(target.provider, target.model, signal)
  const contextWindow = modelInfo.context?.contextWindow
  const maxTokens = contextWindow === undefined
    ? config.maxTokens
    : Math.min(
      config.maxTokens,
      modelInfo.defaultMaxTokens ?? config.maxTokens,
      Math.max(1, Math.floor(contextWindow * (1 - config.thresholdRatio))),
    )
```

检查对象包括摘要外层的检查点文本。 [检查摘要是否真的更小 · region.ts L418–423](https://github.com/shaopx/mydsh/blob/6d8c95a7f4d0fa49bf13d0632e788341baf55764/packages/compaction/compaction-basic/src/region.ts#L418-L423)

```ts
  const framedSummaryTokenCount = dependencies.meter.estimateMessage(checkpointMessage)
  if (framedSummaryTokenCount >= prepared.shadowedRouteTokenCount) {
    throw new Error(
      `summary is not smaller than the shadowed content (${framedSummaryTokenCount} estimated framed tokens >= ${prepared.shadowedRouteTokenCount})`,
    )
  }
```

从 summary 事件追到带遮蔽范围的替换消息。 [提交替换 · region.ts L492–525](https://github.com/shaopx/mydsh/blob/6d8c95a7f4d0fa49bf13d0632e788341baf55764/packages/compaction/compaction-basic/src/region.ts#L492-L525)

## 5. 压缩失败后，什么时候继续，什么时候重试

| 入口与触发条件 | 失败或无法缩减时的行为 |
|---|---|
| 普通步骤前的压力检查 | 记录 check-failed 并继续当前轮。相同目标的配置错误会抑制重复的进程日志警告，Trace 仍可有逐步记录。若只有 no-safe-range，本次可以直接跳过摘要 |
| 切换 provider 或模型 | 在提交新请求头前用新模型预算检查历史。压不下去时返回 MODEL_SWITCH_COMPACTION_FAILED，保留原请求头。已成功落地的历史缩减仍有效 |
| 服务端确认上下文溢出 | 收到 CONTEXT_WINDOW_EXCEEDED 时绕过常规阈值，先尝试裁剪，再按 R=0 选择旧历史。只有有效消息替换版本已经前进、未取消且未耗尽 maxOverflowRetries，才授权重发原请求。默认允许 1 次；新的成功助手消息或 Agent 回到空闲会重置计数 |
| 恢复中摘要失败 | 如果先前的工具裁剪已持久化，仍可从缩短后的历史重试。如果历史没有改变，则保留原请求错误。取消优先 |
| 用户执行 /compact | 在空闲会话中运行一次维护操作，跳过常规压力阈值，保留预算取 0。没有可用区间可返回空结果；成功后等待会话写盘。忙碌、取消、摘要失败等向调用方报告 |
| 正常回答因输出长度结束 | 可能有部分正文与“已达到输出 token 上限”提示。该结束状态走输出截断路径；只有被识别为上下文溢出的请求错误才进入上面的溢出恢复 |

摘要本身被截断、只有空文本、或包装后没有缩小，都无法形成有效检查点。已开始的事务会尝试写入结束标记及错误。排障时应分别看“摘要是否成功”和“裁剪是否已经缩短历史”。[压力与恢复入口](../../packages/compaction/compaction-basic/src/index.ts) · [摘要结束原因](../../packages/compaction/compaction-basic/src/summarizer.ts) · [手动压缩](../../packages/compaction/command-compact/README.zh.md)

**对照源码**

从 catch 追到 next()，可以看出为什么这一步数字异常而业务请求仍能继续。 [普通步骤检查失败 · index.ts L184–205](https://github.com/shaopx/mydsh/blob/6d8c95a7f4d0fa49bf13d0632e788341baf55764/packages/compaction/compaction-basic/src/index.ts#L184-L205)

新模型的压力检查有独立的错误出口。 [切换模型失败 · index.ts L213–232](https://github.com/shaopx/mydsh/blob/6d8c95a7f4d0fa49bf13d0632e788341baf55764/packages/compaction/compaction-basic/src/index.ts#L213-L232)

裁剪若已提交，即使随后摘要报错，也可能取得重试所需的进展。 [摘要失败后的恢复 · index.ts L263–282](https://github.com/shaopx/mydsh/blob/6d8c95a7f4d0fa49bf13d0632e788341baf55764/packages/compaction/compaction-basic/src/index.ts#L263-L282)

执行前保存的 generation 在这里参与最终判断。 [重试门槛 · index.ts L292–300](https://github.com/shaopx/mydsh/blob/6d8c95a7f4d0fa49bf13d0632e788341baf55764/packages/compaction/compaction-basic/src/index.ts#L292-L300)

```ts
      if (signal.aborted
        || agent.session.surface.replaceGeneration <= generation) {
        report('no-retry', { detail: signal.aborted ? 'cancelled' : 'surface-unchanged' })
        return next()
      }
      report('retry', { retries: retries + 1, limit: policy.maxOverflowRetries })
      if (result !== null) logResult(result, 'context overflow recovery')
      this.overflowRetries.set(agent, retries + 1)
      return { kind: 'retry' }
```

可沿维护任务、选区、落盘三个调用读完 /compact。 [手动入口 · index.ts L482–519](https://github.com/shaopx/mydsh/blob/6d8c95a7f4d0fa49bf13d0632e788341baf55764/packages/compaction/compaction-basic/src/index.ts#L482-L519)

## 6. 为什么压缩通过，普通回答仍可能截断

llm-pi-ai 在发送前还能调整输出上限。它面对的是最终转换后的 PiContext，与步骤开始前 token meter 的测量时刻和输入结构都不同。当前代码采用：

```text
输入估算 I = ceil(JSON.stringify(PiContext).length / 4) + 8
安全余量 S = max(512, ceil(W × 0.03))
可用余额 A = W − I − S
若 A ≥ 512，传入底层客户端的上限 = min(请求的输出上限, A)
若 A < 512，标记 insufficient，并保留请求的输出上限
```

最后一条意味着输入已经过长时，这层逻辑仍可能得到网关拒绝。服务端按自身分词和配置执行，请求头里的 8192 只表明调用方最初申请的上限。以此前截图中的请求 #23 为例，服务端报告输入 18,465、输出 35，而客户端声明窗口为 22,000。仅凭这三个数不能断定服务端把输出限制在了 35。还需要知道适配器实际采用的上限、网关接收到的参数及原始结束原因。[预算计算](../../packages/llm/llm-pi-ai/src/output-budget.ts) · [发送与诊断回调](../../packages/llm/llm-pi-ai/src/adapter.ts)

**对照源码**

余额小于 512 时，检查返回值里的 maxTokens 和 insufficient。 [预算不足分支 · output-budget.ts L118–128](https://github.com/shaopx/mydsh/blob/6d8c95a7f4d0fa49bf13d0632e788341baf55764/packages/llm/llm-pi-ai/src/output-budget.ts#L118-L128)

```ts
  if (remaining < MIN_USEFUL_COMPLETION_TOKENS) {
    return {
      maxTokens: requestedMaxTokens,
      inputTokens,
      availableTokens,
      marginTokens,
      clamped: false,
      insufficient: true,
    }
  }
  const maxTokens = Math.min(requestedMaxTokens, remaining)
```

从 requestedMaxTokens 一直追到 streamSimple 收到的 budget.maxTokens。 [适配器调用 · adapter.ts L487–512](https://github.com/shaopx/mydsh/blob/6d8c95a7f4d0fa49bf13d0632e788341baf55764/packages/llm/llm-pi-ai/src/adapter.ts#L487-L512)

## 7. 用一次 Trace 验证自己的理解

在“轨迹”中选择**请求编号**，打开“输入”。先读自动压缩判定，再读同请求的“选项”和“用量”。一次新请求就可以检查配置，不必等到 100%。

- **检查生效配置。** 记录构建时间、模型、请求编号、窗口、输出预留、配置余量 → 生效余量、阈值，以及估算压力。若窗口仍是 22000，可先定位客户端模型目录或路由。若期望显式余量 1024，却看到 65536 → 24575，则该步骤采用了默认余量。
- **跟踪一次压缩。** 比较 estimatedTokens 与 thresholdTokens。看到 threshold-reached 后，接着找 below-threshold-after-pruning、no-safe-range，或 summary-requested → summary-completed。比较摘要前后估算量，并看下一条业务请求是否成功。配置错误则读 check-failed 中的具体参数。
- **定位恢复。** 在溢出步骤找 recovery-failed、retry、no-retry 或 overflow-retry-limit，同时查看 HTTP 状态和错误正文（若有记录）。就算返回了 retry，也要确认下一次请求的结果。
- **区分可观测数据。** “用量”中本次请求的服务端报告、会话累计、客户端估算分别回答不同问题。当前“输入”是从持久会话事件重建的；实际 HTTP 包、适配器最终预算和提供方原始 finish_reason 没有完整持久化。旧日志缺字段时只能标记未知。复测拍照应带上请求编号，使判定、用量和结束提示能对应到同一次调用。

[Trace 数据来源](../../packages/client/ui-trajectory/src/request-diagnostics.ts) · [判定栏显示](../../packages/client/ui-trajectory/src/client/TrajectoryTable.tsx) · [压缩回归用例](../../packages/compaction/compaction-basic/tests/compaction-basic.spec.ts)

**对照源码**

一张照片里的余量、模型、基线和阈值来自同一次测量。 [判定事实 · index.ts L398–406](https://github.com/shaopx/mydsh/blob/6d8c95a7f4d0fa49bf13d0632e788341baf55764/packages/compaction/compaction-basic/src/index.ts#L398-L406)

```ts
    const facts = {
      provider: target.provider, model: target.model, contextWindow: spec.contextWindow,
      reservedOutput: reservedCompletionTokens(header, info.defaultMaxTokens), headroom: policy.headroomTokens,
      effectiveHeadroom: spec.effectiveHeadroomTokens, headroomIsDefault: policy.headroomIsDefault,
      configuredSummaryMaxTokens: spec.maxTokens,
      thresholdRatio: policy.thresholdRatio, thresholdTokens: spec.thresholdTokens, retainTokens: spec.retainTokens,
      estimatedTokens: measurement.totalTokens, baselineKind: measurement.baseline.kind,
      baselineTokens: measurement.baseline.tokens, surfaceDeltaTokens: measurement.surfaceDeltaTokens,
    }
```

这里可以看到旧日志缺少事件时怎样返回。 [按轮次与步骤查找记录 · request-diagnostics.ts L309–313](https://github.com/shaopx/mydsh/blob/6d8c95a7f4d0fa49bf13d0632e788341baf55764/packages/client/ui-trajectory/src/request-diagnostics.ts#L309-L313)

有 effectiveHeadroom 时，界面才添加紧凑预算行。 [输入页展示 · TrajectoryTable.tsx L2278–2289](https://github.com/shaopx/mydsh/blob/6d8c95a7f4d0fa49bf13d0632e788341baf55764/packages/client/ui-trajectory/src/client/TrajectoryTable.tsx#L2278-L2289)

## 8. 32K 内网问题复盘：同一个界面提示背后的不同故障

**第一轮：服务端为什么拒绝请求？** 现场报告记录了两次网关预检。输入 28,029 加上申请的 4,768 输出，共 32,797，比 32,768 多 29；另一次 28,123 + 4,768 = 32,891，多 123。两个请求在生成前就返回 HTTP 400。此时降低输出申请可以帮助刚刚越界的请求通过，但持续增长的历史仍需处理。客户端当时填的窗口是 22,000，网关实际用来校验的窗口是 32,768，这两个数字分别解释客户端决策与服务端拒绝。

**为什么没能提前压缩？** 当时的算法用 22,000 − 4,768 − 65,536 计算压力预算。结果小于零，配置检查抛错，普通步骤记录警告后仍继续。于是模型会持续收到越来越长的历史。报告记载的调整是将阈值比例设成 0.5，余量 1,024，摘要输出上限 3,072，近期保留量 1,500。按当时参数，阈值为 min(11,000, 16,208) = 11,000。报告观察到占用从约 28.2K 回落至 16.4K，那个复测区间内没有再出现先前的 400。16.4K 是界面所见的一个采样值，无法凭它认定某次摘要完成瞬间的占用。

**第二轮：压缩已工作，长 HTML 为何还中断？** 报告中的 463 行 HTML 生成耗尽了单次输出额度 4,768，服务端以 length 结束。这一次已经生成了正文。单纯降低 maxTokens 虽能为输入腾出空间，却会使长输出更容易中断。第一版动态预算将最终上限设为 max(1, min(请求上限, 估算余额))，让短输入可以配较大的输出上限，长输入自动收紧。随后发现客户端低估了自己可用的窗口或高估了输入时，余额会耗尽，算法却仍发一个只允许输出 1 token 的请求。第二版引入 512 token 门槛，低于门槛保留调用方上限，并报告 insufficient。若输入在网关侧确已过大，仍要靠压缩及溢出恢复。对应提交：[100004f2f7](https://github.com/shaopx/mydsh/commit/100004f2f7cbc8d6d3a3f626d304ee6b0cad0c7c)、[5e8b17f7e7](https://github.com/shaopx/mydsh/commit/5e8b17f7e79849bc52b029182945ad6e07ae4746)。

**第三轮：怎样区分“压缩没运行”和“历史轨迹没有证据”？** 先从 Session 前缀重建请求输入，再补诊断字段和持久会话回读，让失败请求与重启后的历史请求可检查。之后给每个拟执行步骤增加 compaction/decision，在输入页展示跳过、达到阈值、开始摘要、摘要完成或失败，并补上溢出恢复的重试决定。这些改动改变了可观察性，单凭旧会话没有判定记录，无法倒推出当时跳过的理由。依次查看 [2f62ebecef](https://github.com/shaopx/mydsh/commit/2f62ebecef70542cd59c711a9de22cfca51c3f7d) → [e95aa2897c](https://github.com/shaopx/mydsh/commit/e95aa2897c2e5f92d96c81f0c392b6850a42a900) → [496eb6215e](https://github.com/shaopx/mydsh/commit/496eb6215e5712f394e1e1a91733601b98bc2e51) → [3065321d2c](https://github.com/shaopx/mydsh/commit/3065321d2c54f7c6a464993ef30502b38d15a640) → [647a69b209](https://github.com/shaopx/mydsh/commit/647a69b2093b12b26467af6378a930afad7ad9ec) → [f5b92cd97a](https://github.com/shaopx/mydsh/commit/f5b92cd97a6bfa2272856c6dcdc92e7a31094ca9)。

**第四轮：运行时为什么仍然用了 65,536？** 后一次 Windows 截图中，文件里写着 headroomTokens=1024，请求 #23 的判定错误却明确写出 65,536；此时普通输出上限已调为 8,192。标准桌面预设内部挂载自己的压缩实例，应用层禁用顶层实例，配置作用域可以解释这个差异。缺少该台机器合并后的配置，不能确认全部加载细节。这次请求实际报告输入 18,465、输出 35。压缩判定失败可以从截图确定，35 token 结束的具体服务端原因仍未知，前一轮长 HTML 的结论不能套用到这里。

| 实现版本 | 在 22,000 窗口、8,192 输出预留、默认压缩策略下的行为 | 证据边界 |
|---|---|---|
| 原始判定 | 余量超过 13,808 的消息预算，无法得出有效阈值 | Windows 截图明确显示判定失败 |
| [b6dac458b0](https://github.com/shaopx/mydsh/commit/b6dac458b0b05eac3345c5948c9cbe526212816a) | 放不下的余量按 0 计算，阈值变为 13,808 | 用户随后在升级到下一版之前进行了多轮内网对话，观察到明显压缩，未再次遇到原错误 |
| [6d8c95a7f4](https://github.com/shaopx/mydsh/commit/6d8c95a7f4d0fa49bf13d0632e788341baf55764) | 默认余量按比例取 2,761，阈值变为 11,047；无效的显式余量仍报错。摘要另设输出上限，Trace 同时展示配置和生效余量 | 通过本地构建和回归测试。用户报告的上一版实测不能代替这一版的 Windows 内网验证 |

**扩容到 128K 后怎样对照这段历史？** 第 3 节的 131,072 实例表明，上一版的默认余量在大窗口内放得下，两版的阈值顺序会反转。复测时记录构建版本、服务端实际窗口与新请求里的声明窗口，再比较阈值。把输入被拒绝、摘要失败、正常生成后输出被截断分别记下，才知道应该检查哪一段代码。

[11 月 27 日现场报告与两版动态输出预算](../2026-11-27_内网32K模型-输出token上限与400溢出-根因分析_动态输出预算改造_完整证据与代码评审.html) · [11 月 28 日 Trace 诊断实施方案](../2026-11-28_模型请求轨迹与32K上下文诊断实施方案.md)
