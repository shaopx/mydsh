---
version: 1
title: 合同主表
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
kind: table
id: table-6d218ad3d58ecf947ad9f6cb9bb25be0
identity:
  source: training-warehouse
  environment: training
  dialect: postgres
  namespace:
    - name: dwd
      quoted: false
  table:
    name: loan_contract
    quoted: false
columns:
  - name: channel_code
    type: varchar
    meaning: null
    state: pending
---
## 字段说明
channel_code 出现在查询回执中。是否代表放款时的渠道有待确认。
