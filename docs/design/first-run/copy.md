# 文案

逐张画板导出的界面文字（英文为源；⑤ ⑥ 另有简体中文画板）。[placeholder] 是输入框占位，[aria-label] 是无可见文字控件的无障碍名称。示例数据（人名、邮箱、key、模型名、设备码）标为示例，实现取真实数据。

## ① 首屏演示（全部为示例内容，静态绘制）

进度条五段：Connect T3 · You ask · Product writes the spec · Coding works through T3 · Testing checks it；T3 连接标题：Connect T3 Code → T3 Code connected；右上 Sign in；盒子下方 Replay demo。

演示脚本（按时间；总长 20.8s，时间点同 「元素规格」一节「演示时间点」）：

| 时间 | 位置 | 文字 |
| --- | --- | --- |
| 0.1–2.9s | 画面中间 | Connect T3 Code → 1.9s 起 T3 Code connected |
| 3.15s | 群聊窗口标题 | Shop team · 3 bots |
| 3.9s | 用户消息 | Add a reorder button to past orders in the shop app. |
| 5.7s | Milo（产品） | I wrote the spec. Reorder copies the old cart and checks stock first.；附件 Reorder from past orders / Page · spec |
| 6.0s | 规格窗口标题 | Pages · · by Milo；页标题 Reorder from past orders |
| 6.35–7.55s | 规格四行 | Goal Rebuy a past order in one tap. / Flow Orders → Reorder → cart opens with the same items. / Edge cases Out-of-stock items are skipped with a note. / Done when Works on web and iOS; tests pass. |
| 8.6s | Vera（开发） | Handing it to T3 Code.；附件 T3 Code / shop-app · reorder-button / Working… |
| 9.1s | T3 窗口标题 | T3 Code · shop-app · reorder-button · 状态 Working → 15.6s Done |
| 9.6–15.1s | T3 日志 | › Read src/orders/OrderList.tsx / › Read src/cart/cart-store.ts / ✎ Edit src/orders/OrderRow.tsx +24 −3（附 diff）/ ✎ Edit src/cart/cart-store.ts +18 / ▶ pnpm test orders / ✓ 42 passed / ⎇ Opened pull request #128 |
| 16.0s | Vera | Done. Pull request #128 is ready. |
| 17.6s | Noah（测试） | Checked it on web and iOS. Out-of-stock items are skipped with a note.；附件 42 tests passed / 2 flows checked |
| 19.2s | Noah | Ready for your review. |

演示里的项目、文件名、PR 号都是示例内容，照抄即可，不接真实数据。

## ① 首屏

### 演示 · 先把 T3 接上 · 深色 · 第 1 秒 · 连接中 （[画板 ab-welcome-1](canvas.html#ab-welcome-1)）

- Sign in
- [aria-label] Close

### 演示 · 先把 T3 接上 · 浅色 · 第 2 秒 · 已连上 （[画板 ab-welcome-2](canvas.html#ab-welcome-2)）

- Sign in
- [aria-label] Close

### 演示 · 你提需求、产品写规格 · 浅色 · 第 7 秒 （[画板 ab-welcome-3](canvas.html#ab-welcome-3)）

- Sign in
- [aria-label] Close

### 演示 · 开发交给 T3 · 深色 · 第 13 秒 （[画板 ab-welcome-4](canvas.html#ab-welcome-4)）

- Sign in
- [aria-label] Close

### 演示 · 测试回报 · 浅色 · 第 20 秒 （[画板 ab-welcome-5](canvas.html#ab-welcome-5)）

- Sign in
- [aria-label] Close

### 演示结束 · 注册框浮起 · 深色 · 第 21 秒 （[画板 ab-welcome-6](canvas.html#ab-welcome-6)）

- Create your CogineBot
- Name
- Email
- Password
- Create account
- Already have an account?
- Sign in
- [placeholder] Your name
- [placeholder] Your email address
- [placeholder] Password
- [aria-label] Close
- [aria-label] Show password

### 演示中点右上 Sign in · 浅色 · 第 11 秒暂停 （[画板 ab-welcome-7](canvas.html#ab-welcome-7)）

- Sign in to CogineBot
- Email
- Password
- Forgot password?
- Continue with email
- Don’t have an account?
- Sign up
- [placeholder] Your name
- [placeholder] Your email address
- [placeholder] Password
- [aria-label] Close
- [aria-label] Show password

### 回访（登录过） · 深色 · 不播演示，直接登录框 （[画板 ab-welcome-8](canvas.html#ab-welcome-8)）

- Sign in to CogineBot
- Email
- Password
- Forgot password?
- Continue with email
- Don’t have an account?
- Sign up
- [placeholder] Your name
- [placeholder] Your email address
- [placeholder] Password
- [aria-label] Close
- [aria-label] Show password

## ② 注册 / 登录

### 注册 · 浅色 （[画板 ab-auth-1](canvas.html#ab-auth-1)）

- Create your CogineBot
- Name
- Email
- Password
- Create account
- Already have an account?
- Sign in
- [placeholder] Your name
- [placeholder] Your email address
- [placeholder] Password
- [aria-label] Close
- [aria-label] Show password

### 注册 · 深色 （[画板 ab-auth-2](canvas.html#ab-auth-2)）

- Create your CogineBot
- Name
- Email
- Password
- Create account
- Already have an account?
- Sign in
- [placeholder] Your name
- [placeholder] Your email address
- [placeholder] Password
- [aria-label] Close
- [aria-label] Show password

### 登录 · 浅色 · 输入中 （[画板 ab-auth-3](canvas.html#ab-auth-3)）

- Sign in to CogineBot
- Email
- Password
- Forgot password?
- Continue with email
- Don’t have an account?
- Sign up
- [placeholder] Your name
- [placeholder] Your email address
- [placeholder] Password
- [aria-label] Close
- [aria-label] Show password

### 登录 · 深色 （[画板 ab-auth-4](canvas.html#ab-auth-4)）

- Sign in to CogineBot
- Email
- Password
- Forgot password?
- Continue with email
- Don’t have an account?
- Sign up
- [placeholder] Your name
- [placeholder] Your email address
- [placeholder] Password
- [aria-label] Close
- [aria-label] Show password

### 注册 · 出错 · 浅色 · 服务端错误码 （[画板 ab-auth-5](canvas.html#ab-auth-5)）

- Create your CogineBot
- Name
- Email
- Password
- Registration is closed
- Create account
- Already have an account?
- Sign in
- [placeholder] Your name
- [placeholder] Your email address
- [placeholder] Password
- [aria-label] Close
- [aria-label] Show password

### 注册 · 处理中 · 深色 （[画板 ab-auth-6](canvas.html#ab-auth-6)）

- Create your CogineBot
- Name
- Email
- Password
- Working…
- Already have an account?
- Sign in
- [placeholder] Your name
- [placeholder] Your email address
- [placeholder] Password
- [aria-label] Close
- [aria-label] Show password

### 忘记密码 · 浅色 （[画板 ab-auth-7](canvas.html#ab-auth-7)）

- Reset your password
- Email
- Send reset link
- Back to sign in
- [placeholder] Your name
- [placeholder] Your email address
- [placeholder] Password
- [aria-label] Close
- [aria-label] Show password

### 查收邮件 · 深色 （[画板 ab-auth-8](canvas.html#ab-auth-8)）

- Check your email
- Back to sign in
- [aria-label] Close

### 登录 · 有 SSO · 浅色 （[画板 ab-auth-9](canvas.html#ab-auth-9)）

- Sign in to CogineBot
- Email
- Password
- Forgot password?
- Continue with email
- Continue with Acme SSO
- Don’t have an account?
- Sign up
- [placeholder] Your name
- [placeholder] Your email address
- [placeholder] Password
- [aria-label] Close
- [aria-label] Show password

### 只有 SSO · 深色 （[画板 ab-auth-10](canvas.html#ab-auth-10)）

- Sign in to CogineBot
- Continue with Acme SSO
- [aria-label] Close

## ③ 连接模型

### API key 型 · 初始 · 浅色 · OpenRouter （[画板 ab-model-1](canvas.html#ab-model-1)）

- Connect a model
- Provider
- OpenRouter
- Model
- OpenAI: GPT-6 Luna
- Thinking
- Default (Medium)
- API key
- Test API key
- Continue
- Connecting sends one test request that may incur usage charges.
- [placeholder] sk-…
- [aria-label] Close
- [aria-label] Step 2 of 3

### API key 型 · 初始 · 深色 （[画板 ab-model-2](canvas.html#ab-model-2)）

- Connect a model
- Provider
- OpenRouter
- Model
- OpenAI: GPT-6 Luna
- Thinking
- Default (Medium)
- API key
- Test API key
- Continue
- Connecting sends one test request that may incur usage charges.
- [placeholder] sk-…
- [aria-label] Close
- [aria-label] Step 2 of 3

### 测试通过 · 浅色 （[画板 ab-model-3](canvas.html#ab-model-3)）

- Connect a model
- Provider
- OpenRouter
- Model
- OpenAI: GPT-6 Luna
- Thinking
- Default (Medium)
- API key
- Test API key
- Models list OK. 342 models available. Chat was not tested.
- Continue
- Connecting sends one test request that may incur usage charges.
- [placeholder] sk-…
- [aria-label] Close
- [aria-label] Step 2 of 3

### key 被拒 · 深色 （[画板 ab-model-4](canvas.html#ab-model-4)）

- Connect a model
- Provider
- OpenRouter
- Model
- OpenAI: GPT-6 Luna
- Thinking
- Default (Medium)
- API key
- Test API key
- Your model provider rejected the API key. Check your connection settings.
- Copy a new key from your OpenRouter dashboard and paste it here.
- Continue
- Connecting sends one test request that may incur usage charges.
- [placeholder] sk-…
- [aria-label] Close
- [aria-label] Step 2 of 3

### 订阅登录型 · 浅色 · Anthropic （[画板 ab-model-5](canvas.html#ab-model-5)）

- Connect a model
- Provider
- Anthropic
- Model
- Claude Sonnet 5.5
- Thinking
- Default (Medium)
- Sign in with Claude Pro/Max
- Or paste an API key
- Test API key
- Continue
- Connecting sends one test request that may incur usage charges.
- [placeholder] sk-…
- [aria-label] Close
- [aria-label] Step 2 of 3

### 设备码等待中 · 深色 · ChatGPT Plus/Pro （[画板 ab-model-6](canvas.html#ab-model-6)）

- Connect a model
- Provider
- ChatGPT
- Model
- GPT-6.1
- Thinking
- Default (Medium)
- A sign-in tab opened at auth.openai.com/codex/device. Enter this code there — this window keeps waiting:
- K7QF-M2XD
- Copy
- Waiting for sign-in — the code expires in about 15 minutes.
- Cancel
- Continue
- Connecting sends one test request that may incur usage charges.
- [aria-label] Close
- [aria-label] Step 2 of 3

### 本地 / 兼容服务器 · 浅色 · OpenAI-compatible （[画板 ab-model-7](canvas.html#ab-model-7)）

- Connect a model
- Provider
- OpenAI-compatible
- Server URL
- Find models
- Found 3 models.
- Model
- qwen3-coder-30b
- Advanced
- API key
- Continue
- [aria-label] Close
- [aria-label] Step 2 of 3

### 保存中 · 深色 （[画板 ab-model-8](canvas.html#ab-model-8)）

- Connect a model
- Provider
- OpenRouter
- Model
- OpenAI: GPT-6 Luna
- Thinking
- Default (Medium)
- API key
- Test API key
- Saving…
- Connecting sends one test request that may incur usage charges.
- [placeholder] sk-…
- [aria-label] Close
- [aria-label] Step 2 of 3

### 已保存 · 测试有警告 · 浅色 （[画板 ab-model-9](canvas.html#ab-model-9)）

- Connect a model
- Saved. The provider is rate-limiting requests.
- Continue
- [aria-label] Close
- [aria-label] Step 2 of 3

### 已保存 · 测试有警告 · 深色 （[画板 ab-model-10](canvas.html#ab-model-10)）

- Connect a model
- Saved. The provider is rate-limiting requests.
- Continue
- [aria-label] Close
- [aria-label] Step 2 of 3

## ④ 连接 T3 Code

### 可连接 · 浅色 （[画板 ab-t3-1](canvas.html#ab-t3-1)）

- Connect T3 Code
- Your bots hand coding work to T3 Code on this computer.
- Advanced options
- Skip
- [placeholder] Search apps
- [aria-label] Close
- [aria-label] Step 3 of 3

### 可连接 · 深色 （[画板 ab-t3-2](canvas.html#ab-t3-2)）

- Connect T3 Code
- Your bots hand coding work to T3 Code on this computer.
- Advanced options
- Skip
- [placeholder] Search apps
- [aria-label] Close
- [aria-label] Step 3 of 3

### 连接中 · 浅色 · 等你在 T3 里同意 （[画板 ab-t3-3](canvas.html#ab-t3-3)）

- Connect T3 Code
- Approve in T3 Code to finish.
- Connecting…
- Advanced options
- Skip
- [placeholder] Search apps
- [aria-label] Close
- [aria-label] Step 3 of 3

### 已连接 · 深色 （[画板 ab-t3-4](canvas.html#ab-t3-4)）

- T3 Code connected
- Continue
- Advanced options
- Skip
- [placeholder] Search apps
- [aria-label] Close
- [aria-label] Step 3 of 3

### 找不到 T3 · 浅色 （[画板 ab-t3-5](canvas.html#ab-t3-5)）

- Connect T3 Code
- T3 Code isn’t running on this computer.
- Get T3 Code
- Check again
- Advanced options
- Skip
- [placeholder] Search apps
- [aria-label] Close
- [aria-label] Step 3 of 3

### 找不到 T3 · 深色 （[画板 ab-t3-6](canvas.html#ab-t3-6)）

- Connect T3 Code
- T3 Code isn’t running on this computer.
- Get T3 Code
- Check again
- Advanced options
- Skip
- [placeholder] Search apps
- [aria-label] Close
- [aria-label] Step 3 of 3

### 展开高级选项 · 浅色 · 盒子内滚动 （[画板 ab-t3-7](canvas.html#ab-t3-7)）

- Connect T3 Code
- Your bots hand coding work to T3 Code on this computer.
- Direct MCP
- Composio
- Pipedream
- Executor
- Share all tools with this space
- Search integrations.sh
- Add server URL
- Application credentials
- Add application
- Set up an application here. Members connect their accounts from Apps.
- Advanced options
- Skip
- [placeholder] Search apps
- [aria-label] Close
- [aria-label] Step 3 of 3

### 展开高级选项 · 深色 （[画板 ab-t3-8](canvas.html#ab-t3-8)）

- T3 Code connected
- Direct MCP
- Composio
- Pipedream
- Executor
- Share all tools with this space
- Search integrations.sh
- Add server URL
- Application credentials
- Add application
- Set up an application here. Members connect their accounts from Apps.
- Continue
- Advanced options
- Skip
- [placeholder] Search apps
- [aria-label] Close
- [aria-label] Step 3 of 3

### 普通成员 · 深色 · 没有高级选项 （[画板 ab-t3-9](canvas.html#ab-t3-9)）

- Connect T3 Code
- Your bots hand coding work to T3 Code on this computer.
- Skip
- [aria-label] Close
- [aria-label] Step 3 of 3

### 服务器部署 · 浅色 · 用不了本机 T3（管理员） （[画板 ab-t3-10](canvas.html#ab-t3-10)）

- Server integrations
- Direct MCP
- Composio
- Pipedream
- Executor
- Share all tools with this space
- Search integrations.sh
- Add server URL
- Application credentials
- Add application
- Set up an application here. Members connect their accounts from Apps.
- Skip
- Continue
- [placeholder] Search apps
- [aria-label] Close
- [aria-label] Step 3 of 3

### 进入对话 · 深色 （[画板 ab-t3-11](canvas.html#ab-t3-11)）

- Opening chat…
- [aria-label] Close

## ⑤ Chief 第一条消息

### Chief 第一条 · 还没连 T3 · 浅色 · onboarding 里跳过了 T3 （[画板 ab-chief-1](canvas.html#ab-chief-1)）

- Personal
- Search
- ⌘ K
- Chief
- I’m Chief. I can bring in bots that do real engineering work with you:
- A
- Files
- Pages
- 09:41
- Product
- turns your idea into a spec.
- Coding
- writes the code through T3 Code on this computer.
- Testing
- runs it and tells you what breaks.
- Tell me what you’re building and I’ll set them up.
- Connect T3 Code
- Set up the team
- Message Chief
- [aria-label] Close

### Chief 第一条 · 还没连 T3 · 深色 （[画板 ab-chief-2](canvas.html#ab-chief-2)）

- Personal
- Search
- ⌘ K
- Chief
- I’m Chief. I can bring in bots that do real engineering work with you:
- A
- Files
- Pages
- 09:41
- Product
- turns your idea into a spec.
- Coding
- writes the code through T3 Code on this computer.
- Testing
- runs it and tells you what breaks.
- Tell me what you’re building and I’ll set them up.
- Connect T3 Code
- Set up the team
- Message Chief
- [aria-label] Close

### Chief 第一条 · 已连 T3 · 浅色 （[画板 ab-chief-3](canvas.html#ab-chief-3)）

- Personal
- Search
- ⌘ K
- Chief
- I’m Chief. I can bring in bots that do real engineering work with you:
- A
- Files
- Pages
- 09:41
- Product
- turns your idea into a spec.
- Coding
- writes the code through T3 Code on this computer.
- Testing
- runs it and tells you what breaks.
- Tell me what you’re building and I’ll set them up.
- T3 Code connected
- Set up the team
- Message Chief
- [aria-label] Close

### Chief 第一条 · 已连 T3 · 深色 （[画板 ab-chief-4](canvas.html#ab-chief-4)）

- Personal
- Search
- ⌘ K
- Chief
- I’m Chief. I can bring in bots that do real engineering work with you:
- A
- Files
- Pages
- 09:41
- Product
- turns your idea into a spec.
- Coding
- writes the code through T3 Code on this computer.
- Testing
- runs it and tells you what breaks.
- Tell me what you’re building and I’ll set them up.
- T3 Code connected
- Set up the team
- Message Chief
- [aria-label] Close

### Chief 第一条 · 简体中文 · 浅色 · 还没连 T3 （[画板 ab-chief-5](canvas.html#ab-chief-5)）

- Personal
- 搜索
- ⌘ K
- Chief
- 我是 Chief。我可以拉来几个 Bot，和你一起做真正的工程活：
- A
- 文件
- 页面
- 09:41
- 产品
- ：把你的想法写成需求说明。
- 开发
- ：通过这台电脑上的 T3 Code 写代码。
- 测试
- ：跑起来，告诉你哪里出了问题。
- 告诉我你在做什么，我来把它们配好。
- 连接 T3 Code
- 组建团队
- 给 Chief 发消息
- [aria-label] Close

### Chief 第一条 · 简体中文 · 深色 · 已连 T3 （[画板 ab-chief-6](canvas.html#ab-chief-6)）

- Personal
- 搜索
- ⌘ K
- Chief
- 我是 Chief。我可以拉来几个 Bot，和你一起做真正的工程活：
- A
- 文件
- 页面
- 09:41
- 产品
- ：把你的想法写成需求说明。
- 开发
- ：通过这台电脑上的 T3 Code 写代码。
- 测试
- ：跑起来，告诉你哪里出了问题。
- 告诉我你在做什么，我来把它们配好。
- T3 Code 已连接
- 组建团队
- 给 Chief 发消息
- [aria-label] Close

## ⑥ Bot 发现没连 T3

### 从没连过 · 主动引导 · 浅色 （[画板 ab-needt3-1](canvas.html#ab-needt3-1)）

- Personal
- Search
- ⌘ K
- Chief
- I need T3 Code to work on your code. Connect it here and I’ll pick this up.
- A
- Files
- Pages
- 09:41
- I’m Chief. I can bring in bots that do real engineering work with you:
- Product
- turns your idea into a spec.
- Coding
- writes the code through T3 Code on this computer.
- Testing
- runs it and tells you what breaks.
- Tell me what you’re building and I’ll set them up.
- Connect T3 Code
- Set up the team
- Fix the flaky sign-in test in the shop repo.
- 09:44
- T3 Code
- Runs coding agents on this computer
- Connect
- Message Chief
- [aria-label] Close

### 从没连过 · 等你在 T3 里同意 · 深色 （[画板 ab-needt3-2](canvas.html#ab-needt3-2)）

- Personal
- Search
- ⌘ K
- Chief
- I need T3 Code to work on your code. Connect it here and I’ll pick this up.
- A
- Files
- Pages
- 09:41
- I’m Chief. I can bring in bots that do real engineering work with you:
- Product
- turns your idea into a spec.
- Coding
- writes the code through T3 Code on this computer.
- Testing
- runs it and tells you what breaks.
- Tell me what you’re building and I’ll set them up.
- Connect T3 Code
- Set up the team
- Fix the flaky sign-in test in the shop repo.
- 09:44
- T3 Code
- Runs coding agents on this computer
- Waiting…
- Message Chief
- [aria-label] Close

### 从没连过 · 连上后接着干 · 浅色 （[画板 ab-needt3-3](canvas.html#ab-needt3-3)）

- Personal
- Search
- ⌘ K
- Chief
- Connected. Starting on the sign-in test now.
- A
- Files
- Pages
- 09:41
- I’m Chief. I can bring in bots that do real engineering work with you:
- Product
- turns your idea into a spec.
- Coding
- writes the code through T3 Code on this computer.
- Testing
- runs it and tells you what breaks.
- Tell me what you’re building and I’ll set them up.
- T3 Code connected
- Set up the team
- Fix the flaky sign-in test in the shop repo.
- 09:44
- I need T3 Code to work on your code. Connect it here and I’ll pick this up.
- T3 Code
- Runs coding agents on this computer
- Connected
- Message Chief
- [aria-label] Close

### 从没连过 · 连上后接着干 · 深色 （[画板 ab-needt3-4](canvas.html#ab-needt3-4)）

- Personal
- Search
- ⌘ K
- Chief
- Connected. Starting on the sign-in test now.
- A
- Files
- Pages
- 09:41
- I’m Chief. I can bring in bots that do real engineering work with you:
- Product
- turns your idea into a spec.
- Coding
- writes the code through T3 Code on this computer.
- Testing
- runs it and tells you what breaks.
- Tell me what you’re building and I’ll set them up.
- T3 Code connected
- Set up the team
- Fix the flaky sign-in test in the shop repo.
- 09:44
- I need T3 Code to work on your code. Connect it here and I’ll pick this up.
- T3 Code
- Runs coding agents on this computer
- Connected
- Message Chief
- [aria-label] Close

### 连过但现在连不上 · 浅色 （[画板 ab-needt3-5](canvas.html#ab-needt3-5)）

- Personal
- Search
- ⌘ K
- Chief
- T3 Code was connected, but it isn’t responding on this computer. Open T3 Code, then retry.
- A
- Files
- Pages
- 09:41
- I’m Chief. I can bring in bots that do real engineering work with you:
- Product
- turns your idea into a spec.
- Coding
- writes the code through T3 Code on this computer.
- Testing
- runs it and tells you what breaks.
- Tell me what you’re building and I’ll set them up.
- T3 Code connected
- Set up the team
- Run the sign-in tests again.
- 09:44
- T3 Code
- Not responding on this computer
- Retry
- Message Chief
- [aria-label] Close

### 连过但现在连不上 · 重试成功 · 深色 （[画板 ab-needt3-6](canvas.html#ab-needt3-6)）

- Personal
- Search
- ⌘ K
- Chief
- Back online. Running the sign-in tests now.
- A
- Files
- Pages
- 09:41
- I’m Chief. I can bring in bots that do real engineering work with you:
- Product
- turns your idea into a spec.
- Coding
- writes the code through T3 Code on this computer.
- Testing
- runs it and tells you what breaks.
- Tell me what you’re building and I’ll set them up.
- T3 Code connected
- Set up the team
- Run the sign-in tests again.
- 09:44
- T3 Code was connected, but it isn’t responding on this computer. Open T3 Code, then retry.
- T3 Code
- Runs coding agents on this computer
- Connected
- Message Chief
- [aria-label] Close

### 没装 T3 · 浅色 （[画板 ab-needt3-7](canvas.html#ab-needt3-7)）

- Personal
- Search
- ⌘ K
- Chief
- T3 Code isn’t installed on this computer. Install and open it, then connect it here.
- A
- Files
- Pages
- 09:41
- I’m Chief. I can bring in bots that do real engineering work with you:
- Product
- turns your idea into a spec.
- Coding
- writes the code through T3 Code on this computer.
- Testing
- runs it and tells you what breaks.
- Tell me what you’re building and I’ll set them up.
- Connect T3 Code
- Set up the team
- Fix the flaky sign-in test in the shop repo.
- 09:44
- T3 Code
- Not installed on this computer
- Get T3 Code
- Message Chief
- [aria-label] Close

### 没装 T3 · 深色 （[画板 ab-needt3-8](canvas.html#ab-needt3-8)）

- Personal
- Search
- ⌘ K
- Chief
- T3 Code isn’t installed on this computer. Install and open it, then connect it here.
- A
- Files
- Pages
- 09:41
- I’m Chief. I can bring in bots that do real engineering work with you:
- Product
- turns your idea into a spec.
- Coding
- writes the code through T3 Code on this computer.
- Testing
- runs it and tells you what breaks.
- Tell me what you’re building and I’ll set them up.
- Connect T3 Code
- Set up the team
- Fix the flaky sign-in test in the shop repo.
- 09:44
- T3 Code
- Not installed on this computer
- Get T3 Code
- Message Chief
- [aria-label] Close

### 从没连过 · 简体中文 · 浅色 （[画板 ab-needt3-9](canvas.html#ab-needt3-9)）

- Personal
- 搜索
- ⌘ K
- Chief
- 要改你的代码，我需要 T3 Code。在这里连上，我就接着做。
- A
- 文件
- 页面
- 09:41
- 我是 Chief。我可以拉来几个 Bot，和你一起做真正的工程活：
- 产品
- ：把你的想法写成需求说明。
- 开发
- ：通过这台电脑上的 T3 Code 写代码。
- 测试
- ：跑起来，告诉你哪里出了问题。
- 告诉我你在做什么，我来把它们配好。
- 连接 T3 Code
- 组建团队
- 修一下 shop 仓库里不稳定的登录测试。
- 09:44
- T3 Code
- 在这台电脑上运行编码 Agent
- 连接
- 给 Chief 发消息
- [aria-label] Close

### 连不上 · 简体中文 · 深色 （[画板 ab-needt3-10](canvas.html#ab-needt3-10)）

- Personal
- 搜索
- ⌘ K
- Chief
- T3 Code 之前连过，但现在这台电脑上没有响应。打开 T3 Code 后点重试。
- A
- 文件
- 页面
- 09:41
- 我是 Chief。我可以拉来几个 Bot，和你一起做真正的工程活：
- 产品
- ：把你的想法写成需求说明。
- 开发
- ：通过这台电脑上的 T3 Code 写代码。
- 测试
- ：跑起来，告诉你哪里出了问题。
- 告诉我你在做什么，我来把它们配好。
- T3 Code 已连接
- 组建团队
- 再跑一遍登录测试。
- 09:44
- T3 Code
- 这台电脑上没有响应
- 重试
- 给 Chief 发消息
- [aria-label] Close

## 跳过模型

### 连接模型 · 带 Skip

[浅色](canvas.html#ab-model-11) · [深色](canvas.html#ab-model-12)

- Skip

### Chief 第一条 · 模型和 T3 都没连

[浅色](canvas.html#ab-chief-7) · [深色](canvas.html#ab-chief-8)

- Connect T3 Code
- Set up the team
- I need a model to help with your requests. Connect one here to get started.
- Connect a model

### 没连模型时 · 平台固定提示

[浅色](canvas.html#ab-needmodel-1) · [深色](canvas.html#ab-needmodel-2)

- Help me plan the reorder feature.（示例用户消息）
- I need a model to help with your requests. Connect one here to get started.
- Connect a model

### 连接完成

- Model connected
