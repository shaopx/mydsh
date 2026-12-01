---
version: 1
title: 月末渠道合同逾期率（草案）
scope:
  user: demo
  workspace: loan-risk
  environment: training
date: 2026-12-01
kind: metric
id: metric-27ac
revision: 1
tables:
  - table-6d218ad3d58ecf947ad9f6cb9bb25be0
numerator: 月末 DPD ≥ 30 的去重合同数
denominator: 同期纳入范围的去重合同数
---
## 适用范围
虚构车贷产品 A。分母为零时不计算。展期和核销排除规则待业务确认。
