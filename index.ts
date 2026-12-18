/**
 * hydro-award — 洛谷风格奖项认证插件
 *
 * 数据模型:
 *   award.setting  { uid(unique), level(0-10,管理员设定), hideHook(bool) }
 *   award.record   { _id, uid, year, contest, prize, hidden, createAt }
 *
 * 认证等级由管理员直接设定(0-10),与获奖记录无关;获奖记录由管理员导入管理。
 * 钩子颜色(固定规则): 1-2 级 #BFBFBF / 3-5 级 #52c41a / 6-7 级 #3498db / 8-10 级 #ffc116
 *
 * 路由:
 *   GET  /reward                 管理页(仅 root):用户列表 UID|用户名|等级|获奖记录(查看)
 *   GET  /reward/records?uid=    某用户获奖记录 JSON(仅 root,弹窗用)
 *   POST /reward/setting/save    设定用户认证等级 { uid, level }(仅 root)
 *   POST /reward/record/save     保存记录 { _id?, uid, year, contest, prize, hidden }(仅 root)
 *   POST /reward/record/delete   删除记录 { _id }(仅 root)
 *   GET  /award/badges.json      公开:uid → { level, color }(未隐藏钩子的用户)
 *   GET  /award/user?uid=        用户的奖项数据(本人/root 附全部记录)
 *   POST /award/hide             本人/root 更新隐私 { uid, hideHook, hiddenIds }
 *   GET  /award/award.js         全站前端脚本(由服务器层注入,URL 带内容哈希 ?v=)
 *
 * 前端脚本的引入方式(2026-10-16 改):
 *   不再整份覆盖官方 layout,改为 `server.addServerLayer` 在 `</body>` 前注入
 *   `<script src="/award/award.js?v=<AWARD_JS 的 sha1 前 12 位>">`。
 *   templates/layout/basic.html 已删除,模板回到 ui-default 官方版本。
 *   原因见 AWARD_VER 的注释(Cloudflare 按静态扩展名覆写 Cache-Control)。
 *
 * 洛谷自动化(2026-11-15):
 *   award.luogu.bind / code / pending 三个集合;
 *   绑定/换绑:6 位小写验证码放进洛谷个人签名 → 验证 → 成功后立即同步;
 *   /register 并列洛谷注册:验证后复用原生 TYPE_REGISTRATION token 走第二步,
 *   自动登录时由 auth/login 事件完成绑定 + 首次同步;
 *   等级 = max(ccfLevel, xcpcLevel),人工设定的等级锁定,获奖记录只新增不删除;
 *   每年 1/15 3/15 6/15 9/15 12/15 零点全量同步,/reward 可手动批量同步。
 *
 * 模板:
 *   templates/reward.html                    管理页
 *   templates/user_register.html            注册页(并列洛谷注册入口)
 *   templates/user_register_with_code.html  注册第二步(洛谷模式隐藏邮箱)
 */
import { createHash, randomBytes } from 'crypto';
import {
    Context, ForbiddenError, Handler, PRIV, Schema, SystemModel, TokenModel, Types, UserModel, db, nanoid,
} from 'hydrooj';

const settingColl = db.collection('award.setting');
const recordColl = db.collection('award.record');
const bindColl = db.collection('award.luogu.bind');       // { _id: OJ uid, luoguUid, name, bindAt }
const codeColl = db.collection('award.luogu.code');       // { _id: 验证码, type, key, luoguUid, expireAt, used, createAt }
const pendingColl = db.collection('award.luogu.pending'); // { _id: mail, luoguUid, name, createAt }

const CODE_TTL = 10 * 60 * 1000;        // 验证码有效期 10 分钟
const CODE_COOLDOWN = 3 * 60 * 1000;    // 3 分钟后才能再次生成
const REG_WINDOW = 6 * 3600;            // 注册限流窗口 6 小时
const SYNC_DATES = [[1, 15], [3, 15], [6, 15], [9, 15], [12, 15]]; // 每年这 5 天零点同步
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36';

/** 洛谷注册开关（Hydro 系统设置 → award.luoguRegister，默认开启） */
function luoguRegisterEnabled(): boolean {
    return SystemModel.get('award.luoguRegister') !== false;
}

async function fetchJson(url: string, cookie = ''): Promise<any> {
    const headers: Record<string, string> = { 'User-Agent': UA, Accept: 'application/json' };
    if (cookie) headers.Cookie = cookie;
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(20000) });
    if (!res.ok) return null;
    return res.json();
}

/**
 * 洛谷 CDN 对未带 cookie 的请求会先回 302 并下发一个反爬挑战 cookie
 * （服务器实测是 C3VK；不同线路也可能是 __client_id，所以不能写死名字）。
 * 必须把 set-cookie 里的键值**全部**带回第二次请求，否则会无限 302，
 * Node 18 的 undici 报「fetch failed / redirect count exceeded」。
 */
async function fetchLuoguUser(luoguUid: number): Promise<any> {
    const url = `https://www.luogu.com.cn/api/user/search?keyword=${encodeURIComponent(String(luoguUid))}`;
    const probe = await fetch(url, {
        headers: { 'User-Agent': UA, Accept: 'application/json' },
        redirect: 'manual', signal: AbortSignal.timeout(20000),
    });
    const raw = probe.headers.get('set-cookie') || '';
    const cookie = raw.split(/,(?=\s*[^;,=]+=)/)
        .map((s) => s.split(';')[0].trim()).filter(Boolean).join('; ');
    const data = await fetchJson(url, cookie);
    const users = data && Array.isArray(data.users) ? data.users : null;
    if (!users) return null;
    // keyword 可能命中多个用户，必须按 uid 精确匹配
    return users.find((u: any) => Number(u.uid) === Number(luoguUid)) || null;
}

async function fetchPrizes(luoguUid: number): Promise<any[]> {
    const data = await fetchJson(`https://of.zigao.ac/luogu/prizes?uid=${luoguUid}&sync=1`);
    return data && Array.isArray(data.prizes) ? data.prizes : [];
}

/** 6 位纯小写字母 */
function genCode(): string {
    const bytes = randomBytes(6);
    let s = '';
    for (let i = 0; i < 6; i++) s += String.fromCharCode(97 + (bytes[i] % 26));
    return s;
}

async function issueCode(type: string, key: string, luoguUid: number) {
    const now = Date.now();
    const last = await codeColl.find({ type, key }).sort({ createAt: -1 }).limit(1).toArray();
    if (last.length) {
        const left = CODE_COOLDOWN - (now - new Date(last[0].createAt).getTime());
        if (left > 0) return { error: `请 ${Math.ceil(left / 1000)} 秒后再获取验证码` };
    }
    const code = genCode();
    await codeColl.insertOne({
        _id: code, type, key, luoguUid,
        expireAt: new Date(now + CODE_TTL), used: false, createAt: new Date(now),
    });
    return { code, expireAt: now + CODE_TTL };
}

/** 校验洛谷签名中是否含验证码；成功后该码立即作废（一次性） */
async function verifySlogan(type: string, key: string, luoguUid: number) {
    const docs = await codeColl.find({ type, key, luoguUid, used: false })
        .sort({ createAt: -1 }).limit(1).toArray();
    const doc = docs[0];
    if (!doc || new Date(doc.expireAt).getTime() <= Date.now()) {
        return { error: '验证码已过期，请重新获取' };
    }
    const luogu = await fetchLuoguUser(luoguUid);
    if (!luogu) return { error: '无法读取洛谷资料，请确认 UID 是否正确' };
    // 只要签名「包含」验证码子串即可（签名里可以有别的内容），不要求完全相等
    if (!String(luogu.slogan || '').includes(String(doc._id))) {
        return { error: '洛谷个人签名中未找到验证码，请确认已保存签名' };
    }
    await codeColl.updateOne({ _id: doc._id }, { $set: { used: true } });
    return { ok: true, luogu, code: String(doc._id) };
}

/** 一个洛谷 UID 只能绑定一个 OJ 账号；换绑会自动释放旧 UID */
async function saveBind(ojUid: number, luoguUid: number, name: string) {
    const other = await bindColl.findOne({ luoguUid, _id: { $ne: ojUid } });
    if (other) return { error: '该洛谷账号已被其他用户绑定' };
    await bindColl.updateOne(
        { _id: ojUid },
        { $set: { luoguUid, name, bindAt: new Date() } },
        { upsert: true },
    );
    return { ok: true };
}

function recordKey(r: any): string {
    return `${r.year}|${r.contest}|${r.prize}`;
}

/**
 * 同步单个用户。规则：
 * - 等级 = max(ccfLevel, xcpcLevel)，0-10；但管理员手动设过的 level 不删不改不动。
 * - 获奖记录全部导入（含 xcpc），按 (year, contest, prize) 文本去重，只新增、绝不删除/修改。
 * - 接口失败、超时或返回空：原等级与记录一律保留。
 */
async function syncOne(ojUid: number, luoguUid: number) {
    let luogu: any = null;
    let prizes: any[] = [];
    try {
        [luogu, prizes] = await Promise.all([fetchLuoguUser(luoguUid), fetchPrizes(luoguUid)]);
    } catch (e) {
        return { ok: false, error: '外部接口请求失败' };
    }
    if (!luogu && !prizes.length) return { ok: false, error: '外部接口返回为空' };

    if (luogu) {
        const level = Math.min(10, Math.max(0,
            Number(luogu.ccfLevel) || 0, Number(luogu.xcpcLevel) || 0));
        const s = await settingColl.findOne({ uid: ojUid });
        // 每个用户只在「第一次」自动同步时写入一次等级：
        //   ① 首次上线这一遍（本次 CSP 刚结束）允许覆盖管理员以前手设的旧等级；
        //   ② 此后换绑、定时、批量同步都不再改动 level；
        //   ③ 管理员在首次同步之后手工改过的（levelManual）同样永久锁定。
        // 历史数据没有标记，正好落在①被洛谷等级刷新一次；写入 autoLevel 后即锁定。
        const locked = !!(s && (s.levelManual || s.autoLevel));
        if (!locked) {
            await settingColl.updateOne(
                { uid: ojUid },
                { $set: { level, autoLevel: true, levelManual: false }, $setOnInsert: { hideHook: false } },
                { upsert: true },
            );
        }
    }

    const existing = await recordColl.find({ uid: ojUid }).toArray();
    const seen = new Set(existing.map(recordKey));
    let added = 0;
    for (const p of prizes) {
        const rec = {
            uid: ojUid,
            year: Number(p.year) || 0,
            contest: String(p.contest_name || '').trim(),
            prize: String(p.prize_level || '').trim(),
        };
        if (!rec.contest || !rec.prize) continue;
        if (seen.has(recordKey(rec))) continue; // 重复只保留一个（保留已有那条，不动它）
        seen.add(recordKey(rec));
        await recordColl.insertOne({
            _id: nanoid(), ...rec, hidden: false, source: 'auto', createAt: new Date(),
        });
        added++;
    }
    return { ok: true, added };
}

async function syncAll() {
    const binds = await bindColl.find({}).toArray();
    let ok = 0;
    let fail = 0;
    for (const b of binds) {
        // 串行执行，避免把两个外部接口打爆
        // eslint-disable-next-line no-await-in-loop
        const r = await syncOne(Number(b._id), Number(b.luoguUid));
        if (r.ok) ok++; else fail++;
    }
    // 字段名不能叫 ok：会覆盖响应体里的 { ok: 1 }
    return { total: binds.length, synced: ok, failed: fail };
}

function isRoot(user: any) {
    return user.hasPriv(PRIV.PRIV_SUPERADMIN) || user.hasPriv(PRIV.PRIV_EDIT_SYSTEM);
}

/** 钩子颜色(固定规则) */
function hookColor(level: number): string {
    if (level >= 1 && level <= 2) return '#BFBFBF';
    if (level >= 3 && level <= 5) return '#52c41a';
    if (level >= 6 && level <= 7) return '#3498db';
    if (level >= 8) return '#ffc116';
    return '#BFBFBF';
}

/**
 * 全站前端脚本:
 * 1. 拉取 badges.json,在所有 .user-profile-link 的徽章(Tag)右侧插入洛谷 badge-check 钩子
 *    (无徽章时紧跟用户名),MutationObserver 监听动态插入的列表(如犇犇)。
 * 2. 用户中心(/user/:uid)在"已递交/已通过/题解被赞"卡片下方插入奖项卡片:
 *    第一行"奖项认证:N 级 + 钩子",第二行起"[年份] 比赛 等级"。
 *    本人可点"编辑"隐藏钩子或单个奖项(仅隐藏不删除)。
 */
const AWARD_JS = `(function () {
  function HOOK_SVG(color, style) {
    return '<svg data-v="3" xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="' + color + '" style="' + (style || 'margin-left:2px;margin-bottom:-5px') + '">'
      + '<path d="M16 8C16 6.84375 15.25 5.84375 14.1875 5.4375C14.6562 4.4375 14.4688 3.1875 13.6562 2.34375C12.8125 1.53125 11.5625 1.34375 10.5625 1.8125C10.1562 0.75 9.15625 0 8 0C6.8125 0 5.8125 0.75 5.40625 1.8125C4.40625 1.34375 3.15625 1.53125 2.34375 2.34375C1.5 3.1875 1.3125 4.4375 1.78125 5.4375C0.71875 5.84375 0 6.84375 0 8C0 9.1875 0.71875 10.1875 1.78125 10.5938C1.3125 11.5938 1.5 12.8438 2.34375 13.6562C3.15625 14.5 4.40625 14.6875 5.40625 14.2188C5.8125 15.2812 6.8125 16 8 16C9.15625 16 10.1562 15.2812 10.5625 14.2188C11.5938 14.6875 12.8125 14.5 13.6562 13.6562C14.4688 12.8438 14.6562 11.5938 14.1875 10.5938C15.25 10.1875 16 9.1875 16 8ZM11.4688 6.625L7.375 10.6875C7.21875 10.8438 7 10.8125 6.875 10.6875L4.5 8.3125C4.375 8.1875 4.375 7.96875 4.5 7.8125L5.3125 7C5.46875 6.875 5.6875 6.875 5.8125 7.03125L7.125 8.34375L10.1562 5.34375C10.3125 5.1875 10.5312 5.1875 10.6562 5.34375L11.4688 6.15625C11.5938 6.28125 11.5938 6.5 11.4688 6.625Z"></path></svg>';
  }
  function HOOK_COLOR(level) {
    if (level >= 1 && level <= 2) return '#BFBFBF';
    if (level >= 3 && level <= 5) return '#52c41a';
    if (level >= 6 && level <= 7) return '#3498db';
    if (level >= 8) return '#ffc116';
    return '#BFBFBF';
  }
  function esc(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  function post(url, data) {
    var body = Object.keys(data).map(function (k) {
      return encodeURIComponent(k) + '=' + encodeURIComponent(data[k]);
    }).join('&');
    return fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body,
    }).then(function (r) { return r.json(); }).then(function (j) { return !!j.ok; }).catch(function () { return false; });
  }
  /* 返回完整结果(含错误信息),用于洛谷绑定/验证这类需要提示原因的请求 */
  function postJson(url, data) {
    var body = Object.keys(data).map(function (k) {
      return encodeURIComponent(k) + '=' + encodeURIComponent(data[k]);
    }).join('&');
    return fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: body,
    }).then(function (r) { return r.json(); }).then(function (j) {
      if (j && j.ok) return { ok: true, data: j };
      // Hydro 的错误把具体提示放在 error.params[0]，error.message 只是错误名
      var e = j && j.error;
      return { ok: false, message: (e && ((e.params && e.params[0]) || e.message || e.name)) || '请求失败' };
    }).catch(function () { return { ok: false, message: '网络错误,请稍后重试' }; });
  }

  /* ---------- 1. 全站用户名旁钩子 ---------- */
  var badges = null;
  var timer = null;

  function injectHooks(root) {
    if (!badges) return;
    var names = root.querySelectorAll('a.user-profile-name');
    for (var i = 0; i < names.length; i++) {
      var name = names[i];
      if (name.getAttribute('data-award-done')) continue;
      if (name.closest('.benben-item__content')) continue;
      name.setAttribute('data-award-done', '1');
      /* 规则:钩子跟随"位置"而非"用户"——凡是会渲染自定义 Tag 的位置,都给有认证等级的用户
         显示钩子(该用户自己有没有 Tag 都显示);不渲染 Tag 的位置一律不显示。
         位置由模板声明:宏/模板输出 data-tag-scope 属性
         (components/user.html 里 badge=true 时输出;犇犇列表、关注/粉丝列表自带)。
         题目上传者/比赛主持人/讨论列表/工单列表/提交记录列表等 badge=false 的位置没有该属性,
         因此自动排除,无需维护页面黑名单。 */
      var scope = name.closest('[data-tag-scope]');
      if (!scope) continue;
      var m = /user\\/(\\d+)/.exec(name.getAttribute('href') || '');
      if (!m) continue;
      var b = badges[m[1]];
      if (!b) continue;
      var span = document.createElement('span');
      span.className = 'award-hook';
      span.setAttribute('data-tooltip', '奖项认证:' + b.level + ' 级');
      span.innerHTML = HOOK_SVG(b.color);
      /* 插在最后一个徽章之后(自定义 Tag 后还有 MOD/SU 时,钩子在 MOD/SU 后面) */
      var bs = scope.querySelectorAll('.user-profile-badge');
      var ref = bs.length ? bs[bs.length - 1] : name;
      ref.insertAdjacentElement('afterend', span);
    }
  }
  function scheduleInject() {
    if (timer) return;
    timer = setTimeout(function () { timer = null; if (badges) injectHooks(document.body); }, 120);
  }
  fetch('/award/badges.json').then(function (r) { return r.json(); }).then(function (j) {
    badges = j || {};
    injectHooks(document.body);
  }).catch(function () { });
  new MutationObserver(scheduleInject).observe(document.documentElement, { childList: true, subtree: true });
  /* 兜底轮询:覆盖懒加载/前端渲染的页面(讨论、工单等),30 秒后停止 */
  var ticks = 0;
  var fallback = setInterval(function () {
    ticks++;
    if (badges) injectHooks(document.body);
    if (ticks >= 15) clearInterval(fallback);
  }, 2000);

  /* ---------- 2. 用户中心奖项卡片 ---------- */
  var cardState = null;

  function renderCard() {
    var old = document.getElementById('award-card-section');
    if (old) old.remove();
    var stat = document.querySelector('.sidebar-user-stat');
    if (!stat) return;
    var j = cardState;
    if (!j || (!j.level && !(j.records && j.records.length))) return;
    var hook = j.level > 0 ? HOOK_SVG(HOOK_COLOR(j.level), 'margin-left:-1px;margin-bottom:-3px') : '';
    var list = '';
    (j.records || []).forEach(function (r) {
      list += '<div style="display:flex;gap:6px;align-items:center;padding:3px 0;font-size:13px">'
        + '<span style="color:#888">[' + esc(r.year) + ']</span>'
        + '<span style="font-weight:500">' + esc(r.contest) + '</span>'
        + '<span style="margin-left:auto;color:#555">' + esc(r.prize) + '</span></div>';
    });
    if (!list) list = '<div style="color:#999;font-size:13px;padding:4px 0">暂无公开奖项</div>';
    var editBtn = j.canEdit
      ? '<a id="award-edit-btn" style="cursor:pointer;color:#3498db;font-size:12px;margin-left:auto" href="javascript:;">编辑</a>'
      : '';
    var section = document.createElement('div');
    section.className = 'section side';
    section.id = 'award-card-section';
    section.innerHTML = '<div class="section__body"><div id="award-card">'
      + '<div style="display:flex;align-items:center;gap:8px;font-size:14px;font-weight:600;padding-bottom:4px">'
      + '<span>奖项认证:' + (j.level || 0) + ' 级</span>' + hook + editBtn + '</div>' + list + '</div></div>';
    var statSection = stat.closest('.section.side') || stat.parentElement;
    if (statSection && statSection.parentElement) {
      statSection.parentElement.insertBefore(section, statSection.nextSibling);
    }
    var eb = section.querySelector('#award-edit-btn');
    if (eb) eb.onclick = openEditor;
  }

  function openEditor() {
    var j = cardState;
    if (!j) return;
    var modal = document.createElement('div');
    modal.id = 'award-modal';
    modal.style.cssText = 'position:fixed;top:0;left:0;right:0;bottom:0;background:rgba(0,0,0,.45);z-index:9999;display:flex;align-items:center;justify-content:center';
    var rows = '';
    (j.all || []).forEach(function (r) {
      rows += '<label style="display:flex;gap:6px;align-items:center;padding:4px 0;font-size:13px">'
        + '<input type="checkbox" class="award-hide-cb" data-id="' + esc(r._id) + '"' + (r.hidden ? ' checked' : '') + '>'
        + '<span>[' + esc(r.year) + '] ' + esc(r.contest) + ' ' + esc(r.prize) + '</span></label>';
    });
    if (!rows) rows = '<div style="color:#999;font-size:13px">还没有获奖记录</div>';
    modal.innerHTML = '<div style="background:#fff;border-radius:10px;padding:20px;width:420px;max-width:92vw;max-height:80vh;overflow:auto">'
      + '<h2 style="font-size:16px;margin:0 0 12px">奖项认证设置</h2>'
      + '<label style="display:flex;gap:8px;align-items:center;font-size:13px;margin-bottom:10px">'
      + '<input type="checkbox" id="award-hide-hook"' + (j.hideHook ? ' checked' : '') + '>'
      + '<span>隐藏用户名旁的奖项钩子</span></label>'
      + '<div style="display:flex;align-items:center;gap:8px;font-size:13px;margin:0 0 10px">'
      + '<span>绑定的洛谷账号：' + (j.luoguUid ? esc(j.luoguUid) + '。' : '未绑定。') + '</span>'
      + (j.canEdit ? '<button class="button small" id="award-luogu-bind" style="margin-left:auto;padding:3px 10px;font-size:12px;height:auto">'
          + (j.luoguUid ? '换绑' : '绑定') + '</button>' : '')
      + '</div>'
      + '<div id="award-luogu-panel" style="display:none;border:1px solid #eee;border-radius:6px;padding:10px;margin-bottom:10px">'
      + '<div style="display:flex;gap:6px;align-items:center">'
      + '<input id="award-luogu-uid" type="number" min="1" placeholder="洛谷 UID" style="flex:1;min-width:0;border:1px solid #d8d8d8;border-radius:6px;padding:5px 8px">'
      + '<button class="button small" id="award-luogu-code-btn" style="padding:3px 10px;font-size:12px;height:auto;white-space:nowrap">获取验证码</button>'
      + '</div>'
      + '<div id="award-luogu-code" style="display:none;margin-top:8px;font-size:13px">'
      + '验证码：<b id="award-luogu-code-text" style="font-family:monospace;letter-spacing:2px"></b>'
      + '<div style="color:#888;font-size:12px;margin-top:4px">请将此验证码添加于洛谷个人签名中，验证完后可以删除。</div>'
      + '</div>'
      + '<div style="display:flex;justify-content:flex-end;margin-top:8px">'
      + '<button class="button primary small" id="award-luogu-verify" style="padding:3px 10px;font-size:12px;height:auto">验证</button></div>'
      + '<div id="award-luogu-msg" style="color:#c44;font-size:12px;margin-top:6px"></div>'
      + '</div>'
      + '<div style="border-top:1px solid #eee;padding-top:10px;margin-bottom:8px;color:#888;font-size:12px">勾选表示隐藏该奖项(不会删除):</div>'
      + rows
      + '<div style="display:flex;gap:8px;justify-content:flex-end;margin-top:14px">'
      + '<button class="button" id="award-cancel">取消</button>'
      + '<button class="button primary" id="award-save">保存</button></div></div>';
    document.body.appendChild(modal);
    modal.querySelector('#award-cancel').onclick = function () { modal.remove(); };

    /* 洛谷账号绑定 / 换绑：验证码放进洛谷个人签名 → 点验证 → 立即同步奖项 */
    var luoguPanel = modal.querySelector('#award-luogu-panel');
    var luoguMsg = modal.querySelector('#award-luogu-msg');
    var luoguUidInput = modal.querySelector('#award-luogu-uid');
    var codeBtn = modal.querySelector('#award-luogu-code-btn');
    var verifyBtn = modal.querySelector('#award-luogu-verify');
    function luoguUid() { return parseInt(luoguUidInput.value, 10) || 0; }
    var bindBtn = modal.querySelector('#award-luogu-bind');
    if (bindBtn) bindBtn.onclick = function () {
      luoguPanel.style.display = luoguPanel.style.display === 'none' ? '' : 'none';
    };
    codeBtn.onclick = function () {
      var uid = luoguUid();
      if (!(uid > 0)) { luoguMsg.textContent = '请填写正确的洛谷 UID'; return; }
      luoguMsg.textContent = '';
      codeBtn.disabled = true;
      postJson('/award/luogu/code', { type: 'bind', luoguUid: uid }).then(function (r) {
        codeBtn.disabled = false;
        if (!r.ok) { luoguMsg.textContent = r.message; return; }
        modal.querySelector('#award-luogu-code-text').textContent = r.data.code;
        modal.querySelector('#award-luogu-code').style.display = '';
      });
    };
    verifyBtn.onclick = function () {
      var uid = luoguUid();
      if (!(uid > 0)) { luoguMsg.textContent = '请填写正确的洛谷 UID'; return; }
      luoguMsg.textContent = '验证中…';
      verifyBtn.disabled = true;
      postJson('/award/luogu/verify', { type: 'bind', luoguUid: uid }).then(function (r) {
        verifyBtn.disabled = false;
        if (!r.ok) { luoguMsg.textContent = r.message; return; }
        location.reload();
      });
    };

    modal.querySelector('#award-save').onclick = function () {
      var hiddenIds = [];
      modal.querySelectorAll('.award-hide-cb').forEach(function (cb) {
        if (cb.checked) hiddenIds.push(cb.getAttribute('data-id'));
      });
      post('/award/hide', {
        uid: j.uid,
        hideHook: modal.querySelector('#award-hide-hook').checked ? 1 : 0,
        hiddenIds: JSON.stringify(hiddenIds),
      }).then(function (ok) { if (ok) location.reload(); });
    };
    modal.onclick = function (e) { if (e.target === modal) modal.remove(); };
  }

  function loadCard() {
    var m = /^\\/user\\/(\\d+)/.exec(location.pathname);
    if (!m) return;
    fetch('/award/user?uid=' + m[1]).then(function (r) { return r.json(); }).then(function (j) {
      if (!j || j.error) return;
      cardState = j;
      renderCard();
    }).catch(function () { });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', loadCard);
  else loadCard();
})();
`;

/**
 * AWARD_JS 的内容指纹,作为 URL 上的 `?v=` 与响应的 ETag。
 *
 * ★★ 2026-10-16 为什么必须有这个 ★★
 * 原来是写死的 `?v=3`(见 templates/layout/basic.html),配合响应头
 * `Cache-Control: no-cache`。单看源站没问题 —— 实测源站直连确实回 no-cache。
 * 但这个站前面挂了 Cloudflare,而 CF 的 **Browser Cache TTL** 会按**静态扩展名**
 * 把源站的头覆写掉:`.js` 在白名单里,于是浏览器实际收到的是
 * `Cache-Control: max-age=14400`(+ CF 自己补的 Last-Modified),
 * 浏览器 4 小时内**根本不会回源校验**。
 * 正反两个例子(同一插件、同一个时刻):
 *   GET /award/award.js     → 源站 no-cache,过 CF 变 max-age=14400  ← 被覆写
 *   GET /award/badges.json  → 源站 no-cache,过 CF 还是 no-cache    ← 原样透传
 * 两者只差"扩展名在不在 CF 的静态白名单里"。cf-cache-status 始终是 MISS,
 * 所以这不是"CF 边缘缓存了旧文件",而是"CF 告诉浏览器可以缓存 4 小时"。
 * 后果:改了 AWARD_JS 而忘了给 `?v=` +1,已访问过的用户就会长时间看到旧脚本 ——
 * 表现就是用户反馈的"Ctrl+R 在讨论区看不到用户名右侧的奖项钩子,只有
 * Ctrl+Shift+R 才能看到"。
 *
 * ⇒ 改成**内容哈希**:URL 本身就是缓存键,脚本一变 URL 就变,
 *   不依赖缓存配置,也没有"记得 +1"这个人工环节。
 * 用 sha1 而不是 Date.now():重启 Hydro 不该让所有访客重新下一次。
 */
const AWARD_VER = createHash('sha1').update(AWARD_JS).digest('hex').slice(0, 12);
const AWARD_URL = `/award/award.js?v=${AWARD_VER}`;

class AwardJsHandler extends Handler {
    async get() {
        this.response.type = 'application/javascript';
        /* URL 是内容寻址的(?v=内容哈希),所以可以放心长缓存 —— 内容真变了 URL 也变了。
           这里**不能**沿用 no-cache:那样每次页面加载都要重下 ~9KB,而它已经被
           CF 覆写成 max-age=14400 了,写 no-cache 只会让"尊重现有头"的配置下更慢。 */
        this.response.addHeader('Cache-Control', 'public, max-age=604800');
        this.response.addHeader('ETag', `"${AWARD_VER}"`);
        this.response.body = AWARD_JS;
    }
}

class RewardManageHandler extends Handler {
    async get() {
        this.response.addHeader('Cache-Control', 'no-cache');
        if (!isRoot(this.user)) throw new ForbiddenError('仅 root 可访问');
        const settings = await settingColl.find({}).toArray();
        const recordAgg = await recordColl.aggregate([
            { $group: { _id: '$uid', c: { $sum: 1 } } },
        ]).toArray();
        const uids = [...new Set([...settings.map((s) => s.uid), ...recordAgg.map((r) => r._id)])];
        const udict = uids.length ? await UserModel.getList('system', uids) : {};
        const nRecords: Record<number, number> = {};
        recordAgg.forEach((r) => { nRecords[r._id] = r.c; });
        const users = uids.map((uid) => {
            const s = settings.find((i) => i.uid === uid);
            const lv = (s && s.level) || 0;
            return {
                uid,
                uname: (udict[uid] && udict[uid].uname) || String(uid),
                level: lv,
                color: hookColor(lv),
                hideHook: !!(s && s.hideHook),
                nRecords: nRecords[uid] || 0,
            };
        }).sort((a, b) => a.uid - b.uid);
        this.response.body = { users };
        this.response.template = 'reward.html';
    }
}

class RewardRecordsHandler extends Handler {
    async get() {
        this.response.addHeader('Cache-Control', 'no-cache');
        if (!isRoot(this.user)) throw new ForbiddenError('仅 root 可访问');
        const uid = parseInt(String(this.args.uid), 10) || 0;
        if (!uid) throw new ForbiddenError('无效的用户');
        const records = await recordColl.find({ uid }).sort({ year: -1, createAt: -1 }).toArray();
        this.response.body = { uid, records };
    }
}

class RewardSettingSaveHandler extends Handler {
    async post() {
        if (!isRoot(this.user)) throw new ForbiddenError('仅 root 可操作');
        const uid = parseInt(String(this.args.uid), 10) || 0;
        const level = parseInt(String(this.args.level), 10) || 0;
        if (!uid) throw new ForbiddenError('无效的用户');
        if (level < 0 || level > 10) throw new ForbiddenError('等级范围 0-10');
        // 管理员手动设定后，自动同步不再改动该用户的等级
        await settingColl.updateOne(
            { uid },
            { $set: { level, levelManual: true, autoLevel: false } },
            { upsert: true },
        );
        this.response.body = { ok: 1 };
    }
}

class RewardRecordSaveHandler extends Handler {
    async post() {
        if (!isRoot(this.user)) throw new ForbiddenError('仅 root 可操作');
        const uid = parseInt(String(this.args.uid), 10) || 0;
        const year = parseInt(String(this.args.year), 10) || new Date().getFullYear();
        const contest = String(this.args.contest || '').trim();
        const prize = String(this.args.prize || '').trim();
        const hidden = String(this.args.hidden) === '1';
        if (!uid) throw new ForbiddenError('无效的用户');
        if (!contest || !prize) throw new ForbiddenError('项目和奖项不能为空');
        const _id = String(this.args._id || '') || nanoid();
        const existing = await recordColl.findOne({ _id });
        if (existing) {
            await recordColl.updateOne({ _id }, { $set: { uid, year, contest, prize, hidden } });
        } else {
            await recordColl.insertOne({ _id, uid, year, contest, prize, hidden, createAt: new Date() });
        }
        this.response.body = { ok: 1 };
    }
}

class RewardRecordDeleteHandler extends Handler {
    async post() {
        if (!isRoot(this.user)) throw new ForbiddenError('仅 root 可操作');
        const _id = String(this.args._id || '');
        if (!_id) throw new ForbiddenError('无效的记录');
        await recordColl.deleteOne({ _id });
        this.response.body = { ok: 1 };
    }
}

class AwardBadgesHandler extends Handler {
    async get() {
        this.response.addHeader('Cache-Control', 'no-cache');
        const settings = await settingColl.find({}).toArray();
        const map: Record<string, any> = {};
        // 仅返回:有认证等级且未隐藏钩子的用户。
        // 是否显示钩子由前端判断——只有该用户名旁实际渲染了自定义 Tag 才注入。
        settings.forEach((s) => {
            if (s.hideHook || !(s.level > 0)) return;
            map[s.uid] = { level: s.level, color: hookColor(s.level) };
        });
        this.response.body = map;
    }
}

class AwardUserHandler extends Handler {
    async get() {
        this.response.addHeader('Cache-Control', 'no-cache');
        const uid = parseInt(String(this.args.uid), 10) || this.user._id;
        if (!uid) throw new ForbiddenError('无效的用户');
        const setting = await settingColl.findOne({ uid });
        const level = (setting && setting.level) || 0;
        const hideHook = !!(setting && setting.hideHook);
        const all = await recordColl.find({ uid }).sort({ year: -1, createAt: -1 }).toArray();
        const canEdit = this.user._id === uid || isRoot(this.user);
        const bind = await bindColl.findOne({ _id: uid });
        this.response.body = {
            uid, level, hideHook, canEdit,
            luoguUid: bind ? bind.luoguUid : 0,
            records: all.filter((r) => !r.hidden),
            all: canEdit ? all : [],
        };
    }
}

class AwardHideHandler extends Handler {
    async post() {
        if (!this.user._id) throw new ForbiddenError('请先登录');
        const uid = parseInt(String(this.args.uid), 10) || this.user._id;
        if (uid !== this.user._id && !isRoot(this.user)) throw new ForbiddenError('无权限');
        const hideHook = String(this.args.hideHook) === '1';
        await settingColl.updateOne({ uid }, { $set: { hideHook } }, { upsert: true });
        let hiddenIds: string[] = [];
        try {
            hiddenIds = JSON.parse(String(this.args.hiddenIds || '[]'));
        } catch (e) {
            hiddenIds = [];
        }
        await recordColl.updateMany({ uid, _id: { $in: hiddenIds } }, { $set: { hidden: true } });
        await recordColl.updateMany({ uid, _id: { $nin: hiddenIds } }, { $set: { hidden: false } });
        this.response.body = { ok: 1 };
    }
}

/* ==================== 洛谷绑定 / 注册 / 同步接口 ==================== */

function luoguType(raw: any): 'bind' | 'register' {
    return String(raw || '') === 'register' ? 'register' : 'bind';
}

function luoguUidOf(raw: any): number {
    return parseInt(String(raw || ''), 10) || 0;
}

class AwardLuoguCodeHandler extends Handler {
    async post() {
        const type = luoguType(this.args.type);
        const luoguUid = luoguUidOf(this.args.luoguUid);
        if (!(luoguUid > 0)) throw new ForbiddenError('请填写正确的洛谷 UID');
        let key: string;
        if (type === 'bind') {
            if (!this.user._id) throw new ForbiddenError('请先登录');
            key = `u:${this.user._id}`;
        } else {
            if (!luoguRegisterEnabled()) throw new ForbiddenError('洛谷注册已关闭');
            const mail = `${luoguUid}@luogu.com.cn`;
            if (await bindColl.findOne({ luoguUid }) || await UserModel.getByEmail('system', mail)) {
                throw new ForbiddenError('该洛谷账号已被注册');
            }
            // 每 IP / 同一洛谷 UID，6 小时内各只能发起一次
            await this.limitRate('award_luogu_reg_ip', REG_WINDOW, 1, this.request.ip);
            await this.limitRate('award_luogu_reg_uid', REG_WINDOW, 1, String(luoguUid));
            key = `ip:${this.request.ip}`;
        }
        const r = await issueCode(type, key, luoguUid);
        if (r.error) throw new ForbiddenError(r.error);
        this.response.body = { ok: 1, code: r.code, expireAt: r.expireAt };
    }
}

class AwardLuoguVerifyHandler extends Handler {
    async post() {
        const type = luoguType(this.args.type);
        const luoguUid = luoguUidOf(this.args.luoguUid);
        if (!(luoguUid > 0)) throw new ForbiddenError('请填写正确的洛谷 UID');
        if (type === 'bind' && !this.user._id) throw new ForbiddenError('请先登录');
        if (type === 'register' && !luoguRegisterEnabled()) throw new ForbiddenError('洛谷注册已关闭');

        const key = type === 'bind' ? `u:${this.user._id}` : `ip:${this.request.ip}`;
        const v = await verifySlogan(type, key, luoguUid);
        if (!v.ok) throw new ForbiddenError(v.error || '验证失败');
        const name = String(v.luogu.name || '');

        if (type === 'bind') {
            const b = await saveBind(this.user._id, luoguUid, name);
            if (!b.ok) throw new ForbiddenError(b.error || '绑定失败');
            await syncOne(this.user._id, luoguUid); // 绑定/换绑成功后立即同步一次
            this.response.body = { ok: 1, luoguUid };
            return;
        }

        const mail = `${luoguUid}@luogu.com.cn`;
        if (await bindColl.findOne({ luoguUid }) || await UserModel.getByEmail('system', mail)) {
            throw new ForbiddenError('该洛谷账号已被注册');
        }
        // 用户名：洛谷昵称合法且未被占用才预填，否则留空由用户自己填写
        let username = '';
        if (name && Types.Username[1](name)) {
            const dup = await UserModel.getByUname('system', name);
            if (!dup) username = name;
        }
        // 复用 Hydro 原生注册 token，跳到 /register/:code 第二步（会自动登录）
        const [code] = await TokenModel.add(
            TokenModel.TYPE_REGISTRATION, 3600,
            {
                mail, username,
                identity: { provider: 'mail', platform: 'luogu', id: String(luoguUid) },
                redirect: '/',
            },
        );
        await pendingColl.updateOne(
            { _id: mail },
            { $set: { luoguUid, name, createAt: new Date() } },
            { upsert: true },
        );
        this.response.body = { ok: 1, redirect: `/register/${code}` };
    }
}

class RewardLuoguSyncAllHandler extends Handler {
    async post() {
        if (!isRoot(this.user)) throw new ForbiddenError('仅 root 可操作');
        this.response.body = { ok: 1, ...(await syncAll()) };
    }
}

export async function apply(ctx: Context) {
    ctx.Route('reward_manage', '/reward', RewardManageHandler);
    ctx.Route('reward_records', '/reward/records', RewardRecordsHandler);
    ctx.Route('reward_setting_save', '/reward/setting/save', RewardSettingSaveHandler);
    ctx.Route('reward_record_save', '/reward/record/save', RewardRecordSaveHandler);
    ctx.Route('reward_record_delete', '/reward/record/delete', RewardRecordDeleteHandler);
    ctx.Route('award_badges', '/award/badges.json', AwardBadgesHandler);
    ctx.Route('award_user', '/award/user', AwardUserHandler);
    ctx.Route('award_hide', '/award/hide', AwardHideHandler);
    ctx.Route('award_js', '/award/award.js', AwardJsHandler);
    await db.ensureIndexes(settingColl, { name: 'uid', key: { uid: 1 }, unique: true });
    await db.ensureIndexes(recordColl, { name: 'uid', key: { uid: 1 } });

    ctx.Route('award_luogu_code', '/award/luogu/code', AwardLuoguCodeHandler);
    ctx.Route('award_luogu_verify', '/award/luogu/verify', AwardLuoguVerifyHandler);
    ctx.Route('reward_luogu_sync_all', '/reward/luogu/sync-all', RewardLuoguSyncAllHandler);
    // 唯一索引兜底：一个洛谷 UID 不能绑定多个 OJ 账号
    await db.ensureIndexes(bindColl, { name: 'luogu_uid', key: { luoguUid: 1 }, unique: true });
    await db.ensureIndexes(codeColl, { name: 'type_key_time', key: { type: 1, key: 1, createAt: -1 } });

    /* 系统设置 → award.luoguRegister：洛谷注册开关 */
    ctx.inject(['setting'], (c: any) => {
        c.setting.SystemSetting(Schema.object({
            award: Schema.object({
                luoguRegister: Schema.boolean().default(true)
                    .description('启用洛谷账号注册（关闭后 /register 不显示洛谷注册入口）'),
            }),
        }));
    });

    /* 洛谷注册：原生 /register/:code 提交后会自动登录并触发 auth/login，
       在这里按邮箱找到待处理记录，完成绑定 + 首次同步（不阻塞登录）。 */
    ctx.on('auth/login', (handler: any, udoc: any) => {
        if (!udoc || !udoc.mail) return;
        (async () => {
            const p = await pendingColl.findOne({ _id: udoc.mail });
            if (!p) return;
            try {
                await saveBind(udoc._id, p.luoguUid, p.name);
                await syncOne(udoc._id, p.luoguUid);
                await pendingColl.deleteOne({ _id: udoc.mail });
            } catch (e) {
                console.error('[hydro-award] 洛谷注册后绑定/同步失败:', e);
            }
        })();
    });

    /* 每年 1/15、3/15、6/15、9/15、12/15 的北京时间零点全量同步 */
    let lastSyncDay = '';
    setInterval(() => {
        const bj = new Date(Date.now() + 8 * 3600 * 1000);
        const m = bj.getUTCMonth() + 1;
        const d = bj.getUTCDate();
        if (bj.getUTCHours() !== 0 || bj.getUTCMinutes() !== 0) return;
        if (!SYNC_DATES.some(([mm, dd]) => mm === m && dd === d)) return;
        const day = `${bj.getUTCFullYear()}-${m}-${d}`;
        if (lastSyncDay === day) return;
        lastSyncDay = day;
        syncAll().catch((e) => console.error('[hydro-award] 定时同步失败:', e));
    }, 60 * 1000);

    /* 上线后对所有已绑定用户立即同步一次 */
    setTimeout(() => {
        syncAll().catch((e) => console.error('[hydro-award] 启动同步失败:', e));
    }, 30 * 1000);

    /* ★ 全站引入前端脚本。
     *
     * 原来是**整份覆盖**官方 `templates/layout/basic.html`,只为了在末尾加一行
     * `<script src="/award/award.js?v=3">`。两个问题:
     *   ① 覆盖官方 layout 是个维护地雷 —— ui-default 一升级,这份副本就落后了,
     *      而且不会有任何报错,只会莫名其妙少东西(这次核对过:它当前与 4.58.4
     *      逐字节一致,只多了那两行,所以现在换掉零风险);
     *   ② `?v=3` 写死,配上 Cloudflare 的覆写(见上面 AWARD_VER 的注释),
     *      改了脚本忘了 +1 就会有一批用户长时间看不到新脚本。
     *
     * 改成服务器层注入 + 内容哈希版本号 —— 和 Sidebar 插件同一套写法
     * (`server.addServerLayer`,在 `</body>` 前插)。这样
     * `templates/layout/basic.html` 可以整个删掉,回到官方模板。
     *
     * ⚠ 注入点必须在 `</body>` 之前。脚本自己有 `document.readyState === 'loading'`
     *   判断 + DOMContentLoaded 兜底,所以放在 body 末尾是安全的。 */
    ctx.inject(['server'], ({ server }: any) => {
        server.addServerLayer('hydro-award', async (c: any, next: any) => {
            await next();
            if (typeof c.body !== 'string') return;
            const type = `${c.response?.type || ''}`;
            if (type && !type.includes('html')) return;
            if (!c.body.includes('</body>')) return;
            // 系统设置关闭洛谷注册时，移除注册页的洛谷区块（后端接口同样会拦截）
            const hideTag = luoguRegisterEnabled() ? ''
                : '<script>(function(){var e=document.getElementById("award-luogu-register");if(e)e.remove();})();</script>';
            const tag = hideTag + `<script src="${AWARD_URL}"></script>`;
            const i = c.body.lastIndexOf('</body>');
            c.body = c.body.slice(0, i) + tag + c.body.slice(i);
        });
    });
}
