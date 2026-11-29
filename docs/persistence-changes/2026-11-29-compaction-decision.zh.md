---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-11-29-compaction-decision

[English](2026-11-29-compaction-decision.md) | 中文

## 概述

记录自动压缩判断所属轮次、步骤、触发来源和实际测量值。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-11-29-compaction-decision
baseline: false
changes:
  - root: "event:compaction/decision"
    previous: null
    after: "facaf01a3d28917542a2ef7169da6bfb472467a983b0711c20b20ede5e61f4fa"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

诊断事件带有 ignorable 标记且无 surface 操作。历史会话缺少判定记录时，检查器明确显示未记录。

<a id="verification"></a>
## 验证

压缩后端和轨迹测试覆盖低于阈值、实际摘要，以及已记录输入估算与阈值的展示。

<a id="dev-note"></a>
## 开发备注

无。
