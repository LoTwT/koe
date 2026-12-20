# koe — 自用英日双语学习 App 定稿方案（v5 · 阶段 A 排雷与 UI 定稿版）

> 项目名称：**`koe`**（声 / こえ）  
> 仓库路径：`/Users/caoyujie/codes/koe`（远端私有库 `LoTwT/koe`）  
> 目标框架：**`longbridge/nsh@v0.10.0`**（TSX 为主，平台调用统一收敛在 `platform/`，按需补 Android `nshm`）  
> 交付目标：推进至 **P2 完工（英日双频道可用 + 手机/电脑双端同步打通）** 后交付正式使用  
> 外部依赖最小化：**仅需 Cloudflare 账号 + 自有域名 `eruoo.dev`**，无需购买 Apple 开发者账号、无需注册 Azure/OpenAI/ElevenLabs

---

## 1. 最终拍板汇总

| 决策项 | 结论 | 核验后落地策略 |
|---|---|---|
| **设备与分发** | macOS + Android + iOS（无 $99 苹果证书） | 电脑：**macOS `.app`**（`--sign -` ad-hoc 自签，实测 24 MB）；手机主力：**Android `.apk`**（`--abi arm64-v8a`，`targetSdk: 36` 免 Gradle，实测 11.65 MiB、热构建 3.64s）；iPhone：**NSH Web 版（Cloudflare Pages 添加主屏）** 豁免 Safari ITP 7 天清理 |
| **域名与可达性** | 主域名 **`eruoo.dev`**，子域名已定 | Web：`koe.eruoo.dev`；API：`koe-api.eruoo.dev`；R2 音频/种子包：`koe-cdn.eruoo.dev`。`nsh.json` 的 `capabilities.network.hosts` 同时放行 `koe-api.eruoo.dev` 与 `koe-cdn.eruoo.dev`（Web 自动生成对应 CSP `connect-src`） |
| **视觉与设计系统** | **方案 A1（`@ayingott/theme` Paper & Ink）+ Q1–Q6 全方案 A** | 复用 `LoTwT/design-system`（`@ayingott/theme`）Paper (`#F8F8F7` / `#FDFCFB` / `#161615`) & Ink (`#131318` / `#222127` / `#E8E7EC`)；JA 频道用 **Lavender**（Paper 主钮 `#C7B6F5` 配 `#3D345D`、指示 `#66569D`；Ink 主钮 `#66569D` 配 `#FFF`、指示 `#C7B6F5`）；EN 频道用 **Mint**（Paper 主钮 `#84DFBD` 配 `#18493B`、指示 `#1D6F55`；Ink 主钮 `#1D6F55` 配 `#FFF`、指示 `#84DFBD`）；听辨中间态用官方 Amber，同步点用官方 Success |
| **零付费账号音频** | 无 Azure/OpenAI/ElevenLabs | 全部本地离线脚本生成，L1 打包 `asset:/`，L2 传 R2（详见第 3 节） |
| **开发顺序** | 先日语，做到 P2 再首用 | 阶段 A 最小原型排雷（已完成）→ 阶段 B PR 计划审批 → M1 底座与同步 → M2 日语平假名 → M3 英语种子包盲听 → M4 三端联调交付 |
| **锁屏 / 后台听** | 需要 | NSH `v0.10.0` 将锁屏播控/后台保活列为 Non-goal。<br>- **iOS Web**：走 `HTMLAudioElement` 经手势起播支持锁屏续播，通过 `web.host` 注入 `navigator.mediaSession`。<br>- **Android `.apk`**：M4 真机实测熄屏存活时长；若被 Doze/ROM 挂起，作为独立可插拔 PR 补极薄 `mediaPlayback` ForegroundService |

### 已拍板的 UI/UX 交互细节（Q1–Q6 全采用方案 A）
- **Q1 主题明暗**：默认跟随系统（Paper 浅纸日间 + Ink 紫墨夜间），设置抽屉可手动锁定。
- **Q2 手机 46 音排布**：5 列 × 10 行（按 あ/か/さ/た/な 行纵排，含 4 处传统空位），单屏全览不横向滑动。
- **Q3 EN 盲听露出边界**：仅露标题、总时长与句数（如 `32s · 3 句`）和静态音频波形，完全不剧透原文与生词。
- **Q4 小声跟读节奏**：点底栏「小声跟读（+3s）」自动逐句播原声 → 3 秒静音留白进度条（可随时跳过，零录音打分）。
- **Q5 日语错选反馈**：无刺眼红框/扣分，柔琥珀描边轻示正确答案与罗马音，本局末尾轻复现 1 次。
- **Q6 macOS 桌面工作区**：左 `248px` 严格隔离频道、完整可滚动已解锁真词与底栏三控件（同步状态 / 一键明暗切换 / 420px 右侧设置抽屉）+ 右侧单主舞台；JA 页冷启动直达清音图鉴，支持行/段同级互斥单选与单一主按钮进入零剧透闭卷听音练习与结算。

---

## 2. 产品形态与防弃坑机制

顶部双频道严格隔离：**`JA 日语`** / **`EN 英语`**。打开 App 直接落在上次频道的“开始一局（2~5 分钟）”，**零打卡连胜惩罚、零积压欠账红点、仅展示正向累积成果**。

### 2.1 日语频道（JA · Lavender）
- **V1（M2）**：46 平假名可视化图鉴（简单计数 / Leitner 箱，不上重 FSRS）+ 5 音听辨快刷 + 入门真词钩子（あい、あお、いえ、かく、すき 等）；静音环境可切看提示完成。
- **P3（用满 2 周后迭代）**：片假名 + 外来语桥（コンピューター / サーバー / ゲーム）→ ACG 高频短语 → ACG 单句切片。

### 2.2 英语频道（EN · Mint）
- **内容供给**：离线脚本预生成 **30~50 段 AI/技术短段种子包**（每段 2~4 句、50~100 词，分档）传 R2；App 打开直接消费下一段。
- **“盲听 → 揭晓拆解 → 复听顿悟” 30 秒闭环**：
  1. **盲听**：隐藏原文，支持 `0.85x / 1.0x` 原调播放（三端 `AudioPlayer` 默认保音高，**默认不预生成 0.85x 慢速音轨**，Schema 仅预留可选 `slow_audio_url` 兜底），听后自评 + 1 道 1 秒关键词小选。
  2. **揭晓拆解**：展示原文、六级遗忘词/语块与“可能连读参考提示”；点词秒看语境释义并可收藏到**可查看的“待唤醒词库”**（词卡 FSRS 选用 **`ts-fsrs@5.3.1` + `pnpm.patchedDependencies` 2 行补丁**）。
  3. **复听顿悟**：点击任意单词精准 `seek`；因 NSH `AudioPlayer.progress` 硬编码 ~250ms（4 Hz），逐词高亮采用 **`progress` 锚点 + `requestAnimationFrame` 客户端插值**（仅当前词索引变化时更新 Signal）。
- **低压力开口梯子**：默认全程静音可玩；底栏提供可选「小声跟读（播原声 + 3 秒留白）」。
- **P3（用满 2 周后迭代）**：轻量真实技术播客切片（≤60s → 本地 `mlx-whisper` 对齐 → 上传 R2）+ 打字微输出批改。

### 2.3 V1 明确不做（Non-goals）
- 不做强制每日打卡、连胜中断惩罚、欠账复习红点；
- 不做多用户注册/社区/排行榜；
- 不做客户端实时调第三方 `/tts` 或 `/analyze` 接口；
- V1 不做跨端麦克风录音评测与长视频字幕切片。

---

## 3. 零外部付费账号的离线音频流水线（含阶段 A 实测修订）

所有音频与词级时间戳均在 Mac 本地离线脚本生成，统一输出 `{ audio.m4a, word_timings.json, breakdown.json }`：

| 层级 | 使用场景 | 核验后方案 | 关键避坑（含阶段 A 实证） |
|---|---|---|---|
| **L1：静态打包音 (`asset:/`)** | JA 46 平假名 + 首批 ~60 个入门真词 | 本机 VOICEVOX Engine 离线生成（清音强制 OpenJTalk `/accent_phrases?is_kana=true`，人工抽听校对）→ `ffmpeg` `loudnorm` + `silenceremove` 转 `44.1kHz 单声道 .m4a`（`-c:a aac_at -b:a 64k`，总包 ~1.5~2 MB），设置/关于页署名 `VOICEVOX:<角色名>` | 1. 每条硬校验 **< 5 秒**；切勿用 `Sound.play({ rate })` 变速（会变调）<br>2. **阶段 A 实测与二次 Review 拍板**：`nsh test` headless fake speaker 的 `Sound.load()` 仅解码 `.wav` 且受 64 实例/5s 硬顶限制，而日语假名/题干播音为单声道互斥播放，故默认统一通过 `src/platform/audio.ts` 的 `VoicePlayer`（基于 `AudioPlayer` 单实例复用/回收）播放 `.m4a`；若 M4 真机连点延迟偏高，仅在 `platform/audio.ts` 内部无痛切回预加载池 |
| **L2：离线预生成英语种子包** | EN 30~50 段技术/AI 盲听段 | **主链（`uv run --with ...` 隔离执行，零全局污染）**：本地 **`Kokoro-82M`** 生成 WAV → `ffmpeg -c:a aac_at -b:a 64k -movflags +faststart` **先转最终 `.m4a`** → 直接把最终 `.m4a` 喂给本地 **`mlx-whisper`** 产出 `word_timings.json` | **先转码再对齐**：根治 AAC 前导填充偏移（实测 `aac_at` 1.000s → 1.0187s），且与 P3 真实播客切片（L3）共用同一条对齐脚本 |
| **L3：轻量真实播客切片（P3 首项）** | EN 真实连读吞音训练（≤60s） | 本地截取 ≤60s 转 `.m4a` → 复用 L2 同一条 `mlx-whisper` 对齐脚本 → 上传 R2 | 解决“纯 TTS 太干净、治不了真实连读”短板 |

---

## 4. 手机 + 电脑同步架构（Cloudflare Worker + D1 + R2 · `cf` CLI + `cloudflare.config.ts`）

```text
  [Android .apk]    [macOS .app]    [iOS Web / Pages: koe.eruoo.dev]
  Storage (<1.5MB)  Storage (<1.5MB) Storage (<1.5MB)
          \               |               /
           \  HTTPS (自有域名) + Bearer  /
            v             v             v
     +---------------------------------------------+
     |   Cloudflare Worker (koe-api.eruoo.dev)     |
     |   - POST /sync (两段 db.batch + 水位线保护)  |
     |   - 双 Token timingSafeEqual + 严格 CORS    |
     +----------------------+----------------------+
                            |
             +--------------+--------------+
             v                             v
      [Cloudflare D1]               [Cloudflare R2 (koe-cdn.eruoo.dev)]
      (SQLite 权威主库:             (公共只读音频与种子包:
       review_events / snapshots)    HMAC(salt, id+ver) 防枚举)
```

### 同步与存储硬规范
1. **三段式 `/sync` 协议**：
   - 客户端每次 `POST /sync` 最多提交 **≤ 50 条**事件（含 `event_id` ULID、`device_id`、`schema_version`、`occurred_at`）。
   - **Phase 1（第 1 次 `db.batch`）**：每条事件独立 prepared statement `INSERT OR IGNORE INTO review_events ...` + 查询确认全部 `accepted_event_ids`（含历史幂等重试 ID）+ 读取受影响实体完整历史事件 `ORDER BY occurred_at ASC, event_id ASC` 与当前 `MAX(server_seq)`。
   - **Phase 2（Worker JS 纯函数重放）**：确定性重放 Leitner（日语）与 `ts-fsrs@5.3.1`（英语），生成最新 `entity_snapshots`。
   - **Phase 3（第 2 次 `db.batch`）**：带单调水位线保护写快照 `INSERT INTO entity_snapshots ... ON CONFLICT(entity_id) DO UPDATE SET ... WHERE excluded.last_seq > entity_snapshots.last_seq` + 下行增量 `WHERE server_seq > ?cursor ORDER BY server_seq ASC`。
   - **`server_seq` 语义**：严格单调递增（允许幂等重试产生空洞，游标严禁假设 `seq === prev + 1`）。
2. **NSH `Storage` 5 MiB 配额与预算**：
   - 阶段 A 实测确认全端硬上限为 **5 MiB（5,242,880 B）**，超限精准抛 `ERR_NSH_QUOTA_EXCEEDED` 且保住旧数据。
   - 采用分桶 key（`cards:00..ff`）+ 独立 `outbox` key，热数据控制在 **< 1.5 MB**（告警水位 3.5 MiB）。
   - iOS Web 首次提示“添加到主屏”，Cloudflare Pages 配置 `_headers`（HTML/manifest `no-cache`，哈希资产 `immutable`）。
3. **R2 CORS 与安全**：
   - R2 桶配置精确 CORS（放行 `https://koe.eruoo.dev` 与本地开发端口，允许 `GET/HEAD` 与 `Range`/`If-Range`，暴露 `Accept-Ranges`/`Content-Range`/`Content-Length`/`ETag`）；WAF 不对音频/JSON 触发 Bot Challenge。
   - Worker Secrets 配置 `SYNC_TOKEN_PRIMARY` + 轮换用 `SYNC_TOKEN_SECONDARY`，以 `SHA-256` 定长哈希后 `crypto.subtle.timingSafeEqual` 比对。

---

## 5. 阶段 A 排雷实测已锁定工程约束（2026-12-18 完成）

1. **`nsh.json` 实测有效 Schema**：
   ```json
   {
     "name": "koe",
     "id": "dev.eruoo.koe",
     "version": "0.1.0",
     "build": 1,
     "android": { "targetSdk": 36 },
     "capabilities": {
       "audio": true,
       "network": { "hosts": ["koe-api.eruoo.dev", "koe-cdn.eruoo.dev"] }
     }
   }
   ```
2. **`ts-fsrs@5.3.1` QuickJS 补丁**：NSH QuickJS 冻结 `Date.prototype`（`Object.isExtensible(Date.prototype) === false`），须通过 `pnpm.patchedDependencies` 将 `ts-fsrs@5.3.1` 模块顶层 4 行 `Date.prototype.*` 赋值包入 `if (Object.isExtensible(Date.prototype))`，实测 100% 确定性通过。
3. **Web 产物路径**：`nsh package --target web --out dist` 实际输出在 **`dist/koe/`**（而非平铺 `dist/`）；外层 HTTP CSP 若自定义，须包含 `script-src 'self' 'wasm-unsafe-eval'; img-src 'self' blob: data:; media-src 'self' https://koe-cdn.eruoo.dev blob: data:`。
4. **类型检查门禁**：因本机偶发 NSH 内嵌 TS7 下载断流自动跳过检查，所有 PR 验收须显式执行 `nsh check`（或设置 `NSH_TSC` 指向本地 `tsc`）。
5. **单根 NSH 布局与 `.gitignore`**：采用单根 `nsh.json` + 根 `package.json`（`src/core/` 放零 NSH 依赖共享纯函数，`src/` 为 NSH 客户端，`worker/` 为 Cloudflare Worker 后端配 `worker/cloudflare.config.ts`，避免 `pnpm workspace:*` 软链与 NSH bundler/TS7 风险）；`.nsh/`、`.artideck/`、`node_modules/`、`dist/` 均纳入 `.gitignore`（保留本地 `.nsh/rust/` 缓存可使 Android 打包从冷构建 5m36s 降至热构建 3.64s）。

---

## 6. 资产索引

- **Artideck UI/UX 设计画板（12 屏，`adeck check` 全绿 clean）**：
  - 本地路径：`/Users/caoyujie/codes/koe/.artideck/artifacts/artboard/koe-ui-ux/`
  - 本地访问：http://localhost:27319/artboard/sa7Wup0hrPeEJBJ7jIMML
- **参考设计系统**：`/Users/caoyujie/codes/design-system`（`LoTwT/design-system` · `@ayingott/theme`）
