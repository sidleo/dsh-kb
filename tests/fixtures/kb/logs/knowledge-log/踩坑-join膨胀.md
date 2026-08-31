---
name: 踩坑-join膨胀
summary: 关联维表未去重会导致行数膨胀
tags: 踩坑, join, 性能
---
错误做法：直接 join 含重复键的维表。
正确做法：先 group by 去重或选择唯一键表。
