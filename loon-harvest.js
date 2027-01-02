/**
 * loon-harvest.js —— Loon 凭证采集器（手机 App → 青龙）
 * ============================================================
 * v1.17.10 ｜ 2027-01-02 ｜ Mesh/Funnel 自适应竞速（谁先返回令牌就用谁）+ 请求级双通道回落
 *      1.17.10（20:0x 复测：网络变差后反转，Mesh 4x 21.9s 0/4、Funnel 4x 8.0s 3/4）：
 *              两条通道快慢随移动网络波动，静态排序必然有时选错。
 *              现在 LAN 不通时并行竞速 Mesh 与 Funnel（各 8s），先拿到 token 的锁定为当前面板；
 *              请求级 qlTry 仍保留 LAN/Mesh/Funnel 三候选回落，任一通道抖动自动切另一条。
 * v1.17.9 ｜ 2027-01-02 ｜ 实测手机侧 Mesh 2.1s vs Funnel 10.0s（6 并发窄查）→ 恢复 Mesh 首选，Funnel 仅兜底
 *      1.17.9（speed-probe 实测）：
 *              单请求：Mesh 0.9~1.2s；Funnel 冷连 2.4~4.8s、复用 0.35s。
 *              6 并发窄查（真实采集形态）：Mesh 2.14s vs Funnel 10.02s（每次并发都要新 TLS 握手）。
 *              故把 Funnel 从首选降为最后兜底：LAN → tailnet Mesh → Funnel。
 * v1.17.8 ｜ 2027-01-02 ｜ 外网首选 Funnel HTTPS 直连边缘（令牌头）+ LAN/tailnet 三级回落
 *      1.17.8（方案 B）：
 *              ① CFG.panel 可配 Funnel HTTPS（https://dsh-web.tailb41310.ts.net:8443/qlrelay），
 *                 请求带 X-QL-Relay-Token（从 $argument.relay 读，不写死在公开脚本）；
 *              ② 三级面板：panel2 家里 LAN（noNode）→ panel Funnel HTTPS（noNode）→ panel3 tailnet（node）；
 *                 按可用性自动选面板并锁定，Funnel 异常自动退原 tailnet。
 * v1.17.7 ｜ 2027-01-02 ｜ /open/envs 改窄查询（?search=），外网 DERP 中继流量减少 90%+
 *      1.17.7（外网 Tailscale 实测 via DERP(sfo) 994ms、无直连；全量 /open/envs 39 个变量几十 KB 要 6~8s）：
 *              ① getEnvs 支持 search 参数；新增 getEnvsNarrow(tok, names) 并行按变量名窄查并合并；
 *              ② 主流程与回读均走窄查，单次响应从几十 KB 降到 ~1KB，整体耗时大幅下降。
 * v1.17.6 ｜ 2027-01-02 ｜ 请求超时也切换候选/DIRECT（每候选独立计时，不再一次 15s 直接判失败）
 *      1.17.6（18:52 另一条日志 `fail | 请求超时 15000ms`）：
 *              Tailscale-Home 卡住时 http() 的全局 15s 定时器直接 reject，没有换节点/直连机会。
 *              现改为每个候选独立计时（首轮 15s、后续 10s、DIRECT 8s），超时即换下一个候选。
 * v1.17.5 ｜ 2027-01-02 ｜ 「所有节点候选都失败」→ 解锁 NODE_LOCK 并追加一次 DIRECT 直连；putEnv 重试 3 次
 *      1.17.5（18:52 perf.m.jd.com 请求报 `网络失败; 所有节点候选都失败`）：
 *              配置只配了单节点 node=Tailscale-Home，节点瞬断时 NODE_LOCK 锁死该节点，
 *              所有候选都失败且不会再试 DIRECT。现在耗尽候选后清 NODE_LOCK 并补直连 1 次；
 *              putEnv 重试次数 2 → 3（间隔 1.2s），覆盖几秒级隧道抖动。
 * v1.17.4 ｜ 2027-01-02 ｜ 回读异常一律降级为 warn（PUT 已 200 就不判 fail）+ getEnvs/putEnv 瞬断重试
 *      1.17.4（继续「老提示失败」）：
 *              ① 回读校验整段包 softVerify()：任何异常只打 verify-warn，不进 fail 分支、不吞 cron 触发；
 *              ② getEnvs / putEnv 遇 200{} / 5xx / 网络瞬断自动重试 1 次（800ms）；
 *              ③ 与 1.17.3 的「核心凭证仍在」容差校验叠加，彻底消除并发回读误报。
 * v1.17.3 ｜ 2027-01-02 ｜ 并发写 JD_COOKIE 时回读误判 fail → 回读改「核心凭证仍在」容差校验
 *      1.17.3（16:28 截图反复报 `fail | 回读校验失败: JD_COOKIE`）：
 *              京东 App 一秒内并发 5~7 个请求触发 harvest，多个实例互写 JD_COOKIE，
 *              回读整串全等必然误判。现在只要本轮写入的 pt_key 在回读的同 pin 行里
 *              （其它号/设备指纹被并发更新不算失败）就判通过，并打 verify-merge 日志。
 * v1.17.2 ｜ 2027-01-01 ｜ 手机在外 tailnet 慢（/open/envs 6~8s/次）→ 耗时长了跳过回读校验，避免整轮超时
 *      1.17.2（22:44 实测：手机不在家，LAN 不通；tailnet 取 envs 一次 6~8s，写+回读两趟就超 30s）：
 *              ① 回读校验加时间闸门：脚本已跑 >10s 就跳过回读（PUT 已返回 code=200），直接记冷却继续；
 *              ② syncJdIni 的 configs 回读同样 >12s 跳过；
 *              ③ 配置 v107 把 8 条规则 timeout 30→60 兜底。
 * v1.17.1 ｜ 2027-01-01 ｜ 青龙 API 优先走家里 LAN（panel2）再回落 tailnet，解决脚本 10s 超时
 *      1.17.1（22:2x 实测 22:24 京东请求 Script evaluate timeout）：
 *              ① getToken 先试 panel2（家里内网，noNode 直连，4s/1 次），不通再走 panel（tailnet 节点）；
 *                 成功哪个就把 CFG.panel 固定为哪个并记 ql_panel，后续请求少绕一圈；
 *              ② qlTry 双向回落（LAN↔tailnet 任一不通自动换另一个）；
 *              ③ http() 支持单请求 timeout 覆盖（LAN 探测 4s 不白等 15s）。
 * v1.17.0 ｜ 2027-01-01 ｜ 京东特价版 jskey 直写 psyduck jdUser.ini（[pin] 段 jskey=）+ 同步 JD_WSKEY + 触发任务 251
 *      1.17.0（老大：直接通过青龙写入 psyduck jdUser.ini）：
 *              ① JD_WSKEY 有新 jskey 时，除照旧写环境变量外，再 GET /open/configs/detail?path=jdUser.ini →
 *                 改 [pin] 段 jskey=（psyduck 读 jskey 不是 wskey；其它行保留）→ /open/configs/save → 回读校验；
 *              ② 默认触发任务从 180 改为 251「PsyDuck_京东JSkey刷新」（配置写 cron_jdconvert 仍覆盖）；
 *              ③ 一轮里 JD_COOKIE(172) 与 JD_WSKEY(251) 同时有变化时两个任务都会触发（原来只跑第一个）；
 *              ④ 青龙应用 2 已加 configs 权限（envs,crons,configs），配置 argument 不用改。
 * v1.16.0 ｜ 2026-12-27 ｜ 京东 CK 不再误弹「字段不全，未入库」：本包缺 uuid 只记日志，补齐后仍缺才拦+提示
 *      1.16.0（12-27 老大：京东抓到 CK 会弹一个错误提示）：
 *              根因：京东 App 把 pt_key/pt_pin 和 uuid 拆在不同请求里（12-12 起就已知），
 *              每个只带票不带 uuid 的请求都会在 pre-check 弹「京东CK 字段不全，未入库」，
 *              可 build() 随后会用同 pin 老行/设备池把 uuid 补齐并照常入库 → 纯误报。
 *              ① 本包缺字段只在日志记一行，不再弹通知；
 *              ② 闸门真正后移到 build() 补齐之后：仍缺 pt_key/pt_pin/uuid 才 return null
 *                 （以前注释说会拦、实际没拦，缺 uuid 也会写进去），并 6h/账号 提示一次；
 *              ③ _jdFields 认 pin / light_key 别名（perf/blackhole 请求只有 pin 键）。
 * v1.15.9 ｜ 2026-12-22 ｜ 值得买：只认带 sess 的请求 + 6h 写冷却 + 静默，不刷提示
 *      1.15.9（12-22 老大：值得买 App 打开抓 CK 太频繁、提示太多；签到页打不开与采集无关）：
 *              ① 值得买只有带 `sess` 的请求才写（原来 `sess || user` 都收，很多不带 sess 的
 *                 页面请求也被当成「新 cookie」反复提交 → 写完就弹「已采集 · 值得买」）；
 *              ② 值得买的写冷却单独 6 小时（smzdmCooldown），与其它平台 30 分钟分开；
 *              ③ 值得买成功通知默认静默（notify_ok 仍可覆盖：=1 12h 一条、=2 每次都弹）；
 *              ④ 值得买只接受请求里同时有 sess 且键数 ≥ 8 的包（太碎的请求不写）；
 *              ⑤ 六小时冷却只比较内容（sess 变了才写），同内容不重复提交。
 * v1.15.8 ｜ 2026-12-15 ｜ 抓不到 uuid 时用「老值」补，不再往新票里塞别的设备的 uuid
 *      1.15.8（老大定：「uuid 抓不到用老的」）：
 *              ① 撤回 V1.15.3 的 `Object.keys(devPoolRead())[0]` 兜底 —— 设备池里**第一台**
 *                 不一定是这台机，会把 B 手机的 uuid 写进 A 手机的票 → 服务端判设备异常。
 *              ② 本机 uuid 改按证据链认，**只认同 pin 的历史值**：
 *                 本请求 > 同 pin 现有行（JD_COOKIE / WEBJD_COOKIE）> 设备池里 _pin 相同的格 > JD_DEVICE。
 *              ③ 把「这台机的老设备字段」补进票时，**只补白名单纯指纹字段**
 *                 （UA / d_brand / d_model / os_version / build / client_version / screen），
 *                 eid / wg / sdtoken / mba_muid 这类**会话票一律不跨包补**（补的是别的会话的票，风控最认这个）。
 *              ④ 同时撤掉两处「删掉别的 uuid」的清理：多台手机 / 多账号并行时那等于删掉别人的老值。
 *              ⑤ 网页票（thor）那条线也走同一套「按 pin 取老值」，原来取「池里第一格」的写法作废。
 *      1.15.7：JD_CRUMBS 改用按 pin 的 FNV 标签，只存白名单客户端元数据并定向回填；
 *              修正 H5ST 探针 functionId 解析，清理日志中的敏感值。
 *      1.15.5：修「新包把旧字段冲掉」—— 2 号 JD_COOKIE 从 67 键掉到 16 键，
 *              原因是 mergeCookie 之外还走了 serializeCookie(新包)。现在统一 mergeKeepAll：
 *              新包覆盖同名键，**旧行里有、新包没有的键全部保留**。
 *      1.15.4：① **skey 整段抓取后自己配对 pin** —— 一条 pin#jskey 常「这包只有 jskey、下包才带 pin」，
 *              现在按「本包 pin → 已有变量配对（pwdt_id/mba_muid/uuid/pin_hash）→ 设备池 → JD_DEVICE」
 *              找主人，同号归并成一行，无主纯行配对上后收编删除，不再攒重复行。
 *              ② JD_CRUMBS 辅助变量当前按 FNV 哈希标签保存白名单元数据；
 *                 补票器按账号定向读取，早期格式会随账号下次更新迁移。
 *      1.15.3：闸门日志改成「提示」措辞（原来写「本轮不写」其实照样写，误导排查）；
 *              本包只有票、没 uuid 时，按「同 pin 已有行 / 设备池」的 uuid 补齐后再判。
 *      1.15.2：**撤回 JD_DEVICE → 票 的硬回填** —— 12-13 实测 JD_DEVICE 里 2 号的 eid
 *              与 1 号一字不差（假 eid），回填只会把假指纹写进票。现在设备值只认「包里实抓到」的，
 *              存进按 uuid 的池子；JD_DEVICE 只用来认「这台机是哪个 uuid」。
 *              闸门放宽：App 票只要求 pt_key + pt_pin + uuid（缺 eid 照常入库，日志注明）。
 *      1.15.1：**设备字段池**（老大定：「某个包抓到的 CK 可能不在一起，自动拼接组合」）——
 *              一次开屏几十个请求，pt_key / uuid / eid / d_model 分散在不同包里；
 *              现在落进「按本机 uuid」的本地池，写 JD_COOKIE / WEBJD_COOKIE 时补齐缺口，
 *              并新增 LOON_JDDEV 变量（只列「有/缺」字段名，不含值）。
 *              ⚠ 池子里的字段只要求「完整」，不要求「来自同一个包」——
 *                uuid 是设备绑定、d_brand/d_model/os 本来就来自同一台机；
 *                跨手机拼会在服务端「设备指纹对不上」被识别，所以只在同一台手机上拼。
 *      1.15.0：闸门后移 —— 原来「缺字段就不 push job」，build() 里的 JD_DEVICE
 *              回填永远跑不到（死循环）。现在缺字段照常 push，build 里回填后重新过闸。
 *      1.14.9：JD_COOKIE 闸门支持从 JD_DEVICE 回查补 uuid/eid/wg ——
 *              京东 App 把票和设备指纹拆在不同请求，单请求永远凑不齐 4 项。
 *      1.14.8：JD_CKDBG 探针升级 —— 带 pt_key 的请求无条件记录（不再被 30 分钟节流
 *              吃掉），行里加 P=Y/N，保留条数 6 → 20。只为排查「App 为什么抓不到
 *              pt_key」，采集逻辑一行没改。
 *      1.14.7：JD_COOKIE 闸门把 wg 降为**可选**（JDOOOK 官方：只有 5 条线需要
 *              wg_token，其余脚本照跑）。原来卡 5 项导致缺 wg 的新票全被拦。
 *      1.14.6：JD_DEVICE 两处修（12-12 实测 JD_DEVICE 里 eid==wg 100% 相同）：
 *              ① 每行曾变成 `pin#pin#ua#…`——row 已拼 pin，joinLines 又拼一次，
 *                 导致所有字段整体后移一位、JD_COOKIE 拼进的是 pin 不是 UA；
 *              ② 撤回「wg 缺失时用 eid 顶替」的兜底，假 wg 会被京东风控识破；
 *                 同时把 JD_DEVICE 写入门槛放宽到 uuid+eid（wg 可空），
 *                 wg 的真假交给 JD_COOKIE 的 5 项闸门把关。
 *      1.14.5：JD_COOKIE 加**必需字段闸门**（对齐 jdck-xp 模块 v1.53）——
 *              pt_key / pt_pin / uuid / x-api-eid-token / wg-sdk-token 缺任一就不写库，
 *              改推一条提示（6h 去重）。理由：京东风控对缺 eid/uuid/wg 的票判「Cookie 已失效」，
 *              写进青龙只会让脚本白跑、还把好票冲掉。CFG_VER 不变（没动域名/参数结构）。
 *      1.14.4：网页域（www/passport）在 JD_CKDBG 里也记录键名（原来只在带 wskey 时记），
 *              用来判断 thor 抓不到是「Cookie 被截断」还是「请求本来就不带 thor」。
 *      1.14.3：修版本号标注——`CFG.version` 常量原来写死为 harvest-1.13.2，
 *              导致日志永远显示旧版本号（12-09 排查被误导一次）。现改由 FILE_VER 单点维护。
 *      1.14.2：网页域（www/passport.jd.com）加诊断日志——打印实际键名与 thor 长度，
 *              用来定位 thor 未写入 WEBJD_COOKIE 的原因。采集逻辑未变。
 *      1.14.1：网页域（www/passport.jd.com）隔离——只写 WEBJD_COOKIE，
 *              不再把网页版 pt_key 写进 JD_COOKIE（今天实测它会冲掉手机 App 的 app_open 票）。
 *      1.14.0：新增网页版京东登录态 thor → WEBJD_COOKIE。
 *              提交评价接口只认网页 thor，手机 App 的 pt_key 用不了
 *              （JDOOK jd_pingjia.py 明确要求 WEBJD_COOKIE）。
 *              配置需同步加 www.jd.com / passport.jd.com 到 MITM（cfgv 8）。
 *      1.13.4：修 pin 配对配不上 → 新 jskey 写不进 JD_WSKEY
 *              根因：keys 首位是 unionwsws（设备指纹，同一台手机两个号完全相同）
 *                    → 命中 2 个 → 整轮 return '' → upsertWskeyLine 走无 pin 分支丢数据。
 *              改为 ['pt_pin','pwdt_id','mba_muid','uuid','unionwsws']，唯一性强的优先；
 *              命中多个时打日志继续试下一个键，不再整轮放弃。
 *      1.13.3：JD_WSKEY 采集去掉「有 pt_key 就不采」的限制（`cron: ptKey ? 0` → 始终采）。
 *              极速版常在同一请求里带 pt_key + wskey，旧逻辑会把新 jskey 直接丢掉
 *              （12-08 17:45 / 18:08 两次实测都这样丢的）。CFG_VER 不变（没动域名/参数结构）。
 *      1.13.2：CFG_VER 6 → 7，与配置 cfgv=7 对齐（v33/v34 改过域名清单，当时漏了 +1；
 *              附143 定过「cfgv 必须 == CFG_VER，不是越大越好」）。逻辑无改动。
 *      1.13.1：中文 pin 放行（%E9%9B%B6… 这种百分号编码昵称，原来被 validPin 整号挡掉）；
 *              冷却改「按签名分槽」（A→B→A 交替不再把 A 的冷却冲掉）；
 *              顺手修了冷却签名把诊断探针算进去（探针会自我节流，导致同一请求第二次
 *              sig 就变，冷却从未命中过 —— 实测 A→A 也放行）。
 *      1.13：借鉴京东 QX 抓包套件的「全文扫描」——设备指纹/定位字段不只在 header 和 URL，
 *            POST 表单、JSON body、Referer 深链里也有；现在 URL+Referer+body 一起扫
 *            （key=value 与 "key":"value" 两种形态），header 仍优先。
 *            新增 eid/wg 形态校验，挡住 base64/乱码当 token 写进 JD_DEVICE。
 *      1.12：默认不再触发 180（wskey→CK 换不出来，白跑还发 ❌）；要恢复配置加 &cron_jdconvert=180。
 *            172（补指纹）照旧触发。
 *      1.11：成功通知默认全静默（只报新账号）；notify_ok=1 → 同一平台 12h 一条、=2 → 每次都弹。
 *            去掉「采到 JD_WSKEY 必弹」的后门 —— 京东 CK/jskey 轮换太频，老大嫌提醒多。
 *      1.9.1：同一 cron 加 10 分钟触发闸门（特价版并发曾 16 秒触发 180 共 17 次）
 *      1.9：主面板取票返回 200 但无 token（tailnet 节点假成功）时，自动改走 panel2（LAN，DIRECT）
 *      1.8：特价版只带 wskey/pin_hash 时，按 JD_COOKIE 的 unionwsws/pwdt_id 同值或 pin_hash 配对 pin，写 pin#jskey
 *      1.7：特价版纯 wskey 也收（写纯行，180 自己解析 pin）
 *      1.6：回读校验只校验真凭证，JD_CKDBG/JD_HEADERS/LOON_DBG 诊断探针不再误判整轮失败
 *
 * 为什么叫 harvest：这一个脚本把**所有只能在手机上拿到**的凭证
 * 统一采集、统一推青龙。以后哪个脚本缺东西，只改下面 PLATFORMS 表 + 加一个
 * handler 函数，不用再新建文件、不用再改 Loon 配置（hosts 已全列好）。
 *
 * ── 现在能采的 ──────────────────────────────────────────────
 *   京东      JD_COOKIE / JD_WSKEY     pt_key·light_key·pt_pin·wskey
 *   淘宝闪购  TB_LUCKYSTAR_ACCOUNTS    cookie（unb 做标识）
 *             MD_UMT                   ★ x-umt 设备头（幸运星领奖必须）
 *   闲鱼      XIANYU_COOKIE            cookie（unb 做标识）
 *   联通      chinaUnicomCookie        token + appId + 手机号
 *   值得买    SMZDM_COOKIE             cookie
 *   京东定位  JD_LOCATION              area/lng/lat/tttparams（守护豆田）
 *   快递小哥  KDXG_UNIONID             微信 unionId（lanlv-key）
 *
 * ── 采不到的（别指望这个脚本）────────────────────────────────
 *   电信 / 高德 / 移动话费 / 移动云盘 —— 这些是「手机号+服务密码」登录，
 *   不是 cookie，抓不到。继续走 ActivityHub 面板登录。
 *
 * ── 设计原则 ────────────────────────────────────────────────
 *   ① 每个平台独立 try/catch，一个挂了不影响别的
 *   ② 只写**有变化**的变量，没变就不碰（省请求、少风控）
 *   ③ 写完一律回读校验，不信「保存成功」
 *   ④ 合并策略：凭证键覆盖、指纹键保留（京东那个 38 键的教训）
 *   ⑤ 同一身份 30 分钟冷却，防刷
 *
 * ============================================================
 * Loon 配置
 * ============================================================
 * 规则和 MITM 的具体写法**不在这里重复** —— 配套的 loon-harvest-订阅版.conf
 * 才是唯一准的版本（这里抄一份早晚会不同步）。
 *
 * 各平台要留意的点：
 *   京东       requires-body=false
 *   淘宝       requires-body=false
 *   闲鱼       requires-body=false
 *   联通       requires-body=**true**   ← appId 在 POST 表单体里，false 拿不到
 *   值得买     requires-body=false
 *   全部 5 条都要带 argument=（凭据），否则鉴权失败
 */

/*
 * ── 凭据从 Loon 的脚本参数读，不写死在文件里 ──────────────────────
 * 这样本文件可以放到公开仓库/订阅，谁看到都无所谓。
 * 凭据写在你自己的 Loon 配置 [Script] 规则的 argument= 里：
 *
 *   argument=panel=http://你的青龙服务器IP:5711&cid=你的client_id&[R2A_你的secret前8位...]
 *
 * 也支持 JSON：argument={"panel":"...","cid":"...","secret":"..."}
 * 没配的话取票会失败，通知里会明确提示「没配 cid/secret」。
 */
function readArgument() {
  let raw = '';
  try { raw = (typeof $argument !== 'undefined' && $argument) ? String($argument) : ''; } catch (e) { raw = ''; }
  const out = {};
  const s = String(raw || '').trim();
  if (!s) return out;
  if (s.charAt(0) === '{') {
    try {
      const j = JSON.parse(s);
      Object.keys(j || {}).forEach(function (k) { out[k] = j[k]; });
      return out;
    } catch (e) { return out; }
  }
  s.split('&').forEach(function (kv) {
    const i = kv.indexOf('=');
    if (i > 0) {
      const k = kv.slice(0, i).trim();
      let v = kv.slice(i + 1).trim();
      try { v = decodeURIComponent(v); } catch (e) { /* keep */ }
      if (k) out[k] = v;
    }
  });
  return out;
}

const ARG = readArgument();
/* Loon TF：脚本 HTTP 默认走 DIRECT，到不了 tailnet IP。
   配置参数传 node=Tailscale-Home 时，青龙 API 请求显式走该节点（与旧 jd_qinglong_loon.js 一致）。 */
/* Loon TF 节点候选：配置用分号分隔多个名字，逐个试到可用为止；空串=不带 node(全局/规则)。
   例：node=Tailscale-Home;Tailscale;global;   最后留空表示兜底不带 node。 */
const NODE_LIST = String(ARG.node || ARG.NODE || '').split(';').map(function(x){return String(x||'').trim();});
if (!NODE_LIST.length) NODE_LIST.push('');
let NODE_LOCK = null;  // 命中后锁定，后续请求直接用

/* 家庭 Wi-Fi 白名单：只有这些 SSID 才执行采集；未配置时保持原行为。
 * 配置方式：在 Loon 的 script(...) 参数里加 &home_ssid=家里WiFi名
 * 多个 SSID 用英文逗号分隔；YOUR_HOME_SSID 是占位符，视为未配置。 */
const HOME_SSIDS = String(ARG.home_ssid || ARG.homeSsid || '')
  .split(',').map(function (s) { return s.trim(); })
  .filter(function (s) { return s && s !== 'YOUR_HOME_SSID'; });

function currentSsid() {
  try {
    if (typeof $config === 'undefined' || !$config || !$config.getConfig) return '';
    var c = JSON.parse($config.getConfig() || '{}');
    return String(c.ssid || '');
  } catch (e) { return ''; }
}

/* ★ 2026-12-09：版本常量改成从文件头常量同步，避免「头写 1.14.2、日志打 1.13.2」的误会。
   以后只改上面 FILE_VER 一处即可。 */
const FILE_VER = '1.17.10';
const CFG = {
  version: 'harvest-' + FILE_VER,

  /* 青龙面板 —— 手机要和服务器同一局域网（京东 Mesh 后面也能通，走 NAT） */
  panel: ARG.panel || ARG.PANEL || '',
  panel2: ARG.panel2 || ARG.PANEL2 || '',   /* 家里 LAN —— 不把服务器地址写死在公开代码里 */
  panel3: ARG.panel3 || ARG.PANEL3 || '',   /* 1.17.8 兜底：原 tailnet IP 面板（走 node） */
  relay: ARG.relay || ARG.RELAY || '',      /* 1.17.8 Funnel 代理令牌（只放本机配置 argument） */
  funnel: ARG.funnel || ARG.FUNNEL || (String(ARG.panel || ARG.PANEL || '').indexOf('https://') === 0
          ? String(ARG.panel || ARG.PANEL || '') : ''),
  clientId: ARG.cid || ARG.clientId || ARG.CID || '',
  clientSecret: ARG.secret || ARG.clientSecret || ARG.SECRET || '',

  /* 触发哪个青龙任务（0 = 不触发） */
  cron: {
    jdSync: 172,     // 京东Cookie同步（补指纹）
    /* 2026-11-30 老大定「更彻底」：wskey→CK 早就换不出来（jd-cphdeveloper-m 全 no access），
       180 每跑一次白烧 7 秒、还可能发 ❌。默认不再触发（0）。
       要恢复：配置 argument 加 &cron_jdconvert=180。 */
    /* 2027-01-01 v1.17.0：装了 PsyDuck 后 jskey 由 251「PsyDuck_京东JSkey刷新」换 CK（旧 180 已停用）；
       配置里显式写 cron_jdconvert=xxx 仍以配置为准。 */
    jdConvert: (function () { var n = parseInt(ARG.cron_jdconvert, 10); return isNaN(n) ? 251 : n; })(),
  },

  /* ★ 2026-11-10 v6：设备指纹的「配置兜底」。
     抓包能拿到就用抓到的（新鲜），拿不到就用这里写的（一劳永逸，不用每次重抓）。
     由 .lcf 的 argument 传进来：jduuid / jdeid / jdbrand / jdmodel / jdos / jdbuild / jdclient
     UA 不传，脚本用上面几个字段自动拼成 jdapp; 格式。 */
  jdDev: {
    uuid:   String(ARG.jduuid   || ARG.JDUUID   || '').trim(),
    eid:    String(ARG.jdeid    || ARG.JDEID    || '').trim(),
    wg:     String(ARG.jdwg     || ARG.JDWG     || '').trim(),
    brand:  String(ARG.jdbrand  || ARG.JDBRAND  || '').trim(),
    model:  String(ARG.jdmodel  || ARG.JDMODEL  || '').trim(),
    os:     String(ARG.jdos     || ARG.JDOS     || '').trim(),
    build:  String(ARG.jdbuild  || ARG.JDBUILD  || '').trim(),
    client: String(ARG.jdclient || ARG.JDCLIENT || '').trim(),
  },

  jdIniFile: 'jdUser.ini',        // 2027-01-01：psyduck 的 ini（青龙 config 目录下；[pin] 段 jskey=）
  pushCooldown: 30 * 60 * 1000,   // 同一身份 30 分钟内不重复写
  smzdmCooldown: 6 * 3600 * 1000, // 值得买：6 小时写冷却（12-22 嫌抓得太频繁、提示太多）
  cronCooldown: 10 * 60 * 1000,   // 同一 cron 10 分钟内不重复触发（v1.9.1：特价版并发曾 16 秒跑 17 次）
  tokenTTL: 6 * 3600 * 1000,      // 青龙 token 本地缓存（1.10：20min→6h，减少面板往返）
  timeout: 15000,                 // 单次 HTTP 超时，绝不静默挂住
  debug: /^(1|true|yes|on)$/i.test(String(ARG.debug || ARG.DEBUG || '')),
};

/* 1.17.1：panel0 = tailnet 主面板；启动时按上次成功的 ql_panel 选 LAN/tailnet */
CFG.panel0 = CFG.panel;
try {
  if (CFG.panel2 && prefGet('ql_panel', '') === 'lan') CFG.panel = CFG.panel2;
} catch (e) { /* ignore */ }

const NOW = Date.now();

/* ============================================================
 * 配置版本自检 —— 防止「脚本更新了但配置没重贴」
 *
 * 配置的 argument= 里要带 cfgv=N。改了域名清单 / 参数结构就 +1。
 * 不一致只提醒，不阻断采集（旧配置多半还能用）。
 * 提醒 6 小时内只发一次，免得每次开 App 都弹。
 * ============================================================ */
const CFG_VER = 8;
function checkCfgVersion() {
  const got = parseInt(ARG.cfgv || ARG.CFGV || '0', 10) || 0;
  if (got >= CFG_VER) return;
  const K = 'cfgwarn_ts';
  const last = parseInt(prefGet(K, '0') || '0', 10) || 0;
  if (NOW - last < 6 * 3600 * 1000) return;
  prefSet(K, String(NOW));
  const detail = got === 0
    ? '你的配置是老版本（没有 cfgv 标记），可能缺新域名或新参数'
    : '你的配置 cfgv=' + got + '，当前需要 ' + CFG_VER;
  log('cfg-version | 需要 ' + CFG_VER + '，实际 ' + got + ' | 提醒更新配置');
  try {
    $notification.post('采集器配置该更新了', detail,
      '找 AI 要新的 Loon 配置，重贴 [Script] 和 [Mitm] 两段');
  } catch (e) { /* 通知失败不影响采集 */ }
}


/* ============================================================
 * 平台表 —— 以后加平台只改这里
 * ============================================================ */
const PLATFORMS = [
  {
    id: 'jd',
    name: '京东',
    hosts: ['sh.jd.com', 'item.m.jd.com', 'api.m.jd.com', 'plogin.m.jd.com',
            'wq.jd.com', 'home.m.jd.com', 'im-x.jd.com', 'msg.m.jd.com',
            'blackhole.m.jd.com', 'perf.m.jd.com'],
    handle: handleJd,
  },
  {
    id: 'taobao',
    name: '淘宝/闪购',
    hosts: ['h5api.m.taobao.com', 'waimai-guide.ele.me', 'shopping.ele.me',
            'alsc-buy2.ele.me', 'tb.ele.me', 'h5.ele.me'],
    handle: handleTaobao,
  },
  {
    id: 'xianyu',
    name: '闲鱼',
    hosts: ['h5api.m.goofish.com', 'www.goofish.com', 'h5.m.goofish.com'],
    handle: handleXianyu,
  },
  {
    id: 'unicom',
    name: '联通',
    hosts: ['m.client.10010.com', 'loginxhm.10010.com'],
    handle: handleUnicom,
  },
  {
    id: 'smzdm',
    name: '值得买',
    hosts: ['h5.smzdm.com', 'user-api.smzdm.com', 'post.smzdm.com', 'm.smzdm.com'],
    handle: handleSmzdm,
  },
  {
    /* 2026-11-22：快递小哥（微信小程序）—— 身份是微信 unionId，不在 cookie 里 */
    id: 'kdxg',
    name: '快递小哥',
    hosts: ['jingxiaoge-api-out.jdl.com', 'qiwei-front.jdl.com'],
    handle: handleKdxg,
  },
];

/*
 * 会过期的凭证键 —— 抓到就覆盖；其余（指纹）只在原来没有时补进来。
 *
 * 这条规则**只给京东用**（它的 38 个指纹键一个字都不能丢）。
 * 淘宝 / 闲鱼 / 值得买是「整串 cookie 就是凭证」，走 mergeCookiePreferNew（新值优先），
 * 因为那里的 _tb_token_ / cookie2 / _m_h5_tk / sess 全都会轮换。
 */
const CRED_KEYS = ['pt_key', 'pt_pin', 'light_key', 'wskey', 'pwdt_id', 'sfstoken',
                   'key', 'pin', 'pinId', 'thor', 'token', 'thorToken',
                   'User-Agent', 'user-agent'];

/* ============================================================
 * 基础工具
 * ============================================================ */

const reqHeaders = (typeof $request !== 'undefined' && $request && $request.headers) || {};
const respHeaders = (typeof $response !== 'undefined' && $response && $response.headers) || {};
const reqUrl = (typeof $request !== 'undefined' && $request && $request.url) || '';
const reqBody = (typeof $request !== 'undefined' && $request && $request.body) || '';

/* 京东自家测试账号，抓进来会污染真实 pin（unitRouterTest 那一套） */
const PIN_BLACKLIST = /routertest|^unit|^test|^demo$|^null$|^undefined$|^jd_test/i;

function validPin(p) {
  if (!p) return false;
  /* ★ 2026-12-04 v1.13.1（借鉴 QX 套件）：京东允许自定义中文昵称，
     cookie 里是 %E9%9B%B6... 这种百分号编码；原来只认 ASCII，整号被静默挡掉。
     这里解码后再校验，但仍按**原始形态**存储（不改变下游 172 读到的 pin）。 */
  const t = String(jdSafeDecode(p)).trim();
  if (!t) return false;
  if (PIN_BLACKLIST.test(t)) return false;
  if (t.length > 64) return false;
  if (/^[A-Za-z0-9_\-@.]+$/.test(t)) return true;              /* 常规 ASCII pin */
  return /^[\u4e00-\u9fa5A-Za-z0-9_\-@.·]{2,64}$/u.test(t);    /* 中文/混合昵称 */
}

function log(msg) { console.log('[采集] ' + CFG.version + ' | ' + msg); }
function dbg(msg) { if (CFG.debug) console.log('[采集][debug] ' + msg); }
function maskAccount(value) {
  const s = String(value || '');
  if (s.length <= 4) return '账号****';
  return s.slice(0, 2) + '****' + s.slice(-2);
}
function accountTag(value) {
  return 'acct_' + shortHash(String(value || '')).padStart(8, '0');
}

/* 大小写不敏感取头 */
function getHeader(h, name) {
  if (!h) return '';
  const t = String(name).toLowerCase();
  for (const k in h) {
    if (String(k).toLowerCase() === t) return h[k];
  }
  return '';
}

/* UA 值内部自带分号（jdapp;iPhone;16.1.90;;;M/5.0;appBuild/171240），
   按 ';' 硬切会被截成 "jdapp" —— 11-25 实测：合并老行时把 UA 切碎，
   JDOOK 认不出系统版本 → 账号被跳过。下面这些键出现在 UA 之后 ⇒ 才是 UA 的终点。 */
const UA_TAIL_STOP = ['pt_key', 'pt_pin', 'light_key', 'wskey', 'pwdt_id', 'sfstoken',
  'uuid', 'x-api-eid-token', 'wg-sdk-token', 'build', 'clientversion',
  '3ab9d23f7a4b3c9b', 'unpl', 'mba_muid', 'shshshfpa', 'shshshfpb', 'unionwsws',
  '__jda', '__jdv', 'qid_fs', 'qid_evord', 'qid_sc', 'qid_uid', 'shshshfpx',
  'iploc-djd', 'area'];

/* "k=v; k2=v2" → {k:v, k2:v2}；User-Agent 单独按「整段」读，不被分号切开 */
function parseCookie(s) {
  const out = {};
  const toks = String(s || '').split(';');
  for (let i = 0; i < toks.length; i++) {
    const kv = toks[i];
    const eq = kv.indexOf('=');
    if (eq <= 0) continue;
    const k = kv.slice(0, eq).trim();
    let v = kv.slice(eq + 1).trim();
    if (k.toLowerCase() === 'user-agent' && /^jdapp(;|$)/i.test(v)) {
      let j = i + 1;
      while (j < toks.length) {
        const t2 = toks[j];
        const e2 = t2.indexOf('=');
        const k2 = e2 > 0 ? t2.slice(0, e2).trim().toLowerCase() : '';
        if (k2 && UA_TAIL_STOP.indexOf(k2) >= 0) break;   /* 到达下一个真键 */
        v += ';' + t2;
        j++;
      }
      i = j - 1;
    }
    if (k) out[k] = v;
  }
  return out;
}

/*
 * set-cookie 有三种形态，都要吃得下：
 *   ① 数组：['a=1; Path=/', 'b=2; Path=/']
 *   ② 单个字符串：'a=1; Path=/'
 *   ③ 多个合并成一个字符串：'a=1; Path=/, b=2; Path=/'  ← Loon 常见
 * 形态③如果只 split(';')[0]，会把 b 整条丢掉。
 * 判据：逗号后面紧跟「token=」才当分隔符（Expires 里的逗号后面是空格+日期，不会误切）。
 */
function parseSetCookie(raw) {
  const out = {};
  let arr = [];
  if (Array.isArray(raw)) {
    arr = raw;
  } else if (raw) {
    const str = String(raw);
    arr = str.indexOf(',') >= 0 && /,\s*[A-Za-z0-9_\-]+=/.test(str) ? str.split(/,(?=\s*[A-Za-z0-9_\-]+=)/) : [str];
  }
  arr.forEach(function (line) {
    const first = String(line).split(';')[0];
    const i = first.indexOf('=');
    if (i > 0) {
      const k = first.slice(0, i).trim();
      const v = first.slice(i + 1).trim();
      if (k && v && v !== 'delete') out[k] = v;
    }
  });
  return out;
}

/* UA 永远写到最后 —— 下次 parseCookie 就能「读到行尾」，不会再被后面的键切开 */
function serializeCookie(obj) {
  const ua = [];
  const rest = [];
  Object.keys(obj).forEach(function (k) {
    if (k.toLowerCase() === 'user-agent' && /^jdapp(;|$)/i.test(String(obj[k]))) ua.push(k);
    else rest.push(k);
  });
  return rest.map(function (k) { return k + '=' + obj[k]; })
    .concat(ua.map(function (k) { return k + '=' + obj[k]; })).join(';');
}

/* ============================================================
 * 2026-12-13：**旧字段不能丢**
 * 现象：2 号 JD_COOKIE 从 67 个键掉到 16 个 —— 新抓到的包只带了 16 个键，
 *       而 serializeCookie(新包) 之后整行就是 16 个键，原来补好的 uuid/eid/UA/ipLoc 全没了。
 * 规则：合并时以「新包」为准覆盖同名键，但**旧行里有、新包没有的键一律保留**。
 *       （冻结/过期字段不在此列，京东自己的会话字段由新包覆盖即可。）
 * ============================================================ */
const DROP_ON_MERGE = ['JD_LOGIN_STATE', 'loginas'];   // 这些是新包再生时的旧状态，保留反而出错

function mergeKeepAll(existing, incoming) {
  /* 2026-12-13：existing 是旧行 cookie 串、incoming 可能是 cookie 串也可能是对象，两种都认；
     先各自 parse 成对象再合并 —— 直接把字符串当对象遍历会变成 0=a;1==;2=1 这种垃圾键。 */
  const base = parseCookie(existing || '');
  const inc = (incoming && typeof incoming === 'object') ? incoming : parseCookie(incoming || '');
  const out = {};
  Object.keys(base).forEach(function (k) { out[k] = base[k]; });
  Object.keys(inc).forEach(function (k) {
    if (DROP_ON_MERGE.indexOf(k) >= 0) return;
    out[k] = inc[k];
  });
  return serializeCookie(out);
}

/* 采集上下文：请求 cookie + 响应 set-cookie 合并（响应优先，那是刚下发的） */
function collectCookie() {
  const a = parseCookie(getHeader(reqHeaders, 'cookie'));
  const b = parseSetCookie(getHeader(respHeaders, 'set-cookie'));
  const out = {};
  Object.keys(a).forEach(function (k) { out[k] = a[k]; });
  Object.keys(b).forEach(function (k) { out[k] = b[k]; });
  dbg('cookie: 请求 ' + Object.keys(a).length + ' 键 + set-cookie ' + Object.keys(b).length + ' 键');
  return out;
}

function hostOf(url) {
  const m = String(url || '').match(/^https?:\/\/([^/?#]+)/i);
  return m ? m[1].toLowerCase() : '';
}

/* 诊断日志只记录路径，不保存 query/hash（其中可能有 cookie、签名或令牌）。 */
function pathOf(url) {
  const m = String(url || '').match(/^https?:\/\/[^/?#]+([^?#]*)/i);
  return m && m[1] ? m[1].slice(0, 100) : '/';
}

function queryOf(url, name) {
  const m = String(url || '').match(new RegExp('[?&]' + name + '=([^&#]*)', 'i'));
  if (!m) return '';
  try { return decodeURIComponent(m[1]); } catch (e) { return m[1]; }
}

/* 联通把 appId 放在 POST 表单体里，不在 query —— 两边都要找。
   对应的 Loon 配置那条必须 requires-body=true，否则 body 拿不到。 */
function paramOf(url, body, name) {
  const q = queryOf(url, name);
  if (q) return q;
  const m = String(body || '').match(new RegExp('(?:^|&)' + name + '=([^&]*)', 'i'));
  if (!m) return '';
  try { return decodeURIComponent(m[1]); } catch (e) { return m[1]; }
}

/* Loon 本地存储 */
function prefGet(k, d) {
  let v = null;
  try {
    v = (typeof $persistentStore !== 'undefined' && $persistentStore) ? $persistentStore.read(k) : null;
  } catch (e) { v = null; }
  return (v === null || v === undefined || v === '') ? d : v;
}
function prefSet(k, v) {
  try {
    if (typeof $persistentStore !== 'undefined' && $persistentStore) {
      $persistentStore.write(String(v), k);
    }
  } catch (e) { /* ignore */ }
}

function notify(title, sub, body) {
  try {
    if (typeof $notification !== 'undefined' && $notification && $notification.post) {
      $notification.post(String(title), String(sub), body == null ? '' : String(body));
    }
  } catch (e) { /* ignore */ }
}

/* HTTP：$task.fetch 优先（支持任意 method），退路 $httpClient.<method>，一定带超时 */
function http(opts) {
  return new Promise(function (resolve, reject) {
    let settled = false;
    let timer = null;
    function ok(v) { if (settled) return; settled = true; clearTimeout(timer); resolve(v); }
    function no(e) { if (settled) return; settled = true; clearTimeout(timer); reject(e); }

    const method = String(opts.method || 'GET').toUpperCase();
    const _baseTimeout = Number(opts.timeout) > 0 ? Number(opts.timeout) : CFG.timeout;
    /* 1.17.8：Funnel HTTPS 面板带令牌头；LAN / tailnet 面板不带 */
    const _headers = Object.assign({}, opts.headers || {});
    if (CFG.funnel && CFG.relay && String(opts.url).indexOf(CFG.funnel) === 0) {
      _headers['X-QL-Relay-Token'] = CFG.relay;
    }
    try {
      if (!NODE_LIST.join('') && typeof $task !== 'undefined' && $task && $task.fetch) {
        timer = setTimeout(function () { no(new Error('请求超时 ' + _baseTimeout + 'ms')); }, _baseTimeout);
        $task.fetch({ url: opts.url, method: method, headers: _headers, body: opts.body || undefined })
          .then(function (r) { ok({ status: r.statusCode || r.status || 0, body: r.body || '' }); },
                function (e) { no(new Error('网络失败: ' + (e && e.error ? e.error : e))); });
        return;
      }
      if (typeof $httpClient !== 'undefined' && $httpClient) {
        /* PUT fallback：Loon 无 $httpClient.put 时用 post（绝不降成 get）。 */
        const fn = (method === 'PUT')
          ? (typeof $httpClient.put === 'function' ? $httpClient.put : $httpClient.post)
          : (typeof $httpClient[method.toLowerCase()] === 'function' ? $httpClient[method.toLowerCase()] : $httpClient.get);
        const base = { url: opts.url, headers: _headers, body: opts.body || undefined };
        /* 节点候选链（2026-11-25）：逐个试 NODE_LIST，任一成功即锁定该节点。
           policy 错误在某些 Loon 版本只弹窗不进 err 回调 ⇒ 只能靠"实际请求是否成功"判定。
           1.17.6：每个候选独立计时，超时也换候选；候选全失败后清 NODE_LOCK 补一次 DIRECT。 */
        const candidates = opts.noNode ? [''] : ((NODE_LOCK !== null) ? [NODE_LOCK] : NODE_LIST.slice());
        const __origLock = NODE_LOCK;
        const tryIdx = function (i, directFallback) {
          if (settled) return;
          if (i >= candidates.length) {
            if (!directFallback && candidates.join('')) {
              NODE_LOCK = null;
              return tryIdx(0, true);       // 再走一轮无 node 的 DIRECT
            }
            NODE_LOCK = __origLock;
            return no(new Error('网络失败: 所有节点候选都失败 (' + candidates.join('|') + ')'));
          }
          const o = Object.assign({}, base);
          const nd = directFallback ? '' : candidates[i];
          if (nd) o.node = nd;
          /* 首轮用足 CFG.timeout；后续候选缩短，避免整条脚本被 Loon 的 timeout 掐断 */
          const _t = directFallback ? Math.min(_baseTimeout, 8000)
                   : (i > 0 ? Math.min(_baseTimeout, 10000) : _baseTimeout);
          clearTimeout(timer);
          timer = setTimeout(function () {
            if (settled) return;
            log('http-timeout | 节点 ' + (nd || 'DIRECT') + ' 超时 ' + _t + 'ms，换下一个候选');
            tryIdx(i + 1, directFallback);
          }, _t);
          fn(o, function (err, resp, body) {
            if (settled) return;
            if (err) return tryIdx(i + 1, directFallback);  // 试下一个候选
            NODE_LOCK = directFallback ? '' : nd;           // 锁定可用节点（DIRECT 则解锁）
            ok({ status: (resp && (resp.status || resp.statusCode)) || 0, body: body || '' });
          });
        };
        tryIdx(0, false);
        return;
      }
      no(new Error('Loon 无可用 HTTP 客户端'));
    } catch (e) {
      no(new Error('请求异常: ' + (e && e.message ? e.message : e)));
    }
  });
}

function parseJson(body, what) {
  let j = null;
  try { j = JSON.parse(body); } catch (e) { /* ignore */ }
  if (!j) throw new Error(what + '返回非 JSON');
  return j;
}

/* ============================================================
 * 青龙 API
 * ============================================================ */

/* 1.17.8 三面板回落：当前面板 → 家里 LAN(panel2,noNode) → Funnel(panel,noNode) → tailnet(panel3,node) */
function panelBases() {
  const all = [CFG.panel, CFG.panel2, CFG.panel3, CFG.panel0, CFG.funnel];
  const out = [];
  all.forEach(function (b) {
    if (!b || out.some(function (x) { return x.base === b; })) return;
    out.push({ base: b, noNode: !(b === CFG.panel3 || (b === CFG.panel0 && !CFG.funnel && b !== CFG.panel2)) });
  });
  return out;
}
function qlTry(opts) {
  const path = String(opts.url || '').replace(CFG.panel, '');
  const bases = panelBases();
  function attempt(i, lastErr) {
    if (i >= bases.length) throw lastErr || new Error('所有面板候选均失败');
    const item = bases[i];
    const o = Object.assign({}, opts);
    o.url = item.base + path;
    o.noNode = item.noNode;
    return http(o).catch(function (e) {
      const nm = item.base.indexOf('https://') === 0 ? 'Funnel'
               : (item.base === CFG.panel2 ? 'LAN' : (item.base === CFG.panel3 ? 'tailnet' : '面板'));
      log('panel-fallback | ' + nm + ' 不通，切下一个候选：' + String(e && e.message ? e.message : e).slice(0, 60));
      return attempt(i + 1, e);
    }).then(function (r) {
      if (CFG.panel !== item.base) {
        CFG.panel = item.base;
        prefSet('ql_panel', item.base === CFG.panel2 ? 'lan'
                          : (item.base === CFG.panel3 ? 'ts' : 'funnel'));
      }
      return r;
    });
  }
  return attempt(0);
}

function getToken() {
  const cached = prefGet('ql_tok', '');
  const exp = Number(prefGet('ql_tok_exp', 0));
  if (cached && exp > NOW) return Promise.resolve(cached);

  if (!CFG.panel) {
    return Promise.reject(new Error('没配 panel —— 去 Loon 配置 [Script] 规则的 argument= 里填 panel=http://你的服务器:5711'));
  }
  const qs = '?client_id=' + encodeURIComponent(CFG.clientId) +
    '&client_secret=' + encodeURIComponent(CFG.clientSecret);
  const hint = (!CFG.clientId || !CFG.clientSecret)
    ? '（没配 cid/secret —— 去 Loon 配置 [Script] 规则的 argument= 里填）'
    : '';

  /* 2026-11-26：tailnet 节点偶尔会「假成功」——回调 err=null、HTTP 200、body={}。
     以前只按网络错误切 panel2，这种 200 {} 会直接判鉴权失败；现在按「有没有 token」切。 */
  function tokenOnce(base, noNode, tries, timeoutMs) {
    tries = tries || 2;
    return http({ url: base + '/open/auth/token' + qs, method: 'GET', noNode: !!noNode, timeout: timeoutMs })
      .then(function (r) {
        let j = null;
        try { j = JSON.parse(r.body); } catch (e) { /* ignore */ }
        return { tok: (j && j.data && j.data.token) || '', status: r.status, body: r.body };
      }, function (e) {
        /* 1.10：网络错误重试（隧道冷启动/瞬断），400/401 这类不重试 */
        if (tries > 1) {
          log('panel-retry | 取票网络错误，重试（剩 ' + (tries - 1) + ' 次）');
          return new Promise(function (res) { setTimeout(res, 800); })
            .then(function () { return tokenOnce(base, noNode, tries - 1, timeoutMs); });
        }
        return { tok: '', status: 0, body: String(e && e.message ? e.message : e) };
      });
  }

  /* 1.17.10：先试家里 LAN（2s），不通则并行竞速 Mesh 与 Funnel（各 8s），
     先拿到 token 的通道锁定为当前面板；移动网络波动时自动选当下更快的那条。 */
  const lanItem = CFG.panel2 ? { base: CFG.panel2, noNode: true, tries: 1, timeout: 2000 } : null;
  const tsBase = CFG.panel3 || CFG.panel0 || (CFG.panel && !CFG.funnel ? CFG.panel : '');
  const racers = [];
  if (tsBase) racers.push({ base: tsBase, noNode: false, tries: 1, timeout: 8000, tag: 'ts' });
  if (CFG.funnel) racers.push({ base: CFG.funnel, noNode: true, tries: 1, timeout: 8000, tag: 'funnel' });
  let lastErr = { status: 0, body: '' };
  function pick(item) {
    CFG.panel = item.base;
    prefSet('ql_panel', item.tag || (item.base === CFG.panel2 ? 'lan' : 'ts'));
    return item.r.tok;
  }
  function race(items) {
    return new Promise(function (res, rej) {
      let left = items.length, done = false;
      if (!left) return rej(new Error('无可用通道'));
      items.forEach(function (item) {
        tokenOnce(item.base, item.noNode, 1, item.timeout).then(function (r) {
          if (done) return;
          if (r.tok) { done = true; return res(pick(Object.assign({ r: r }, item))); }
          lastErr = r;
          if (--left === 0) { done = true; rej(new Error('鉴权失败 HTTP ' + r.status)); }
        });
      });
    });
  }
  let p = Promise.resolve(null);
  if (lanItem) {
    p = p.then(function (tok) {
      if (tok) return tok;
      return tokenOnce(lanItem.base, true, 1, lanItem.timeout).then(function (r) {
        if (r.tok) return pick(Object.assign({ r: r, tag: 'lan' }, lanItem));
        lastErr = r;
        return null;
      });
    });
  }
  return p.then(function (tok) {
    if (tok) return tok;
    return race(racers).catch(function () {
      /* 两条都 8s 内没回：再给 Mesh 一次完整尝试（15s×2） */
      if (!tsBase) throw new Error('鉴权失败 HTTP ' + lastErr.status + (hint ? ' ' + hint : ''));
      return tokenOnce(tsBase, false, 2, CFG.timeout).then(function (r) {
        if (!r.tok) throw new Error('鉴权失败 HTTP ' + r.status + (hint ? ' ' + hint : ''));
        return pick({ base: tsBase, noNode: false, tag: 'ts', r: r });
      });
    });
  }).then(function (tok) {
    if (!tok) throw new Error('鉴权失败 HTTP ' + lastErr.status + (hint ? ' ' + hint : ''));
    return tok;
  }).then(function (tok) {
    prefSet('ql_tok', tok);
    prefSet('ql_tok_exp', NOW + CFG.tokenTTL);
    return tok;
  });
}

/* 1.17.3：并发写入下的回读容差校验。
   JD_COOKIE 是整串覆盖式变量，京东 App 一秒并发多个请求会各自「读旧→合并→写」，
   整串全等必然误判 fail。这里只验「本轮写进去的核心凭证还在不在」：
   JD_COOKIE 逐行验同 pin 的 pt_key；其余 env 验每行 body（去掉 pin 前缀）。 */
function verifyCompatible(env, want, got) {
  want = String(want || '');
  got = String(got || '');
  if (got === want) return { ok: true, merged: false };
  const wLines = want.split('\n').map(function (x) { return x.trim(); }).filter(Boolean);
  const gLines = got.split('\n').map(function (x) { return x.trim(); }).filter(Boolean);
  if (env === 'JD_COOKIE') {
    for (let i = 0; i < wLines.length; i++) {
      const w = wLines[i];
      const k = w.indexOf('#');
      const pin = k > 0 ? w.slice(0, k).trim() : '';
      const m = w.match(/pt_key=[^;&]*/);
      if (!m) continue;
      let hit = false;
      for (let j = 0; j < gLines.length; j++) {
        const g = gLines[j];
        const gk = g.indexOf('#');
        if (pin && (gk <= 0 || g.slice(0, gk).trim() !== pin)) continue;
        if (g.indexOf(m[0]) !== -1) { hit = true; break; }
      }
      if (!hit) return { ok: false, merged: false };
    }
    return { ok: true, merged: true };
  }
  for (let i = 0; i < wLines.length; i++) {
    const w = wLines[i];
    const k = w.indexOf('#');
    const body = k > 0 ? w.slice(k + 1) : w;
    if (body.length >= 16 && got.indexOf(body) === -1) return { ok: false, merged: false };
  }
  return { ok: true, merged: true };
}

function getEnvs(tok, tries, search) {
  tries = tries || 2;
  const url = CFG.panel + '/open/envs' + (search ? '?search=' + encodeURIComponent(search) : '');
  return qlTry({
    url: url, method: 'GET',
    headers: { Authorization: 'Bearer ' + tok },
  }).then(function (r) {
    let j = null;
    try { j = JSON.parse(r.body); } catch (e) { /* 200 {} 假成功 */ }
    if (!j || j.code !== 200 || !Array.isArray(j.data)) {
      throw new Error('读变量失败 HTTP ' + String(r.status || 'unknown'));
    }
    return j.data;
  }, function (e) {
    if (tries > 1) {
      log('envs-retry | 读变量瞬断，重试（剩 ' + (tries - 1) + ' 次）');
      return new Promise(function (res) { setTimeout(res, 800); })
        .then(function () { return getEnvs(tok, tries - 1, search); });
    }
    throw e;
  });
}

/* 1.17.7：按变量名并行窄查并合并（外网 DERP 中继下，全量 /open/envs 几十 KB 要 6~8s，
   窄查单变量 ~1KB，并行 4~8 个请求整体 1~2s）。 */
function getEnvsNarrow(tok, names) {
  const uniq = [];
  (names || []).forEach(function (n) {
    if (n && uniq.indexOf(n) === -1) uniq.push(n);
  });
  if (!uniq.length) return getEnvs(tok);
  return Promise.all(uniq.map(function (n) {
    return getEnvs(tok, 2, n);
  })).then(function (groups) {
    const out = [], seen = {};
    groups.forEach(function (g) {
      (g || []).forEach(function (e) {
        if (!e || seen[e.id]) return;
        seen[e.id] = 1;
        out.push(e);
      });
    });
    return out;
  });
}

function findEnv(envs, name) {
  for (let i = 0; i < envs.length; i++) {
    if (envs[i].name === name) return envs[i];
  }
  return null;
}

function putEnv(tok, rec, value, tries) {
  tries = tries || 3;
  /* 青龙 2.24 的 PUT /open/envs 只收 id/name/value/remarks，多传 timestamp/log_path 会 400 */
  return qlTry({
    url: CFG.panel + '/open/envs', method: 'PUT',
    headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      id: rec.id, name: rec.name, value: value,
      remarks: rec.remarks || 'Loon 采集器直推',
    }),
  }).then(function (r) {
    let j = null;
    try { j = JSON.parse(r.body); } catch (e) { /* 200 {} 假成功 */ }
    if (!j || j.code !== 200) throw new Error('写变量失败 HTTP ' + String(r.status || 'unknown'));
    return true;
  }, function (e) {
    if (tries > 1) {
      log('envs-retry | 写变量瞬断，重试（剩 ' + (tries - 1) + ' 次）');
      return new Promise(function (res) { setTimeout(res, 1200); })
        .then(function () { return putEnv(tok, rec, value, tries - 1); });
    }
    throw e;
  });
}

/* ============================================================
 * 2027-01-01 v1.17.0：京东特价版 jskey 直写 psyduck jdUser.ini
 *   Loon 抓到新 jskey（JD_WSKEY 有变化）后：
 *     ① 照旧写 JD_WSKEY 环境变量（251 的 sync_ini / jd_key_list 以 env 为准）
 *     ② GET /open/configs/detail?path=jdUser.ini → 改 [pin] 段 jskey= → save → 回读校验
 *     ③ 触发任务 251（PsyDuck_京东JSkey刷新）做 jskey→CK
 *   需要青龙应用有 configs 权限（应用 2 已加 scopes: envs,crons,configs）。
 * ============================================================ */
function getConfigFile(tok, name) {
  return qlTry({
    url: CFG.panel + '/open/configs/detail?path=' + encodeURIComponent(name),
    method: 'GET',
    headers: { Authorization: 'Bearer ' + tok },
  }).then(function (r) {
    const j = parseJson(r.body, '读配置');
    if (j.code !== 200) throw new Error('读配置失败 HTTP ' + String(r.status || 'unknown'));
    return typeof j.data === 'string' ? j.data : '';
  });
}

function saveConfigFile(tok, name, content) {
  return qlTry({
    url: CFG.panel + '/open/configs/save', method: 'POST',
    headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: name, content: content }),
  }).then(function (r) {
    const j = parseJson(r.body, '写配置');
    if (j.code !== 200) throw new Error('写配置失败 HTTP ' + String(r.status || 'unknown'));
    return true;
  });
}

/* psyduck 的 jdUser.ini：段 [pin]，字段 jskey=（不是 wskey）。只改 jskey 行，其它行保留。 */
function upsertIniJskey(ini, pin, key) {
  const lines = String(ini || '').split('\n');
  const header = '[' + pin + ']';
  const isHeader = function (s) { return /^\s*\[[^\]]+\]\s*$/.test(s); };
  let start = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].trim() === header) { start = i; break; }
  }
  if (start === -1) {
    let out = String(ini || '');
    if (out && out.charAt(out.length - 1) !== '\n') out += '\n';
    return out + header + '\njskey=' + key + '\n';
  }
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (isHeader(lines[i])) { end = i; break; }
  }
  for (let i = start + 1; i < end; i += 1) {
    if (/^\s*(?:jskey|wskey)\s*=/.test(lines[i])) {
      lines[i] = 'jskey=' + key;
      return lines.join('\n');
    }
  }
  lines.splice(start + 1, 0, 'jskey=' + key);
  return lines.join('\n');
}

function iniHasJskey(ini, pin, key) {
  const lines = String(ini || '').split('\n');
  const header = '[' + pin + ']';
  let inSec = false;
  for (let i = 0; i < lines.length; i += 1) {
    const s = lines[i].trim();
    if (/^\[[^\]]+\]$/.test(s)) { inSec = s === header; continue; }
    if (inSec && /^\s*(?:jskey|wskey)\s*=/.test(lines[i])) {
      return lines[i].replace(/^\s*(?:jskey|wskey)\s*=\s*/, '').trim() === key;
    }
  }
  return false;
}

function syncJdIni(tok, pin, key) {
  const name = CFG.jdIniFile || 'jdUser.ini';
  return getConfigFile(tok, name).then(function (ini) {
    const next = upsertIniJskey(ini, pin, key);
    if (next === ini && iniHasJskey(ini, pin, key)) return { ok: true, unchanged: true };
    return saveConfigFile(tok, name, next).then(function () {
      /* 1.17.2：已跑很久就跳过回读（save 已返回成功），避免整轮超时 */
      if (Date.now() - NOW > 12000) return { ok: true, unchanged: false };
      return getConfigFile(tok, name).then(function (ini2) {
        if (!iniHasJskey(ini2, pin, key)) throw new Error('回读校验失败：ini 里没看到新 jskey');
        return { ok: true, unchanged: false };
      });
    });
  });
}

function runCron(tok, id) {
  if (!id) return Promise.resolve(false);
  /* 2026-11-26 v1.9.1：特价版一条请求会并发打 6~17 个（_prio 绕过 3 秒闸门），
     每个都读旧 env → 算出新值 → 回读通过 → 各自触发同一个 cron。
     实测 15:21:00~15:21:16 把 180 连跑 17 次（日志全 code=1 no access）。
     同一 cronId 加 10 分钟闸门；触发失败则回滚，允许下一轮重试。 */
  const gateKey = 'cron_gate_' + id;
  const last = Number(prefGet(gateKey, 0));
  if (last && NOW - last < CFG.cronCooldown) {
    log('cron-skip | 任务 ' + id + ' 已在 ' + Math.round((NOW - last) / 1000) + ' 秒前触发，跳过重复');
    return Promise.resolve(true);
  }
  prefSet(gateKey, String(NOW));
  return qlTry({
    url: CFG.panel + '/open/crons/run', method: 'PUT',
    headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' },
    body: JSON.stringify([id]),
  }).then(function (r) {
    const j = parseJson(r.body, '触发任务');
    if (j.code !== 200) prefSet(gateKey, '0');   // 触发失败回滚，下轮还能试
    return j.code === 200;
  }).catch(function () { prefSet(gateKey, '0'); return false; });
}

/* ============================================================
 * 行编辑：所有 env 都是「一行一个账号」的形态
 * ============================================================ */

/*
 * "pin#payload\npin2#payload2" → [{pin, cookie}]
 * ⚠️ 必须丢掉**不含 # 的行**：青龙不允许空变量，初始化时得放个占位值
 *    （「待Loon写入」之类），那种行不是真账号。不丢的话 upsertRow 会当成
 *    一个 pin 保留下来，结果是「占位行 + 真账号」两行并存，脚本解析必崩。
 *    所有行格式变量的格式都含 #（pin#cookie / 标识#cookie / token#appid#手机号），
 *    所以这条过滤是安全的。
 */
/* ★ 2026-11-11 修：原来 `s.indexOf('#') > 0` 只认 pin#cookie，
 * 遇到「完整格式」（pt_key=…;pt_pin=xxx;User-Agent=…，没有 # 前缀）会**整行丢弃** →
 * splitLines 返回空 → upsertRow 只 push 一行 → joinLines 把整个变量重写成 1 个号。
 * 实测后果：JD_COOKIE 2 个号被冲成 1 个（丢了 jd_gRIbMNmiwoGv）。
 * 现在两种格式都认：有 # 走老路，没有就从 pt_pin= 取 pin。 */
function splitLines(value) {
  return String(value || '').split('\n').map(function (s) { return s.trim(); })
    .filter(function (s) {
      if (!s) return false;
      if (!(s.indexOf('#') > 0 || /(?:^|;)\s*pt_pin=/.test(s))) return false;
      /* ★ 2026-12-13：**丢掉「说明/占位行」**。JD_CRUMBS 变量里曾有一行
         「（Loon 1.15.4 起自动写入：pin#k=v;k=v 非凭证字段，如 …）」，含 # 被当成
         pin#cookie 解析，结果被补票逻辑并进真账号 → 票里混入非 ASCII 段，
         Cookie 头发请求直接 UnicodeEncodeError，看着像「刚抓就失效」。
         判据：**载荷（# 之后）必须全 ASCII 可打印** —— Cookie 本来就不可能有中文；
         pin 允许中文（京东昵称），所以只查 # 之后那段。 */
      const _i = s.indexOf('#');
      const _payload = _i > 0 ? s.slice(_i + 1) : s;
      if (/[^\x20-\x7E]/.test(_payload)) return false;
      return true;
    })
    .map(function (line) {
      const i = line.indexOf('#');
      if (i > 0) return { pin: line.slice(0, i).trim(), cookie: line.slice(i + 1).trim() };
      const m = /(?:^|;)\s*pt_pin=([^;]+)/.exec(line);
      return { pin: m ? m[1].trim() : '', cookie: line };
    });
}

function joinLines(rows) {
  return rows.map(function (r) { return r.cookie ? (r.pin + '#' + r.cookie) : r.pin; }).join('\n');
}

/* 换掉 pin 那一行的 payload；没有就追加。
   ★ 2026-12-13：payload 里若开头又带 `pin#`（历史脏数据 pin#pin#cookie），
   这里统一剥掉，避免每轮把前缀再叠一层。 */
function upsertRow(value, pin, payload) {
  const rows = splitLines(value);
  let body = String(payload == null ? '' : payload).trim();
  while (body.indexOf(pin + '#') === 0) body = body.slice(pin.length + 1).trim();
  let hit = null;
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].pin === pin) { hit = rows[i]; break; }
  }
  if (hit) hit.cookie = body;
  else rows.push({ pin: pin, cookie: body });
  return joinLines(rows);
}


/* 2026-11-26：特价版只给 wskey + pin_hash，没有 pt_pin。
   用 JD_COOKIE 已有账号做配对：同值 cookie（unionwsws 等）优先，其次 pin_hash（Java hash）。
   配不上就退回纯 jskey 行，交给 180 自己解析 pin。 */
function jdJavaHash(text) {
  const s = String(text);
  let h = 0;
  for (let i = 0; i < s.length; i += 1) h = (Math.imul(h, 31) + s.charCodeAt(i)) | 0;
  return String(h);
}
function jdSafeDecode(v) {
  const s = String(v || '');
  if (s.indexOf('%') < 0) return s;
  try { return decodeURIComponent(s); } catch (e) { return s; }
}
function jdPinFromEnvs(envs, ck) {
  const list = envs || [];
  let rec = null;
  for (let i = 0; i < list.length; i += 1) {
    if (list[i].name === 'JD_COOKIE') { rec = list[i]; break; }
  }
  if (!rec) return '';
  const rows = splitLines(rec.value);
  if (!rows.length) return '';
  /* 2026-12-08 修：原来是 ['unionwsws','pwdt_id',...]，而 unionwsws 是设备指纹
     （同一台手机两个号**完全相同**）→ 命中 2 个 → 整轮配不上 pin → 新 jskey 写不进去。
     实测：pwdt_id / pt_pin / mba_muid 都是 2 个唯一值，unionwsws 只有 1 个。
     所以把唯一性强的排前面，设备指纹降到最后兜底。 */
  const keys = ['pt_pin', 'pwdt_id', 'mba_muid', 'uuid', 'unionwsws'];
  for (let k = 0; k < keys.length; k += 1) {
    const name = keys[k];
    const want = ck[name];
    if (!want) continue;
    const hits = [];
    for (let i = 0; i < rows.length; i += 1) {
      const m = new RegExp('(?:^|;)\\s*' + name + '=([^;]+)').exec(rows[i].cookie || '');
      if (m && m[1].trim() === String(want).trim()) hits.push(rows[i].pin);
    }
    if (hits.length === 1) return hits[0];
    /* 2026-12-08：命中 0 个或 >1 个都只 log，不 return —— 继续试下一个键。
       两个号的 unionwsws 相同（同一台手机），会命中 2 个而被跳过；
       但 pwdt_id 是唯一的，应该继续往下试。 */
    log('jd | pin 配对：' + name + ' 命中 ' + hits.length + ' 个' + (hits.length ? '（' + hits.map(maskAccount).join(',') + '）' : '') + '，试下一个键');
  }
  const hash = ck['pin_hash'];
  if (hash) {
    const hits = [];
    for (let i = 0; i < rows.length; i += 1) {
      if (jdJavaHash(jdSafeDecode(rows[i].pin)) === String(hash)) hits.push(rows[i].pin);
    }
    if (hits.length === 1) return hits[0];
  }
  if (rows.length === 1) return rows[0].pin;
  return '';
}

/* JD_WSKEY 专用：允许「纯 wskey」行（无 pin）。
   特价版 App 只给 wskey，不给 pt_pin；180 的 parse_wskey_blob 支持纯行，
   换 CK 时从 genToken 结果里拿 pt_pin。
   ⚠️ 不能走 splitLines/upsertRow —— 它们会把不含 # 的纯行直接丢掉。 */
function _pinHash(pin) {
  /* psyduck 口径：Java String.hashCode 的 32 位无符号十六进制 */
  let h = 0;
  for (let i = 0; i < String(pin || '').length; i++) h = (Math.imul(31, h) + String(pin).charCodeAt(i)) >>> 0;
  return h.toString(16);
}

/* 2026-12-13：从「本包 + 已有变量」里给 wskey 找出主人。返回 {pin, why} 或 {pin:'', why:''} */
function _matchWskeyPin(ev) {
  try {
    const envs = ev.envs || [];
    const wantHash = String(ev.hash || '').toLowerCase();
    const wantUnion = String(ev.union || '');
    const wantMuid = String(ev.muid || '');
    const wantUuid = String(ev.uuid || '');
    const jdRows = [];
    const devRows = [];
    for (let i = 0; i < envs.length; i++) {
      const e = envs[i];
      if (e.name === 'JD_COOKIE') jdRows.push.apply(jdRows, splitLines(e.value));
      if (e.name === 'JD_DEVICE') devRows.push.apply(devRows, splitLines(e.value));
    }
    /* ② pin_hash 反查 */
    if (wantHash) {
      for (let i = 0; i < jdRows.length; i++) {
        const c = parseCookie(jdRows[i].cookie);
        if (_pinHash(c['pt_pin'] || c['pin'] || jdRows[i].pin) === wantHash) {
          return { pin: jdRows[i].pin, why: 'pin_hash' };
        }
      }
    }
    /* ③ 同设备指纹反查（unionwsws / mba_muid） */
    if (wantUnion || wantMuid) {
      for (let i = 0; i < jdRows.length; i++) {
        const c = parseCookie(jdRows[i].cookie);
        if ((wantUnion && c['unionwsws'] === wantUnion) || (wantMuid && c['mba_muid'] === wantMuid)) {
          return { pin: jdRows[i].pin, why: '设备指纹' };
        }
      }
    }
    /* ④ 设备池：同 uuid 的最近活跃号 */
    if (wantUuid) {
      const pool = devPoolGet(wantUuid);
      if (pool && pool._pin) return { pin: String(pool._pin), why: '设备池' };
    }
    /* ⑤ JD_DEVICE 里同 uuid */
    for (let i = 0; i < devRows.length; i++) {
      const f = String(devRows[i].cookie || '').split('#');
      if (!wantUuid) break;
      if (f.indexOf(wantUuid) > 0) return { pin: devRows[i].pin, why: 'JD_DEVICE' };
    }
  } catch (e) {}
  return { pin: '', why: '' };
}

function _pinHash(pin) {
  /* psyduck 口径：Java String.hashCode（有符号十进制），再给 32 位无符号十六进制两种都认 */
  let h = 0;
  for (let i = 0; i < String(pin || '').length; i++) h = (Math.imul(31, h) + String(pin).charCodeAt(i)) | 0;
  return { dec: String(h), hex: (h >>> 0).toString(16) };
}

/* 从「本包 + 已有变量」里给 skey 找出主人。返回 {pin, why}；找不到 pin 为空。 */
function _matchSkeyPin(ev) {
  try {
    const ck = ev.ck || {};
    const envs = ev.envs || [];
    /* ① 本包自带 pin */
    const own = ck['pt_pin'] || ck['pin'] || '';
    if (validPin(own)) return { pin: jdSafeDecode(own).trim(), why: '本包 pin' };
    /* ② / ③ 复用已验证的配对器：pwdt_id / mba_muid / uuid 唯一命中，unionwsws 作兜底，
           pin_hash 按 JD_COOKIE 现算比对（同一台手机两个号时不会乱配） */
    const byEnv = jdPinFromEnvs(envs, ck);
    if (byEnv) return { pin: byEnv, why: '已有变量配对' };
    /* ④ 设备池：这台机最近活跃的是哪个号 */
    const uuid = String(ck['uuid'] || '').trim();
    if (uuid) {
      const pool = devPoolGet(uuid);
      if (pool && pool._pin && validPin(pool._pin)) return { pin: String(pool._pin), why: '设备池' };
    }
    /* ⑤ JD_DEVICE 里同 uuid 的唯一一行 */
    const dev = devByPin ? null : null;
    for (let i = 0; i < envs.length; i++) {
      if (envs[i].name !== 'JD_DEVICE') continue;
      const rows = splitLines(envs[i].value || '');
      const hit = rows.filter(function (r) { return uuid && String(r.cookie || '').indexOf(uuid) > 0; });
      if (hit.length === 1 && validPin(hit[0].pin)) return { pin: hit[0].pin, why: 'JD_DEVICE' };
      break;
    }
  } catch (e) {}
  return { pin: '', why: '' };
}

function upsertWskeyLine(value, pin, payload, wscKey, ev) {
  /* 2026-12-13（老大定：「skey 整段抓取后自己去拼接配对对应 pin」）——
     一条 `pin#jskey` 常常「这一包只有 jskey、下一包才带 pin」，旧实现只会
     「同 pin 覆盖/追加」，于是一个号攒好几行、无主的纯行永远没主人。
     现在：① 先按证据找主人（本包 pin → 已有变量配对 → 设备池 → JD_DEVICE）
           ② 同号的旧行一律**归并成一行**
           ③ 仍未找到主人：保留纯行，等下一次抓包配对上后**收编并删除纯行** */
  ev = ev || {};
  let owner = validPin(pin) ? String(pin).trim() : '';
  let why = owner ? '本包 pin' : '';
  if (!owner) {
    const m = _matchSkeyPin(ev);
    owner = m.pin || '';
    why = m.why || '';
    if (owner) log('jd | ↪ skey 无 pin，按「' + why + '」配对到 ' + maskAccount(owner));
  }
  const rawLines = String(value || '').split('\n').map(function (x) { return x.trim(); }).filter(Boolean);
  const bodyOf = function (l) { const k = l.indexOf('#'); return k > 0 ? l.slice(k + 1) : l; };
  const pinOf = function (l) { const k = l.indexOf('#'); return k > 0 ? l.slice(0, k).trim() : ''; };
  if (rawLines.some(function (l) { return bodyOf(l) === payload; })) {
    /* 内容已在库里：若它现在有了主人而老行没 pin，就把它收编（补上 pin） */
    if (!owner) return null;
    const orphanIdx = rawLines.findIndex(function (l) { return !pinOf(l) && bodyOf(l) === payload; });
    if (orphanIdx < 0) return null;
  }
  const out = [];
  let placed = false;
  for (let i = 0; i < rawLines.length; i++) {
    const l = rawLines[i];
    const lp = pinOf(l);
    if (owner && lp === owner) {
      if (!placed) { out.push(owner + '#' + payload); placed = true; }   /* 同号只留最新一行 */
      continue;
    }
    if (owner && !lp) {
      /* 无主纯行：同一把 key（本包或 WSCK 权威副本）→ 收编；别的纯行原样保留 */
      const b = bodyOf(l);
      if (b === payload || (wscKey && b === wscKey)) continue;
    }
    if (!owner && !lp && bodyOf(l) === payload) continue;
    out.push(l);
  }
  if (owner && !placed) out.push(owner + '#' + payload);
  if (!owner) out.push(payload);
  const nv = out.join('\n');
  return nv === String(value || '').trim() ? null : nv;
}

/*
 * 按键合并：以已有 cookie 为底，只把凭证键盖上去。
 * 京东那 38 个指纹键（3AB9D23F7A4B3C9B / __jdv / ipLoc-djd …）一个都不能丢，
 * 丢了京东盾立刻拦。所以绝不能整串覆盖。
 */
/* ============================================================
 * 设备字段池（2026-12-13：「某个包抓到的 CK 可能不在一起，自动拼接组合」）
 *
 * 只收「和这张票同生共死」的字段（DEV_KEYS），而且**按 uuid 归一**：
 *   · 本请求带 uuid → 写进 pool[uuid]
 *   · 本请求没带 uuid → 从 JD_DEVICE / 已有行里按 pin 找出这台机的 uuid 再写
 *   · uuid 换过手机（老 uuid 和新 uuid 不一致）→ 老 uuid 那一格整体作废
 * 这样既能把「A 包的 pt_key」和「B 包的 uuid/eid」拼起来，
 * 又不会把两台手机的指纹拼成一张票（那会被服务端判设备异常）。
 * eid / sdtoken / mba_muid 这类**会话字段**只有本请求带 pt_key 时才刷新，
 * 免得一条没票的请求把好值冲掉。
 * ============================================================ */
const DEV_STABLE = ['uuid', 'd_brand', 'd_model', 'os_version', 'build', 'client_version', 'screen'];
const DEV_SESSION = ['x-api-eid-token', 'wg-sdk-token', '3AB9D23F7A4B3C9B', '3AB9D23F7A4B3CSS',
  'sdtoken', 'mba_muid', 'unionwsws', 'whwswswws'];

function devPoolRead() {
  try {
    const m = JSON.parse(prefGet('jddev_pool', '{}') || '{}');
    return (m && typeof m === 'object') ? m : {};
  } catch (e) { return {}; }
}
function devPoolWrite(m) {
  try {
    const ks = Object.keys(m);
    if (ks.length > 6) {                       /* 最多 6 台设备，旧的先丢 */
      ks.sort(function (a, b) { return (m[b]._at || 0) - (m[a]._at || 0); });
      ks.slice(6).forEach(function (k) { delete m[k]; });
    }
    prefSet('jddev_pool', JSON.stringify(m));
  } catch (e) {}
}
function devPoolPut(uuid, fields, hasTicket) {
  if (!uuid) return null;
  const pool = devPoolRead();
  const cur = (pool[uuid] && typeof pool[uuid] === 'object') ? pool[uuid] : {};
  const put = function (k) {
    const v = String(fields[k] || '').trim();
    if (v && cur[k] !== v) { cur[k] = v; cur._at = NOW; }
  };
  DEV_STABLE.forEach(put);
  if (hasTicket) DEV_SESSION.forEach(put);
  cur.uuid = uuid;
  if (fields && fields.__pin) cur._pin = String(fields.__pin);
  pool[uuid] = cur;
  devPoolWrite(pool);
  return cur;
}
function devPoolDrop(uuid) {
  if (!uuid) return;
  const pool = devPoolRead();
  if (pool[uuid]) { delete pool[uuid]; devPoolWrite(pool); }
}
function devPoolGet(uuid) {
  const pool = devPoolRead();
  return (pool[uuid] && typeof pool[uuid] === 'object') ? pool[uuid] : {};
}

/* 京东设备 uuid 实测是 32 位十六进制（863b9dc20a21c7356ef7a92bbff4fa1e）；
   老文档里也见过纯数字型。放宽成 16~64 位十六进制 —— 只挡「空 / 截断 / 明显是 pin」的脏值。 */
function isUuidLike(v) {
  return /^[A-Za-z0-9]{16,64}$/.test(String(v || '').trim());
}

/* ★ 2026-12-15（老大定「uuid 抓不到用老的」）：
   从设备池里按 pin 找这台机的老 uuid。同 pin 多格时取最近一次建票的那格（_at 最大）。
   pin 为空（没有账号身份）时一律不猜 —— 猜错就是把别的手机的 uuid 写进这张票。 */
function devPoolUuidByPin(pin) {
  if (!pin) return '';
  try {
    const pool = devPoolRead();
    const ks = Object.keys(pool).filter(function (k) {
      const v = pool[k];
      return v && String(v._pin || '') === String(pin) && isUuidLike(k);
    });
    if (!ks.length) return '';
    ks.sort(function (a, b) { return (pool[b]._at || 0) - (pool[a]._at || 0); });
    return ks[0];
  } catch (e) { return ''; }
}

/* 这台机是哪个 uuid：本请求 > 同 pin 已有行 > 设备池(同 pin) > JD_DEVICE。返回 '' 表示确定不了。 */
function curUuid(ckObj, oldObj, devRec, pin) {
  return String((ckObj && ckObj['uuid'])
    || (oldObj && oldObj['uuid'])
    || devPoolUuidByPin(pin)
    || (devRec && devRec.uuid) || '').trim();
}

/* ★ 2026-12-15：写票时给「同一台手机」补字段。补什么、不补什么：
   · 白名单里只放**硬指纹**（UA / 品牌 / 机型 / 系统版本 / build / 客户端版本 / 分辨率）——
     这些和 uuid 一样是「这台机」的属性，换个包抓到的还是同一份，补进去不造假。
   · eid / wg-sdk-token / sdtoken / mba_muid / unionwsws 这些是**会话票**：
     补进来的不是这个会话的票，服务端一比就露馅，比「缺」更糟 → 一律不补。
   · 来源顺序：同 pin 现有行（老票里的老值）→ 设备池里同 uuid 的格。 */
const DEV_FILL_KEYS = ['User-Agent', 'd_brand', 'd_model', 'os_version', 'build', 'client_version', 'screen', 'osVersion', 'clientVersion'];
function devFill(oldObj, uuid, pin) {
  const out = {};
  if (!uuid) return out;
  const src = devPoolGet(uuid);
  for (let i = 0; i < DEV_FILL_KEYS.length; i += 1) {
    const k = DEV_FILL_KEYS[i];
    const v = String((oldObj && oldObj[k]) || src[k] || '').trim();
    if (v) out[k] = v;
  }
  return out;
}

/* 从 JD_DEVICE 里按 pin 取设备记录（格式见 handleJd 设备段注释） */
function devByPin(envs, pin) {
  try {
    const raw = String((envs && (envs.JD_DEVICE || envs['JD_DEVICE'])) || '');
    const lines = raw.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const ln = lines[i].trim();
      if (!ln) continue;
      const f = ln.split('#');
      let p0, dev;
      if (f.length >= 11 && f[0] === f[1]) { p0 = f[0]; dev = f.slice(2); }
      else if (f.length >= 10) { p0 = f[0]; dev = f.slice(1); }
      else continue;
      if (p0 !== pin) continue;
      return { ua: dev[0] || '', uuid: dev[1] || '', eid: dev[2] || '', wg: dev[3] || '' };
    }
  } catch (e) {}
  return null;
}

function mergeCookie(existing, incoming) {
  if (!existing) return serializeCookie(incoming);
  const base = parseCookie(existing);
  Object.keys(incoming).forEach(function (k) {
    if (CRED_KEYS.indexOf(k) >= 0 || !(k in base)) base[k] = incoming[k];
  });
  return serializeCookie(base);
}

/* 极简 hash（FNV-1a 32 位），只用来做「票变了没」的指纹，不做安全用途 */
function shortHash(str) {
  let h = 0x811c9dc5;
  const t = String(str || '');
  for (let i = 0; i < t.length; i++) {
    h ^= t.charCodeAt(i);
    h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
  }
  return h.toString(16);
}

/*
 * 「新值优先」合并：旧的只用来**补齐**新值没带的键，新值全部覆盖。
 *
 * 为什么需要它：`mergeCookie` 是「指纹键保留」，对京东正确（38 个指纹键不能丢），
 * 但对**纯 cookie 类**变量（值得买的 SMZDM_COOKIE）是错的 —— 那里 sess/user
 * 本身就是凭证，必须被新值覆盖。用错策略的结果是「新票写不进去，永远是旧票」。
 */
function mergeCookiePreferNew(existing, incoming) {
  const base = parseCookie(existing || '');
  const out = {};
  Object.keys(base).forEach(function (k) { out[k] = base[k]; });
  Object.keys(incoming).forEach(function (k) { out[k] = incoming[k]; });
  return serializeCookie(out);
}

function countKeys(s) {
  return String(s || '').split(';').filter(function (x) { return x.indexOf('=') > 0; }).length;
}

function crumbPinTag(pin) {
  return accountTag(String(pin || '').trim());
}

const JD_CRUMB_SAFE_KEYS = [
  'd_brand', 'd_model', 'osversion', 'os_version', 'build', 'appbuild',
  'clientversion', 'client_version', 'screen', 'networktype', 'network_type',
  'platform', 'lang'
];

/* ============================================================
 * 各平台 handler
 * 每个返回 [{ env, pin, build(oldValue) -> newValue|null, cron, note }]
 * ============================================================ */

/* ── 京东 ─────────────────────────────────────────────── */
function handleJd(ctx) {
  /* ★ 2026-12-13 v4：h5st 可从 query/body/header 识别；诊断只写路径、参数名和头值长度，
     不保存签名头值、账号哈希、完整 URL 或请求体片段。 */
  const _h5stProbe = (function () {
    try {
      const h = String(ctx.host || '');
      if (!/(^|\.)jd\.com$/i.test(h)) return [];
      /* h5st 可能在 URL、POST body 或 header；仅读取其 appId，不记录 h5st 本身。 */
      let h5 = paramOf(ctx.url, ctx.body, 'h5st') || getHeader(reqHeaders, 'h5st') || getHeader(reqHeaders, 'x-h5st') || '';
      try { h5 = decodeURIComponent(h5); } catch (e) {}
      const seg = String(h5).split(';');
      let appId = (seg[1] || '').trim();
      if (!/^[A-Za-z0-9_-]{5,40}$/.test(appId)) appId = '';
      const ua = String(getHeader(reqHeaders, 'user-agent') || '').slice(0, 20);
      const _d = new Date(NOW + 8 * 3600 * 1000);
      const _p = function (n) { return (n < 10 ? '0' : '') + n; };
      const _stamp = _p(_d.getUTCHours()) + ':' + _p(_d.getUTCMinutes()) + ':' + _p(_d.getUTCSeconds());
      const headers = ['h5st', 'x-h5st', 'j-e-c', 'x-rp-client', 'jdgs', 'x-referer-package'];
      const headerState = headers.map(function (name) {
        const value = String(getHeader(reqHeaders, name) || '');
        return name + (value ? ':' + value.length : ':0');
      }).join(',');
      const u = String(ctx.url || '');
      const qs = u.indexOf('?') >= 0 ? u.slice(u.indexOf('?') + 1).split('#')[0] : '';
      const names = qs.split('&').map(function (x) {
        try { return decodeURIComponent(x.split('=')[0].replace(/\+/g, ' ')); }
        catch (e) { return x.split('=')[0]; }
      }).filter(function (x) { return x; });
      const bodyText = String(ctx.body || '');
      const bodyIsJson = /^\s*[\[{]/.test(bodyText);
      const bodyNames = bodyIsJson ? [] : bodyText.split('&').map(function (x) {
        try { return decodeURIComponent(x.split('=')[0].replace(/\+/g, ' ')); }
        catch (e) { return x.split('=')[0]; }
      }).filter(function (x) { return x; });
      const paramNames = names.concat(bodyNames.filter(function (x) { return names.indexOf(x) < 0; })).slice(0, 60);
      const fn = names.indexOf('functionId') >= 0
        ? paramOf(u, '', 'functionId').slice(0, 40)
        : (bodyNames.indexOf('functionId') >= 0 ? paramOf('', bodyText, 'functionId').slice(0, 40) : '');
      const line = _stamp + ' appid=' + (appId || 'none') + ' ua=' + ua
        + ' host=' + h + ' path=' + pathOf(u) + ' fn=' + fn
        + ' params=[' + paramNames.join(',') + '] bodyFields=' + bodyNames.length
        + ' sigHdr=[' + headerState + ']';
      return [{
        env: 'JD_H5ST_APPID', pin: '_', cron: 0, note: 'h5st appId探针', quiet: true,
        build: function (old) {
          const rows = String(old || '').split('\n').map(function (x) { return x.trim(); })
            .filter(function (x) {
              return /^[0-9]{2}:[0-9]{2}:[0-9]{2} appid=(?:[A-Za-z0-9_-]{5,40}|none) ua=[^ ]{0,20} host=[A-Za-z0-9.-]+ path=\/[^ ?#]* fn=[A-Za-z0-9_.-]{0,40} params=\[[A-Za-z0-9_.,-]*\] bodyFields=\d+ sigHdr=\[[A-Za-z0-9_:,-]*\]$/.test(x);
            });
          const _key = 'host=' + h + ' path=' + pathOf(u) + ' fn=' + fn;
          if (rows.some(function (r) { return r.indexOf(_key) >= 0; })) return null;
          rows.unshift(line);
          return rows.slice(0, 40).join('\n');
        },
      }];
    } catch (e) { return []; }
  })();

  /* ★ 2026-11-10 诊断（放在最前面，任何 early-return 之前都会写）：
     把 api.m.jd.com 上带的请求头名字记到 JD_HEADERS（只记名字，不含值）。
     有了它就能判断：是「规则没触发」还是「头里没有 eid/wg」。 */
  const _probe = (function () {
    try {
      const names = Object.keys(reqHeaders || {}).map(function (k) { return String(k).toLowerCase(); }).sort();
      if (!names.length) return [];
      const v = 'headers=' + names.join(',');
      return [{
        env: 'JD_HEADERS', pin: '_', cron: 0, note: '头名诊断', quiet: true,
        build: function (old) {
          const cur = String(old || '').trim();
          if (cur === v) return null;
          return v;
        },
      }];
    } catch (e) { return []; }
  })();

  /* ★ 2026-11-25 wskey 探针（自动适配版）
     京东把 wskey 藏在哪个子域一直在变（社区脚本用的是 blackhole.m.jd.com/getinfo）。
     这里对**所有 *.jd.com** 请求记录一条 `时:分:秒 host=… n=… wskey=Y/N keys=…`（只记键名），
     节流规则：重点域名（blackhole/perf/im-x/msg.m/wskey）或**带 wskey** 立即记；
     其它域名同一 host 30 分钟最多一条，最多留 60 个 host —— 不刷爆青龙。 */
  const _ckProbe = (function () {
    try {
      const h = String(ctx.host || '');
      if (!/(^|\.)jd\.com$/i.test(h)) return [];
      const ckx = ctx.cookie || {};
      const hasW = !!ckx['wskey'];
      const hasP = !!(ckx['pt_key'] || ckx['light_key']);
      /* ★ 2026-12-12：带 pt_key 的请求无条件记录（原来被 30 分钟节流吃掉，
         导致排查「为什么 App 抓不到 pt_key」时看不到证据）。 */
      const keyHost = hasP || /(^|\.)(blackhole\.m|perf\.m|im-x|msg\.m|wskey)\.jd\.com$/i.test(h);
      const mapKey = 'ckdbg_hosts';
      let map = {};
      try { map = JSON.parse(prefGet(mapKey, '{}') || '{}') || {}; } catch (e) { map = {}; }
      const lastTs = Number(map[h] || 0);
      if (!hasW && !keyHost && NOW - lastTs < 30 * 60000) return [];
      map[h] = NOW;
      const hs = Object.keys(map);
      if (hs.length > 60) {
        hs.sort(function (a, b) { return map[a] - map[b]; })
          .slice(0, hs.length - 60).forEach(function (x) { delete map[x]; });
      }
      prefSet(mapKey, JSON.stringify(map));
      const keys = Object.keys(ckx).map(function (k) { return String(k).toLowerCase(); }).sort();
      const d = new Date(NOW + 8 * 3600 * 1000);
      const p2 = function (n) { return (n < 10 ? '0' : '') + n; };
      const stamp = p2(d.getUTCHours()) + ':' + p2(d.getUTCMinutes()) + ':' + p2(d.getUTCSeconds());
      /* 只留最近 6 条，最新在最上面 —— 一眼能看出京东到底在哪些子域上带哪些键 */
      /* ★ 2026-12-09：网页域（www/passport）也记键名 —— 排查 thor 为什么抓不到时，
         只有 n=21 看不出到底是哪 21 个键，无从判断是「被截断」还是「本来就不带 thor」。 */
      const isWebProbe = /^(www|passport)\.jd\.com$/i.test(h);
      const showKeys = hasW || hasP || isWebProbe;
      const line = (stamp + ' ' + h + ' n=' + keys.length
        + ' P=' + (hasP ? 'Y' : 'N') + ' W=' + (hasW ? 'Y' : 'N')
        + (showKeys ? ' keys=' + keys.join(',') : '')).slice(0, 500);
      return [{
        env: 'JD_CKDBG', pin: '_', cron: 0, note: 'wskey探针', quiet: true,
        build: function (old) {
          const rows = String(old || '').split('\n')
            .map(function (x) { return x.trim(); })
            .filter(function (x) { return /^[0-9]{2}:[0-9]{2}:[0-9]{2}\s/.test(x) && x !== line; });
          rows.unshift(line);
          const out = rows.slice(0, 20).join('\n');
          if (out === String(old || '').trim()) return null;
          return out;
        },
      }];
    } catch (e) { return []; }
  })();

  const ck = ctx.cookie;
  /* ★ 2026-12-09：区分「网页域」与「App 域」。
     www.jd.com / passport.jd.com 是浏览器登录产生的票（thor / pt_key 都是网页版），
     如果也写进 JD_COOKIE，会把手机 App 的 app_open 票冲掉（今天实测踩到）。
     所以网页域只写 WEBJD_COOKIE，绝不碰 JD_COOKIE / JD_WSKEY。 */
  const _h0 = String(ctx.host || '').toLowerCase();
  const isWebJd = /^(www|passport)\.jd\.com$/.test(_h0) || _h0 === 'jd.com';
  if (isWebJd) {
    /* 2026-12-09 诊断：网页域到底带了哪些键、thor/pin 判定落到哪一步 */
    const _ks = Object.keys(ck).map(function (k) { return String(k).toLowerCase(); }).join(',');
    log('jd | 网页域 ' + _h0 + ' keys=' + _ks);
    log('jd | 网页域判定 thor.len=' + (ck['thor'] ? String(ck['thor']).length : 0)
      + ' pin=' + (ck['pt_pin'] || ck['pin'] ? maskAccount(ck['pt_pin'] || ck['pin']) : '(无)')
      + ' → 写入条件 ' + ((ck['thor'] && String(ck['thor']).length >= 30) ? 'thor✓' : 'thor✗'));
  }
  /* 2026-11-25：京东新版 Cookie 里账号名可能只叫 `pin`（blackhole/perf 这类域名就是），
     pt_pin 是老的。两个都认，否则抓到 wskey 也会因为「没有 pin」被判无效。 */
  const pin = ck['pt_pin'] || ck['pin'] || '';
  const ptKey = ck['pt_key'] || ck['light_key'] || '';
  const wskey = ck['wskey'] || '';
  /* ★ 2026-12-09：网页版京东（www.jd.com）登录态的 thor —— 提交评价接口只认它，
     手机 App 的 pt_key 用不了（JDOOK 的 jd_pingjia.py 明确要求 WEBJD_COOKIE）。
     thor 只在网页域出现，长度约 40~120，抓到了就单独写一个变量。 */
  const thor = ck['thor'] || '';
  const pinOk = validPin(pin);
  if (!pinOk) {
    /* 说清楚是「挡掉了」而不是「没抓到」，不然排查时一头雾水 */
    log('jd | pin 被黑名单/格式挡掉（测试账号或格式异常）');
    if (!wskey) return _probe.concat(_ckProbe, _h5stProbe);
    /* 2026-11-26：京东特价版（以及新版 App）的 api.m.jd.com 只带 wskey + pin_hash，
       没有 pt_pin/pin。原逻辑在这里直接 return，wskey 永远写不进 JD_WSKEY。
       现在改成写「纯 wskey 行」，180 换 CK 时会从 genToken 的 pt_pin 反推账号。 */
    log('jd | 无 pin 只带 wskey（特价版）→ 写纯 wskey 行，交给 180 解析账号');
  }
  if (!ptKey && !wskey) return _probe.concat(_ckProbe, _h5stProbe);

  /* JD_CRUMBS 仅保存按 pin FNV 短哈希关联的白名单客户端元数据；
     每次账号更新会清理历史明文 pin 行与非白名单字段。 */
  const _crumbsJob = (function () {
    try {
      const pick = {};
      Object.keys(ck).forEach(function (k) {
        if (JD_CRUMB_SAFE_KEYS.indexOf(String(k).toLowerCase()) < 0) return;
        const v = String(ck[k] || '').trim();
        if (!v || v.length > 400) return;
        pick[k] = v.replace(/[;\n\r]/g, ' ');
      });
      if (!validPin(pin)) return [];
      return [{
        env: 'JD_CRUMBS', pin: pin, cron: 0, note: '非凭证字段', quiet: true,
        build: function (old) {
          const rows = splitLines(old);
          const pinTag = crumbPinTag(pin);
          const cur = rows.find(function (r) { return r.pin === pinTag || r.pin === pin; });
          const base = {};
          const previous = cur ? parseCookie(cur.cookie) : {};
          Object.keys(previous).forEach(function (k) {
            if (JD_CRUMB_SAFE_KEYS.indexOf(String(k).toLowerCase()) >= 0) base[k] = previous[k];
          });
          let added = 0;
          Object.keys(pick).forEach(function (k) {
            if (!base[k]) { base[k] = pick[k]; added += 1; }
          });
          const sameSafe = cur && cur.pin === pinTag
            && Object.keys(previous).length === Object.keys(base).length
            && Object.keys(base).every(function (k) { return previous[k] === base[k]; });
          if (!added && sameSafe) return null;
          if (!added && !cur) return null;
          const kept = rows.filter(function (r) { return r.pin !== pinTag && r.pin !== pin; });
          kept.push({ pin: pinTag, cookie: serializeCookie(base) });
          return joinLines(kept);
        },
      }];
    } catch (e) { return []; }
  })();

  const jobs = [].concat(_h5stProbe, _ckProbe, _crumbsJob);
  /* ★ thor 单独写 WEBJD_COOKIE（格式 pin#完整Cookie），供网页版接口用 */
  if (thor && thor.length >= 30 && pinOk && isWebJd) {
    jobs.push({
      env: 'WEBJD_COOKIE', pin: pin, cron: 0, note: 'thor',
      build: function (old, envs) {
        const rows = splitLines(old);
        let hit = null;
        for (let i = 0; i < rows.length; i++) if (rows[i].pin === pin) { hit = rows[i]; break; }
        /* ★ 2026-12-13：**只用「设备池里这台机的字段」补**。
           2026-12-12 那版用 _devFromEnv 从 JD_DEVICE 硬回填 —— 一旦 JD_DEVICE
           自己就是脏的（eid 假 / uuid 错位），脏值会被反复写进票。现在 JD_DEVICE
           只用来「找这台机是哪台」，值一律以设备池（真抓到的）为准。 */
        const _fill = devByPin(envs, pin);
        let _ck = ck;
        /* ★ 2026-12-15：本机 uuid 按证据链认（只认同 pin 的老值），别拿设备池「第一台」顶。
            认到就补进网页票；仍认不到 → 下面闸门拦下。 */
        try {
          const _old2 = hit ? parseCookie(hit.cookie) : {};
          const _uuid2 = curUuid(ck, _old2, _fill, pin);
          if (_uuid2) devPoolPut(_uuid2, _seenDevFields, true);
          if (!String(_ck['uuid'] || '').trim() && _uuid2) {
            _ck = {};
            Object.keys(ck).forEach(function (k) { _ck[k] = ck[k]; });
            _ck['uuid'] = _uuid2;
            log('jd | ↺ 本包无 uuid → 用本机老 uuid 补（' + _uuid2.slice(0, 8) + '…）');
          }
          /* 只补硬指纹（老值），不补 eid/wg 这类会话票 */
          const _f2 = devFill(_old2, _uuid2, pin);
          const _add = {};
          Object.keys(_f2).forEach(function (k) {
            if (!String(_ck[k] || '').trim()) _add[k] = _f2[k];
          });
          if (Object.keys(_add).length) {
            _ck = _ck === ck ? (function () { const o = {}; Object.keys(ck).forEach(function (k) { o[k] = ck[k]; }); return o; })() : _ck;
            Object.keys(_add).forEach(function (k) { _ck[k] = _add[k]; });
            log('jd | ⇆ 网页票按老值补指纹 ' + Object.keys(_add).join('/'));
          }
        } catch (e) {}
        /* 回填后再过一遍闸门；仍不齐就不写 */
        const _still = _jdFields(_ck);
        if (_still.length) {
          log('jd | ⛔ 补齐后仍缺 ' + _still.join('/') + ' → 本轮不写 JD_COOKIE');
          return null;
        }
        const merged = hit ? mergeKeepAll(hit.cookie, _ck) : serializeCookie(_ck);
        return upsertRow(old, pin, merged);
      },
    });
    log('jd | 抓到网页 thor → 写 WEBJD_COOKIE（' + maskAccount(pin) + '）');
  }
  /* ★ 2026-12-10：JD_COOKIE 必需字段闸门（对齐 jdck-xp v1.53）
     模块原话：「eid_token / wg-sdk-token 是必须项」「关键值不全，本轮未推送」。
     京东风控对缺 eid/uuid/wg 的票会判「Cookie 已失效」，写进青龙只会让脚本白跑。
     所以采到票先查 5 项，缺一项就**不写库**，改为推一条提示让老大去京东开一次 H5 页面。 */
  /* ★ 2026-12-12：京东 App 把「票」和「设备指纹」拆在不同请求里 ——
     pt_key/pt_pin 在 A 请求，uuid/eid 在 B 请求，任何单个请求都不全 →
     4 项闸门永远过不了。这里从 JD_DEVICE（本脚本自己存的）按 pin 回查补齐。 */
  function _devFromEnv(envs, pin) {
    try {
      const raw = String((envs && (envs.JD_DEVICE || envs['JD_DEVICE'])) || '');
      for (let i = 0; i < raw.split('\n').length; i++) {
        const ln = raw.split('\n')[i].trim();
        if (!ln) continue;
        const f = ln.split('#');
        /* 兼容 11 段（pin#pin#ua#uuid#eid#wg…）与 10 段（pin#ua#uuid#eid#wg…）*/
        let p0, dev;
        if (f.length >= 11 && f[0] === f[1]) { p0 = f[0]; dev = f.slice(2); }
        else if (f.length >= 10) { p0 = f[0]; dev = f.slice(1); }
        else continue;
        if (p0 !== pin) continue;
        return { ua: dev[0] || '', uuid: dev[1] || '', eid: dev[2] || '', wg: dev[3] || '' };
      }
    } catch (e) {}
    return null;
  }

  function _jdFields(ckObj) {
    /* ★ 2026-12-12：wg 降为可选。JDOOOK 官方 README 原文：
       「按脚本才需要 wg_token……只有 task_wegame / jd_ttgjd / task_ap /
         jd_yyy / task_finance / task_fish 这几条线会发这个字段。
         没有它的账号照样能跑其它脚本，跑到这几条线时会打印「缺少 wg-sdk-token」
         并跳过该账号。」
       所以闸门只卡 pt_key / pt_pin / uuid / eid 四项；缺 wg 照常入库（记一条日志）。 */
    /* 2026-12-13：闸门只挡「写进去会害人」的情况（缺票 / 缺 uuid）——
       缺 eid 时服务端那几步会跳号，但票本身还能用；旧逻辑一刀切 return null，
       那条请求里的 pt_key 就整个丢了（12-13 实测 2 号票就是这么没入库的）。 */
    /* ★ 2026-12-27：pin 允许 `pin`（perf/blackhole 请求只有这个键）、票允许 `light_key` 别名，
       跟 handleJd 里 pin/ptKey 的取法一致，避免把好包误判「缺 pt_pin/pt_key」。 */
    const need = [
      ['pt_key', ckObj['pt_key'] || ckObj['light_key'] || ''],
      ['pt_pin', ckObj['pt_pin'] || ckObj['pin'] || ''],
      ['uuid', ckObj['uuid'] || ''],
    ];
    const miss = [];
    for (let i = 0; i < need.length; i += 1) {
      if (!String(need[i][1]).trim()) miss.push(need[i][0]);
    }
    if (!String(ckObj['x-api-eid-token'] || '').trim() && !miss.length) {
      log('jd | ⓘ 这条包没带 eid（uuid/票都在，照常入库，eid 缺的脚本会跳号）账号=' + maskAccount(pin));
    }
    if (!miss.length && !String(ckObj['wg-sdk-token'] || '').trim()) {
      log('jd | ⓘ 无 wg-sdk-token（仅 5 条线需要，其余任务照跑）账号=' + maskAccount(pin));
    }
    return miss;
  }
  const _miss = _jdFields(ck);
  if (ptKey && pinOk && !isWebJd && _miss.length) {
    /* 2026-12-27：**只记日志，不弹通知** —— 本包缺 uuid 是 App 拆包常态，
       build() 会用同 pin 老行/设备池补齐并照常入库；真补不齐会在 build 里拦下并提示一次。 */
    log('jd | ⓘ 本包缺 ' + _miss.join('/') + '（账号=' + maskAccount(pin) + '）→ 先用设备池补，补齐照常入库');
  }
  /* ★ 2026-12-12 v1.15.0：闸门后移。
     原来「缺字段 → 不 push job」，导致 build() 里的 JD_DEVICE 回填永远跑不到
     （build 只有在 job 被 push 后才调用）——死循环：缺就不写，不写就没法补。
     现在缺字段也照常 push，在 build 里回填后重新过闸；补不齐再 return null。 */
  if (ptKey && pinOk && !isWebJd) {
    jobs.push({
      env: 'JD_COOKIE', pin: pin, cron: CFG.cron.jdSync,
      note: 'cookie',
      build: function (old, envs) {
        const rows = splitLines(old);
        let hit = null;
        for (let i = 0; i < rows.length; i++) if (rows[i].pin === pin) { hit = rows[i]; break; }
        /* ★ 2026-12-15（老大定「uuid 抓不到用老的」）：
            这台机的 uuid 按证据链认 —— 本请求 > 同 pin 现有行 > 设备池(同 pin) > JD_DEVICE；
            认到后用「老值」补**硬指纹**（UA/机型/系统…），会话票（eid/wg/sdtoken）不补。
            不再用 `Object.keys(devPoolRead())[0]` 猜设备，也不再删「别的 uuid」那格
            （多台手机 / 多号并行时那等于删掉别人的老值）。 */
        let _ck = ck;
        try {
          const _old = hit ? parseCookie(hit.cookie) : {};
          const _uuid = curUuid(ck, _old, devByPin(envs, pin), pin);
          if (_uuid) devPoolPut(_uuid, _seenDevFields, !!ptKey);
          const _filled = {};
          if (_uuid && !String(_ck['uuid'] || '').trim()) _filled['uuid'] = _uuid;
          const _fp = devFill(_old, _uuid, pin);
          Object.keys(_fp).forEach(function (k) {
            if (!String(_ck[k] || '').trim() && !_filled[k]) _filled[k] = _fp[k];
          });
          if (Object.keys(_filled).length) {
            _ck = {};
            Object.keys(ck).forEach(function (k) { _ck[k] = ck[k]; });
            Object.keys(_filled).forEach(function (k) { _ck[k] = _filled[k]; });
            log('jd | ⇆ 本包缺 ' + Object.keys(_filled).join('/') + ' → 用本机老值补齐');
          }
        } catch (e) {}
        /* ★ 2026-12-27：闸门真正后移到这里（补齐之后）。
           补不齐必需字段就不写库（写进去脚本也会跳过该号），并 6h/账号 提示一次；
           补齐成功就照常合并入库，不再误报。 */
        const _still = _jdFields(_ck);
        if (_still.length) {
          log('jd | ⛔ 补齐后仍缺 ' + _still.join('/') + ' → 本轮不写 JD_COOKIE（账号=' + maskAccount(pin) + '）');
          try {
            const _k = 'jdfield-miss-' + accountTag(pin);
            const _last = Number($persistentStore.read(_k) || 0);
            if (Date.now() - _last > 6 * 3600 * 1000) {
              $persistentStore.write(String(Date.now()), _k);
              if (typeof notify === 'function') {
                notify('京东CK 缺字段，本轮未入库',
                  maskAccount(pin) + ' 缺 ' + _still.join('/') + '\n去京东开一次「我的→京豆」补 uuid 再来');
              }
            }
          } catch (e) {}
          return null;
        }
        const merged = hit ? mergeKeepAll(hit.cookie, _ck) : serializeCookie(_ck);
        return upsertRow(old, pin, merged);
      },
    });
  } else if (ptKey) {
    log('jd | 有 pt_key 但没有 pin，无法按键合并 JD_COOKIE，跳过这一轮（等带 pin 的请求）');
  }
  if (wskey && !isWebJd) {
    const wskeyJob = {
      env: 'JD_WSKEY', pin: pinOk ? pin : '',
      key: wskey, ini: true,   /* v1.17.0：写 jdUser.ini jskey 用 */
      /* ★ 2026-12-08：原来写 `ptKey ? 0` —— 抓到同时有 pt_key 的请求时把 wskey 的 cron 置 0，
         等于「有 CK 就不采 jskey」。问题是极速版经常同一请求里带 pt_key+wskey，
         结果新 jskey 永远采不到（今天 17:45/18:08 两次都是这样丢的）。
         改成始终给 cron；值没变时 upsertWskeyLine 会 return null，不会真的触发。 */
      cron: CFG.cron.jdConvert,
      note: 'wskey',
      build: function (old, envs) {
        let p = pinOk ? pin : '';
        if (!p) {
          p = jdPinFromEnvs(envs, ck);
          if (p) {
            wskeyJob.pin = p;
            log('jd | 无 pin 的 wskey 按 JD_COOKIE 配对到 ' + maskAccount(p));
          }
        }
        /* ★ 2026-12-12：取 JD_WSCK 里同 pin 的那把 key，交给 upsertWskeyLine 做「防倒退」判断。
           JD_WSCK 是 251 同步的权威副本，极速版重发的旧流量不该盖掉它。 */
        let wscKey = '';
        try {
          const want = String(p || '').trim();
          if (want) {
            for (let i = 0; i < (envs || []).length; i += 1) {
              if (envs[i].name !== 'JD_WSCK') continue;
              const parts = String(envs[i].value || '').split('&');
              for (let j = 0; j < parts.length; j += 1) {
                const seg = parts[j].trim();
                const m = /pin=([^;]+);\s*jskey=([^&]+)/.exec(seg);
                if (m && m[1].trim() === want) { wscKey = m[2].trim(); break; }
              }
              break;
            }
          }
        } catch (e) {}
        /* ★ 2026-12-13（老大定：「wskey 整段抓取后自己去拼接配对 pin」）：
           配对不再只看本包 pt_pin，而是按证据强度依次尝试：
             ① 本包 pt_pin（最可靠）
             ② 本包 jdPinHash / pin_hash —— 按 JD_COOKIE 各行 pin 现算比对
             ③ 本包 unionwsws / mba_muid —— 同设备指纹，用 JD_COOKIE / JD_DEVICE 反查
             ④ 设备池同 uuid（看哪个号最近来过）
             ⑤ JD_WSKEY 里现有的「无 pin 纯行」直接接管（同一台手机换号重登）
           仍配不上才写「无 pin 纯行」，下一轮抓到带 pin 的包再合并。 */
        return upsertWskeyLine(old, p, wskey, wscKey, { ck: ck, envs: envs || [] });
      },
    };
    jobs.push(wskeyJob);
  }

  /* ③ JD_DEVICE —— 手机端 App 的设备指纹（2026-11-10 加）
   *
   * 为什么需要：新版京东活动脚本（JDOOOK 那套）要求 JD_COOKIE 里带
   *   user_agent / uuid / x-api-eid-token / wg-sdk-token / d_brand / d_model /
   *   osVersion / build / clientVersion —— 缺一项就跳过账号。
   * 这些**只能从 api.m.jd.com 的请求头拿到**，网页版 Cookie 里没有。
   *
   * 为什么不直接写进 JD_COOKIE：任务 172（sync_jd_cookie.py）按 `pin#cookie`
   *   两段解析，追加字段会把它的 cookie 段搞坏。所以单独一个变量，
   *   由启动器拼成完整格式再用。
   *
   * 值格式：pin#user_agent#uuid#eid_token#wg_token#d_brand#d_model#os_version#build#client_version
   */
  const _h = function (n) { return getHeader(reqHeaders, n) || ''; };
  /* ★ 2026-11-10：设备指纹多数**不在请求头里，而在 URL 查询串里**。
     实测 sh.jd.com/d?fl=...&x-api-eid-token=jdd01...&uuid=...&d_brand=apple…
     只读 headers 会永远采不到（这就是 JD_DEVICE 一直空的原因）。
     这里同时解析 query，头优先、query 兜底。 */
  const _q = (function (url) {
    const out = {};
    const s = String(url || '');
    const i = s.indexOf('?');
    if (i < 0) return out;
    s.slice(i + 1).split('&').forEach(function (kv) {
      if (!kv) return;
      const j = kv.indexOf('=');
      const k = (j < 0 ? kv : kv.slice(0, j)).toLowerCase();
      let v = j < 0 ? '' : kv.slice(j + 1);
      try { v = decodeURIComponent(v); } catch (e) {}
      if (k && out[k] === undefined) out[k] = v;
    });
    return out;
  })(ctx.url);

  /* ★ 2026-12-04 v1.13（借鉴京东 QX 抓包套件的「全文扫描」）：
     京东把设备/定位字段埋在四个地方，而且版本一换就搬家 ——
     请求头、URL 查询串、POST 表单/JSON body、Referer 里的深链。
     只读前两处会漏（wg-sdk-token 尤其常只在 body），这里再扫后两处。
     只认白名单键，避免把页面里的 brand/model 之类无关字段当成设备。 */
  const _scanKeys = ['uuid', 'openudid', 'aid', 'd_brand', 'd_model', 'osversion', 'os_version',
    'build', 'appbuild', 'screen', 'clientversion', 'client_version', 'partner',
    'networktype', 'network_type', 'platform', 'lang', 'eid_token', 'x-api-eid-token',
    'eidtoken', 'wg-sdk-token', 'wg_sdk_token', 'wgsdktoken', 'unionid', 'area', 'lng', 'lat',
    'gps_area', 'un_area', 'lbsArea', 'longitude', 'latitude'];
  const _scanText = String(ctx.url || '') + '\n'
    + String(getHeader(reqHeaders, 'referer') || '') + '\n'
    + String(getHeader(reqHeaders, 'x-referer') || '') + '\n'
    + String(ctx.body || '');
  const _alias = {
    'x-api-eid-token': 'eid_token', 'eid-token': 'eid_token', 'eidtoken': 'eid_token',
    'wg_sdk_token': 'wg-sdk-token', 'wgsdktoken': 'wg-sdk-token',
    'd-brand': 'd_brand', 'dbrand': 'd_brand',
    'd-model': 'd_model', 'dmodel': 'd_model',
    'os-version': 'os_version', 'osversion': 'os_version',
    'client-version': 'client_version', 'clientversion': 'client_version',
    'appbuild': 'build'
  };
  const _scan = (function (text, keys) {
    const out = {};
    const K = '(' + keys.map(function (k) { return k.replace(/-/g, '\\-'); }).join('|') + ')';
    const put = function (k, v) {
      const kk = _alias[String(k).toLowerCase()] || String(k).toLowerCase();
      if (out[kk] !== undefined) return;
      let d = String(v || '');
      try { d = decodeURIComponent(d); } catch (e) {}
      out[kk] = d;
    };
    const s = String(text || '');
    if (!s) return out;
    let m;
    const re1 = new RegExp('(?:^|[?&;,\\{\\s])' + K + '=([^&;"\\}\\s]{1,400})', 'gi');
    while ((m = re1.exec(s)) !== null) {
      if (!m[2]) continue;
      /* 逗号要保留（d_model=iPhone15,3 这类机型名带逗号），
         但后面若已经是「另一个 key=」就切掉，避免把 a=1,b=2 整段吞了。 */
      put(m[1], m[2].replace(/,[A-Za-z_][\w.\-]{0,30}=.*$/, '').replace(/,$/, ''));
    }
    const re2 = new RegExp('"' + K + '"\\s*:\\s*"([^"]{1,400})"', 'gi');
    while ((m = re2.exec(s)) !== null) { if (m[2]) put(m[1], m[2]); }
    return out;
  })(_scanText, _scanKeys);

  const _d = function () {
    for (let i = 0; i < arguments.length; i++) {
      const k = arguments[i];
      const hv = _h(k);
      if (hv) return hv;
      const qv = _q[String(k).toLowerCase()];
      if (qv) return qv;
      const sk = _alias[String(k).toLowerCase()] || String(k).toLowerCase();
      const sv = _scan[sk];
      if (sv) return sv;
    }
    return '';
  };
  /* 抓包优先；抓不到就用配置里写死的兜底（CFG.jdDev） */
  const _C = CFG.jdDev || {};
  const _pick = function (live, fallback) { return live || fallback || ''; };
  const dev = [
    _d('user-agent'),
    _pick(_d('uuid'), _C.uuid),
    _pick(_d('x-api-eid-token'), _C.eid),
    _pick(_d('wg-sdk-token'), _C.wg),
    _pick(_d('d_brand', 'd-brand', 'brand'), _C.brand),
    _pick(_d('d_model', 'd-model', 'model'), _C.model),
    _pick(_d('osversion', 'os-version', 'osVersion'), _C.os),
    _pick(_d('build'), _C.build),
    _pick(_d('clientversion', 'client-version', 'clientVersion'), _C.client),
  ];
  /* 2026-11-10 修：原来要求 client_version 必须有，但京东的 clientVersion
     多数请求**没有独立头**（README 也说「可以从 jdapp UA 取」）→ 门槛过不了 →
     JD_DEVICE 永远不写。现在改成：uuid+eid+wg 三个是硬门槛，
     build / clientVersion 缺了就从 UA 里解析补上。 */
  /* uuid 在部分抓包里是 base64 密文（如 hjudwgohxzVu96krv/T6Hg==），
     JDOOK 只收明文 hex。16 字节 base64 解出来正好 32 位 hex。 */
  (function () {
    const u = dev[1] || '';
    if (/^[0-9a-f]{32}$/i.test(u)) return;                 /* 已经是明文 */
    if (!/^[A-Za-z0-9+/=]{20,28}$/.test(u)) return;        /* 不像 base64 */
    try {
      const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
      let bits = '', out = '';
      for (let i = 0; i < u.length; i++) {
        const ch = u[i];
        if (ch === '=') break;
        const idx = A.indexOf(ch);
        if (idx < 0) return;
        bits += ('000000' + idx.toString(2)).slice(-6);
      }
      for (let i = 0; i + 8 <= bits.length; i += 8) {
        out += ('0' + parseInt(bits.slice(i, i + 8), 2).toString(16)).slice(-2);
      }
      if (out.length === 32) dev[1] = out;
    } catch (e) {}
  })();

  /* UA 兜底：抓包里常是 JD4iPhone 老格式，配置里不传 UA，
     这里用 client/build/os/brand/model/uuid 拼成脚本认的 jdapp; 格式。 */
  if (!dev[0] || !/^jdapp;/i.test(dev[0])) {
    if (dev[8] && dev[1]) {
      const _osu = String(dev[6] || '18.0').replace(/\./g, '_');
      dev[0] = ('jdapp;iPhone;%s;;;M/5.0;appBuild/%s;jdSupportDarkMode/0;'
        + 'Mozilla/5.0 (iPhone; CPU iPhone OS %s like Mac OS X) AppleWebKit/605.1.15 '
        + '(KHTML, like Gecko) Mobile/15E148;supportJDSHWK/1;uuid=%s;osVersion=%s;'
        + 'd_brand=%s;d_model=%s')
        .replace('%s', dev[8]).replace('%s', dev[7] || '171195')
        .replace('%s', _osu).replace('%s', dev[1])
        .replace('%s', dev[6] || '18.0').replace('%s', dev[4] || 'apple')
        .replace('%s', dev[5] || 'iPhone');
    }
  }

  const _ua = dev[0] || '';
  const _mb = /appBuild\/(\d+)/.exec(_ua);
  if (!dev[7] && _mb) dev[7] = _mb[1];                         /* build */
  if (!dev[8]) {
    const _mv = /jdapp;[^;]*;\s*([0-9][0-9.]*)/.exec(_ua) || /appVersion\/([0-9.]+)/.exec(_ua);
    if (_mv) dev[8] = _mv[1];
  }
  /* ★ 2026-12-04 v1.13：eid / wg 形态校验（借鉴 QX 套件）。
     全文扫描会把 body 里形似的串也捞出来，先过一道形态闸：
     必须 jdd 开头、长度 ≥40，否则一律当没抓到，避免把乱码写进 JD_DEVICE
     让 JDOOK 拿着假指纹去撞风控。 */
  const _looksTok = function (v) { return /^jdd[A-Za-z0-9_\-]{40,390}$/.test(String(v || '')); };
  if (dev[2] && !_looksTok(dev[2])) {
    log('jd | eid 形态不像京东 token，丢弃（' + String(dev[2]).length + ' 字符）');
    dev[2] = '';
  }
  if (dev[3] && !_looksTok(dev[3])) {
    log('jd | wg 形态不像京东 token，丢弃（' + String(dev[3]).length + ' 字符）');
    dev[3] = '';
  }

  /* ★ 2026-11-10 实测：京东的 x-api-eid-token 与 wg-sdk-token 都是 jdd01 开头、
     长度 116，抓包里往往只有前者。JDOOK 那套硬要 wg，实测拿 eid 顶上去它能接受
     （任务真的跑起来了）。所以 wg 缺失时用 eid 兜底。 */
  /* ★ 2026-12-12 撤回 eid→wg 兜底（12-12 实测：JD_DEVICE 里 eid==wg 100% 相同，
     京东风控识破假 wg，App 线一律判「字段残缺」）。缺 wg 就留空，
     _jdFields 闸门会拦住不写库，避免拿假指纹撞风控。 */

  /* ★ 2026-12-12：JD_DEVICE 的写入门槛放宽到 **uuid + eid**（wg 可空）。
     理由：撤回 eid→wg 兜底后真 wg 经常抓不到，若仍要求三项，
     JD_DEVICE 会永远写不进（uuid/eid 都白采了）。
     wg 的真假由 JD_COOKIE 那边的 _jdFields 5 项闸门把关，这里只负责存。 */
  /* ★ 2026-12-13：设备字段池 —— 京东把「票」和「设备指纹」拆在不同包里，
     A 包只有 pt_key、B 包只有 uuid/eid。这里把每个包实抓到的设备字段收起来，
     写票时按 uuid 拼成一张完整票（详见 loon-harvest 顶部 1.15.1 说明）。
     ⚠ 只取本包实值，不用 CFG.jdDev 兜底 —— 兜底值是配置里写死的，混进来等于造假指纹。 */
  const _seenDevRaw = (function () {
    const o = {
      'uuid': String(dev[1] || ''),
      'x-api-eid-token': String(dev[2] || ''),
      'wg-sdk-token': String(dev[3] || ''),
      'd_brand': String(dev[4] || ''),
      'd_model': String(dev[5] || ''),
      'os_version': String(dev[6] || ''),
      'build': String(dev[7] || ''),
      'client_version': String(dev[8] || ''),
      'screen': _d('screen'),
      'sdtoken': ck['sdtoken'] || '',
      'mba_muid': ck['mba_muid'] || '',
      '3AB9D23F7A4B3C9B': ck['3AB9D23F7A4B3C9B'] || '',
      '3AB9D23F7A4B3CSS': ck['3AB9D23F7A4B3CSS'] || '',
    };
    o['unionwsws'] = ck['unionwsws'] || '';
    o['whwswswws'] = ck['whwswswws'] || '';
    return o;
  })();
  const _seenDevFields = _seenDevRaw;
  /* 设备池记「这台机最近是哪个号」：wskey 无 pin 时按设备兜底配对用 */
  _seenDevRaw.__pin = pinOk ? pin : '';
  /* ★ 2026-12-15：本请求没带 uuid 时，**用这个 pin 的老 uuid 入池**（老大定「抓不到用老的」）——
     不然每次只有票的包都会按空 uuid 跳过，池子里那台机的字段永远刷不到新。
     只用同 pin 认过的老 uuid，绝不拿池里别的设备顶。 */
  if (pinOk) {
    const _uuidSeen = String(_seenDevFields['uuid'] || '') || devPoolUuidByPin(pin);
    if (_uuidSeen) {
      const _f = {};
      Object.keys(_seenDevFields).forEach(function (k) { _f[k] = _seenDevFields[k]; });
      _f['uuid'] = _uuidSeen;
      _f.__pin = pin;
      devPoolPut(_uuidSeen, _f, !!(ptKey || ck['thor']));
    }
  }

  /* 2026-12-13：JD_DEVICE 只要抓到 uuid 就写（eid 可空，本来就是两包分开来的） */
  const devOk = !!dev[1];
  if (devOk && pinOk) {
    /* ★ 2026-12-12 修：原来这里已经拼了 pin，joinLines() 又按 `pin + '#' + cookie` 加一次
       → JD_DEVICE 每行变成 `pin#pin#ua#...`，所有字段整体错位一位，
         JD_COOKIE 拼接时取到的是 pin 而不是 UA。现只拼字段本身。 */
    const row = dev.map(function (x) { return String(x || '').replace(/[#\n\r]/g, ' '); }).join('#');
    jobs.push({
      env: 'JD_DEVICE', pin: pin, cron: 0, note: '设备指纹',
      build: function (old) {
        const cur = splitLines(old).find(function (r) { return r.pin === pin; });
        if (cur && String(cur.cookie || '') === row) return null;   /* 没变就不写，省一次面板请求 */
        return upsertRow(old, pin, row);
      },
    });
  }

  /* ③.5 LOON_JDDEV —— 设备字段池快照（2026-12-13）
   * 只写「有/缺 哪些字段名」，不含值：用来判断「票到底齐不齐」。
   * 字段按本机 uuid 归一，所以两台手机不会互相污染。
   * cron 0：只记录，不触发下游任务。 */
  if (pinOk) {
    jobs.push({
      env: 'LOON_JDDEV', pin: pin, cron: 0, note: '设备池', quiet: true,
      build: function (old, envs) {
        const _row = splitLines(old).find(function (r) { return r.pin === pin; });
        const _u = curUuid(ck, _row ? parseCookie(_row.cookie) : {}, devByPin(envs, pin), pin);
        const pool = devPoolGet(_u);
        const names = DEV_STABLE.concat(DEV_SESSION);
        const have = names.filter(function (k) { return String(pool[k] || '').trim(); });
        const miss = names.filter(function (k) { return !String(pool[k] || '').trim(); });
        const line = maskAccount(pin) + '#' + have.map(function (k) { return k + '=1'; }).join(';');
        const rows = String(old || '').split('\n').map(function (x) { return x.trim(); })
          .filter(function (x) { return x && x.split('#')[0] !== maskAccount(pin); });
        rows.unshift(line);
        const out = rows.slice(0, 10).join('\n');
        return out === String(old || '').trim() ? null : out;
      },
    });
  }

  /* ④ JD_LOCATION —— 守护豆田的实时定位（2026-11-22 加）
   * 来源：api.m.jd.com 的 POST 表单或 Referer / URL 里的
   *       gps_area / area / un_area、lng / lat，以及 tttparams。
   * tttparams 是带前缀的 base64 JSON，这里只把原样字符串送回青龙，
   * 由 account_common.location_from_referer() 解码（它已处理干扰码）。
   * 格式：pin#area#lng#lat#tttparams（后 4 段可空，至少一段有值才写）。
   */
  (function () {
    const _bodyVal = function (name) {
      const m = new RegExp('(?:^|&)' + name + '=([^&]*)', 'i').exec(ctx.body || '');
      if (!m) return '';
      try { return decodeURIComponent(m[1]); } catch (e) { return m[1]; }
    };
    const _val = function (names) {
      for (let i = 0; i < names.length; i++) {
        const v = _d(names[i]) || _bodyVal(names[i]);
        if (v) return v;
      }
      return '';
    };
    const _ttt = (function () {
      const srcs = [ctx.body || '', getHeader(reqHeaders, 'referer') || '', ctx.url || ''];
      for (let i = 0; i < srcs.length; i++) {
        const m = /(?:^|[?&#])tttparams=([^&#\s"'\\]+)/i.exec(srcs[i]);
        if (m) { try { return decodeURIComponent(m[1]); } catch (e) { return m[1]; } }
      }
      return '';
    })();
    const area = _val(['gps_area', 'area', 'un_area', 'lbsArea']);
    const lng = _val(['lng', 'longitude']);
    const lat = _val(['lat', 'latitude']);
    if (!pinOk || (!area && !lng && !lat && !_ttt)) return;   /* 无 pin 不写 JD_LOCATION，避免空 pin 行 */
    const clean = function (x) { return String(x || '').replace(/[#\n\r]/g, ' '); };
    const row = [pin, clean(area), clean(lng), clean(lat), clean(_ttt)].join('#');
    jobs.push({
      env: 'JD_LOCATION', pin: pin, cron: 0, note: '守护豆田定位',
      build: function (old) {
        const cur = splitLines(old).find(function (r) { return r.pin === pin; });
        if (cur && String(cur.cookie || '') === row) return null;
        /* 新值只补空段，已有真值不被后来的空值冲掉 */
        const prev = cur ? String(cur.cookie || '').split('#') : ['', '', '', '', ''];
        const merged = [pin, clean(area) || (prev[1] || ''), clean(lng) || (prev[2] || ''),
                        clean(lat) || (prev[3] || ''), clean(_ttt) || (prev[4] || '')].join('#');
        if (cur && String(cur.cookie || '') === merged) return null;
        return upsertRow(old, pin, merged);
      },
    });
  })();
  return jobs;
}

/* ── 淘宝 / 饿了么 / 闪购 ──────────────────────────────── */
function handleTaobao(ctx) {
    dbg('taobao | ' + pathOf(ctx.url) + ' ｜ cookie ' + Object.keys(ctx.cookie || {}).length + ' 键' + (getHeader(reqHeaders, 'x-umt') ? ' ｜ x-umt ' + getHeader(reqHeaders, 'x-umt').length + ' 字符' : ''));
  const jobs = [];

  /* ① x-umt 设备头 —— 幸运星领奖必须要它，这是唯一能拿到真值的地方 */
  const umt = getHeader(reqHeaders, 'x-umt') || getHeader(reqHeaders, 'x-umidtoken');
  /* ★ 2026-11-11 诊断 v2：把每一次命中规则的淘宝/闪购请求都记下来（最近 4 条）。
   * 格式 `时:分:秒 umt=32/no-umt <url>`。
   * 三种结论：LOON_DBG 不动 = 规则没命中；全是 no-umt = 命中了但该请求天生不带这个头；
   * 出现 umt=NN = 采到了。5 秒节流，避免一次点击几十个请求刷爆面板。 */
  {
    const _now = Date.now();
    const _last = parseInt(prefGet('tb_dbg_at', '0') || '0', 10) || 0;
    if (_now - _last > 5000) {
      prefSet('tb_dbg_at', String(_now));
      let _seen = [];
      try { _seen = JSON.parse(prefGet('tb_seen', '[]') || '[]'); } catch (e) { _seen = []; }
      if (!Array.isArray(_seen)) _seen = [];
      const _u = String(ctx.url || '');
      const _line = new Date().toISOString().slice(11, 19) + ' '
        + (umt ? ('umt=' + umt.length) : 'no-umt') + ' ' + pathOf(_u);
      _seen.push(_line);
      if (_seen.length > 4) _seen = _seen.slice(-4);
      prefSet('tb_seen', JSON.stringify(_seen));
      jobs.push({
        env: 'LOON_DBG', pin: '_', cron: 0, note: '诊断', quiet: true,
        build: function () { return _seen.join('\n'); },
      });
    }
  }
  /* ★ 2026-11-11：门槛从 40 降到 16。
   * 证据：GitHub Moli-X/Resources Script/Ali.js 里阿里系真机请求的 x-umt 是
   * `58YB2PZLPC8C8RKHR1u9Yzg4XNwg8r0D` —— 32 字符。原来的 >=40 会把真值直接丢掉，
   * 表现就是「其他变量都在更新、只有 MD_UMT 永远停在占位符」。
   * 只要不是中文、长度够 16，就当 umt 收下（服务端还有一层占位符过滤）。 */
  if (umt && umt.length >= 16 && !/[^\x20-\x7e]/.test(umt)) {
    jobs.push({
      env: 'MD_UMT', pin: '_', cron: 0, note: 'x-umt',
      build: function (old) { return umt === String(old || '').trim() ? null : umt; },
    });
  }

  /* ② TB_LUCKYSTAR_ACCOUNTS —— ⚠️ 默认【不写】！
   *
   * 11-06 实测踩到的坑：闪购要的是 ele.me 会话票，其中 `_m_h5_tk` 是 mtop 签名 token，
   * 每次请求后由 **Set-Cookie** 下发新值。Loon 的 http-request 类型**拿不到响应头**，
   * 只能抓到请求里带的旧 token —— 写进面板会把 ActivityHub 扫码产的新票覆盖成旧的，
   * 表现就是 176 任务秒失败（0.1s / NET_ERROR / 登录态失效），而票「看起来」33 个键全在。
   *
   * 所以淘宝票交给 ActivityHub（完整浏览器，能拿最新 _m_h5_tk），Loon 只抓 x-umt。
   * 真要开：argument 里加 tbcookie=1
   */
  if (String(ARG.tbcookie || ARG.TBCOOKIE || '') === '1') {
    const ck = ctx.cookie;
    const keys = Object.keys(ck);
    if (keys.length >= 3) {
      const id = ck['unb'] || ck['munb'] || ck['USERID'] || ck['userId'] || ck['_tb_token_'] || '';
      if (id) {
        const cookieStr = serializeCookie(ck);
        jobs.push({
          env: 'TB_LUCKYSTAR_ACCOUNTS', pin: id, cron: 0, note: 'cookie',
          build: function (old) {
            const rows = splitLines(old);
            let hit = null;
            for (let i = 0; i < rows.length; i++) if (rows[i].pin === id) { hit = rows[i]; break; }
            const merged = hit ? mergeCookiePreferNew(hit.cookie, ck) : cookieStr;
            return upsertRow(old, id, merged);
          },
        });
      }
    }
  } else {
    dbg('taobao | 跳过 cookie（tbcookie≠1）—— 淘宝票交给 ActivityHub，Loon 只管 x-umt');
  }
  return jobs;
}

/* ── 闲鱼 ─────────────────────────────────────────────── */
function handleXianyu(ctx) {
    dbg('xianyu | ' + pathOf(ctx.url) + ' ｜ cookie ' + Object.keys(ctx.cookie || {}).length + ' 键' + (getHeader(reqHeaders, 'x-umt') ? ' ｜ x-umt ' + getHeader(reqHeaders, 'x-umt').length + ' 字符' : ''));
  const ck = ctx.cookie;
  const unb = ck['unb'] || ck['munb'] || '';
  if (!unb) return [];
  if (Object.keys(ck).length < 3) return [];
  return [{
    env: 'XIANYU_COOKIE', pin: unb, cron: 0, note: 'cookie',
    /* 两个需求同时满足：
       ① 有些请求只带 3~5 个 cookie，整串覆盖会把 sgcookie 等签名键冲掉 → 必须合并
       ② cookie2 / _m_h5_tk 是会轮换的凭证 → 必须**新值优先**
       所以用 mergeCookiePreferNew，不是 mergeCookie。 */
    build: function (old) {
      const rows = splitLines(old);
      let hit = null;
      for (let i = 0; i < rows.length; i++) if (rows[i].pin === unb) { hit = rows[i]; break; }
      const merged = hit ? mergeCookiePreferNew(hit.cookie, ck) : serializeCookie(ck);
      return upsertRow(old, unb, merged);
    },
  }];
}

/* ── 联通 ─────────────────────────────────────────────── */
function handleUnicom(ctx) {
  /* token 在请求头，appId 在 query，手机号藏在 UA 的 desmobile 里 */
  const token = getHeader(reqHeaders, 'token') || getHeader(reqHeaders, 'token_online');
    if (!token || String(token).length < 16) {
      dbg('unicom | 缺 token 头（拿到 ' + String(token || '').length + ' 字符）| ' + pathOf(ctx.url));
      return [];
    }

  const appId = paramOf(ctx.url, ctx.body, 'appId') || paramOf(ctx.url, ctx.body, 'appid')
             || paramOf(ctx.url, ctx.body, 'app_id') || '';
    if (!appId || appId.length < 20) {
      dbg('unicom | 缺 appId（拿到 ' + String(appId || '').length + ' 字符）| ' + pathOf(ctx.url));
      return [];
    }

  let phone = '';
  const ua = getHeader(reqHeaders, 'user-agent') || '';
  const m = ua.match(/desmobile[:\s]*(\d{11})/i);
  if (m) phone = m[1];
  if (!phone) {
    /* 有些接口把明文手机号放 query（少见，兜底） */
    const q = queryOf(ctx.url, 'desmobile');
    if (/^1\d{10}$/.test(q)) phone = q;
  }
    if (!phone) {
      dbg('unicom | 缺 desmobile 手机号 | UA=' + ua.slice(0, 60));
      return [];
    }

  const line = token + '#' + appId + '#' + phone;
  return [{
    env: 'chinaUnicomCookie', pin: phone, cron: 0, note: 'token',
    build: function (old) {
      /* ⚠️ chinaUnicomCookie 的格式是 `token#appid#手机号`，
         不是通用的 `pin#payload` —— 匹配键在**最后一段**，不能走 upsertRow。 */
      /* 只留真行：`token#appid#手机号` 三段**都要非空**。
         光数 # 不够 —— 形如 `##1XXXXXXXXXX` 的坏值也是 3 段，
         但 token/appid 全空，留着就是垃圾行。 */
      const rows = String(old || '').split('\n').map(function (x) { return x.trim(); })
        .filter(function (x) {
          if (!x) return false;
          const seg = x.split('#');
          return seg.length >= 3 && seg[0] && seg[1] && seg[seg.length - 1];
        });
      let hit = -1;
      for (let i = 0; i < rows.length; i++) {
        const segs = rows[i].split('#');
        if (segs[segs.length - 1].trim() === phone) { hit = i; break; }
      }
      if (hit >= 0) {
        if (rows[hit].trim() === line) return null;   // 没变
        rows[hit] = line;
      } else {
        rows.push(line);
      }
      return rows.join('\n');
    },
  }];
}

/* ── 值得买 ───────────────────────────────────────────── */
function handleSmzdm(ctx) {
    dbg('smzdm | ' + pathOf(ctx.url) + ' ｜ cookie ' + Object.keys(ctx.cookie || {}).length + ' 键' + (getHeader(reqHeaders, 'x-umt') ? ' ｜ x-umt ' + getHeader(reqHeaders, 'x-umt').length + ' 字符' : ''));
  const ck = ctx.cookie;
  /* 值得买的关键键：sess / user / smzdm_id
     ★ 12-22 v1.15.9：只认真正带 sess 的请求（sess 就是登录态）。
       原来 sess||user 都收、键数 ≥3 就写 —— App 里大量不带 sess 的小请求也会命中，
       每次都被当成「新 cookie」提交、写完还弹一条「已采集 · 值得买」。
       现在：① 必须带 sess；② 必须带 8 个以上键（太碎的包不写，免得把整串冲坏）。 */
  if (!ck['sess']) return [];
  if (Object.keys(ck).length < 8) return [];
  return [{
    env: 'SMZDM_COOKIE', pin: '_single', cron: 0, note: 'cookie',
    /* SMZDM_COOKIE 是纯 cookie 串（没有 pin# 前缀），所以 base 直接就是旧值。
       不合并的话，只带 3 个键的请求会把整串冲成 3 个键。 */
    build: function (old) {
      const base = String(old || '').trim();
      /* 占位值（不是 cookie 形态）不能当 base，否则会混进垃圾键 */
      const usable = base && base.indexOf('=') > 0 && base.indexOf('#') < 0;
      /* 新值优先 —— sess/user 就是凭证，必须覆盖，不能按「指纹键保留」处理 */
      const out = mergeCookiePreferNew(usable ? base : '', ck);
      return out === base ? null : out;
    },
  }];
}

/* ── 快递小哥 · 微信 unionId（2026-11-22 加） ─────────────────
 * 微信小程序接口头 lanlv-key 就是 unionId（不是请求体里的 shareUnionId）。
 * KDXG_UNIONID 格式：pt_pin=unionId，用 & 或换行分隔 —— 脚本按这个读。
 */
function handleKdxg(ctx) {
  const union = getHeader(reqHeaders, 'lanlv-key')
    || paramOf(ctx.url, ctx.body, 'unionId')
    || getHeader(reqHeaders, 'unionid') || '';
  if (!/^o[A-Za-z0-9_-]{10,40}$/.test(union)) {
    dbg('kdxg | unionId 不合格式（拿到 ' + String(union).slice(0, 10) + '…）');
    return [];
  }
  const pin = ctx.cookie['pt_pin'] || getHeader(reqHeaders, 'pt_pin')
    || getHeader(reqHeaders, 'ptPin') || '';
  if (!validPin(pin)) {
    dbg('kdxg | 没抓到 pt_pin，unionId 无法归属账号');
    return [];
  }
  return [{
    env: 'KDXG_UNIONID', pin: pin, cron: 0, note: 'unionId',
    build: function (old) {
      const rows = String(old || '').split(/[&\r\n,]+/).map(function (x) { return x.trim(); })
        .filter(function (x) { return x.indexOf('=') > 0; });
      const line = pin + '=' + union;
      let hit = -1;
      for (let i = 0; i < rows.length; i++) {
        if (rows[i].split('=')[0].trim() === pin) { hit = i; break; }
      }
      if (hit >= 0) {
        if (rows[hit] === line) return null;
        rows[hit] = line;
      } else {
        rows.push(line);
      }
      return rows.join('\n');
    },
  }];
}

/* ============================================================
 * 主流程
 * ============================================================ */

let doneCalled = false;
let CUR_PLAT = '';          /* 1.10：当前平台，供 finish() 清 busy 标记 */
function finish() {
  if (doneCalled) return;
  doneCalled = true;
  try { if (CUR_PLAT) prefSet('busy_' + CUR_PLAT, '0'); } catch (e) { /* ignore */ }
  try { $done({}); } catch (e) { /* ignore */ }
}

function pickPlatform(host) {
  for (let i = 0; i < PLATFORMS.length; i++) {
    const p = PLATFORMS[i];
    for (let j = 0; j < p.hosts.length; j++) {
      if (host === p.hosts[j] || host.endsWith('.' + p.hosts[j])) return p;
    }
  }
  /* ★ 2026-11-25 自动适配：京东域名太多（wskey 到底落在哪个子域一直在变），
     只要是 *.jd.com 就交给京东 handler；探针只记录、不乱写。 */
  if (/(^|\.)jd\.com$/i.test(host)) return PLATFORMS[0];
  return null;
}

function main() {
  const ssid = currentSsid();
  if (HOME_SSIDS.length && HOME_SSIDS.indexOf(ssid) === -1) {
    log('skip-ssid | 当前 SSID=' + (ssid || '(未知)') + '，不在家庭白名单');
    finish();
    return;
  }

  const host = hostOf(reqUrl);
  const plat = pickPlatform(host);
  if (!plat) {
    log('skip | 未登记的 host: ' + host);
    finish();
    return;
  }

  /* 1.10：并发闸门 —— 同一平台 20 秒内只允许一个实例真跑。
     京东 App 一次开屏会并发几十个请求，每个都全量跑一遍（取票+读变量+写变量），
     在 Loon 里表现为「Evaluate script timeout」把请求全卡住。其余实例直接放行。 */
  CUR_PLAT = plat.id;
  const busyKey = 'busy_' + plat.id;
  const busyAt = Number(prefGet(busyKey, 0)) || 0;
  if (busyAt && NOW - busyAt < 20000) {
    log(plat.id + ' | busy-skip | ' + Math.round((NOW - busyAt) / 1000) + 's 前已有实例在跑，本次直接放行');
    finish();
    return;
  }
  prefSet(busyKey, String(NOW));

  const ctx = { host: host, url: reqUrl, body: reqBody, cookie: collectCookie() };

  let jobs = [];
  try {
    jobs = plat.handle(ctx) || [];
  } catch (e) {
    log(plat.id + ' | handler 异常: ' + (e && e.message ? e.message : e));
    finish();
    return;
  }

  if (!jobs.length) {
    log(plat.id + ' | 这条请求没抓到需要的字段（' + host + '）');
    finish();
    return;
  }

  /* 冷却：同一平台同一身份 30 分钟内不重复写。
     ★ 2026-12-04 v1.13.1（借鉴 QX 的 perPin 冷却）：原来只存「最后一个 sig」，
     A→B→A 交替时 A 的记录会被 B 冲掉，等于没冷却。现在存一张小表（最多 20 条），
     每个 sig 各自计时；老的单槽键 cool_<plat> 不再读，残留无害。 */
  const ckKey = 'coolmap_' + plat.id;
  const coolMs = plat.id === 'smzdm' ? CFG.smzdmCooldown : CFG.pushCooldown;
  let cmap = {};
  try { cmap = JSON.parse(prefGet(ckKey, '{}') || '{}') || {}; } catch (e) { cmap = {}; }
  Object.keys(cmap).forEach(function (k) {
    if (NOW - Number(cmap[k] || 0) >= coolMs) delete cmap[k];
  });
  /* sig 不能只写 env+pin —— 那样「同一个号换了新票」也会被 30 分钟冷却挡住，
     扫码刚拿到的新 pt_key 反而写不进去。把**本次请求的输入**一起算进指纹：
     cookie + x-umt + token 头 + body。输入一变 sig 就变，冷却自然放行；
     同一份输入重复触发才被拦（这才是冷却该做的事）。 */
  const fp = shortHash(
    serializeCookie(ctx.cookie) + '|' +
    getHeader(reqHeaders, 'x-umt') + '|' +
    getHeader(reqHeaders, 'token') + '|' +
    ctx.body
  );
  /* ★ 2026-12-04 v1.13.1：诊断探针（JD_CKDBG/JD_HEADERS/JD_H5ST_APPID，job.quiet）
     自己会按域名/时间节流，**不是每次都出现** —— 把它们算进 sig，同一个请求第二次
     sig 就变了，冷却形同虚设（实测 A→A 也放行）。现在只用真凭证 job 生成 sig。 */
  const sig = plat.id + '|' + fp + '|' + jobs.filter(function (j) { return !j.quiet; })
    .map(function (j) { return j.env + ':' + j.pin; }).join(',');
  if (cmap[sig]) {
    log(plat.id + ' | skip-cool | 剩 ' + Math.ceil((coolMs - (NOW - cmap[sig])) / 60000) + ' 分钟');
    finish();
    return;
  }

  /* Loon 会并发跑同一个脚本实例（一个页面加载打 5~10 个请求）。
     如果全放过去，多个 putEnv 都是「读旧值 → 合并 → 写」，并发时会互相覆盖。
     加一道 3 秒闸门：同一平台 3 秒内只放一个请求进去写。
     （冷却 30 分钟管「相同输入」，这道闸门管「并发」，两件事。） */
  const gateKey = 'gate_' + plat.id;
  const gateTs = Number(prefGet(gateKey, 0));
  /* 带 wskey 的请求 / blackhole、perf 这类关键域名，优先级最高，不被 3 秒闸门吃掉 */
  const _prio = !!(ctx.cookie['wskey'] || /(^|\.)(blackhole\.m|perf\.m)\.jd\.com$/i.test(host));
  if (!_prio && NOW - gateTs < 3000) {
    log(plat.id + ' | skip-gate | 3 秒内已有写入，跳过（防并发覆盖）');
    finish();
    return;
  }
  prefSet(gateKey, String(NOW));

  let tok = '';
  const applied = [];   // [{env, value, cron}]
  const skipped = [];
  const real = [];      // 只算真内容（排除 JD_HEADERS / JD_CKDBG / LOON_DBG 这类诊断探针）

  getToken()
    .then(function (t) {
      tok = t;
      const want = jobs.map(function (j) { return j.env; })
        .concat(['JD_DEVICE', 'LOON_JDDEV', 'JD_WSCK', 'JD_HEADERS', 'JD_CKDBG', 'LOON_DBG']);
      return getEnvsNarrow(tok, want);
    })
    .then(function (envs) {
      const chain = [];
      jobs.forEach(function (job) {
        chain.push(function () {
          const rec = findEnv(envs, job.env);
          if (!rec) {
            log(plat.id + ' | 跳过 ' + job.env + '：青龙里没这个变量');
            skipped.push(job.env + '(不存在)');
            return null;
          }
          const rec_old = String(rec.value || '');
          const nv = job.build(rec_old, envs);
          if (nv === null || nv === undefined || nv === String(rec.value || '')) {
            skipped.push(job.env);
            return null;
          }
          return putEnv(tok, rec, nv).then(function () {
            /* 关键：把内存里的 rec.value 也更新掉。
               否则同一轮里若有两个 job 写同一个 env，第二个还会拿旧值当 base，
               把第一个刚写的冲掉。 */
            rec.value = nv;
            const isNewRow = job.pin && job.pin !== '_' && String(rec_old || '').indexOf(job.pin) === -1;
            applied.push({ env: job.env, value: nv, cron: job.cron, note: job.note, quiet: !!job.quiet, isNew: isNewRow,
                           pin: job.pin || '', key: job.key || '', ini: !!job.ini });
          });
        });
      });
      return chain.reduce(function (p, fn) { return p.then(fn); }, Promise.resolve());
    })
    .then(function () {
      /* 2026-11-25：诊断探针（JD_HEADERS / JD_CKDBG / LOON_DBG）不算「抓包内容」，
         只有真正的凭证变量变了才提示 + 触发下游任务。 */
      applied.forEach(function (a) { if (!a.quiet) real.push(a); });
      if (!real.length) {
        log(plat.id + ' | skip-same | 没变化：' + (skipped.concat(applied.map(function (a) { return a.env + '(诊断)'; }))).join(' / '));
        return Promise.reject({ __skip: true });
      }
      /* 回读校验（2026-11-26：只校验真凭证，诊断探针跳过）
         诊断探针 JD_CKDBG / JD_HEADERS / LOON_DBG 是 Loon 并发请求共写的，
         后一个请求会把前一个刚写的值覆盖掉；回读必然偶发不一致。
         它们不承载凭证，严格校验会把整轮采集误判为 fail、顺带吞掉任务触发，
         所以 quiet 项只写不验（写失败也不影响凭证）。 */
      function markCool() {
        cmap[sig] = NOW;
        (function () {
          const ks = Object.keys(cmap);
          if (ks.length <= 20) return;
          ks.sort(function (a, b) { return Number(cmap[a] || 0) - Number(cmap[b] || 0); })
            .slice(0, ks.length - 20)
            .forEach(function (k) { delete cmap[k]; });
        })();
        prefSet(ckKey, JSON.stringify(cmap));
      }
      /* 1.17.2：手机在外走 tailnet 时 /open/envs 响应大（6~8s/次），回读一次又要 6~8s → 整轮超时；
         已耗时 >10s 就跳过回读（PUT 已返回 code=200），直接记冷却继续。 */
      /* 1.17.4：回读只是「事后核验」，PUT 已返回 code=200 就不该让核验异常把整轮打成 fail
         （并发覆盖 / tailnet 假成功 / 青龙 SQLite 锁都会导致回读偶发不一致）。 */
      function softVerify() {
        let p;
        if (Date.now() - NOW > 10000) {
          log('verify-skip | 已耗时 ' + Math.round((Date.now() - NOW) / 1000) + 's，跳过回读校验（PUT 已成功）');
          p = Promise.resolve(true);
        } else {
          p = getEnvsNarrow(tok, applied.filter(function (a) { return !a.quiet; })
            .map(function (a) { return a.env; })).then(function (envs2) {
            let merged = 0;
            applied.forEach(function (a) {
              if (a.quiet) return;
              const chk = findEnv(envs2, a.env);
              if (!chk) throw new Error('回读校验失败：' + a.env + '（变量消失）');
              const v = verifyCompatible(a.env, a.value, chk.value);
              if (!v.ok) throw new Error('回读校验失败：' + a.env + '（核心凭证未入库）');
              if (v.merged) merged += 1;
            });
            if (merged) log('verify-merge | 回读有并发改动，' + merged + ' 项核心凭证仍在 ✓');
            return true;
          });
        }
        return p.catch(function (err) {
          log('verify-warn | 回读异常但不判失败（PUT 已成功）：'
              + ((err && err.message) ? err.message : String(err)).slice(0, 80));
          return true;
        }).then(function (ok) { markCool(); return ok; });
      }
      return softVerify();
    })
    .then(function () {
      /* 2027-01-01 v1.17.0：JD_WSKEY 有变化且配到 pin → 直写 psyduck jdUser.ini 的 jskey（失败只记日志，不阻断） */
      const iniJobs = real.filter(function (a) { return a.env === 'JD_WSKEY' && a.ini && a.key && validPin(a.pin); });
      if (!iniJobs.length) return [];
      const out = [];
      return iniJobs.reduce(function (p, a) {
        return p.then(function () {
          return syncJdIni(tok, a.pin, a.key).then(function (r) {
            log('jd | jdUser.ini 已更新 jskey（' + maskAccount(a.pin) + '）' + (r && r.unchanged ? ' · 无变化' : ''));
            out.push({ pin: a.pin, ok: true });
          }, function (e) {
            log('jd | jdUser.ini 写入失败（' + maskAccount(a.pin) + '）：' + (e && e.message ? e.message : e));
            out.push({ pin: a.pin, ok: false, err: (e && e.message ? e.message : String(e)) });
          });
        });
      }, Promise.resolve()).then(function () { return out; });
    })
    .then(function (iniRes) {
      /* 触发本轮所有非 0 任务（去重；JD_COOKIE→172、JD_WSKEY→251 可能同时出现） */
      const ids = [];
      real.forEach(function (a) { if (a.cron > 0 && ids.indexOf(a.cron) < 0) ids.push(a.cron); });
      return ids.reduce(function (p, id) {
        return p.then(function (arr) {
          return runCron(tok, id).then(function (ok) { arr.push({ id: id, ok: ok }); return arr; });
        });
      }, Promise.resolve([])).then(function (arr) { return { crons: arr, ini: iniRes || [] }; });
    })
    .then(function (cronRes) {
      const parts = real.map(function (a) { return a.env + '(' + a.note + ')'; });
      const cronList = (cronRes && cronRes.crons) || [];
      const cronText = cronList.length
        ? cronList.map(function (x) { return '任务 ' + x.id + (x.ok ? ' 已触发' : ' 触发失败'); }).join(' / ')
        : '无需触发任务';
      const iniList = (cronRes && cronRes.ini) || [];
      const iniText = iniList.length
        ? (' ｜ jdUser.ini ' + iniList.filter(function (x) { return x.ok; }).length + '/' + iniList.length)
        : '';
      log(plat.id + ' | done | ' + parts.join(' ｜ ') + ' | ' + cronText + iniText);
      /* 2026-11-30 老大定：「京东抓 CK / jskey 提醒好多，减少一些」。
         京东的 pt_key、jskey 每次开屏都轮换，按「值变了就提示」必然刷屏（v1.10 还给 JD_WSKEY 开了后门）。
         现在：
           · 默认（notify_ok 不写/写 0）—— 成功**全静默**，只有「首次出现的新账号」弹一条；
           · &notify_ok=1 —— 同一平台 12 小时最多一条（想偶尔看一眼时用）；
           · &notify_ok=2 —— 旧行为，每次都弹（排障才用）。
         失败通知不受影响，仍是同一错误 30 分钟一条。 */
      const isNewAcct = real.some(function (a) { return a.isNew; });
      const lastNt = Number(prefGet('nt_' + plat.id, 0));
      const NOTIFY_OK = String(ARG.notify_ok || '0');
      const quietMs = NOTIFY_OK === '2' ? 0
        : (NOTIFY_OK === '1' ? 12 * 3600 * 1000 : Infinity);
      const throttled = !isNewAcct && (NOW - lastNt < quietMs);
      if (throttled) {
        log(plat.id + ' | done-silent | 成功通知已静音（notify_ok=' + NOTIFY_OK + '），这次不弹');
      } else {
        prefSet('nt_' + plat.id, String(NOW));
        notify('已采集 · ' + plat.name + ' ✅', parts.join('、') + '，' + cronText,
          'host=' + host + '\n' + (skipped.length ? '未变：' + skipped.join(' / ') : ''));
      }
      finish();
    }, function (e) {
      if (e && e.__skip) {
        log(plat.id + ' | skip-same | 没变化：' + skipped.join(' / '));
        finish();
        return;
      }
      const msg = (e && e.message) ? e.message : String(e);
      log(plat.id + ' | fail | ' + msg.slice(0, 90));
      /* 同一条错误 30 分钟内只弹一次（之前一次点击会弹两三条一模一样的「采集失败」） */
      const fh = shortHash(msg);
      let seen = {};
      try { seen = JSON.parse(prefGet('failmap_' + plat.id, '{}') || '{}') || {}; } catch (e2) { seen = {}; }
      Object.keys(seen).forEach(function (k) { if (NOW - Number(seen[k] || 0) > 30 * 60000) delete seen[k]; });
      if (seen[fh]) {
        log(plat.id + ' | fail-silent | 同样错误 30 分钟内已提示过');
      } else {
        const ks = Object.keys(seen);
        if (ks.length > 20) delete seen[ks[0]];
        seen[fh] = NOW;
        prefSet('failmap_' + plat.id, JSON.stringify(seen));
        notify('采集失败 · ' + plat.name + ' ⚠️', msg.slice(0, 60), 'host=' + host);
      }
      finish();
    });
}

try {
  checkCfgVersion();   /* 配置版本对不上就提醒一次，不阻断采集 */
  main();
} catch (e) {
  log('crash | ' + (e && e.message ? e.message : e));
  finish();
}
