# 元素规格

从画布实际渲染导出（画布 ⑦ 元素规格）。单位 px。颜色写「画布变量 浅色值 / 深色值」；画布变量和代码里 token 的对应见本文件「颜色 token」。 位置相对每张表标题里写的容器左上角；「距上一个」是与上一个可见同级元素的间距（→ 横向，↓ 纵向）。 画布上打开右下「检查样式」（或按 I）可逐个元素查看和量距离。

## 颜色 token

### 颜色 token

画布变量 → 产品 token（@rakazo/ui-tokens）；①–④ 屏保留冷灰，用首次使用局部 token，不改产品 token 现值；主界面配色审查时再对齐

| 用途 | 画布变量 | 产品 token | 浅色 | 深色 | 状态 |
| --- | --- | --- | --- | --- | --- |
| 页面底（主界面） | --bg | background | #ffffff | #0b0c0e | 局部 token（产品现值 #fafaf8 / #0b0c0e，暂不对齐） |
| 首屏到连接 T3 的舞台底色 | --stage | — | #e9ecf2 | #0e1014 | 新增局部 token |
| 卡片 / 盒子 / 窗口 | --card | card | #ffffff | #141518 | 用产品 token |
| 输入框底 | --field | — | #ffffff | #101114 | 新增局部 token |
| 主文字 | --ink | foreground | #17191e | #ececee | 局部 token（产品现值 #1a1a1a / #ececee，暂不对齐） |
| 次级文字 | --ink2 | — | #5c6068 | #a3a6ad | 新增局部 token |
| 弱文字 / 图标 | --ink3 | muted-foreground | #8b9098 | #74777e | 局部 token（产品现值 #6c6c70 / #85858a，暂不对齐） |
| 输入框占位 | --ph | — | #a7abb2 | #5d6067 | 新增局部 token |
| 边框 | --line | border | #e1e3e8 | #262930 | 局部 token（产品现值 #f0f0ed / #1e2026，暂不对齐） |
| 细分隔线 | --line2 | — | #eef0f3 | #1b1d22 | 新增局部 token |
| 进度条底 / 线缆虚线 | --track | — | #e1e3e8 | #2a2d33 | 新增局部 token |
| 次按钮 / 用户气泡 | --sec | secondary | #eef0f3 | #1d1f24 | 局部 token（产品现值 #f0f0ed / #18191e，暂不对齐） |
| 次按钮悬停 | --sec-h | — | #e6e8ec | #25282e | 新增局部 token |
| 主按钮 | --pri | primary | #17191e | #f1f1ef | 局部 token（产品现值 #1a1a1a / #f1f1ef，暂不对齐） |
| 主按钮文字 | --pri-fg | primary-foreground | #ffffff | #0b0c0e | 局部 token（产品现值 #f1f1ef / #0b0c0e，暂不对齐） |
| 成功 | --ok | success | #1f8a4c | #4cc38a | 局部 token（产品现值 #228b3b / #4ecb71，暂不对齐） |
| 进行中 / 警告 | --warn | warning | #a8620f | #e9b45a | 局部 token（产品现值 #b7791f / #e9c46a，暂不对齐） |
| 错误 | --err | destructive | #d92d20 | #f87171 | 局部 token（产品现值 #dc2626 / #ef4444，暂不对齐） |
| T3 会话日志区底 | --t3bg | — | #f7f8fa | #0f1013 | 新增局部 token |
| 侧栏 | --sb | sidebar | #f7f8fa | #111215 | 局部 token（产品现值 #f7f7f4 / #111215，暂不对齐） |
| 侧栏边框 | --sb-line | sidebar-border | #e6e8ec | #1c1d22 | 局部 token（产品现值 #e8e8e4 / #1c1d22，暂不对齐） |
| 侧栏选中 | --sb-acc | sidebar-accent | #eceef1 | #1a1b20 | 局部 token（产品现值 #e8e9e5 / #1a1b20，暂不对齐） |
| 弱底 | --muted | muted | #f2f3f5 | #1a1b20 | 局部 token（产品现值 #f0f0ed / #141518，暂不对齐） |
| 弱文字（主界面） | --mfg | muted-foreground | #6b6f76 | #85858a | 局部 token（产品现值 #6c6c70 / #85858a，暂不对齐） |
| 演示：Milo 名字色 | --n-milo | — | #c97a35 | #f0a462 | 新增局部 token |
| 演示：Vera 名字色 | --n-vera | — | #6f74c9 | #a9adf0 | 新增局部 token |
| 演示：Noah 名字色 | --n-noah | — | #3f8a66 | #8fd0b0 | 新增局部 token |
| Chief 名字色 | --botname | bot accent (--bot-ink) | #00a588 | #2fc5a7 | 用产品 token |

## 动效

### 动效

演示总长 20.8s（结束后停在最后一帧，1.4s 后自动演示继续走注册流程；回访不播）

| 元素 | 过渡（属性 时长 缓动 延迟） | 动画 | 说明 |
| --- | --- | --- | --- |
| 演示窗口 .sc-win |  |  | 加 .on 时出现 |
| 消息 / 日志行 .sc-in |  | sc-in 0s cubic-bezier(0.2, 0.7, 0.2, 1) 1 | 每条新内容 |
| T3 连接组 .sc-link |  |  | .on 出现、.off 收起 |
| 线缆 .cab |  |  | 连接中 / 已连接时伸长 |
| 线缆流动点 .pulse |  |  | 已连接后循环（transform） |
| 进度段 .sc-cap span |  |  | 当前段墨色 |
| 演示层虚化 .fr-scene |  |  | 离开首屏：blur 6px、opacity .3（深色 .38）、scale .985 |
| 盒子 .fr-box |  |  | 浮起 / 高度变化 / 位置 |
| 盒子内容切换 .fr-pane |  |  | 换屏：先淡出 180ms 再换内容 |
| 头像排 .fr-crew |  |  | 盒子阶段停在盒子上方 |
| 头像浮动 .fr-crew .a>span |  | fr-bob 0s ease-in-out 1 | 每个头像错开 0.45s |
| 字段展开 / 收起 .fr-collapse |  |  | 注册 ⇄ 登录 ⇄ 忘记密码 |
| Replay demo |  |  | 进入登录框时延迟 0.3s 出现，离开立即隐藏 |
| 主界面 .fr-shell |  |  | Opening chat 之后淡入 |

| 演示时间点 | 事件 |
| --- | --- |
| 0.10s | T3 连接：show |
| 0.90s | T3 连接：connecting |
| 1.90s | T3 连接：connected |
| 2.90s | T3 连接：hide |
| 3.00s | 进度切到第 2 段 |
| 3.15s | 窗口出现 .sc-chat |
| 3.90s | 消息出现 |
| 4.60s | 正在输入… · milo 到 5.70s |
| 5.70s | 进度切到第 3 段 |
| 5.70s | 消息出现 |
| 6.00s | 窗口出现 .sc-page |
| 6.35s | 规格加一行 |
| 6.75s | 规格加一行 |
| 7.15s | 规格加一行 |
| 7.55s | 规格加一行 |
| 7.80s | 正在输入… · vera 到 8.60s |
| 8.60s | 进度切到第 4 段 |
| 8.60s | 消息出现 |
| 9.10s | 窗口出现 .sc-t3 |
| 9.60s | T3 日志加一行 |
| 10.30s | T3 日志加一行 |
| 11.00s | T3 日志加一行 |
| 11.40s | T3 日志加一行 |
| 12.50s | T3 日志加一行 |
| 13.30s | T3 日志加一行 |
| 14.30s | T3 日志加一行 |
| 15.10s | T3 日志加一行 |
| 15.60s | T3 状态变 Done |
| 16.00s | 消息出现 |
| 16.60s | 进度切到第 5 段 |
| 16.60s | 正在输入… · noah 到 17.60s |
| 17.60s | 消息出现 |
| 19.20s | 消息出现 |
| 20.00s | 进度切到第 6 段 |

## 逐屏规格

### 首屏演示 · 先把 T3 接上（第 2 秒）

位置相对 1280×800 窗口左上角，单位 px

| 元素 | 宽×高 | 位置 x, y | 距上一个 | 内边距 | 间距 gap | 字体 大小/行高 字重 | 文字色 浅 / 深 | 背景 浅 / 深 | 边框 | 圆角 | 阴影 | 效果 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| tile cb | 86.4×86.4 | 469, 330 |  |  |  |  |  | --line2 #eef0f3 / #1b1d22 |  | 16px |  |  |
| img | 62.1×62.1 | 481, 343 |  |  |  |  |  |  |  |  |  |  |
| cab l | 70.2×2.7 | 554, 372 |  |  |  |  |  | --ink #17191e / #ececee |  | 2px |  |  |
| i | 16.2×16.2 | 621, 366 |  |  |  |  |  | --ink #17191e / #ececee |  | 4px | #17191e 0px 0px 0px 2px inset |  |
| cab r | 78.3×2.7 | 648, 372 | → 24 |  |  |  |  | --ink #17191e / #ececee |  | 2px |  |  |
| i | 16.2×16.2 | 635, 366 |  |  |  |  |  | --ink #17191e / #ececee |  | 4px | #17191e 0px 0px 0px 2px inset |  |
| tile t3 | 86.4×86.4 | 725, 330 |  |  |  |  |  |  |  | 16px |  |  |
| img · “T3 Code” | 86.4×86.4 | 725, 330 |  |  |  | Geist 15/normal 400 | --ink #17191e / #ececee |  |  |  |  |  |
| ok | 32.4×32.4 | 787, 393 |  |  |  |  |  | --ok #1f8a4c / #4cc38a |  | 50% | #ffffff 0px 0px 0px 3px |  |
| svg | 17.6×17.6 | 795, 400 |  |  |  |  |  |  |  |  |  |  |
| b · “T3 Code connected” | 239×31.1 | 521, 438 | ↓ 22 |  |  | Geist 20/normal 650 ls -0.3px | --ink #17191e / #ececee |  |  |  |  |  |

### 首屏演示 · 窗口与进度条（第 13 秒）

位置相对 1280×800 窗口左上角，单位 px

| 元素 | 宽×高 | 位置 x, y | 距上一个 | 内边距 | 间距 gap | 字体 大小/行高 字重 | 文字色 浅 / 深 | 背景 浅 / 深 | 边框 | 圆角 | 阴影 | 效果 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| sc-win sc-chat on | 600×612 | 64, 70 |  |  |  |  |  | --card #ffffff / #141518 | 1px --line #e1e3e8 / #262930 | 16px | #0f141e0a 0px 1px 2px 0px, #14192340 0px 28px 56px -32px |  |
| sc-hd · “Shop team” | 598×48 | 65, 71 |  | 0 16 0 16 | 10 | Geist 14/normal 500 | --ink #17191e / #ececee |  |  |  |  |  |
| svg | 15×15 | 86, 82 |  |  |  |  |  |  |  |  |  |  |
| small · “3 bots” | 38.4×16 | 198, 87 |  |  |  | Geist 13/normal 400 | --ink3 #8b9098 / #74777e |  |  |  |  |  |
| sc-u · “Add a reorder button to past orders in t” | 351.5×37.6 | 289, 360 |  | 8 13 8 13 |  | Geist 13.5/21.6 400 | --ink #17191e / #ececee | --sec #eef0f3 / #1d1f24 |  | 16px |  |  |
| b · “Milo” | 25.6×15 | 116, 417 |  |  |  | Geist 12.5/normal 600 | --n-milo #c97a35 / #f0a462 |  |  |  |  |  |
| em · “Product” | 46.3×15 | 149, 417 | → 7 |  |  | Geist 12.5/normal 400 | --ink3 #8b9098 / #74777e |  |  |  |  |  |
| p · “I wrote the spec. Reorder copies the old” | 525×21.6 | 116, 440 |  |  |  | Geist 13.5/21.6 400 | --ink #17191e / #ececee |  |  |  |  |  |
| sc-chip | 340×60 | 116, 469 | ↓ 8 | 9 12 9 12 | 10 |  |  | --card #ffffff / #141518 | 1px --line #e1e3e8 / #262930 | 12px |  |  |
| pi | 30×30 | 129, 484 |  |  |  |  |  | 渐变 |  | 8px |  |  |
| b · “Reorder from past orders” | 155.7×20.8 | 169, 479 |  |  |  | Geist 13/20.8 500 | --ink #17191e / #ececee |  |  |  |  |  |
| small · “Page · spec” | 155.7×19.2 | 169, 500 | ↓ 0 |  |  | Geist 12/19.2 400 | --ink3 #8b9098 / #74777e |  |  |  |  |  |
| b · “Vera” | 27.7×15 | 116, 549 |  |  |  | Geist 12.5/normal 600 | --n-vera #6f74c9 / #a9adf0 |  |  |  |  |  |
| em · “Coding” | 41.8×15 | 151, 549 | → 7 |  |  | Geist 12.5/normal 400 | --ink3 #8b9098 / #74777e |  |  |  |  |  |
| p · “Handing it to T3 Code.” | 525×21.6 | 116, 571 |  |  |  | Geist 13.5/21.6 400 | --ink #17191e / #ececee |  |  |  |  |  |
| img | 30×30 | 129, 616 |  |  |  |  |  |  |  | 8px |  |  |
| b · “T3 Code” | 148.8×20.8 | 169, 611 |  |  |  | Geist 13/20.8 500 | --ink #17191e / #ececee |  |  |  |  |  |
| small · “shop-app · reorder-button” | 148.8×19.2 | 169, 632 | ↓ 0 |  |  | Geist 12/19.2 400 | --ink3 #8b9098 / #74777e |  |  |  |  |  |
| r · “Working…” | 66.1×19.2 | 377, 621 |  | 0 0 0 10 |  | Geist 12/19.2 400 | --warn #a8620f / #e9b45a |  |  |  |  |  |
| sc-win sc-page on | 520×248 | 696, 70 | → 32 |  |  |  |  | --card #ffffff / #141518 | 1px --line #e1e3e8 / #262930 | 16px | #0f141e0a 0px 1px 2px 0px, #14192340 0px 28px 56px -32px |  |
| sc-hd · “Pages” | 518×48 | 697, 71 |  | 0 16 0 16 | 10 | Geist 14/normal 500 | --ink #17191e / #ececee |  |  |  |  |  |
| pi | 20×20 | 713, 85 |  |  |  |  |  | 渐变 |  | 5px |  |  |
| small · “· by Milo” | 50.8×16 | 793, 87 |  |  |  | Geist 13/normal 400 | --ink3 #8b9098 / #74777e |  |  |  |  |  |
| h3 · “Reorder from past orders” | 474×28.5 | 719, 135 |  |  |  | Geist 19/28.5 650 ls -0.285px | --ink #17191e / #ececee |  |  |  |  |  |
| b · “Goal” | 86×19.5 | 719, 175 |  |  |  | Geist 12/18 500 | --ink3 #8b9098 / #74777e |  |  |  |  |  |
| span · “Rebuy a past order in one tap.” | 378×19.5 | 815, 175 | → 10 |  |  | Geist 13/19.5 400 | --ink2 #5c6068 / #a3a6ad |  |  |  |  |  |
| b · “Flow” | 86×19.5 | 719, 203 |  |  |  | Geist 12/18 500 | --ink3 #8b9098 / #74777e |  |  |  |  |  |
| span · “Orders → Reorder → cart opens with the s” | 378×19.5 | 815, 203 | → 10 |  |  | Geist 13/19.5 400 | --ink2 #5c6068 / #a3a6ad |  |  |  |  |  |
| b · “Edge cases” | 86×19.5 | 719, 232 |  |  |  | Geist 12/18 500 | --ink3 #8b9098 / #74777e |  |  |  |  |  |
| span · “Out-of-stock items are skipped with a no” | 378×19.5 | 815, 232 | → 10 |  |  | Geist 13/19.5 400 | --ink2 #5c6068 / #a3a6ad |  |  |  |  |  |
| b · “Done when” | 86×19.5 | 719, 260 |  |  |  | Geist 12/18 500 | --ink3 #8b9098 / #74777e |  |  |  |  |  |
| span · “Works on web and iOS; tests pass.” | 378×19.5 | 815, 260 | → 10 |  |  | Geist 13/19.5 400 | --ink2 #5c6068 / #a3a6ad |  |  |  |  |  |
| sc-win sc-t3 on | 520×348 | 696, 334 | ↓ 16 |  |  |  |  | --card #ffffff / #141518 | 1px --line #e1e3e8 / #262930 | 16px | #0f141e0a 0px 1px 2px 0px, #14192340 0px 28px 56px -32px |  |
| sc-hd · “T3 Code” | 518×48 | 697, 335 |  | 0 16 0 16 | 10 | Geist 14/normal 500 | --ink #17191e / #ececee |  |  |  |  |  |
| img | 20×20 | 713, 349 |  |  |  |  |  |  |  | 5px |  |  |
| small · “shop-app · reorder-button” | 159.3×16 | 809, 351 |  |  |  | Geist 13/normal 400 | --ink3 #8b9098 / #74777e |  |  |  |  |  |
| i | 7×7 | 1138, 355 |  |  |  |  |  | --warn #a8620f / #e9b45a |  | 50% |  |  |
| span · “Working” | 48.2×15 | 1151, 351 |  |  |  | Geist 12.5/normal 400 | --ink3 #8b9098 / #74777e |  |  |  |  |  |
| sc-tl | 518×298 | 697, 383 | ↓ 0 | 14 16 14 16 | 7 |  |  | --t3bg #f7f8fa / #0f1013 |  |  |  |  |
| div · “Read src/orders/OrderList.tsx” | 486×18.8 | 713, 462 |  |  |  | Geist Mono 12.5/18.8 400 | --ink2 #5c6068 / #a3a6ad |  |  |  |  |  |
| k · “›” | 7.5×15 | 713, 463 |  |  |  | Geist Mono 12.5/18.8 400 | --ink3 #8b9098 / #74777e |  |  |  |  |  |
| div · “Read src/cart/cart-store.ts” | 486×18.8 | 713, 488 | ↓ 7 |  |  | Geist Mono 12.5/18.8 400 | --ink2 #5c6068 / #a3a6ad |  |  |  |  |  |
| div · “Edit src/orders/OrderRow.tsx” | 486×18.8 | 713, 514 | ↓ 7 |  |  | Geist Mono 12.5/18.8 400 | --ink2 #5c6068 / #a3a6ad |  |  |  |  |  |
| k · “✎” | 7.5×15 | 713, 515 |  |  |  | Geist Mono 12.5/18.8 400 | --ink3 #8b9098 / #74777e |  |  |  |  |  |
| okc · “+24” | 22.6×15 | 946, 515 | → 226 |  |  | Geist Mono 12.5/18.8 400 | --ok #1f8a4c / #4cc38a |  |  |  |  |  |
| span · “−3” | 15.1×15 | 976, 515 | → 8 |  |  | Geist Mono 12.5/18.8 400 | --err #d92d20 / #f87171 |  |  |  |  |  |
| sc-diff | 486×102 | 713, 539 | ↓ 7 |  |  |  |  | --card #ffffff / #141518 | 1px --line #e1e3e8 / #262930 | 8px |  |  |
| c · “{order.total}” | 484×20 | 714, 540 |  | 1 10 1 10 |  | Geist Mono 12/18 400 | --ink3 #8b9098 / #74777e |  |  |  |  |  |
| d · “- Details” | 484×20 | 714, 560 | ↓ 0 | 1 10 1 10 |  | Geist Mono 12/18 400 | --err #d92d20 / #f87171 | #d92d2012 |  |  |  |  |
| a · “+ reorder(order)}” | 484×20 | 714, 580 | ↓ 0 | 1 10 1 10 |  | Geist Mono 12/18 400 | --ok #1f8a4c / #4cc38a | #1f8a4c17 |  |  |  |  |
| a · “+ Reorder” | 484×20 | 714, 600 | ↓ 0 | 1 10 1 10 |  | Geist Mono 12/18 400 | --ok #1f8a4c / #4cc38a | #1f8a4c17 |  |  |  |  |
| a · “+” | 484×20 | 714, 620 | ↓ 0 | 1 10 1 10 |  | Geist Mono 12/18 400 | --ok #1f8a4c / #4cc38a | #1f8a4c17 |  |  |  |  |
| div · “Edit src/cart/cart-store.ts” | 486×18.8 | 713, 648 | ↓ 7 |  |  | Geist Mono 12.5/18.8 400 | --ink2 #5c6068 / #a3a6ad |  |  |  |  |  |
| okc · “+18” | 22.6×15 | 939, 649 | → 218 |  |  | Geist Mono 12.5/18.8 400 | --ok #1f8a4c / #4cc38a |  |  |  |  |  |
| sc-cap | 768.7×40 | 256, 738 | ↓ 56 | 4 | 2 |  |  | --card #ffffff / #141518 | 1px --line #e1e3e8 / #262930 | 999px | #1419234d 0px 10px 24px -14px |  |
| done · “Connect T3” | 122.9×30 | 261, 743 |  | 0 13 0 13 | 6 | Geist 13/normal 400 | --ink2 #5c6068 / #a3a6ad |  |  | 999px |  |  |
| img | 20×20 | 271, 748 |  |  |  |  |  |  |  | 5px |  |  |
| done · “You ask” | 72.9×30 | 386, 743 | → 2 | 0 13 0 13 | 6 | Geist 13/normal 400 | --ink2 #5c6068 / #a3a6ad |  |  | 999px |  |  |
| done · “Product writes the spec” | 196×30 | 460, 743 | → 2 | 0 13 0 13 | 6 | Geist 13/normal 400 | --ink2 #5c6068 / #a3a6ad |  |  | 999px |  |  |
| svg | 24×24 | 469, 747 |  |  |  |  |  |  |  |  |  |  |
| on · “Coding works through T3” | 205.2×30 | 658, 743 | → 2 | 0 13 0 13 | 6 | Geist 13/normal 400 | --bg / --pri-fg #ffffff / #0b0c0e | --pri #17191e / #f1f1ef |  | 999px |  |  |
| span · “Testing checks it” | 153.8×30 | 866, 743 | → 2 | 0 13 0 13 | 6 | Geist 13/normal 400 | --ink3 #8b9098 / #74777e |  |  | 999px |  |  |

### 首屏顶栏（logo、Sign in）

位置相对 盒子 / 外框左上角，单位 px

| 元素 | 宽×高 | 位置 x, y | 距上一个 | 内边距 | 间距 gap | 字体 大小/行高 字重 | 文字色 浅 / 深 | 背景 浅 / 深 | 边框 | 圆角 | 阴影 | 效果 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| img | 26×26 | 96, 13 |  |  |  |  |  |  |  |  |  |  |
| fr-signin · “Sign in” | 72.6×34 | 1187, 12 |  | 0 14 0 14 |  | Geist 14/normal 500 | --ink #17191e / #ececee | --card #ffffff / #141518 |  | 9px | #e1e3e8 0px 0px 0px 1px inset, #1419230d 0px 1px 2px 0px |  |
| i | 12×12 | 20, 20 |  |  |  |  |  | #ff5f57 |  | 50% |  |  |

### 注册（演示结束默认）

位置相对 盒子 / 外框左上角，单位 px

| 元素 | 宽×高 | 位置 x, y | 距上一个 | 内边距 | 间距 gap | 字体 大小/行高 字重 | 文字色 浅 / 深 | 背景 浅 / 深 | 边框 | 圆角 | 阴影 | 效果 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| fr-box | 440×453.2 | 0, 0 |  |  |  |  |  | --card #ffffff / #141518 | 1px --line #e1e3e8 / #262930 | 20px | #1419230a 0px 1px 2px 0px, #14192347 0px 32px 64px -32px |  |
| h2 · “Create your CogineBot” | 366×31.2 | 37, 35 |  |  |  | Geist 26/31.2 650 ls -0.65px | --ink #17191e / #ececee |  |  |  |  |  |
| label · “Name” | 366×16 | 37, 90 |  |  |  | Geist 13.5/normal 500 | --ink2 #5c6068 / #a3a6ad |  |  |  |  |  |
| fr-inp | 366×44 | 37, 113 | ↓ 7 | 0 6 0 14 | 8 |  |  | --field #ffffff / #101114 | 1px --line #e1e3e8 / #262930 | 10px |  |  |
| input · “Your name” | 344×18 | 52, 126 |  |  |  | Geist 15/normal 400 | --ink #17191e / #ececee |  |  |  |  |  |
| label · “Email” | 366×16 | 37, 173 |  |  |  | Geist 13.5/normal 500 | --ink2 #5c6068 / #a3a6ad |  |  |  |  |  |
| label · “Password” | 366×16 | 37, 256 |  |  |  | Geist 13.5/normal 500 | --ink2 #5c6068 / #a3a6ad |  |  |  |  |  |
| eye · “Show password” | 32×32 | 364, 285 |  |  |  | Geist 15/normal 400 | --ink3 #8b9098 / #74777e |  |  |  |  |  |
| svg | 17×17 | 372, 293 |  |  |  |  |  |  |  |  |  |  |
| fr-btn pri md full · “Create account” | 366×44 | 37, 339 |  | 0 24 0 24 | 8 | Geist 15/normal 600 ls -0.075px | --bg / --pri-fg #ffffff / #0b0c0e | --pri #17191e / #f1f1ef |  | 10px | #ffffff24 0px 1px 0px 0px inset, #00000073 0px 6px 16px -8px |  |
| fr-foot · “Already have an account?” | 366×17 | 37, 405 | ↓ 22 |  |  | Geist 14.5/normal 400 | --ink2 #5c6068 / #a3a6ad |  |  |  |  |  |
| fr-link · “Sign in” | 47×17 | 284, 405 |  |  |  | Geist 14.5/normal 600 | --ink #17191e / #ececee |  |  |  |  |  |

### 盒子外围：头像排、虚化背景、Replay demo

位置相对 盒子 / 外框左上角，单位 px

| 元素 | 宽×高 | 位置 x, y | 距上一个 | 内边距 | 间距 gap | 字体 大小/行高 字重 | 文字色 浅 / 深 | 背景 浅 / 深 | 边框 | 圆角 | 阴影 | 效果 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| svg | 32.2×32.2 | 501, 97 |  |  |  |  |  |  |  |  |  |  |
| fr-box | 440×453.2 | 420, 166 |  |  |  |  |  | --card #ffffff / #141518 | 1px --line #e1e3e8 / #262930 | 20px | #1419230a 0px 1px 2px 0px, #14192347 0px 32px 64px -32px |  |
| sc-win sc-chat on | 591×602.8 | 73, 75 |  |  |  |  |  | --card #ffffff / #141518 | 1px --line #e1e3e8 / #262930 | 16px | #0f141e0a 0px 1px 2px 0px, #14192340 0px 28px 56px -32px |  |
| fr-replay · “Replay demo” | 124.5×32 | 578, 746 |  | 0 12 0 12 | 6 | Geist 13.5/normal 500 | --ink2 #5c6068 / #a3a6ad |  |  | 999px |  |  |

### 登录

位置相对 盒子 / 外框左上角，单位 px

| 元素 | 宽×高 | 位置 x, y | 距上一个 | 内边距 | 间距 gap | 字体 大小/行高 字重 | 文字色 浅 / 深 | 背景 浅 / 深 | 边框 | 圆角 | 阴影 | 效果 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| fr-box | 440×370.2 | 0, 0 |  |  |  |  |  | --card #ffffff / #141518 | 1px --line #e1e3e8 / #262930 | 20px | #1419230a 0px 1px 2px 0px, #14192347 0px 32px 64px -32px |  |
| h2 · “Sign in to CogineBot” | 366×31.2 | 37, 35 |  |  |  | Geist 26/31.2 650 ls -0.65px | --ink #17191e / #ececee |  |  |  |  |  |
| label · “Email” | 366×16 | 37, 90 |  |  |  | Geist 13.5/normal 500 | --ink2 #5c6068 / #a3a6ad |  |  |  |  |  |
| fr-inp | 366×44 | 37, 113 | ↓ 7 | 0 6 0 14 | 8 |  |  | --field #ffffff / #101114 | 1px --line #e1e3e8 / #262930 | 10px |  |  |
| input · “Your email address” | 344×18 | 52, 126 |  |  |  | Geist 15/normal 400 | --ink #17191e / #ececee |  |  |  |  |  |
| label · “Password” | 366×16 | 37, 173 |  |  |  | Geist 13.5/normal 500 | --ink2 #5c6068 / #a3a6ad |  |  |  |  |  |
| a · “Forgot password?” | 114.3×16 | 289, 173 |  |  |  | Geist 13.5/normal 500 | --ink2 #5c6068 / #a3a6ad |  |  |  |  |  |
| eye · “Show password” | 32×32 | 364, 202 |  |  |  | Geist 15/normal 400 | --ink3 #8b9098 / #74777e |  |  |  |  |  |
| svg | 17×17 | 372, 210 |  |  |  |  |  |  |  |  |  |  |
| fr-btn pri md full · “Continue with email” | 366×44 | 37, 256 |  | 0 24 0 24 | 8 | Geist 15/normal 600 ls -0.075px | --bg / --pri-fg #ffffff / #0b0c0e | --pri #17191e / #f1f1ef |  | 10px | #ffffff24 0px 1px 0px 0px inset, #00000073 0px 6px 16px -8px |  |
| fr-foot · “Don’t have an account?” | 366×17 | 37, 322 | ↓ 22 |  |  | Geist 14.5/normal 400 | --ink2 #5c6068 / #a3a6ad |  |  |  |  |  |
| fr-link · “Sign up” | 52.3×17 | 274, 322 |  |  |  | Geist 14.5/normal 600 | --ink #17191e / #ececee |  |  |  |  |  |

### 注册 · 出错

位置相对 盒子 / 外框左上角，单位 px

| 元素 | 宽×高 | 位置 x, y | 距上一个 | 内边距 | 间距 gap | 字体 大小/行高 字重 | 文字色 浅 / 深 | 背景 浅 / 深 | 边框 | 圆角 | 阴影 | 效果 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| fr-box | 440×485.4 | 0, 0 |  |  |  |  |  | --card #ffffff / #141518 | 1px --line #e1e3e8 / #262930 | 20px | #1419230a 0px 1px 2px 0px, #14192347 0px 32px 64px -32px |  |
| h2 · “Create your CogineBot” | 366×31.2 | 37, 35 |  |  |  | Geist 26/31.2 650 ls -0.65px | --ink #17191e / #ececee |  |  |  |  |  |
| label · “Name” | 366×16 | 37, 90 |  |  |  | Geist 13.5/normal 500 | --ink2 #5c6068 / #a3a6ad |  |  |  |  |  |
| fr-inp | 366×44 | 37, 113 | ↓ 7 | 0 6 0 14 | 8 |  |  | --field #ffffff / #101114 | 1px --line #e1e3e8 / #262930 | 10px |  |  |
| input · “Your name” | 344×18 | 52, 126 |  |  |  | Geist 15/normal 400 | --ink #17191e / #ececee |  |  |  |  |  |
| label · “Email” | 366×16 | 37, 173 |  |  |  | Geist 13.5/normal 500 | --ink2 #5c6068 / #a3a6ad |  |  |  |  |  |
| label · “Password” | 366×16 | 37, 256 |  |  |  | Geist 13.5/normal 500 | --ink2 #5c6068 / #a3a6ad |  |  |  |  |  |
| eye · “Show password” | 32×32 | 364, 285 |  |  |  | Geist 15/normal 400 | --ink3 #8b9098 / #74777e |  |  |  |  |  |
| svg | 17×17 | 372, 293 |  |  |  |  |  |  |  |  |  |  |
| fr-hint err · “Registration is closed” | 366×20.3 | 37, 339 |  |  |  | Geist 13.5/20.3 400 | --err #d92d20 / #f87171 |  |  |  |  |  |
| fr-btn pri md full · “Create account” | 366×44 | 37, 371 | ↓ 12 | 0 24 0 24 | 8 | Geist 15/normal 600 ls -0.075px | --bg / --pri-fg #ffffff / #0b0c0e | --pri #17191e / #f1f1ef |  | 10px | #ffffff24 0px 1px 0px 0px inset, #00000073 0px 6px 16px -8px |  |
| fr-foot · “Already have an account?” | 366×17 | 37, 437 | ↓ 22 |  |  | Geist 14.5/normal 400 | --ink2 #5c6068 / #a3a6ad |  |  |  |  |  |
| fr-link · “Sign in” | 47×17 | 284, 437 |  |  |  | Geist 14.5/normal 600 | --ink #17191e / #ececee |  |  |  |  |  |

### 注册 · 处理中

位置相对 盒子 / 外框左上角，单位 px

| 元素 | 宽×高 | 位置 x, y | 距上一个 | 内边距 | 间距 gap | 字体 大小/行高 字重 | 文字色 浅 / 深 | 背景 浅 / 深 | 边框 | 圆角 | 阴影 | 效果 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| fr-box | 440×453.2 | 0, 0 |  |  |  |  |  | --card #ffffff / #141518 | 1px --line #e1e3e8 / #262930 | 20px | #1419230a 0px 1px 2px 0px, #14192347 0px 32px 64px -32px |  |
| h2 · “Create your CogineBot” | 366×31.2 | 37, 35 |  |  |  | Geist 26/31.2 650 ls -0.65px | --ink #17191e / #ececee |  |  |  |  |  |
| label · “Name” | 366×16 | 37, 90 |  |  |  | Geist 13.5/normal 500 | --ink2 #5c6068 / #a3a6ad |  |  |  |  |  |
| fr-inp | 366×44 | 37, 113 | ↓ 7 | 0 6 0 14 | 8 |  |  | --field #ffffff / #101114 | 1px --line #e1e3e8 / #262930 | 10px |  |  |
| input · “Your name” | 344×18 | 52, 126 |  |  |  | Geist 15/normal 400 | --ink #17191e / #ececee |  |  |  |  |  |
| label · “Email” | 366×16 | 37, 173 |  |  |  | Geist 13.5/normal 500 | --ink2 #5c6068 / #a3a6ad |  |  |  |  |  |
| label · “Password” | 366×16 | 37, 256 |  |  |  | Geist 13.5/normal 500 | --ink2 #5c6068 / #a3a6ad |  |  |  |  |  |
| eye · “Show password” | 32×32 | 364, 285 |  |  |  | Geist 15/normal 400 | --ink3 #8b9098 / #74777e |  |  |  |  |  |
| svg | 17×17 | 372, 293 |  |  |  |  |  |  |  |  |  |  |
| fr-btn pri md full · “Working…” | 366×44 | 37, 339 |  | 0 24 0 24 | 8 | Geist 15/normal 600 ls -0.075px | --bg / --pri-fg #ffffff / #0b0c0e | --pri #17191e / #f1f1ef |  | 10px | #ffffff24 0px 1px 0px 0px inset, #00000073 0px 6px 16px -8px | opacity 0.45 |
| spin | 15×15 | 172, 354 |  |  |  |  |  |  | 2px --bg / --pri-fg #ffffff / #0b0c0e | 50% |  | opacity 0.8 |
| fr-foot · “Already have an account?” | 366×17 | 37, 405 | ↓ 22 |  |  | Geist 14.5/normal 400 | --ink2 #5c6068 / #a3a6ad |  |  |  |  |  |
| fr-link · “Sign in” | 47×17 | 284, 405 |  |  |  | Geist 14.5/normal 600 | --ink #17191e / #ececee |  |  |  |  |  |

### 忘记密码 / 查收邮件

位置相对 盒子 / 外框左上角，单位 px

| 元素 | 宽×高 | 位置 x, y | 距上一个 | 内边距 | 间距 gap | 字体 大小/行高 字重 | 文字色 浅 / 深 | 背景 浅 / 深 | 边框 | 圆角 | 阴影 | 效果 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| fr-box | 440×287.2 | 0, 0 |  |  |  |  |  | --card #ffffff / #141518 | 1px --line #e1e3e8 / #262930 | 20px | #1419230a 0px 1px 2px 0px, #14192347 0px 32px 64px -32px |  |
| h2 · “Reset your password” | 366×31.2 | 37, 35 |  |  |  | Geist 26/31.2 650 ls -0.65px | --ink #17191e / #ececee |  |  |  |  |  |
| label · “Email” | 366×16 | 37, 90 |  |  |  | Geist 13.5/normal 500 | --ink2 #5c6068 / #a3a6ad |  |  |  |  |  |
| fr-inp | 366×44 | 37, 113 | ↓ 7 | 0 6 0 14 | 8 |  |  | --field #ffffff / #101114 | 1px --line #e1e3e8 / #262930 | 10px |  |  |
| input · “Your email address” | 344×18 | 52, 126 |  |  |  | Geist 15/normal 400 | --ink #17191e / #ececee |  |  |  |  |  |
| fr-btn pri md full · “Send reset link” | 366×44 | 37, 173 |  | 0 24 0 24 | 8 | Geist 15/normal 600 ls -0.075px | --bg / --pri-fg #ffffff / #0b0c0e | --pri #17191e / #f1f1ef |  | 10px | #ffffff24 0px 1px 0px 0px inset, #00000073 0px 6px 16px -8px |  |
| fr-link mute · “Back to sign in” | 99.2×17 | 170, 239 |  |  |  | Geist 14.5/normal 500 | --ink2 #5c6068 / #a3a6ad |  |  |  |  |  |

### 登录 · 有 SSO

位置相对 盒子 / 外框左上角，单位 px

| 元素 | 宽×高 | 位置 x, y | 距上一个 | 内边距 | 间距 gap | 字体 大小/行高 字重 | 文字色 浅 / 深 | 背景 浅 / 深 | 边框 | 圆角 | 阴影 | 效果 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| fr-box | 440×426.2 | 0, 0 |  |  |  |  |  | --card #ffffff / #141518 | 1px --line #e1e3e8 / #262930 | 20px | #1419230a 0px 1px 2px 0px, #14192347 0px 32px 64px -32px |  |
| h2 · “Sign in to CogineBot” | 366×31.2 | 37, 35 |  |  |  | Geist 26/31.2 650 ls -0.65px | --ink #17191e / #ececee |  |  |  |  |  |
| label · “Email” | 366×16 | 37, 90 |  |  |  | Geist 13.5/normal 500 | --ink2 #5c6068 / #a3a6ad |  |  |  |  |  |
| fr-inp | 366×44 | 37, 113 | ↓ 7 | 0 6 0 14 | 8 |  |  | --field #ffffff / #101114 | 1px --line #e1e3e8 / #262930 | 10px |  |  |
| input · “Your email address” | 344×18 | 52, 126 |  |  |  | Geist 15/normal 400 | --ink #17191e / #ececee |  |  |  |  |  |
| label · “Password” | 366×16 | 37, 173 |  |  |  | Geist 13.5/normal 500 | --ink2 #5c6068 / #a3a6ad |  |  |  |  |  |
| a · “Forgot password?” | 114.3×16 | 289, 173 |  |  |  | Geist 13.5/normal 500 | --ink2 #5c6068 / #a3a6ad |  |  |  |  |  |
| eye · “Show password” | 32×32 | 364, 202 |  |  |  | Geist 15/normal 400 | --ink3 #8b9098 / #74777e |  |  |  |  |  |
| svg | 17×17 | 372, 210 |  |  |  |  |  |  |  |  |  |  |
| fr-btn pri md full · “Continue with email” | 366×44 | 37, 256 |  | 0 24 0 24 | 8 | Geist 15/normal 600 ls -0.075px | --bg / --pri-fg #ffffff / #0b0c0e | --pri #17191e / #f1f1ef |  | 10px | #ffffff24 0px 1px 0px 0px inset, #00000073 0px 6px 16px -8px |  |
| fr-btn out md full · “Continue with Acme SSO” | 366×44 | 37, 312 | ↓ 12 | 0 24 0 24 | 8 | Geist 15/normal 600 ls -0.075px | --ink #17191e / #ececee |  |  | 10px | #e1e3e8 0px 0px 0px 1px inset |  |
| fr-foot · “Don’t have an account?” | 366×17 | 37, 378 | ↓ 22 |  |  | Geist 14.5/normal 400 | --ink2 #5c6068 / #a3a6ad |  |  |  |  |  |
| fr-link · “Sign up” | 52.3×17 | 274, 378 |  |  |  | Geist 14.5/normal 600 | --ink #17191e / #ececee |  |  |  |  |  |

### 连接模型 · API key 型

位置相对 盒子 / 外框左上角，单位 px

| 元素 | 宽×高 | 位置 x, y | 距上一个 | 内边距 | 间距 gap | 字体 大小/行高 字重 | 文字色 浅 / 深 | 背景 浅 / 深 | 边框 | 圆角 | 阴影 | 效果 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| fr-box wide | 540×507.9 | 0, 0 |  |  |  |  |  | --card #ffffff / #141518 | 1px --line #e1e3e8 / #262930 | 20px | #1419230a 0px 1px 2px 0px, #14192347 0px 32px 64px -32px |  |
| on | 22×3 | 37, 35 |  |  |  |  |  | --ink #17191e / #ececee |  | 2px |  |  |
| i | 22×3 | 93, 35 | → 6 |  |  |  |  | --track #e1e3e8 / #2a2d33 |  | 2px |  |  |
| h2 · “Connect a model” | 466×31.2 | 37, 60 | ↓ 22 |  |  | Geist 26/31.2 650 ls -0.65px | --ink #17191e / #ececee |  |  |  |  |  |
| label · “Provider” | 466×16 | 37, 115 |  |  |  | Geist 13.5/normal 500 | --ink2 #5c6068 / #a3a6ad |  |  |  |  |  |
| fr-sel | 466×44 | 37, 138 | ↓ 7 | 0 12 0 14 | 8 |  |  | --field #ffffff / #101114 | 1px --line #e1e3e8 / #262930 | 10px |  |  |
| v · “OpenRouter” | 82.5×18 | 52, 151 |  |  |  | Geist 15/normal 400 | --ink #17191e / #ececee |  |  |  |  |  |
| svg | 16×16 | 474, 152 | → 339 |  |  |  |  |  |  |  |  |  |
| label · “Model” | 282×16 | 37, 198 |  |  |  | Geist 13.5/normal 500 | --ink2 #5c6068 / #a3a6ad |  |  |  |  |  |
| v · “OpenAI: GPT-6 Luna” | 140.9×18 | 52, 234 |  |  |  | Geist 15/normal 400 | --ink #17191e / #ececee |  |  |  |  |  |
| label · “Thinking” | 172×16 | 331, 198 |  |  |  | Geist 13.5/normal 500 | --ink2 #5c6068 / #a3a6ad |  |  |  |  |  |
| v · “Default (Medium)” | 119.3×18 | 346, 234 |  |  |  | Geist 15/normal 400 | --ink #17191e / #ececee |  |  |  |  |  |
| label · “API key” | 466×16 | 37, 281 |  |  |  | Geist 13.5/normal 500 | --ink2 #5c6068 / #a3a6ad |  |  |  |  |  |
| fr-inp | 466×44 | 37, 304 | ↓ 7 | 0 6 0 14 | 8 |  |  | --field #ffffff / #101114 | 1px --line #e1e3e8 / #262930 | 10px |  |  |
| mono · “sk-…” | 334×16 | 52, 318 |  |  |  | Geist Mono 14/normal 400 | --ink #17191e / #ececee |  |  |  |  |  |
| in-btn · “Test API key” | 102×32 | 394, 310 |  | 0 12 0 12 |  | Geist 13.5/normal 500 | --ink #17191e / #ececee | --sec #eef0f3 / #1d1f24 |  | 7px |  |  |
| fr-hint ok · “Models list OK. 342 models available. Ch” | 466×20.3 | 37, 355 | ↓ 7 |  |  | Geist 13.5/20.3 400 | --ok #1f8a4c / #4cc38a |  |  |  |  |  |
| fr-btn pri md full · “Continue” | 466×44 | 37, 401 |  | 0 24 0 24 | 8 | Geist 15/normal 600 ls -0.075px | --bg / --pri-fg #ffffff / #0b0c0e | --pri #17191e / #f1f1ef |  | 10px | #ffffff24 0px 1px 0px 0px inset, #00000073 0px 6px 16px -8px |  |
| fr-fine · “Connecting sends one test request that m” | 466×19.5 | 37, 457 | ↓ 12 |  |  | Geist 13/19.5 400 | --ink3 #8b9098 / #74777e |  |  |  |  |  |

### 连接模型 · 订阅登录 / 设备码 / 兼容服务器

位置相对 盒子 / 外框左上角，单位 px

| 元素 | 宽×高 | 位置 x, y | 距上一个 | 内边距 | 间距 gap | 字体 大小/行高 字重 | 文字色 浅 / 深 | 背景 浅 / 深 | 边框 | 圆角 | 阴影 | 效果 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| fr-box wide | 540×608.2 | 0, 0 |  |  |  |  |  | --card #ffffff / #141518 | 1px --line #e1e3e8 / #262930 | 20px | #1419230a 0px 1px 2px 0px, #14192347 0px 32px 64px -32px |  |
| on | 22×3 | 37, 35 |  |  |  |  |  | --ink #17191e / #ececee |  | 2px |  |  |
| i | 22×3 | 93, 35 | → 6 |  |  |  |  | --track #e1e3e8 / #2a2d33 |  | 2px |  |  |
| h2 · “Connect a model” | 466×31.2 | 37, 60 | ↓ 22 |  |  | Geist 26/31.2 650 ls -0.65px | --ink #17191e / #ececee |  |  |  |  |  |
| label · “Provider” | 466×16 | 37, 115 |  |  |  | Geist 13.5/normal 500 | --ink2 #5c6068 / #a3a6ad |  |  |  |  |  |
| fr-sel | 466×44 | 37, 138 | ↓ 7 | 0 12 0 14 | 8 |  |  | --field #ffffff / #101114 | 1px --line #e1e3e8 / #262930 | 10px |  |  |
| v · “ChatGPT” | 61.9×18 | 52, 151 |  |  |  | Geist 15/normal 400 | --ink #17191e / #ececee |  |  |  |  |  |
| svg | 16×16 | 474, 152 | → 360 |  |  |  |  |  |  |  |  |  |
| label · “Model” | 282×16 | 37, 198 |  |  |  | Geist 13.5/normal 500 | --ink2 #5c6068 / #a3a6ad |  |  |  |  |  |
| v · “GPT-6.1” | 54.6×18 | 52, 234 |  |  |  | Geist 15/normal 400 | --ink #17191e / #ececee |  |  |  |  |  |
| label · “Thinking” | 172×16 | 331, 198 |  |  |  | Geist 13.5/normal 500 | --ink2 #5c6068 / #a3a6ad |  |  |  |  |  |
| v · “Default (Medium)” | 119.3×18 | 346, 234 |  |  |  | Geist 15/normal 400 | --ink #17191e / #ececee |  |  |  |  |  |
| fr-code | 466×194.5 | 37, 281 | ↓ 16 | 16 16 14 16 | 12 |  |  |  | 1px --line #e1e3e8 / #262930 | 14px |  |  |
| span · “A sign-in tab opened at auth.openai.com/” | 432×42 | 54, 298 |  |  |  | Geist 14/21 400 | --ink2 #5c6068 / #a3a6ad |  |  |  |  |  |
| c | 432×56 | 54, 352 | ↓ 12 | 10 8 10 14 | 10 |  |  | --line2 #eef0f3 / #1b1d22 |  | 10px |  |  |
| b · “K7QF-M2XD” | 135×33 | 68, 364 |  |  |  | Geist Mono 22/33 600 ls 1.76px | --ink #17191e / #ececee |  |  |  |  |  |
| fr-btn sec sm · “Copy” | 62×36 | 416, 362 | → 213 | 0 14 0 14 | 8 | Geist 14/21 500 ls -0.07px | --ink #17191e / #ececee | --sec #eef0f3 / #1d1f24 |  | 8px |  |  |
| w · “Waiting for sign-in — the code expires i” | 386.6×40.5 | 54, 420 |  |  | 8 | Geist 13.5/20.3 400 | --ink3 #8b9098 / #74777e |  |  |  |  |  |
| spin | 13×13 | 54, 434 |  |  |  |  |  |  | 2px --ink3 #8b9098 / #74777e | 50% |  |  |
| fr-link mute · “Cancel” | 45.4×21 | 441, 430 |  |  |  | Geist 14/21 500 | --ink2 #5c6068 / #a3a6ad |  |  |  |  |  |
| fr-btn pri md full · “Continue” | 466×44 | 37, 502 |  | 0 24 0 24 | 8 | Geist 15/normal 600 ls -0.075px | --bg / --pri-fg #ffffff / #0b0c0e | --pri #17191e / #f1f1ef |  | 10px | #ffffff24 0px 1px 0px 0px inset, #00000073 0px 6px 16px -8px | opacity 0.45 |
| fr-fine · “Connecting sends one test request that m” | 466×19.5 | 37, 558 | ↓ 12 |  |  | Geist 13/19.5 400 | --ink3 #8b9098 / #74777e |  |  |  |  |  |

### 连接 T3 · 可连接

位置相对 盒子 / 外框左上角，单位 px

| 元素 | 宽×高 | 位置 x, y | 距上一个 | 内边距 | 间距 gap | 字体 大小/行高 字重 | 文字色 浅 / 深 | 背景 浅 / 深 | 边框 | 圆角 | 阴影 | 效果 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| fr-box wide hasfoot | 540×366.7 | 0, 0 |  |  |  |  |  | --card #ffffff / #141518 | 1px --line #e1e3e8 / #262930 | 20px | #1419230a 0px 1px 2px 0px, #14192347 0px 32px 64px -32px |  |
| on | 22×3 | 37, 35 |  |  |  |  |  | --ink #17191e / #ececee |  | 2px |  |  |
| tile cb | 64×64 | 143, 60 |  |  |  |  |  | --line2 #eef0f3 / #1b1d22 |  | 16px |  |  |
| img | 46×46 | 152, 69 |  |  |  |  |  |  |  |  |  |  |
| gap | 24×2 | 258, 91 |  |  |  |  |  | 渐变 |  |  |  |  |
| cab l | 38×2 | 206, 91 |  |  |  |  |  | --ink3 #8b9098 / #74777e |  | 2px |  |  |
| i | 12×12 | 242, 86 |  |  |  |  |  | --card #ffffff / #141518 |  | 4px | #8b9098 0px 0px 0px 2px inset |  |
| cab r | 38×2 | 296, 91 | → 52 |  |  |  |  | --ink3 #8b9098 / #74777e |  | 2px |  |  |
| i | 12×12 | 286, 86 |  |  |  |  |  | --card #ffffff / #141518 |  | 4px | #8b9098 0px 0px 0px 2px inset |  |
| tile t3 | 64×64 | 333, 60 |  |  |  |  |  |  |  | 16px |  |  |
| img · “T3 Code” | 64×64 | 333, 60 |  |  |  | Geist 15/normal 400 | --ink #17191e / #ececee |  |  |  |  |  |
| h2 · “Connect T3 Code” | 466×31.2 | 37, 150 | ↓ 26 |  |  | Geist 26/31.2 650 ls -0.65px | --ink #17191e / #ececee |  |  |  |  |  |
| lead · “Your bots hand coding work to T3 Code on” | 380×46.5 | 80, 189 | ↓ 8 |  |  | Geist 15/23.3 400 | --ink2 #5c6068 / #a3a6ad |  |  |  |  |  |
| fr-btn pri md full · “Connect T3 Code” | 466×44 | 37, 258 |  | 0 24 0 24 | 8 | Geist 15/normal 600 ls -0.075px | --bg / --pri-fg #ffffff / #0b0c0e | --pri #17191e / #f1f1ef |  | 10px | #ffffff24 0px 1px 0px 0px inset, #00000073 0px 6px 16px -8px |  |
| fr-disc · “Advanced options” | 138.5×28 | 37, 314 |  |  | 6 | Geist 14/normal 500 | --ink2 #5c6068 / #a3a6ad |  |  |  |  |  |
| svg | 14×14 | 37, 321 |  |  |  |  |  |  |  |  |  |  |
| fr-link mute · “Skip” | 29.6×17 | 473, 319 |  |  |  | Geist 14.5/normal 500 | --ink2 #5c6068 / #a3a6ad |  |  |  |  |  |

### 连接 T3 · 已连接

位置相对 盒子 / 外框左上角，单位 px

| 元素 | 宽×高 | 位置 x, y | 距上一个 | 内边距 | 间距 gap | 字体 大小/行高 字重 | 文字色 浅 / 深 | 背景 浅 / 深 | 边框 | 圆角 | 阴影 | 效果 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| fr-box wide hasfoot | 540×312.2 | 0, 0 |  |  |  |  |  | --card #ffffff / #141518 | 1px --line #e1e3e8 / #262930 | 20px | #1419230a 0px 1px 2px 0px, #14192347 0px 32px 64px -32px |  |
| on | 22×3 | 37, 35 |  |  |  |  |  | --ink #17191e / #ececee |  | 2px |  |  |
| tile cb | 64×64 | 143, 60 |  |  |  |  |  | --line2 #eef0f3 / #1b1d22 |  | 16px |  |  |
| img | 46×46 | 152, 69 |  |  |  |  |  |  |  |  |  |  |
| cab l | 52×2 | 206, 91 |  |  |  |  |  | --ink #17191e / #ececee |  | 2px |  |  |
| i | 12×12 | 256, 86 |  |  |  |  |  | --ink #17191e / #ececee |  | 4px | #17191e 0px 0px 0px 2px inset |  |
| cab r | 58×2 | 276, 91 | → 18 |  |  |  |  | --ink #17191e / #ececee |  | 2px |  |  |
| i | 12×12 | 266, 86 |  |  |  |  |  | --ink #17191e / #ececee |  | 4px | #17191e 0px 0px 0px 2px inset |  |
| tile t3 | 64×64 | 333, 60 |  |  |  |  |  |  |  | 16px |  |  |
| img · “T3 Code” | 64×64 | 333, 60 |  |  |  | Geist 15/normal 400 | --ink #17191e / #ececee |  |  |  |  |  |
| ok | 24×24 | 379, 106 |  |  |  |  |  | --ok #1f8a4c / #4cc38a |  | 50% | #ffffff 0px 0px 0px 3px |  |
| svg | 13×13 | 385, 112 |  |  |  |  |  |  |  |  |  |  |
| h2 · “T3 Code connected” | 466×31.2 | 37, 150 | ↓ 26 |  |  | Geist 26/31.2 650 ls -0.65px | --ink #17191e / #ececee |  |  |  |  |  |
| fr-btn pri md full · “Continue” | 466×44 | 37, 203 |  | 0 24 0 24 | 8 | Geist 15/normal 600 ls -0.075px | --bg / --pri-fg #ffffff / #0b0c0e | --pri #17191e / #f1f1ef |  | 10px | #ffffff24 0px 1px 0px 0px inset, #00000073 0px 6px 16px -8px |  |
| fr-disc · “Advanced options” | 138.5×28 | 37, 259 |  |  | 6 | Geist 14/normal 500 | --ink2 #5c6068 / #a3a6ad |  |  |  |  |  |
| svg | 14×14 | 37, 266 |  |  |  |  |  |  |  |  |  |  |
| fr-link mute · “Skip” | 29.6×17 | 473, 265 |  |  |  | Geist 14.5/normal 500 | --ink2 #5c6068 / #a3a6ad |  |  |  |  |  |

### 连接 T3 · 展开高级选项

位置相对 盒子 / 外框左上角，单位 px

| 元素 | 宽×高 | 位置 x, y | 距上一个 | 内边距 | 间距 gap | 字体 大小/行高 字重 | 文字色 浅 / 深 | 背景 浅 / 深 | 边框 | 圆角 | 阴影 | 效果 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| fr-box wide hasfoot | 540×686.9 | 0, 0 |  |  |  |  |  | --card #ffffff / #141518 | 1px --line #e1e3e8 / #262930 | 20px | #1419230a 0px 1px 2px 0px, #14192347 0px 32px 64px -32px |  |
| on | 22×3 | 37, 35 |  |  |  |  |  | --ink #17191e / #ececee |  | 2px |  |  |
| tile cb | 64×64 | 143, 60 |  |  |  |  |  | --line2 #eef0f3 / #1b1d22 |  | 16px |  |  |
| img | 46×46 | 152, 69 |  |  |  |  |  |  |  |  |  |  |
| gap | 24×2 | 258, 91 |  |  |  |  |  | 渐变 |  |  |  |  |
| cab l | 38×2 | 206, 91 |  |  |  |  |  | --ink3 #8b9098 / #74777e |  | 2px |  |  |
| i | 12×12 | 242, 86 |  |  |  |  |  | --card #ffffff / #141518 |  | 4px | #8b9098 0px 0px 0px 2px inset |  |
| cab r | 38×2 | 296, 91 | → 52 |  |  |  |  | --ink3 #8b9098 / #74777e |  | 2px |  |  |
| i | 12×12 | 286, 86 |  |  |  |  |  | --card #ffffff / #141518 |  | 4px | #8b9098 0px 0px 0px 2px inset |  |
| tile t3 | 64×64 | 333, 60 |  |  |  |  |  |  |  | 16px |  |  |
| img · “T3 Code” | 64×64 | 333, 60 |  |  |  | Geist 15/normal 400 | --ink #17191e / #ececee |  |  |  |  |  |
| h2 · “Connect T3 Code” | 466×31.2 | 37, 150 | ↓ 26 |  |  | Geist 26/31.2 650 ls -0.65px | --ink #17191e / #ececee |  |  |  |  |  |
| lead · “Your bots hand coding work to T3 Code on” | 380×46.5 | 80, 189 | ↓ 8 |  |  | Geist 15/23.3 400 | --ink2 #5c6068 / #a3a6ad |  |  |  |  |  |
| fr-adv-in | 466×298.3 | 37, 258 |  | 22 0 0 0 | 14 |  |  |  | 1px --line2 #eef0f3 / #1b1d22 |  |  |  |
| fr-seg | 466×40 | 37, 281 |  | 3 | 2 |  |  | --line2 #eef0f3 / #1b1d22 |  | 10px |  |  |
| on · “Direct MCP” | 113.5×34 | 40, 284 |  |  |  | Geist 13.5/normal 500 | --ink #17191e / #ececee | --card #ffffff / #141518 |  | 8px | #00000014 0px 1px 2px 0px, #e1e3e8 0px 0px 0px 1px |  |
| span · “Composio” | 113.5×34 | 156, 284 | → 2 |  |  | Geist 13.5/normal 500 | --ink2 #5c6068 / #a3a6ad |  |  | 8px |  |  |
| span · “Pipedream” | 113.5×34 | 271, 284 | → 2 |  |  | Geist 13.5/normal 500 | --ink2 #5c6068 / #a3a6ad |  |  | 8px |  |  |
| span · “Executor” | 113.5×34 | 387, 284 | → 2 |  |  | Geist 13.5/normal 500 | --ink2 #5c6068 / #a3a6ad |  |  | 8px |  |  |
| fr-sw · “Share all tools with this space” | 466×22 | 37, 335 | ↓ 14 |  | 10 | Geist 14.5/normal 400 | --ink #17191e / #ececee |  |  |  |  |  |
| i | 36×22 | 37, 335 |  |  |  |  |  | --track #e1e3e8 / #2a2d33 |  | 999px |  |  |
| fr-inp | 282.9×44 | 37, 371 |  | 0 14 0 14 | 8 |  |  | --field #ffffff / #101114 | 1px --line #e1e3e8 / #262930 | 10px |  |  |
| input · “Search apps” | 252.9×18 | 52, 384 |  |  |  | Geist 15/normal 400 | --ink #17191e / #ececee |  |  |  |  |  |
| fr-btn sec sm · “Search integrations.sh” | 175.1×44 | 328, 371 | → 8 | 0 14 0 14 | 8 | Geist 14/normal 500 ls -0.07px | --ink #17191e / #ececee | --sec #eef0f3 / #1d1f24 |  | 8px |  |  |
| fr-disc · “Add server URL” | 466×28 | 37, 429 | ↓ 14 |  | 6 | Geist 14/normal 500 | --ink2 #5c6068 / #a3a6ad |  |  |  |  |  |
| svg | 14×14 | 37, 436 |  |  |  |  |  |  |  |  |  |  |
| fr-hr | 466×1 | 37, 471 | ↓ 14 |  |  |  |  | --line2 #eef0f3 / #1b1d22 |  |  |  |  |
| b · “Application credentials” | 164.8×18 | 37, 495 |  |  |  | Geist 15/normal 600 | --ink #17191e / #ececee |  |  |  |  |  |
| fr-btn out sm · “Add application” | 129.7×36 | 373, 486 |  | 0 14 0 14 | 8 | Geist 14/normal 500 ls -0.07px | --ink #17191e / #ececee |  |  | 8px | #e1e3e8 0px 0px 0px 1px inset |  |
| fr-muted · “Set up an application here. Members conn” | 466×20.3 | 37, 536 | ↓ 14 |  |  | Geist 13.5/20.3 400 | --ink3 #8b9098 / #74777e |  |  |  |  |  |
| fr-btn pri md full · “Connect T3 Code” | 466×44 | 37, 578 |  | 0 24 0 24 | 8 | Geist 15/normal 600 ls -0.075px | --bg / --pri-fg #ffffff / #0b0c0e | --pri #17191e / #f1f1ef |  | 10px | #ffffff24 0px 1px 0px 0px inset, #00000073 0px 6px 16px -8px |  |
| fr-disc open · “Advanced options” | 138.5×28 | 37, 634 |  |  | 6 | Geist 14/normal 500 | --ink2 #5c6068 / #a3a6ad |  |  |  |  |  |
| svg | 14×14 | 37, 641 |  |  |  |  |  |  |  |  |  |  |
| fr-link mute · “Skip” | 29.6×17 | 473, 639 |  |  |  | Geist 14.5/normal 500 | --ink2 #5c6068 / #a3a6ad |  |  |  |  |  |

### 连接 T3 · 找不到 T3

位置相对 盒子 / 外框左上角，单位 px

| 元素 | 宽×高 | 位置 x, y | 距上一个 | 内边距 | 间距 gap | 字体 大小/行高 字重 | 文字色 浅 / 深 | 背景 浅 / 深 | 边框 | 圆角 | 阴影 | 效果 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| fr-box wide hasfoot | 540×343.4 | 0, 0 |  |  |  |  |  | --card #ffffff / #141518 | 1px --line #e1e3e8 / #262930 | 20px | #1419230a 0px 1px 2px 0px, #14192347 0px 32px 64px -32px |  |
| on | 22×3 | 37, 35 |  |  |  |  |  | --ink #17191e / #ececee |  | 2px |  |  |
| tile cb | 64×64 | 143, 60 |  |  |  |  |  | --line2 #eef0f3 / #1b1d22 |  | 16px |  |  |
| img | 46×46 | 152, 69 |  |  |  |  |  |  |  |  |  |  |
| cab l | 38×2 | 206, 91 |  |  |  |  |  | --ink3 #8b9098 / #74777e |  | 2px |  |  |
| i | 12×12 | 242, 86 |  |  |  |  |  | --card #ffffff / #141518 |  | 4px | #8b9098 0px 0px 0px 2px inset |  |
| tile t3 | 64×64 | 333, 60 |  |  |  |  |  |  |  | 16px | #e1e3e8 0px 0px 0px 1.5px inset |  |
| img · “T3 Code” | 64×64 | 333, 60 |  |  |  | Geist 15/normal 400 | --ink #17191e / #ececee |  |  |  |  | opacity 0.28 grayscale(1) |
| h2 · “Connect T3 Code” | 466×31.2 | 37, 150 | ↓ 26 |  |  | Geist 26/31.2 650 ls -0.65px | --ink #17191e / #ececee |  |  |  |  |  |
| lead · “T3 Code isn’t running on this computer.” | 380×23.3 | 80, 189 | ↓ 8 |  |  | Geist 15/23.3 400 | --ink2 #5c6068 / #a3a6ad |  |  |  |  |  |
| fr-btn sec md · “Get T3 Code” | 228×44 | 37, 234 |  | 0 24 0 24 | 8 | Geist 15/normal 600 ls -0.075px | --ink #17191e / #ececee | --sec #eef0f3 / #1d1f24 |  | 10px |  |  |
| svg | 14×14 | 192, 249 |  |  |  |  |  |  |  |  |  |  |
| fr-btn pri md · “Check again” | 228×44 | 275, 234 | → 10 | 0 24 0 24 | 8 | Geist 15/normal 600 ls -0.075px | --bg / --pri-fg #ffffff / #0b0c0e | --pri #17191e / #f1f1ef |  | 10px | #ffffff24 0px 1px 0px 0px inset, #00000073 0px 6px 16px -8px |  |
| fr-disc · “Advanced options” | 138.5×28 | 37, 290 |  |  | 6 | Geist 14/normal 500 | --ink2 #5c6068 / #a3a6ad |  |  |  |  |  |
| svg | 14×14 | 37, 297 |  |  |  |  |  |  |  |  |  |  |
| fr-link mute · “Skip” | 29.6×17 | 473, 296 |  |  |  | Geist 14.5/normal 500 | --ink2 #5c6068 / #a3a6ad |  |  |  |  |  |

### Chief 第一条 · 主界面

位置相对 1280×800 窗口左上角，单位 px

| 元素 | 宽×高 | 位置 x, y | 距上一个 | 内边距 | 间距 gap | 字体 大小/行高 字重 | 文字色 浅 / 深 | 背景 浅 / 深 | 边框 | 圆角 | 阴影 | 效果 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| fr-shell | 1280×800 | 0, 0 |  |  |  |  |  | --bg / --pri-fg #ffffff / #0b0c0e |  |  |  |  |
| sb | 280×800 | 0, 0 |  |  |  |  |  | --sb #f7f8fa / #111215 |  |  |  |  |
| wm · “CogineBot” | 103.2×24 | 20, 56 |  |  |  | Geist 15/normal 400 | --ink #17191e / #ececee |  |  |  |  |  |
| sb-ib | 32×32 | 227, 52 |  |  |  |  |  |  |  | 9px |  |  |
| svg | 16×16 | 235, 60 |  |  |  |  |  |  |  |  |  |  |
| sb-space | 255×33 | 12, 100 | ↓ 0 | 8 | 8 |  |  |  |  | 12px |  |  |
| svg | 17×17 | 20, 108 |  |  |  |  |  |  |  |  |  |  |
| span · “Personal” | 48.8×15 | 45, 109 | → 8 |  |  | Geist 12/normal 400 | --ink2 #5c6068 / #a3a6ad |  |  |  |  |  |
| cv | 14×14 | 173, 110 | → 80 |  | 56 |  |  |  |  |  |  |  |
| sb-search · “Search” | 215×32 | 12, 143 |  | 0 10 0 10 | 8 | Geist 12/normal 400 | --mfg #6b6f76 / #85858a |  | 1px --sb-line #e6e8ec / #1c1d22 | 12px |  |  |
| svg | 14×14 | 23, 152 |  |  |  |  |  |  |  |  |  |  |
| kbd · “⌘ K” | 19×12 | 197, 153 | → 160 |  |  | Geist 10/normal 400 | --mfg #6b6f76 / #85858a |  |  |  |  |  |
| sb-plus | 36×36 | 231, 141 |  |  |  |  |  |  |  | 10px |  |  |
| svg | 19×19 | 240, 150 |  |  |  |  |  |  |  |  |  |  |
| sb-row on | 259×64 | 10, 189 |  | 10 8 10 8 | 12 |  |  | --sb-acc #eceef1 / #1a1b20 |  | 16px |  |  |
| svg | 38×38 | 18, 202 |  |  |  |  |  |  |  |  |  |  |
| b · “Chief” | 193×16 | 68, 206 |  |  |  | Geist 13/normal 500 | --ink #17191e / #ececee |  |  |  |  |  |
| small · “I’m Chief. I can bring in bots that do r” | 193×13 | 68, 224 | ↓ 2 |  |  | Geist 11.5/normal 400 | --mfg #6b6f76 / #85858a |  |  |  |  |  |
| sb-foot | 259×57 | 10, 743 | ↓ 0 | 8 0 8 0 |  |  |  |  | 1px --sb-line #e6e8ec / #1c1d22 |  |  |  |
| sb-me · “A” | 32×32 | 14, 756 |  |  |  | Geist 13/normal 600 | #2a1f45 | #c9b6f0 |  | 50% |  |  |
| sb-files · “Files” | 74×40 | 195, 752 |  | 0 12 0 12 | 8 | Geist 12/normal 400 | --ink2 #5c6068 / #a3a6ad |  |  |  |  |  |
| svg | 16×16 | 207, 764 |  |  |  |  |  |  |  |  |  |  |
| l · “Chief” | 77.2×26 | 302, 19 |  |  | 12 | Geist 16/normal 500 | --ink #17191e / #ececee |  |  |  |  |  |
| svg | 26×26 | 302, 19 |  |  |  |  |  |  |  |  |  |  |
| pg · “Pages” | 57×30 | 1163, 17 |  | 0 10 0 10 |  | Geist 13/normal 400 | --ink2 #5c6068 / #a3a6ad |  |  | 9px |  |  |
| mon | 34×30 | 1224, 17 | → 4 |  |  |  |  |  |  | 9px |  |  |
| svg | 18×18 | 1232, 23 |  |  |  |  |  |  |  |  |  |  |
| svg | 24×24 | 398, 89 |  |  |  |  |  |  |  |  |  |  |
| b · “Chief” | 32.7×16 | 430, 93 |  |  |  | Geist 13/normal 500 | --botname #00a588 / #2fc5a7 |  |  |  |  |  |
| time · “09:41” | 31.9×15 | 471, 94 | → 8 |  |  | Geist 12/normal 400 | --mfg #6b6f76 / #85858a |  |  |  |  |  |
| p · “I’m Chief. I can bring in bots that do r” | 672.3×24.6 | 430, 119 |  |  |  | Geist 14.5/24.7 400 | --ink #17191e / #ececee |  |  |  |  |  |
| li · “turns your idea into a spec.” | 651.3×24.6 | 451, 154 |  |  |  | Geist 14.5/24.7 400 | --ink #17191e / #ececee |  |  |  |  |  |
| b · “Product” | 55.3×17 | 451, 157 |  |  |  | Geist 14.5/24.7 600 | --ink #17191e / #ececee |  |  |  |  |  |
| li · “writes the code through T3 Code on this” | 651.3×24.6 | 451, 182 | ↓ 4 |  |  | Geist 14.5/24.7 400 | --ink #17191e / #ececee |  |  |  |  |  |
| b · “Coding” | 49.6×17 | 451, 185 |  |  |  | Geist 14.5/24.7 600 | --ink #17191e / #ececee |  |  |  |  |  |
| li · “runs it and tells you what breaks.” | 651.3×24.6 | 451, 210 | ↓ 4 |  |  | Geist 14.5/24.7 400 | --ink #17191e / #ececee |  |  |  |  |  |
| b · “Testing” | 51.1×17 | 451, 213 |  |  |  | Geist 14.5/24.7 600 | --ink #17191e / #ececee |  |  |  |  |  |
| p · “Tell me what you’re building and I’ll se” | 672.3×24.6 | 430, 245 | ↓ 10 |  |  | Geist 14.5/24.7 400 | --ink #17191e / #ececee |  |  |  |  |  |
| pill pri · “Connect T3 Code” | 165.9×34 | 430, 283 |  | 0 14 0 14 | 8 | Geist 13.5/23 500 | --bg / --pri-fg #ffffff / #0b0c0e | --pri #17191e / #f1f1ef |  | 999px |  |  |
| img | 18×18 | 444, 291 |  |  |  |  |  |  |  | 5px |  |  |
| pill sec · “Set up the team” | 129.3×34 | 604, 283 | → 8 | 0 14 0 14 | 8 | Geist 13.5/23 500 | --ink #17191e / #ececee | --muted #f2f3f5 / #1a1b20 |  | 999px | #e6e8ec 0px 0px 0px 1px inset |  |
| cm-bar | 820×48 | 370, 734 |  | 7 12 7 12 | 10 |  |  | --card #ffffff / #141518 | 1px --sb-line #e6e8ec / #1c1d22 | 26px |  |  |
| c | 32×32 | 383, 742 |  |  |  |  |  |  |  | 50% |  |  |
| svg | 16×16 | 391, 750 |  |  |  |  |  |  |  |  |  |  |
| ph · “Message Chief” | 668×17 | 425, 750 |  |  |  | Geist 14/normal 400 | --ph #a7abb2 / #5d6067 |  |  |  |  |  |
| c mic | 32×32 | 1103, 742 |  |  |  |  |  |  |  | 50% | #e6e8ec 0px 0px 0px 1px inset |  |
| svg | 16×16 | 1111, 750 |  |  |  |  |  |  |  |  |  |  |
| c send | 32×32 | 1145, 742 | → 10 |  |  |  |  | --muted #f2f3f5 / #1a1b20 |  | 50% |  |  |
| svg | 16×16 | 1153, 750 |  |  |  |  |  |  |  |  |  |  |

### 没连 T3 · 主动引导卡片

位置相对 1280×800 窗口左上角，单位 px

| 元素 | 宽×高 | 位置 x, y | 距上一个 | 内边距 | 间距 gap | 字体 大小/行高 字重 | 文字色 浅 / 深 | 背景 浅 / 深 | 边框 | 圆角 | 阴影 | 效果 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| cc | 420×78.6 | 430, 470 | ↓ 10 | 14 16 14 16 | 14 |  |  | --card #ffffff / #141518 | 1px --sb-line #e6e8ec / #1c1d22 | 18px | #0f141e0a 0px 1px 2px 0px |  |
| lg | 40×40 | 447, 489 |  |  |  |  |  |  |  | 10px |  |  |
| img | 40×40 | 447, 489 |  |  |  |  |  |  |  |  |  |  |
| b · “T3 Code” | 236×25.5 | 501, 485 |  |  |  | Geist 15/25.5 500 | --ink #17191e / #ececee |  |  |  |  |  |
| small · “Runs coding agents on this computer” | 236×22.1 | 501, 511 | ↓ 1 |  |  | Geist 13/22.1 400 | --mfg #6b6f76 / #85858a |  |  |  |  |  |
| pill sec · “Connect” | 82×32 | 751, 493 |  | 0 14 0 14 | 8 | Geist 13.5/23 500 | --ink #17191e / #ececee | --muted #f2f3f5 / #1a1b20 |  | 999px | #e6e8ec 0px 0px 0px 1px inset |  |

### T3 连不上 / 没装 T3

位置相对 1280×800 窗口左上角，单位 px

| 元素 | 宽×高 | 位置 x, y | 距上一个 | 内边距 | 间距 gap | 字体 大小/行高 字重 | 文字色 浅 / 深 | 背景 浅 / 深 | 边框 | 圆角 | 阴影 | 效果 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| cc | 420×78.6 | 430, 470 | ↓ 10 | 14 16 14 16 | 14 |  |  | --card #ffffff / #141518 | 1px --sb-line #e6e8ec / #1c1d22 | 18px | #0f141e0a 0px 1px 2px 0px |  |
| lg | 40×40 | 447, 489 |  |  |  |  |  |  |  | 10px |  |  |
| img | 40×40 | 447, 489 |  |  |  |  |  |  |  |  |  |  |
| b · “T3 Code” | 255.7×25.5 | 501, 485 |  |  |  | Geist 15/25.5 500 | --ink #17191e / #ececee |  |  |  |  |  |
| warn · “Not responding on this computer” | 255.7×22.1 | 501, 511 | ↓ 1 |  |  | Geist 13/22.1 400 | --warn #a8620f / #e9b45a |  |  |  |  |  |
| pill sec · “Retry” | 62.3×32 | 771, 493 |  | 0 14 0 14 | 8 | Geist 13.5/23 500 | --ink #17191e / #ececee | --muted #f2f3f5 / #1a1b20 |  | 999px | #e6e8ec 0px 0px 0px 1px inset |  |

## 跳过模型 · 逐屏规格

### 连接模型 · 带 Skip

[浅色画板](canvas.html#ab-model-11) · [深色画板](canvas.html#ab-model-12)

位置相对 盒子 / 外框左上角，单位 px

| 元素 | 宽×高 | 位置 x, y | 距上一个 | 内边距 | 间距 gap | 字体 大小/行高 字重 | 文字色 浅 / 深 | 背景 浅 / 深 | 边框 | 圆角 | 阴影 | 效果 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| fr-box wide hasfoot | 540×530.7 | 0, 0 |  |  |  |  |  | --card #ffffff / #141518 | 1px --line #e1e3e8 / #262930 | 20px | #1419230a 0px 1px 2px 0px, #14192347 0px 32px 64px -32px |  |
| on | 22×3 | 37, 35 |  |  |  |  |  | --ink #17191e / #ececee |  | 2px |  |  |
| i | 22×3 | 93, 35 | → 6 |  |  |  |  | --track #e1e3e8 / #2a2d33 |  | 2px |  |  |
| h2 Connect a model | 466×31.2 | 37, 60 | ↓ 22 |  |  | Geist 26/31.2 650 ls -0.65px | --ink #17191e / #ececee |  |  |  |  |  |
| label Provider | 466×18 | 37, 115 |  |  |  | Geist 13.5/normal 500 | --ink2 #5c6068 / #a3a6ad |  |  |  |  |  |
| fr-sel | 466×44 | 37, 140 | ↓ 7 | 0 12 0 14 | 8 |  |  | --field #ffffff / #101114 | 1px --line #e1e3e8 / #262930 | 10px |  |  |
| v OpenRouter | 82.9×19 | 52, 153 |  |  |  | Geist 15/normal 400 | --ink #17191e / #ececee |  |  |  |  |  |
| svg | 16×16 | 474, 154 | → 339 |  |  |  |  |  |  |  |  |  |
| label Model | 282×18 | 37, 200 |  |  |  | Geist 13.5/normal 500 | --ink2 #5c6068 / #a3a6ad |  |  |  |  |  |
| v OpenAI: GPT-6 Luna | 139.2×19 | 52, 238 |  |  |  | Geist 15/normal 400 | --ink #17191e / #ececee |  |  |  |  |  |
| label Thinking | 172×18 | 331, 200 |  |  |  | Geist 13.5/normal 500 | --ink2 #5c6068 / #a3a6ad |  |  |  |  |  |
| v Default (Medium) | 117×19 | 346, 238 |  |  |  | Geist 15/normal 400 | --ink #17191e / #ececee |  |  |  |  |  |
| label API key | 466×18 | 37, 285 |  |  |  | Geist 13.5/normal 500 | --ink2 #5c6068 / #a3a6ad |  |  |  |  |  |
| fr-inp | 466×44 | 37, 310 | ↓ 7 | 0 6 0 14 | 8 |  |  | --field #ffffff / #101114 | 1px --line #e1e3e8 / #262930 | 10px |  |  |
| mono sk-… | 335.1×18 | 52, 323 |  |  |  | Geist Mono 14/normal 400 | --ink #17191e / #ececee |  |  |  |  |  |
| in-btn Test API key | 100.9×32 | 395, 316 |  | 0 12 0 12 |  | Geist 13.5/normal 500 | --ink #17191e / #ececee | --sec #eef0f3 / #1d1f24 |  | 7px |  | opacity 0.5 |
| fr-btn pri md full Continue | 466×44 | 37, 380 |  | 0 24 0 24 | 8 | Geist 15/normal 600 ls -0.075px | --bg / --pri-fg #ffffff / #0b0c0e | --pri #17191e / #f1f1ef |  | 10px | #ffffff24 0px 1px 0px 0px inset, #00000073 0px 6px 16px -8px | opacity 0.45 |
| fr-fine Connecting sends one test request that m | 466×19.5 | 37, 436 | ↓ 12 |  |  | Geist 13/19.5 400 | --ink3 #8b9098 / #74777e |  |  |  |  |  |
| fr-link mute Skip | 30.4×19 | 473, 482 |  |  |  | Geist 14.5/normal 500 | --ink2 #5c6068 / #a3a6ad |  |  |  |  |  |

### Chief 第一条 · 模型和 T3 都没连

[浅色画板](canvas.html#ab-chief-7) · [深色画板](canvas.html#ab-chief-8)

位置相对 1280×800 窗口左上角，单位 px

| 元素 | 宽×高 | 位置 x, y | 距上一个 | 内边距 | 间距 gap | 字体 大小/行高 字重 | 文字色 浅 / 深 | 背景 浅 / 深 | 边框 | 圆角 | 阴影 | 效果 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| svg | 24×24 | 398, 89 |  |  |  |  |  |  |  |  |  |  |
| b Chief | 32.5×17 | 430, 93 |  |  |  | Geist 13/normal 500 | --botname #00a588 / #2fc5a7 |  |  |  |  |  |
| time 09:41 | 30.2×16 | 471, 93 | → 8 |  |  | Geist 12/normal 400 | --mfg #6b6f76 / #85858a |  |  |  |  |  |
| p I’m Chief. I can bring in bots that do r | 672.3×24.6 | 430, 119 |  |  |  | Geist 14.5/24.7 400 | --ink #17191e / #ececee |  |  |  |  |  |
| li turns your idea into a spec. | 651.3×24.6 | 451, 154 |  |  |  | Geist 14.5/24.7 400 | --ink #17191e / #ececee |  |  |  |  |  |
| b Product | 55×19 | 451, 156 |  |  |  | Geist 14.5/24.7 600 | --ink #17191e / #ececee |  |  |  |  |  |
| li writes the code through T3 Code on this | 651.3×24.6 | 451, 182 | ↓ 4 |  |  | Geist 14.5/24.7 400 | --ink #17191e / #ececee |  |  |  |  |  |
| b Coding | 49.3×19 | 451, 184 |  |  |  | Geist 14.5/24.7 600 | --ink #17191e / #ececee |  |  |  |  |  |
| li runs it and tells you what breaks. | 651.3×24.6 | 451, 210 | ↓ 4 |  |  | Geist 14.5/24.7 400 | --ink #17191e / #ececee |  |  |  |  |  |
| b Testing | 50.9×19 | 451, 212 |  |  |  | Geist 14.5/24.7 600 | --ink #17191e / #ececee |  |  |  |  |  |
| p Tell me what you’re building and I’ll se | 672.3×24.6 | 430, 245 | ↓ 10 |  |  | Geist 14.5/24.7 400 | --ink #17191e / #ececee |  |  |  |  |  |
| pill pri Connect T3 Code | 163.1×34 | 430, 283 |  | 0 14 0 14 | 8 | Geist 13.5/23 500 | --bg / --pri-fg #ffffff / #0b0c0e | --pri #17191e / #f1f1ef |  | 999px |  |  |
| img | 18×18 | 444, 291 |  |  |  |  |  |  |  | 5px |  |  |
| pill sec Set up the team | 129.4×34 | 601, 283 | → 8 | 0 14 0 14 | 8 | Geist 13.5/23 500 | --ink #17191e / #ececee | --muted #f2f3f5 / #1a1b20 |  | 999px | #e6e8ec 0px 0px 0px 1px inset |  |
| p I need a model to help with your request | 672.3×24.6 | 430, 327 | ↓ 10 |  |  | Geist 14.5/24.7 400 | --ink #17191e / #ececee |  |  |  |  |  |
| pill pri Connect a model | 134.6×34 | 430, 366 |  | 0 14 0 14 | 8 | Geist 13.5/23 500 | --bg / --pri-fg #ffffff / #0b0c0e | --pri #17191e / #f1f1ef |  | 999px |  |  |

### 没连模型时 · 平台固定提示

[浅色画板](canvas.html#ab-needmodel-1) · [深色画板](canvas.html#ab-needmodel-2)

位置相对 1280×800 窗口左上角，单位 px

| 元素 | 宽×高 | 位置 x, y | 距上一个 | 内边距 | 间距 gap | 字体 大小/行高 字重 | 文字色 浅 / 深 | 背景 浅 / 深 | 边框 | 圆角 | 阴影 | 效果 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| svg | 24×24 | 398, 488 |  |  |  |  |  |  |  |  |  |  |
| b Chief | 32.5×17 | 430, 491 |  |  |  | Geist 13/normal 500 | --botname #00a588 / #2fc5a7 |  |  |  |  |  |
| time 09:44 | 33.2×16 | 471, 492 | → 8 |  |  | Geist 12/normal 400 | --mfg #6b6f76 / #85858a |  |  |  |  |  |
| p I need a model to help with your request | 672.3×24.6 | 430, 518 |  |  |  | Geist 14.5/24.7 400 | --ink #17191e / #ececee |  |  |  |  |  |
| pill pri Connect a model | 134.6×34 | 430, 557 |  | 0 14 0 14 | 8 | Geist 13.5/23 500 | --bg / --pri-fg #ffffff / #0b0c0e | --pri #17191e / #f1f1ef |  | 999px |  |  |
