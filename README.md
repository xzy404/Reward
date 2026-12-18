# hydro-award

洛谷风格**奖项认证**插件，支持洛谷账号绑定、洛谷注册与奖项自动同步。

## 功能

- **用户名旁奖项钩子(全站)** — 用户名右侧(用户名 → Tag → 钩子)显示 badge-check 图标，悬停显示"奖项认证:N 级"。
  钩子只出现在**会渲染自定义 Tag 的位置**(模板输出 `data-tag-scope`)，与该用户自己有没有 Tag 无关。
- **用户中心卡片** — `/user/:uid` 侧栏显示"奖项认证:N 级"与获奖记录列表。
- **隐私控制** — 本人点卡片"编辑"可隐藏钩子或单条奖项(仅隐藏不删除)。
- **管理页 `/reward`(仅 root)** — 用户列表、认证等级(0-10)、获奖记录增删改、批量同步按钮。
- **洛谷账号绑定** — "编辑"弹窗里显示 `绑定的洛谷账号：未绑定。`，右侧"绑定"按钮；绑定后显示 UID，按钮变"换绑"。
  验证方式：6 位小写验证码写进洛谷个人签名 → 点"验证" → 成功后立即同步一次奖项。
- **洛谷注册** — `/register` 邮箱注册下方并列"洛谷 UID / 获取验证码"；验证通过后跳原生注册第二步
  (用户名预填洛谷昵称，不合法或重名则留空；邮箱固定 `<uid>@luogu.com.cn` 且隐藏)，
  提交后自动登录、自动绑定洛谷 UID、自动同步奖项。
- **奖项自动同步** — 获奖记录来自 OIer Finder，等级来自洛谷 `ccfLevel/xcpcLevel`。

## 等级与颜色

| 等级 | 颜色 |
|---|---|
| 1 ~ 2 级 | `#BFBFBF` 灰色 |
| 3 ~ 5 级 | `#52c41a` 绿色 |
| 6 ~ 7 级 | `#3498db` 蓝色 |
| 8 ~ 10 级 | `#ffc116` 金色 |

自动等级 = `max(ccfLevel, xcpcLevel)`，直接作为 0-10 级。
每个用户**只在第一次自动同步时写入一次**，之后级别永久冻结：
- **首次上线这一遍**（本次 CSP 刚结束）会把管理员以前手设的旧等级也按洛谷刷掉一次；
- 此后换绑、定时、批量同步都不再改动 level；
- 管理员在首次同步**之后**手工改过的等级，同样不再被自动覆盖。

## 自动同步规则

| 项 | 规则 |
|---|---|
| 触发时机 | 绑定/换绑成功时、洛谷注册成功时、每年 1/15 · 3/15 · 6/15 · 9/15 · 12/15 北京时间零点、`/reward` 批量同步按钮、插件启动后 |
| 获奖记录 | `contest_name→contest`、`prize_level→prize`、`year→year`；全部导入(含 xcpc，不只 NOI 系列) |
| 去重 | 按 `(year, contest, prize)` 文本相同只保留一个；只新增，**绝不删除或修改**已有记录 |
| 等级 | `max(ccfLevel, xcpcLevel)`；首次上线这一遍连人工旧等级一起刷新一次，之后永久锁定（含管理员后续手改的） |
| 失败处理 | 外部接口失败、超时或返回空 → 等级与记录一律保留原状 |
| 人工数据 | 人工设定的 level、人工添加的获奖记录都不删不改不动 |

## 验证码与限流

- 验证码：6 位纯小写字母，10 分钟有效，3 分钟后才能再次生成，验证成功即作废(一次性)。
- 一个洛谷 UID 只能绑定一个 OJ 账号(数据库唯一索引兜底)；同一 OJ 账号换绑不限。
- 洛谷注册开关：**Hydro 系统设置 → `award.luoguRegister`**(默认开启，关闭后注册页不显示入口且接口拒绝)。
- 洛谷注册限流：每 IP、同一洛谷 UID 各 6 小时内只能发起一次；同一 UID 只能注册一次。

## 数据模型

- `award.setting` — `{ uid, level, hideHook, levelManual?, autoLevel? }`
- `award.record` — `{ _id, uid, year, contest, prize, hidden, source?, createAt }`
- `award.luogu.bind` — `{ _id: OJ uid, luoguUid, name, bindAt }`，`luoguUid` 唯一
- `award.luogu.code` — `{ _id: 验证码, type, key, luoguUid, expireAt, used, createAt }`
- `award.luogu.pending` — `{ _id: mail, luoguUid, name, createAt }`，注册第二步完成后清理

## 外部接口

- `GET https://www.luogu.com.cn/api/user/search?keyword=<洛谷UID>` — 首次请求会 302 并下发反爬挑战
  cookie（服务器实测为 `C3VK`，不同线路也可能是 `__client_id`），必须**原样带回**第二次请求，
  否则会无限 302（Node 18 报 `fetch failed`）；用到 `name`(昵称)、`slogan`(签名)、`ccfLevel`、`xcpcLevel`。
- `GET https://of.zigao.ac/luogu/prizes?uid=<洛谷UID>&sync=1` — 获奖记录，无需鉴权。

## 路由

```
GET  /reward                        管理页(仅 root)
GET  /reward/records?uid=           获奖记录(仅 root)
POST /reward/setting/save           设定等级(仅 root，会锁定为人工设定)
POST /reward/record/save            保存记录(仅 root)
POST /reward/record/delete          删除记录(仅 root)
POST /reward/luogu/sync-all         批量同步全部绑定用户(仅 root)
GET  /award/badges.json             公开：uid → { level, color }
GET  /award/user?uid=               用户奖项数据(含 luoguUid)
POST /award/hide                    隐私设置(本人/root)
POST /award/luogu/code              获取验证码(bind / register)
POST /award/luogu/verify            验证签名 → 绑定或进入注册第二步
GET  /award/award.js                全站前端脚本(内容哈希版本号)
```

## 部署

插件目录 `/home/ubuntu/hydro-addons/award/`(即 `addon.json` 中注册的绝对路径)：

```bash
sudo bash -lc 'pm2 restart hydrooj'
```

## 注意事项

- 前端脚本由 `server.addServerLayer` 在 `</body>` 前注入，URL 带 `AWARD_JS` 的 sha1 内容哈希
  (Cloudflare 会按 `.js` 扩展名覆写缓存头，写死 `?v=` 会导致用户看到旧脚本)。
  **不再覆盖 `layout/basic.html`**。
- 覆盖的官方模板：`user_register.html`、`user_register_with_code.html`；`reward.html` 是本插件自己的页面。
- 洛谷注册的邮箱是 `<uid>@luogu.com.cn` 虚拟邮箱，**找回密码功能对该类账号不可用**。
- `/reward*` 全部仅 root 可访问。
