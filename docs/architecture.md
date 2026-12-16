# VRC-AI-Bot 全面刷新 Phase 1：疎結合アーキテクチャ設計書

> **前提**：本書は `docs/requirements.md`（確定版 USDM 正本）と対をなす Phase 1 実装済みアーキテクチャ設計正本です。公開境界・依存制約・データ契約・マイグレーション構成・品質要求を実コードと一致する最新状態で定義します。

---

## 1. 全面刷新の設計原則と旧負債撤去・最小流用一覧

### 1.1 設計原則（不変）

| 原則 | 内容 |
|------|------|
| **単一責務・層間片方向依存** | 各レイヤーは下位へのみ依存し、循環・逆依存を持たない。`core/ops` は `platform/llm` および外部パッケージに一切依存しない。 |
| **運営コアの LLM 非依存** | LT 受付・告知・カレンダー準備・開場告知・公開データ抽出は、OpenRouter 無料モデルが停止・枯渇しても機能し続ける（`main.ts` からの静的到達グラフに `platform/llm` を含まない）。 |
| **雑談モジュールの独立分離** | ティラピコペルソナ（口調 B）は雑談専用とし、マイクロサービス的に切り出せるポート契約（`src/ports/chat-persona.ts`）を持つ。雑談障害が運営コアへ波及しない。 |
| **公開／非公開の物理分離と明示投影** | DB スキーマ・リポジトリ層・ドメイン投影（`publicEntry`）の三段階で、LT 非公開メモ・申請ドラフト・内部 ID・取消理由が告知・カレンダー・エクスポートへ構造的に到達不能とする。 |
| **無許可課金禁止・無料常時稼働** | OpenRouter `:free`（20 req/分・50 req/日）予算制御・縮退を設計に組み込み、自動有料切替経路を持たない。 |
| **Discord ネイティブ UX** | Web ダッシュボードを作らず、ボタン・モーダル・専用プライベートテキストチャンネル・スラッシュコマンドで完結させる。 |
| **送信不明時の安全側停止（重複投稿防止）** | 週次告知・開場告知は Discord 送信前に SQLite へ配信試行キー（`delivery_attempts`）を予約し、送信結果不明・応答消失・クラッシュ時は `unknown` / `pending` で永続保留して自動再投稿しない。 |
| **人工制約の排除** | LLM ターン完了待ちの人工 timeout や、Discord 返信の黙った文字数切り捨てを置かない（分割不能な巨大原子は明示エラーを返す）。 |

### 1.2 撤去対象（旧負債・完全削除）

| カテゴリ | 対象 | 理由 |
|----------|------|------|
| **Codex App Server** | `implementation/src/codex/app-server-client.ts`（3,215 行）、関連プロセス起動・Windows ラッパー・namespace sandbox probe・プロンプトハードコード等 | OpenRouter `:free` 移行で不要。全面刷新の前提。 |
| **旧マイグレーション** | `implementation/migrations/001`〜`019`（19 本、累積・非冪等・チェックサムなし） | Phase 1 最小 3 本（`001_initial_v2.sql` / `002_lt_proposals.sql` / `003_delivery_attempts.sql`）＋ SHA-256 チェックサム検証へ刷新。 |
| **生成コード** | `implementation/src/codex/generated/` 485 ファイル（未使用） | Codex CLI 依存除去で不要。 |
| **Docker/Codex 運用** | `scripts/docker/codex-*`、Codex 認証永続化・volume 周り | OCI Always Free 常時稼働向け軽量構成へ移行。 |
| **旧互換シム群** | `legacy mode` 直指定、`redirect_to_forum_research`、`directed_help_chat`、`question_marker`、`knowledge/runtime-ops.ts`、`ForumFirstTurnPreprocessor`、`OverrideSessionRepository.failClosedAllActive`、1行再 export シム（`src/app/*.ts` 5 本）等 | 後方互換を徹底廃棄（決定ログ 2026-03-12T18:30、2026-06-23T17:27）。 |
| **神ファイル・配線ハブ** | `message-processing-service.ts`（932 行・依存 16）、`bot-application-dependencies.ts`（35 依存辺）、`harness-runner.ts`（1,084 行・具象 `new`）、`forum-research-pipeline.ts`（1,286 行） | 責務分離・層間依存整理で分割・再配置。 |

### 1.3 最小流用・再設計した知見（車輪の再発明を避けるもの）

| 領域 | 流用・再設計内容 | 実体パス |
|------|------------------|----------|
| **JST 週次開催回数・告知窓計算** | 月曜 18:00 JST 基準の開催回数・半開区間 `[18:00, 21:00)` 判定の純粋関数 | `src/shared/time-jst.ts` |
| **週次告知 Embed テンプレート構造** | 確定 LT 自動反映・プレースホルダー検証・メンション無害化 | `config/weekly-meetup-embed.template.json`、`src/core/ops/domain/announcement.ts` |
| **OCI 常時稼働向け運用スクリプト** | SQLite オンラインバックアップ・データディレクトリ初期化 | `scripts/ops/backup-runtime.sh`、`scripts/ops/prepare-data-dirs.sh` |
| **Discord 招待 URL 生成** | 運営用招待リンク作成ロジック | `src/platform/discord/print-invite.ts` |

---

## 2. ディレクトリ構造と層間片方向依存ルール

### 2.1 実ディレクトリ構成（Phase 1 実装済み）

```
config/
├── ops-config.example.json             # 運営設定サンプル（1ギルド1DB前提・仮ID）
├── ops-config.test.example.json        # 隔離テストギルド用サンプル（.gitignore の ops-config.test.json 元）
└── weekly-meetup-embed.template.json   # 週次告知 Embed テンプレート

migrations/
├── 001_initial_v2.sql                  # 初期スキーマ（meetup_occurrences, lt_tickets, lt_registrations 等）
├── 002_lt_proposals.sql                # 版付き公開提案テーブル（lt_proposals）
└── 003_delivery_attempts.sql           # 配信試行キー台帳（delivery_attempts、TTLなし）

src/
├── shared/                             # 純粋・外部依存なし
│   ├── index.ts
│   ├── types.ts                        # Result<T,E>、Brand型、Clock、IDパース、ID生成
│   └── time-jst.ts                     # JST純粋関数（週次回数、告知窓判定、ISO変換等）
├── ports/                              # Phase 2/3 拡張ポート（契約のみ・shared のみ依存）
│   ├── index.ts
│   ├── knowledge.ts                    # 知見保存・検索ポート
│   ├── qa.ts                           # 質問・調査ポート
│   ├── chat-persona.ts                 # 雑談ペルソナポート（Phase 3 独立境界・ティラピコ口調 B 専用）
│   └── governance.ts                   # 権限・違反・自己改造起票ポート
├── core/
│   ├── index.ts
│   └── ops/                            # 運営コア（I/O・discord.js・SQLite・LLM 一切禁止）
│       ├── index.ts
│       ├── domain/                     # 純粋ドメイン（shared, domain のみ依存）
│       │   ├── index.ts
│       │   ├── types.ts                # 設定・レコード型・公開エクスポート型
│       │   ├── lt-ticket.ts            # LT 認可文脈・版付き提案・狭い永続化契約（LtStore）
│       │   ├── schedule.ts             # JST 月曜・枠番号・開催前検証
│       │   ├── public-export.ts        # 確定済み LT の明示ホワイトリスト投影（publicEntry）
│       │   ├── announcement.ts         # 週次告知テンプレート検証・Embed 組立
│       │   ├── opening-notice.ts       # Discord 開場告知 Embed 組立
│       │   └── vrc-calendar.ts         # VRC イベントカレンダー手動提出用 JSON 生成
│       ├── ports/                      # core/ops 専用ポート（shared, domain のみ依存）
│       │   ├── index.ts
│       │   ├── ops-repository.ts       # 汎用永続化ポート契約
│       │   ├── publication-repository.ts # 配信試行・告知・カレンダー・公開投影用ポート
│       │   └── discord-ops-port.ts     # Discord 通知・送信ポート
│       └── services/                   # 運営コアアプリケーションサービス（shared, core/ops のみ依存）
│           ├── index.ts
│           ├── lt-ticket-service.ts    # 認可・入力検証・LT チケット操作調停
│           └── publication-service.ts  # 週次告知・開場告知・カレンダー準備・公開エクスポート調停
├── platform/                           # 外部システムアダプタ（main/app へ逆依存禁止）
│   ├── index.ts
│   ├── storage/
│   │   ├── index.ts
│   │   ├── sqlite-client.ts            # SQLite 接続・schema_migrations 単一所有・SHA-256 検証・IMMEDIATE TX
│   │   ├── sqlite-publication-repository.ts # 公開投影・配信試行予約/確定/不明保留・カレンダー永続化
│   │   └── repositories/
│   │       ├── index.ts
│   │       └── sqlite-ops-repository.ts # LT チケット・版付き提案・排他即確定・調整/取消/終了
│   ├── discord/
│   │   ├── index.ts
│   │   ├── bot-permissions.ts          # Phase 1 必須権限ビット・Intents・ギルド固定招待 URL 単一正本
│   │   ├── command-registry.ts         # ギルド限定スラッシュコマンド登録/消去 CLI（/open, /ops の 2 コマンドのみ・グローバル禁止）
│   │   ├── discord-gateway.ts          # Discord.js 薄いアダプタ（最小 Intent: Guilds、Events.ClientReady、明示 OverwriteType ACL）
│   │   ├── ops-commands.ts             # /open・/ops スラッシュコマンド定義（短い英語名＋完全日本語説明）
│   │   ├── ops-messages.ts             # 日本語ステータス表記・具体的エラー案内・Embed 変換
│   │   ├── ops-modals.ts               # 完全日本語モーダル定義（申請下書き・提案・調整・取消・開催回・日付入力）
│   │   ├── ops-ui.ts                   # Ephemeral 運営/チケットメニュー・月曜セレクト・カレンダー切替ボタン構築
│   │   ├── ops-ticket-interactions.ts  # 専用プライベート LT チケット操作（即時登録・下書き・提案・確定・調整・取消・1操作終了アーカイブ）
│   │   ├── ops-interaction-handler.ts  # /open・/ops・ボタン・セレクト・モーダル入口と ACL 検証・安全失敗ログ
│   │   ├── safe-message-splitter.ts    # コードフェンス・サロゲート・URL・メンション保護長文分割
│   │   └── print-invite.ts
│   └── llm/                            # OpenRouter :free 基盤（Phase 2/3 向け・main.ts から非到達）
│       ├── index.ts
│       ├── openrouter-client.ts
│       ├── rate-budget-guard.ts
│       └── ports.ts
├── app/                                # Composition Root 補助（設定検証・DI・ライフサイクル・隔離テスト CLI）
│   ├── config.ts                       # zod 厳密設定検証・安全送信先チェック
│   ├── container.ts                    # SQLite マイグレーション適用と各サービス組立
│   ├── doctor.ts                       # 隔離テスト事前点検 CLI（オフライン既定・--check-discord 読取専用）
│   ├── env.ts                          # .env / --env 読込・プレースホルダー判定・秘密値伏字化
│   ├── lifecycle.ts                    # 起動時身元検証・定期 tick・Graceful Shutdown
│   └── reset-test-db.ts                # テスト用 SQLite DB 安全リセット CLI（本番パス拒否・--yes 必須）
├── index.ts
└── main.ts                             # 実行エントリポイント

test/
├── app/
│   └── doctor-and-reset-db.test.ts     # env・doctor（オフライン/読取プローブ）・resetTestDb 検証
├── architecture/
│   └── dependency-boundaries.test.ts   # AST ベースの層間依存・LLM非依存・非循環検証
├── core/ops/
│   └── lt-ticket-concurrency.test.ts   # 実ファイル SQLite 2接続競合・旧版提案・ロールバック検証
├── integration/
│   ├── ops-e2e-sqlite.test.ts          # 擬似 Discord + 実 SQLite の Phase 1 通貫・再起動・LLM停止検証
│   └── ops-ux-ephemeral.test.ts        # /open・/ops 2コマンド構成・日本語Ephemeral UI・テスト導線本番非表示・具体的エラー検証
├── ops/
│   ├── publication-fixture.ts
│   ├── public-export-boundary.test.ts  # 非公開目印の非漏洩・ホワイトリスト投影検証
│   ├── vrc-calendar-and-opening.test.ts # カレンダー手動状態管理・開場配信試行キー検証
│   └── weekly-announcement.test.ts     # 月曜 18:00-21:00 JST 窓・補完・休会・不明保留検証
└── platform/
    ├── discord-command-registry.test.ts # ギルド限定コマンド登録/消去・dry-run・権限・トークン非露出検証
    ├── openrouter-budget-guard.test.ts
    ├── safe-message-splitter.test.ts
    ├── sqlite-client.test.ts
    ├── time-jst.test.ts
    └── types.test.ts
```

### 2.2 層間依存ルール（Mermaid 依存図）

```mermaid
graph TD
    subgraph Entry["main.ts & app/ (Composition Root)"]
        M[main.ts]
        A1[app/config.ts]
        A2[app/container.ts]
        A3[app/lifecycle.ts]
    end

    subgraph CoreOps["core/ops/ (運営コア・LLM非依存)"]
        subgraph CoreServices["services/"]
            CS1[lt-ticket-service.ts]
            CS2[publication-service.ts]
        end
        subgraph CorePorts["ports/"]
            CP1[ops-repository.ts]
            CP2[publication-repository.ts]
            CP3[discord-ops-port.ts]
        end
        subgraph CoreDomain["domain/ (Pure Domain)"]
            CD1[types.ts / lt-ticket.ts / schedule.ts]
            CD2[public-export.ts / announcement.ts / opening-notice.ts / vrc-calendar.ts]
        end
    end

    subgraph Platform["platform/ (External Adapters)"]
        subgraph PlatformStorage["storage/"]
            PS1[sqlite-client.ts]
            PS2[repositories/sqlite-ops-repository.ts]
            PS3[sqlite-publication-repository.ts]
        end
        subgraph PlatformDiscord["discord/"]
            PD1[discord-gateway.ts]
            PD2[ops-interaction-handler.ts]
            PD3[safe-message-splitter.ts]
        end
        subgraph PlatformLLM["llm/ (Phase 2/3 用・main.ts から非到達)"]
            PL1[openrouter-client.ts]
            PL2[rate-budget-guard.ts]
            PL3[ports.ts]
        end
    end

    subgraph Ports["ports/ (Phase 2/3 Extension - Contracts Only)"]
        P1[knowledge.ts / qa.ts / chat-persona.ts / governance.ts]
    end

    subgraph Shared["shared/ (Zero Deps)"]
        S1[types.ts / time-jst.ts]
    end

    M --> A1
    M --> A2
    M --> A3
    M --> PlatformDiscord
    A1 --> CoreDomain
    A1 --> Shared
    A2 --> CoreServices
    A2 --> PlatformStorage
    A3 --> PlatformDiscord

    CoreServices --> CorePorts
    CoreServices --> CoreDomain
    CoreServices --> Shared
    CorePorts --> CoreDomain
    CorePorts --> Shared
    CoreDomain --> Shared

    PlatformStorage --> CorePorts
    PlatformStorage --> CoreDomain
    PlatformStorage --> Shared
    PlatformDiscord --> CoreServices
    PlatformDiscord --> CorePorts
    PlatformDiscord --> CoreDomain
    PlatformDiscord --> Shared
    PlatformLLM --> Shared
    Ports --> Shared

    style PlatformLLM fill:#ffcccc,stroke:#ff0000
    style CoreOps fill:#ccffcc,stroke:#00aa00

    CoreOps -.->|FORBIDDEN| PlatformLLM
    CoreOps -.->|FORBIDDEN| Ports
    CoreDomain -.->|FORBIDDEN| PlatformStorage
    CoreDomain -.->|FORBIDDEN| PlatformDiscord
    CorePorts -.->|FORBIDDEN| PlatformStorage
    CorePorts -.->|FORBIDDEN| PlatformDiscord
    Platform -.->|FORBIDDEN| Entry
```

### 2.3 禁止依存の明文化（機械検証対象）

| 禁止依存 | 検証方法 | 違反時の扱い |
|----------|----------|--------------|
| `shared/**` → 外部パッケージ・上位層 | `test/architecture/dependency-boundaries.test.ts`（TS AST 解析） | `pnpm test` 失敗 |
| `core/ops/**` → `platform/**` / `ports/**` / 外部パッケージ | 同上 | 同上 |
| `core/ops/domain/**` → `core/ops/ports/**` / `core/ops/services/**` | 同上 | 同上 |
| `core/ops/ports/**` → `core/ops/services/**` / `platform/**` | 同上 | 同上 |
| `platform/**` → `app/**` / `main.ts` | 同上 | 同上 |
| `main.ts` からの到達グラフ → `platform/llm/**` | 同上（Phase 1 運営コアの LLM 非依存を静的証明） | 同上 |
| 循環依存（`src/**` 全モジュール間） | 同上（DFS サイクル検出） | 同上 |
| 神ファイル上限（500 行超） | コードレビュー・ファイル単位点検 | 分割必須 |

> **注**：`ports/` 配下は Phase 2/3 実装時に具象化されますが、**契約（型・インターフェース）のみ**を Phase 1 で定義し、`shared/` のみに依存させます。運営コア（`core/ops/`）は拡張ポートを**呼ばない**。

---

## 3. 無料 LLM 停止・枯渇時の独立稼働と雑談モジュール分離境界

### 3.1 運営コアの LLM 非依存構造

```mermaid
graph LR
    subgraph OpsCore["core/ops/ (運営コア・LLM 非依存)"]
        Services[services/*.ts]
        Domain[domain/*.ts]
        PortsCore[ports/*.ts]
    end

    subgraph Ports["ports/ (拡張ポート契約)"]
        QA[qa.ts]
        Knowledge[knowledge.ts]
        ChatPersona[chat-persona.ts]
        Governance[governance.ts]
    end

    subgraph PlatformLLM["platform/llm/"]
        LLMClient[openrouter-client.ts]
        BudgetGuard[rate-budget-guard.ts]
        LLMPorts[ports.ts]
    end

    OpsCore -.->|FORBIDDEN| Ports
    Ports -.->|Phase 2/3 実装時に依存| PlatformLLM
    OpsCore -.->|FORBIDDEN| PlatformLLM

    style OpsCore fill:#cce5ff,stroke:#0066cc
    style Ports fill:#fff3cd,stroke:#856404
    style PlatformLLM fill:#f8d7da,stroke:#721c24
```

- **`core/ops/`** および **`src/main.ts`（Phase 1 エントリポイント）** は `platform/llm/` を一切 import しない。
- OpenRouter `:free` 予算制御：`platform/llm/rate-budget-guard.ts` で **分単位（20 req/分）**、**日単位（50 req/日・JST）** の二重制御と非 `:free` モデルの拒否を実装済み。

### 3.2 雑談モジュール独立分離境界（マイクロサービス的疎結合契約）

| 項目 | 内容 |
|------|------|
| **ポート契約** | `src/ports/chat-persona.ts` に `ChatPersonaPort` インターフェースを定義：`chat(request)`、`getHealthStatus()`、`validateConfig(config)` |
| **ペルソナ固定** | 実装は **ティラピコ口調見本 B（隣で話す常連）** に限定。他ペルソナ・モード切替は非目標。 |
| **独立デプロイ可能性** | 同一プロセス内では DI で切替、将来的には別プロセス・別サービス（HTTP/gRPC）へ切り出し可能な契約粒度とする。 |
| **障害非波及** | 雑談ポートが例外・タイムアウト・レート枯渇しても `core/ops` へ伝播しない（`Result<T,E>` で境界吸収・`getHealthStatus()` で監視）。 |
| **Phase 1 での隔離** | Phase 1 の Discord Gateway は `GatewayIntentBits.Guilds` のみを要求し、参加者のメッセージ履歴や雑談本文を取得しない。 |

---

## 4. データモデル・マイグレーション構成と公開投影境界

### 4.1 マイグレーション構成（3 本・SHA-256 整合性検証）

`SqliteClient`（`src/platform/storage/sqlite-client.ts`）が `schema_migrations` 台帳テーブルを単一所有し、初回適用時に作成・改行正規化後の SHA-256 チェックサムを記録する。適用済みマイグレーションの改変（同一文字数改変含む）は起動時に検出して拒否し、途中の SQL 失敗時は先行 DDL と適用記録をロールバックする。

#### 1) `migrations/001_initial_v2.sql`（初期スキーマ）
- `meetup_occurrences`: JST 月曜開催回マスタ（`event_date PK`, `meetup_number`, `title_override`, `note_override`, `is_skipped`, `updated_at`）
- `lt_tickets`: **非公開領域**（`ticket_id PK`, `guild_id`, `ticket_channel_id UNIQUE`, `applicant_user_id`, `status`, `private_notes`, `draft_title`, `draft_speaker_name`, `draft_summary`, `proposed_event_date`, `proposed_slot_index`, 各時刻列）
- `lt_registrations`: 確定済み・取消済み LT 登録（`registration_id PK`, `ticket_id FK`, `guild_id`, `event_date`, `slot_index`, `public_speaker_name`, `public_title`, `public_summary`, `status`, `confirmed_by_user_id`, `confirmed_at`, `updated_at`, `cancelled_at`, `cancel_reason`）
  - 部分ユニークインデックス `uq_lt_registrations_active_slot(guild_id, event_date, slot_index) WHERE status = 'confirmed'`
  - 部分ユニークインデックス `uq_lt_registrations_active_ticket(ticket_id) WHERE ticket_id IS NOT NULL AND status = 'confirmed'`
- `scheduled_deliveries`: 配信成功専用台帳（`PRIMARY KEY (event_key, occurrence_date)`, `channel_id`, `message_id`, `payload_hash`, `delivered_at`）
- `vrc_calendar_submissions`: VRC カレンダー手動提出状態管理（`event_date PK`, `status`, `content_hash`, `submitted_by_user_id`, `submitted_at`, `note`, `updated_at`）
- `opening_notices`: Discord 開場告知の成功履歴（`event_date PK`, `channel_id`, `message_id`, `announced_by_user_id`, `announced_at`, `extra_note`）
- `llm_budget_usage`: OpenRouter 無料枠利用履歴（Phase 2/3 用）

#### 2) `migrations/002_lt_proposals.sql`（版付き公開候補）
```sql
CREATE TABLE lt_proposals (
  ticket_id TEXT PRIMARY KEY NOT NULL REFERENCES lt_tickets(ticket_id),
  version INTEGER NOT NULL CHECK(version BETWEEN 1 AND 9007199254740991),
  event_date TEXT NOT NULL,
  slot_index INTEGER NOT NULL CHECK(slot_index > 0),
  public_title TEXT NOT NULL CHECK(length(trim(public_title)) > 0),
  public_speaker_name TEXT NOT NULL CHECK(length(trim(public_speaker_name)) > 0),
  public_summary TEXT NOT NULL,
  operator_user_id TEXT NOT NULL,
  proposed_at TEXT NOT NULL
);
```
- チケット 1 件につき現行の公開候補を 1 件だけ保持し、再提案のたびに `version` を単調増加させる。
- 申請者承諾時は `ticket_id`・`applicant_user_id`・`guild_id`・`ticket_channel_id`・`version`・`event_date`・`slot_index` をすべて照合し、古い提案ボタンや別ユーザーの押下を拒否する。私的ドラフト（`lt_tickets.draft_*`）を承諾時の代替値には決して使わない。

#### 3) `migrations/003_delivery_attempts.sql`（配信試行キー台帳）
```sql
CREATE TABLE delivery_attempts (
    event_key TEXT NOT NULL CHECK (event_key IN ('weekly_announcement','opening_notice')),
    occurrence_date TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    payload_hash TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('pending','unknown','sent')),
    attempted_at TEXT NOT NULL,
    PRIMARY KEY (event_key, occurrence_date)
);
```
- 1 ギルド 1 DB 前提。TTL は持たせない。
- 週次告知・開場告知のいずれも、Discord へ送信する **前に** `IMMEDIATE` トランザクション内で `(event_key, occurrence_date)` を `state = 'pending'` として予約する。
- 送信が有効なメッセージ ID 付きで成功した場合のみ、同一トランザクションで `delivery_attempts.state = 'sent'` と `scheduled_deliveries`（開場告知時は `opening_notices` も）を同時確定する。
- 送信例外・空 ID・送信後の DB コミット失敗・プロセス停止が発生した場合、予約は解放せず `state = 'unknown'`（更新失敗時は `pending` のまま）として永続保留し、再起動や時間経過や内容変更でも自動再送しない。

### 4.2 非公開／公開の物理分離と明示投影境界

| テーブル | 分類 | 公開側への到達経路 | 設計根拠 |
|----------|------|-------------------|----------|
| `lt_tickets` | **非公開** | **なし** | `private_notes`、`draft_*`、`ticket_channel_id`、`applicant_user_id` は告知・カレンダー・公開エクスポートから構造的に隔離。 |
| `lt_proposals` | 運営提案（確定前） | **なし**（確定時にのみ `lt_registrations` へ転記） | 未確定の提案が告知やエクスポートに混入しない。 |
| `lt_registrations` | 確定済み登録台帳 | `SqlitePublicationRepository.slots`（`status='confirmed' AND cancelled_at IS NULL` かつ対象 `guild_id` のみ）→ `publicEntry` で明示投影 | `registration_id`、`ticket_id`、`confirmed_by_user_id`、`cancel_reason`、`cancelled_at` などの内部・取消列は SELECT・投影段階で除外し、`PublicLtSlotExport`（`slotIndex`, `status`, `speakerName`, `title`, `summary`）のみを再構成する。 |
| `meetup_occurrences` | 公開用 | 全告知・カレンダー・開場告知・公開エクスポートの単一基準データ | `event_date` が主キー。`is_skipped=1` は休会。 |
| `delivery_attempts` | 内部（試行予約） | なし（送信前ロック・不明保留判定のみ） | 送信前予約＋TTL なし保留により、応答消失やクラッシュ時の二重投稿を防止。 |
| `scheduled_deliveries` | 内部（成功台帳） | なし（送信済み判定・プレビュー差分検知のみ） | 成功確定済み配信のみを記録。 |
| `vrc_calendar_submissions` | 運営管理 | Discord 上の提出状態管理のみ | 外部サイトへの自動送信経路なし。`content_hash` 一致検証で古い準備データの誤記録を防止。 |
| `opening_notices` | 運営管理 | Discord 開場告知の成功履歴のみ | VRChat 本体告知は人間運用（対象外）。 |
| `llm_budget_usage` | 内部 | `rate-budget-guard.ts`（Phase 2/3） | 外部公開なし。 |
| `schema_migrations` | 内部 | `SqliteClient` 単一所有 | SHA-256 チェックサム検証。 |

---

## 5. 主要シーケンス（Mermaid 図）

### 5.1 LT チケット受付→版付き提案→承諾即確定（同時承諾排他）→調整/取消/アーカイブ

```mermaid
sequenceDiagram
    participant User as 申請者
    participant Handler as ops-interaction-handler
    participant Svc as LtTicketService
    participant Repo as SqliteOpsRepository (IMMEDIATE TX)
    participant Staff as 運営

    Note over User,Staff: 1. パネル設置と専用プライベートチャンネル作成（作成時点でチケット登録）
    Staff->>Handler: /ops（通常CH）→「LT受付パネルを設置」ボタン
    Handler->>Handler: パネル投稿（ボタン: lt:apply）
    User->>Handler: ボタン「申し込む」(lt:apply)
    Handler->>Handler: 専用プライベートテキストチャンネル作成（@everyone拒否 / 申請者・Bot・運営ロール許可、OverwriteType 明示）
    Handler->>Svc: open(ctx, {})
    Svc->>Repo: INSERT INTO lt_tickets (status='open')
    Handler->>User: モーダル起動ボタン (lt:form:<userId>)

    Note over User,Staff: 2. 非公開ドラフト申請（任意：未送信のままチャット相談→運営提案も可）
    User->>Handler: モーダル送信 (lt:draft:<userId>)
    Handler->>Svc: saveDraft(ctx, draft)
    Svc->>Repo: UPDATE lt_tickets SET draft_* (status='open'|'proposed')
    Handler->>User: 受付通知（未確定であることを明示）

    Note over User,Staff: 3. 運営による版付き公開候補の提案（Ephemeral チケットメニュー）
    Staff->>Handler: /ops（専用CH）→「日程を提案」ボタン → モーダル送信
    Handler->>Svc: propose(ctx, candidate)
    Svc->>Repo: UPSERT lt_proposals (version = version + 1) & UPDATE lt_tickets SET status='proposed'
    Handler->>User: 未確定提案メッセージ（ボタン: lt:accept:<ticketId>:<date>:<slot>:<version>）

    Note over User,Staff: 4. 申請者承諾による即確定（排他制御・条件付き更新ロールバック）
    User->>Handler: ボタン「この内容で登壇を確定」
    Handler->>Svc: confirm(ctx, {ticketId, eventDate, slotIndex, version})
    Svc->>Repo: BEGIN IMMEDIATE
    Repo->>Repo: 申請者本人・ギルド・チャンネル・提案版・開催日・枠・休会非該当を照合
    Repo->>Repo: INSERT INTO lt_registrations (status='confirmed')
    Repo->>Repo: UPDATE lt_tickets SET status='confirmed' WHERE ticket_id=? AND status='proposed'
    alt 枠空きあり・条件付き更新 1 件成立
        Repo->>Repo: COMMIT
        Handler->>User: 登壇確定通知（登録ID表示）
    else 同枠競合 / 旧版ボタン / 既確定 / 更新0件
        Repo->>Repo: ROLLBACK
        Handler->>User: 原因を明示した日本語エラー（最新状態の確認案内）
    end

    Note over User,Staff: 5. 運営調整・取消・1操作終了アーカイブ（Ephemeral チケットメニュー）
    Staff->>Handler: /ops（専用CH）→「確定内容を調整」|「登壇を取消」|「終了してアーカイブ」
    Handler->>Svc: adjust / cancel / closeAndArchive
    Svc->>Repo: 排他更新（取消時は confirmed 枠を解放し再利用可能に・1トランザクションで archived 化）
    opt 終了してアーカイブ成功時
        Handler->>Handler: 専用チャンネルの書き込みロック＆ archived- リネーム
    end
```

### 5.2 週次告知・VRC カレンダー手動提出管理・Discord 開場告知・公開データ抽出

```mermaid
sequenceDiagram
    participant Loop as lifecycle.ts (60秒定期 tick)
    participant Pub as PublicationService
    participant DB as SqlitePublicationRepository
    participant Discord as DiscordGatewayImpl
    participant Staff as 運営
    participant VRCForm as vrceve.com (人間操作)

    Note over Loop,VRCForm: A. 週次告知自動送信（月曜 18:00 <= now < 21:00 JST、起動時補完 1 回含む）
    Loop->>Pub: tick()
    Pub->>DB: atomic: 告知窓・休会・既存 delivery_attempts / scheduled_deliveries 確認
    alt 未試行 かつ 開催回（非休会）
        Pub->>DB: INSERT INTO delivery_attempts (state='pending')
        Pub->>Discord: postWeeklyAnnouncement(content="@everyone 今週の集会告知", embed, allowEveryoneMention=true, auto crosspost なし)
        alt 有効な messageId で成功
            Pub->>DB: atomic: delivery_attempts='sent' + INSERT scheduled_deliveries
        else 送信失敗 / 空ID / DB障害
            Pub->>DB: UPDATE delivery_attempts SET state='unknown'（自動再送禁止）
        end
    else 既送信(sent) / 不明保留(pending|unknown) / 休会 / 窓外
        Pub->>Loop: 再送せず終了（不明保留はエラー通知）
    end

    Note over Loop,VRCForm: B. 運営プレビュー・開催情報調整・公開エクスポート・テスト送信（Ephemeral メニュー）
    Staff->>Pub: /ops（通常CH）→ プレビュー | 開催回を設定 | 公開データを出力 | テスト送信（BOT_TEST_CHANNEL_ID 設定時のみ表示）
    Note right of Pub: 本番（BOT_TEST_CHANNEL_ID 未設定）ではテスト送信ボタン自体を非表示。テスト送信は @everyone なし・本番台帳不汚染

    Note over Loop,VRCForm: C. VRC イベントカレンダー準備とワンクリック手動提出記録
    Staff->>Pub: /ops →「VRCカレンダー準備」→ 対象月曜を選択
    Pub->>DB: 公開投影から JSON と SHA-256 hash を生成（unsubmitted 記録、既提出時は上書きしない）
    Pub->>Staff: 入力用 calendar.txt・公式フォーム URL・「提出済みにする / 未提出に戻す」ボタンを Ephemeral 返却
    Staff->>VRCForm: 公式フォームへ手動入力・提出
    Staff->>Pub: ボタン「提出済みにする」（内部に現行 64 文字 hash を保持）
    Pub->>DB: 最新内容の hash と一致検証後、submitted 記録（不一致は stale_calendar で拒否）

    Note over Loop,VRCForm: D. 1 コマンド Discord 開場告知（VRChat 本体は人間運用・対象外）
    Staff->>Pub: /open
    Pub->>DB: delivery_attempts ('opening_notice', todayJst) を予約 (state='pending')
    Pub->>Discord: postOpeningNotice(content="@everyone 開場しました", embed, allowEveryoneMention=true)
    alt 成功
        Pub->>DB: atomic: delivery_attempts='sent' + scheduled_deliveries + opening_notices
    else 不明/失敗
        Pub->>DB: delivery_attempts='unknown'（再送禁止・投稿先目視確認を案内）
    end
```

---

## 6. 安全な Discord 長文分割送信契約と常時稼働・復旧境界

### 6.1 長文分割送信契約（`src/platform/discord/safe-message-splitter.ts`）

| 要件 | 詳細 |
|------|------|
| **コードフェンス保護** | コードブロック内で上限を超える場合は前チャンク末尾を閉じ、次チャンク先頭を元の言語タグ付きフェンスで再開する。閉じ・再開マーカー長もチャンク幅に含めて計算し、欠落・無限ループを防ぐ。 |
| **サロゲートペア・書記素保護** | 絵文字などの書記素クラスターを分断しない。 |
| **URL・メンション・句読点保護** | URL・Discord メンションを原子トークンとして分断しない。上限に収まらない単一の巨大原子や不正上限は黙って切り捨てず `Result.err` を返す。行頭禁則句読点も考慮する。 |
| **全チャンク `allowedMentions` 制御** | 全チャンクで `{ parse: [], repliedUser: false }` を既定とし、明示許可時のみ先頭チャンクへ `firstChunkAllowedMentions` を適用する。 |
| **チャンクヘッダー継承** | 先頭チャンクのみ `embed`・`components`・`files` を保持する。 |

### 6.2 常時稼働・復旧境界（OCI Always Free 想定）

| 領域 | 設計 |
|------|------|
| **設定注入・厳密検証** | `.env` および `BOT_OPS_CONFIG_PATH` を外部から注入。`src/app/config.ts` で zod 厳密検証（Snowflake 形式、JST 月曜検証、HTTPS 検証、ギルド ID 一致、`@everyone` 運営ロール混入拒否、テスト送信先と本番チャンネルの分離検証）を行い、不正時は起動を中止する。 |
| **SQLite 永続化** | WAL モード（`PRAGMA journal_mode = WAL`）、`foreign_keys = ON`、`busy_timeout = 5000`、`synchronous = NORMAL`。排他操作は `BEGIN IMMEDIATE` を使用。 |
| **コンテナ構成** | `Dockerfile` は Node 24 + pnpm 10 のマルチステージビルド（builder で全依存インストール→`pnpm build`→`pnpm prune --prod`、runtime へ `dist/`・`node_modules/`・`migrations/`・`config/` を `node` ユーザー所有で配置）。 |
| **運用スクリプト** | `scripts/ops/prepare-data-dirs.sh`（データ領域初期化）および `scripts/ops/backup-runtime.sh`（SQLite バックアップ）を配置。 |
| **再起動時整合性** | 起動時に `lifecycle.ts` がクライアント身元（`applicationId` / 対象 `guildId`）を照合した上で即座に `tick()` を 1 回評価し、月曜 18:00〜21:00 JST 未満で未送信なら 1 回だけ補完する。`delivery_attempts` が `sent` / `pending` / `unknown` の場合は自動再送しない。 |
| **Graceful Shutdown** | `SIGINT` / `SIGTERM` 受信時に `lifecycle.ts` の `stop()` がタイマー停止→Interaction 受付停止→進行中処理完了待ち→Discord 切断→SQLite クローズを順に実行する。 |
| **スラッシュコマンド登録** | 起動時の自動上書きは行わず、`pnpm discord:register-commands` / `pnpm discord:clear-commands`（`src/platform/discord/command-registry.ts`）を用いて対象ギルドへ明示登録する設計とする（グローバル登録は禁止、`BOT_OPS_CONFIG_PATH` の `guildId` 一致検証必須・`--dry-run` 事前確認対応）。 |

---

## 7. アーキテクチャ境界・自動テスト方針（機械検証で担保）

| テスト種別 | 対象 | 検証ファイル | 合格基準 |
|------------|------|--------------|----------|
| **依存境界・LLM非依存・非循環** | 全 `src/**/*.ts` | `test/architecture/dependency-boundaries.test.ts` | 違反 0 件・循環 0 件・`main.ts` から `platform/llm` 非到達 |
| **型検査・ビルド** | 全 TS ファイル | `pnpm typecheck` / `pnpm build` | 厳密設定（`strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`）で exit 0 |
| **SQLite マイグレーション・整合性** | `SqliteClient`, `migrations/001`〜`003` | `test/platform/sqlite-client.test.ts` | 初回・冪等再実行・再接続・同長改変拒否・失敗時ロールバック pass |
| **LT 競合・排他・権限** | `LtTicketService`, `SqliteOpsRepository` | `test/core/ops/lt-ticket-concurrency.test.ts` | 実ファイル SQLite 2 接続競合・取消後枠再利用・旧版ボタン拒否・ロールバック pass |
| **非公開非漏洩・公開投影** | `PublicationService`, `public-export.ts` | `test/ops/public-export-boundary.test.ts` | 非公開目印・取消理由・他ギルド行が全公開出力へ非混入 |
| **週次告知・カレンダー・開場告知** | `PublicationService` | `test/ops/weekly-announcement.test.ts`, `test/ops/vrc-calendar-and-opening.test.ts` | JST 告知窓・補完 1 回・休会・不明保留・ハッシュ不一致拒否・テスト送信不汚染 pass |
| **通貫 E2E・日本語 Ephemeral UX** | `app/`, `platform/discord/`, `core/ops` | `test/integration/ops-e2e-sqlite.test.ts`, `test/integration/ops-ux-ephemeral.test.ts` | 2コマンド構成・テスト導線本番非表示・ボタン/セレクト/モーダル経路・具体的日本語エラー・LLM停止通貫 pass |
| **長文分割・JST 日時・予算制御** | `shared/`, `platform/` | `test/platform/*.test.ts` | 全ケース pass |

> これらはすべて `pnpm check`（`pnpm typecheck && pnpm test`）および `pnpm build` で一括検証する。

---

## 8. Phase 2/3 拡張ポート契約（実装済みインターフェース・実装は後フェーズ）

### 8.1 `src/ports/knowledge.ts`（Phase 2）

```typescript
export interface KnowledgeIngestRequest {
  sourceUrl: string;
  guildId: string;
  channelId: string;
  userId: string;
  force?: boolean;
}

export interface KnowledgeIngestResponse {
  success: boolean;
  knowledgeId?: string;
  title?: string;
  summary?: string;
  error?: string;
}

export interface KnowledgeSearchRequest {
  query: string;
  guildId: string;
  limit?: number;
  minScore?: number;
}

export interface KnowledgeSearchResult {
  knowledgeId: string;
  title: string;
  summary: string;
  sourceUrl: string;
  score: number;
  updatedAt: string;
}

export interface KnowledgeSearchResponse {
  results: KnowledgeSearchResult[];
  total: number;
}

export interface KnowledgePort {
  ingest(request: KnowledgeIngestRequest): Promise<Result<KnowledgeIngestResponse, string>>;
  search(request: KnowledgeSearchRequest): Promise<Result<KnowledgeSearchResponse, string>>;
  healthCheck(): Promise<{ healthy: boolean; details?: string }>;
}
```

### 8.2 `src/ports/qa.ts`（Phase 2）

```typescript
export interface QaAskRequest {
  question: string;
  guildId: string;
  channelId: string;
  userId: string;
  contextKnowledgeIds?: string[];
}

export interface QaSource {
  knowledgeId: string;
  title: string;
  url: string;
  excerpt: string;
}

export interface QaAskResponse {
  answer: string;
  sources: QaSource[];
  confidence: number;
  model: string;
  tokensUsed?: number;
}

export interface QaPort {
  ask(request: QaAskRequest): Promise<Result<QaAskResponse, string>>;
  healthCheck(): Promise<{ healthy: boolean; details?: string; model?: string }>;
}
```

### 8.3 `src/ports/chat-persona.ts`（Phase 3・独立分離境界）

```typescript
export interface ChatPersonaRequest {
  message: string;
  guildId: string;
  channelId: string;
  userId: string;
  threadId?: string;
  conversationHistory?: ChatPersonaHistoryEntry[];
  systemPromptOverride?: string;
}

export interface ChatPersonaHistoryEntry {
  role: 'user' | 'assistant';
  content: string;
  timestamp: string;
  userId?: string;
}

export interface ChatPersonaResponse {
  reply: string;
  model: string;
  tokensUsed?: number;
  latencyMs: number;
  finishReason: 'stop' | 'length' | 'content_filter' | 'tool_calls' | 'error';
}

export interface ChatPersonaHealthStatus {
  healthy: boolean;
  model: string;
  degraded: boolean;
  degradationReason?: 'rate_limited' | 'budget_exhausted' | 'api_error' | 'config_missing';
  requestsRemainingMinute?: number;
  requestsRemainingDay?: number;
  lastError?: string;
  lastSuccessAt?: string;
}

export interface ChatPersonaConfig {
  model: string; // Must be :free tagged
  systemPrompt: string;
  temperature: number;
  maxTokens: number;
  rpmLimit: number;
  rpdLimit: number;
}

export interface ChatPersonaPort {
  chat(request: ChatPersonaRequest): Promise<Result<ChatPersonaResponse, string>>;
  getHealthStatus(): Promise<ChatPersonaHealthStatus>;
  validateConfig(config: ChatPersonaConfig): Result<void, string>;
}
```

### 8.4 `src/ports/governance.ts`（Phase 2）

```typescript
export interface GovernanceCheckRequest {
  content: string;
  guildId: string;
  channelId: string;
  userId: string;
  messageId?: string;
}

export interface GovernanceViolation {
  ruleId: string;
  severity: 'warn' | 'mute' | 'kick' | 'ban';
  reason: string;
  matchedContent: string;
}

export interface GovernanceCheckResponse {
  allowed: boolean;
  violations: GovernanceViolation[];
  actionTaken?: 'none' | 'warned' | 'muted' | 'kicked' | 'banned';
}

export interface GovernanceConfig {
  enabled: boolean;
  rules: GovernanceRule[];
}

export interface GovernanceRule {
  id: string;
  name: string;
  pattern: string;
  severity: 'warn' | 'mute' | 'kick' | 'ban';
  enabled: boolean;
}

export interface GovernancePort {
  check(request: GovernanceCheckRequest): Promise<Result<GovernanceCheckResponse, string>>;
  updateConfig(config: GovernanceConfig): Promise<Result<void, string>>;
  getConfig(): Promise<GovernanceConfig>;
  healthCheck(): Promise<{ healthy: boolean; details?: string }>;
}
```

---

## 9. 用語集（本設計書で使用する確定用語）

| 用語 | 定義 |
|------|------|
| **運営コア** | `src/core/ops/` 配下のドメイン・ポート・サービス群。LLM 非依存で LT・告知・カレンダー準備・開場告知・公開データ抽出を担う。 |
| **拡張ポート** | `src/ports/` 配下のインターフェース。Phase 2/3 で実装され、運営コアからは**呼ばない**（逆依存なし）。 |
| **非公開本体** | `lt_tickets` 等、申請本文・私的メモ・やり取りを含み、公開側へ構造的に到達不能なデータ。 |
| **版付き提案** | `lt_proposals` に保存される運営作成の公開候補。`version` を持ち、承諾時に版・本人・開催回・枠を照合する。 |
| **公開投影（ホワイトリスト投影）** | 確定済み `lt_registrations` 行から `slotIndex`, `status`, `speakerName`, `title`, `summary` のみを再構成して告知・カレンダー・エクスポートへ渡す境界（`publicEntry`）。 |
| **部分ユニークインデックス** | `uq_lt_registrations_active_slot` / `uq_lt_registrations_active_ticket` のように、`status = 'confirmed'` 行のみ一意性を強制する SQLite インデックス。同時承諾排他と取消後の枠再利用を両立する。 |
| **IMMEDIATE トランザクション** | `BEGIN IMMEDIATE` で開始し、即座に排他ロックを取得する SQLite トランザクションモード。競合防止に必須。 |
| **配信試行キー** | `delivery_attempts` の複合主キー `(event_key, occurrence_date)`。送信前に `pending` を予約し、結果不明時は `unknown` で永続保留して重複投稿を防ぐ。 |
| **ペイロードハッシュ** | 送信内容・カレンダー入力データの SHA-256 ハッシュ。差分検知・古い提出状態の拒否に使用。 |
| **縮退** | 無料 LLM 枯渇時に雑談を停止・調査を簡易化し、運営コアへ影響を出さないモード遷移（`ChatPersonaHealthStatus.degraded` で監視）。 |
| **マイクロサービス的疎結合** | 同一プロセス内では DI で、将来は別プロセス・HTTP/gRPC で置換可能なポート契約粒度。 |
