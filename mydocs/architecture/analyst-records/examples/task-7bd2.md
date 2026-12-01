---
version: 1
title: 核对渠道逾期率
scope:
  user: demo
  workspace: loan-risk
  environment: training
date: 2026-12-01
facts:
  - claim: 测试回执列出了 contract_id 和 channel_code。
    state: observed
    evidence:
      - evidence-0042
    asOf: 2026-12-01
    scope:
      user: demo
      workspace: loan-risk
      environment: training
tags:
  - 车贷
  - 渠道
  - 逾期
kind: task
id: task-7bd2
status: pending
tables:
  - id: table-6d218ad3d58ecf947ad9f6cb9bb25be0
    role: 识别放款渠道
    columns:
      - contract_id
      - channel_code
metrics:
  - metric-27ac
---
## 问题
月末各渠道的逾期合同占比是多少？

## 操作与结果
已识别渠道字段。重组合同是否应去重仍待业务确认。

## 我的补充
请与上月报表对账。
