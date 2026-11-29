---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-11-29-compaction-decision

English | [中文](2026-11-29-compaction-decision.zh.md)

## Summary

Record automatic compaction decisions with their turn, step, trigger and measured facts.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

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
## Compatibility

The diagnostic event is ignorable and carries no surface operation. Older sessions have no decision records; the inspector displays their absence explicitly.

<a id="verification"></a>
## Verification

The compaction backend and trajectory tests exercise pressure below threshold, summary generation and rendering recorded input and threshold values.

<a id="dev-note"></a>
## Dev Note

None.
