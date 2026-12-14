# VRC-AI-Bot 全面刷新 Phase 1：疎結合アーキテクチャ設計書

> **前提**：本書は `docs/requirements.md`（確定版 USDM 正本）と対をなす設計正本です。実装裁量（具体的な関数名・内部定数・ライブラリ選定等）はコードとテストに委ね、**公開境界・依存制約・データ契約・品質要求**のみをここに固定します。

---

## 1. 全面刷新の設計原則と旧負債撤去・最小流用一覧

### 1.1 設計原則（不変）

| 原則 | 内容 |
|------|------|
| **単一責務・層間片方向依存** | 各レイヤーは上位へのみ依存し、循環・逆依存を持たない。`core/ops` は `platform/llm` に一切依存しない。 |
| **運営コアの LLM 非依存** | LT 受付・告知・権限・知見公開判定等の運営コアは、OpenRouter 無料モデルが停止・枯渇しても機能し続ける。 |
| **雑談モジュールの独立分離** | ティラピコペルソナ（口調 B）は雑談専用とし、マイクロサービス的に切り出せるポート契約を持つ。雑談障害がコアへ波及しない。 |
| **公開／非公開の物理分離** | DB スキーマ・リポジトリ層で LT 非公開メモ等が告知・エクスポートへ構造的に到達不能とする。 |
| **無許可課金禁止・無料常時稼働** | OpenRouter `:free`（20 req/分・50 req/日）予算制御・縮退を設計に組み込み、自動有料切替経路を持たない。 |
| **Discord ネイティブ UX** | Web ダッシュボードを作らず、ボタン・モーダル・スレッド・コマンドで完結させる。 |
| **人工制約の排除** | LLM ターン完了待ちの人工 timeout、Discord 返信の文字数切り捨て、短時間リトライ上限を置かない。 |

### 1.2 撤去対象（旧負債・完全削除）

| カテゴリ | 対象 | 理由 |
|----------|------|------|
| **Codex App Server** | `implementation/src/codex/app-server-client.ts`（3,215 行）、関連プロセス起動・Windows ラッパー・namespace sandbox probe・プロンプトハードコード等 | OpenRouter `:free` 移行で不要。全面刷新の前提。 |
| **旧マイグレーション** | `implementation/migrations/001`〜`019`（19 本、累積・非冪等・チェックサムなし） | 単一初期マイグレーション `001_initial_v2.sql` へ集約。 |
| **生成コード** | `implementation/src/codex/generated/` 485 ファイル（未使用） | Codex CLI 依存除去で不要。 |
| **Docker/Codex 運用** | `scripts/docker/codex-*`、Codex 認証永続化・volume 周り | OCI Always Free 常時稼働へ移行。 |
| **旧互換シム群** | `legacy mode` 直指定、`redirect_to_forum_research`、`directed_help_chat`、`question_marker`、`knowledge/runtime-ops.ts`、`ForumFirstTurnPreprocessor`、`OverrideSessionRepository.failClosedAllActive`、1行再 export シム（`src/app/*.ts` 5 本）等 | 後方互換を徹底廃棄（決定ログ 2026-03-12T18:30、2026-06-23T17:27）。 |
| **神ファイル・配線ハブ** | `message-processing-service.ts`（932 行・依存 16）、`bot-application-dependencies.ts`（35 依存辺）、`harness-runner.ts`（1,084 行・具象 `new`）、`forum-research-pipeline.ts`（1,286 行） | 責務分離・層間依存整理で分割・再配置。 |

### 1.3 最小流用・再設計する知見（車輪の再発明を避けるもの）

| 領域 | 流用・再設計内容 | 備考 |
|------|------------------|------|
| **JST 週次開催回数計算** | 月曜 18:00 JST 基準の開催回数算出ロジック | 純粋関数として `shared/time-jst.ts` に実装済み |
| **週次告知 Embed テンプレート構造** | 確定 LT 自動反映・運営プレビュー・テスト送信用のデータ構造 | `src/core/ops/domain/types.ts` に `PublicMeetupExportEntry` 等として定義済み |
| **OCI 常時稼働向けバックアップ・データ準備スクリプト骨格** | SQLite WAL オンラインバックアップ・`.env` 外部注入・起動時整合性検査 | `scripts/ops/backup.ts`、`scripts/ops/prepare-data.ts` へ再実装予定 |
| **Discord 招待 URL 生成** | 運営用招待リンク作成ロジック | `platform/discord/print-invite.ts` に実装済み |

---

## 2. ディレクトリ構造と層間片方向依存ルール

### 2.1 実ディレクトリ構成（実装済み）

```
src/
├── shared/                           # 純粋・依存なし
│   ├── types.ts                      # Result<T,E>、Brand型、Clock、IDパース、ID生成
│   └── time-jst.ts                   # JST純粋関数（週次回数、cron判定、ISO変換等）
├── ports/                            # Phase 2/3 拡張ポート（実装なし・契約のみ）
│   ├── knowledge.ts                  # 知見保存・検索ポート
│   ├── qa.ts                         # 質問・調査ポート
│   ├── chat-persona.ts               # 雑談ペルソナポート（Phase 3 独立境界・ティラピコ口調 B 専用）
│   ├── governance.ts                 # 権限・違反・自己改造起票ポート
│   └── index.ts
├── platform/                         # 外部システムアダプタ
│   ├── storage/                      # SQLite クライアント・マイグレーション・IMMEDIATE トランザクション
│   │   ├── sqlite-client.ts
│   │   └── index.ts
│   ├── discord/                      # Discord.js 薄いアダプタ（長文安全分割送信含む）
│   │   ├── discord-gateway.ts
│   │   ├── safe-message-splitter.ts
│   │   ├── print-invite.ts
│   │   └── index.ts
│   └── llm/                          # OpenRouter :free クライアント・予算制御・枯渇縮退
│       ├── openrouter-client.ts
│       ├── rate-budget-guard.ts
│       ├── ports.ts
│       └── index.ts
├── core/
│   └── ops/
│       ├── domain/                   # 純粋ドメイン（I/O・discord.js・SQLite・LLM 一切禁止）
│       │   ├── types.ts              # 設定・レコード型・リポジトリ結果型
│       │   └── index.ts
│       ├── ports/                    # core/ops 専用ポート（shared, domain のみ依存）
│       │   ├── ops-repository.ts     # 永続化ポート
│       │   ├── discord-ops-port.ts   # Discord 通知・送信ポート
│       │   └── index.ts
│       └── index.ts
├── app/                              # 設定検証・DI 組立・ライフサイクル管理（未実装・Phase 1 残作業）
│   ├── config.ts
│   ├── container.ts
│   └── lifecycle.ts
└── main.ts                           # エントリポイント（未実装・Phase 1 残作業）
```

### 2.2 層間依存ルール（Mermaid 依存図）

```mermaid
graph TD
    %% Layers (top = highest, bottom = lowest)
    subgraph App["app/ (Composition Root - Phase 1 残作業)"]
        A1[config.ts]
        A2[container.ts]
        A3[lifecycle.ts]
    end

    subgraph CoreOps["core/ops/ (運営コア・LLM非依存)"]
        subgraph CoreDomain["domain/ (Pure Domain)"]
            CD1[types.ts]
        end
        subgraph CorePorts["ports/ (Ports)"]
            CP1[ops-repository.ts]
            CP2[discord-ops-port.ts]
        end
    end

    subgraph Platform["platform/ (External Adapters)"]
        subgraph PlatformStorage["storage/"]
            PS1[sqlite-client.ts]
        end
        subgraph PlatformDiscord["discord/"]
            PD1[discord-gateway.ts]
            PD2[safe-message-splitter.ts]
            PD3[print-invite.ts]
        end
        subgraph PlatformLLM["llm/"]
            PL1[openrouter-client.ts]
            PL2[rate-budget-guard.ts]
            PL3[ports.ts]
        end
    end

    subgraph Ports["ports/ (Phase 2/3 Extension - Contracts Only)"]
        P1[knowledge.ts]
        P2[qa.ts]
        P3[chat-persona.ts]
        P4[governance.ts]
    end

    subgraph Shared["shared/ (Zero Deps)"]
        S1[types.ts]
        S2[time-jst.ts]
    end

    %% Dependencies (DOWNWARD ONLY)
    App --> CoreOps
    App --> Platform
    App --> Shared

    CoreOps --> Shared

    PlatformStorage --> Shared
    PlatformDiscord --> Shared
    PlatformLLM --> Shared

    Ports --> Shared

    %% FORBIDDEN (explicitly documented)
    style PlatformLLM fill:#ffcccc,stroke:#ff0000
    style CoreOps fill:#ccffcc,stroke:#00aa00
    classDef forbidden fill:#ffcccc,stroke:#ff0000;
    classDef core fill:#ccffcc,stroke:#00aa00;

    %% Forbidden edges (documented as constraints)
    CoreOps -.->|FORBIDDEN| PlatformLLM
    CoreOps -.->|FORBIDDEN| Ports
    CoreDomain -.->|FORBIDDEN| PlatformDiscord
    CoreDomain -.->|FORBIDDEN| PlatformStorage
    CoreDomain -.->|FORBIDDEN| PlatformLLM
    CorePorts -.->|FORBIDDEN| PlatformDiscord
    CorePorts -.->|FORBIDDEN| PlatformStorage
    CorePorts -.->|FORBIDDEN| PlatformLLM
```

### 2.3 禁止依存の明文化（機械検証対象）

| 禁止依存 | 検証方法 | 違反時の扱い |
|----------|----------|--------------|
| `core/ops/**` → `platform/llm/**` | アーキテクチャ境界テスト（`pnpm test:arch`）で import 解析 | CI 失敗・マージブロック |
| `core/ops/**` → `ports/**` | 同上 | 同上 |
| `core/ops/domain/**` → `platform/**` / `core/ops/discord/**` | 同上 | 同上 |
| `core/ops/ports/**` → `platform/**` | 同上 | 同上 |
| 循環依存（任意層間） | `madge --circular` 等で検出 | 同上 |
| 神ファイル上限（500 行超・依存 10 超） | ファイル単位メトリクス収集 | 警告・レビュー必須 |

> **注**：`ports/` 配下は Phase 2/3 実装時に具象化されますが、**契約（型・インターフェース）のみ**を Phase 1 で定義し、`shared/` のみに依存させます。運営コア（`core/ops/`）は拡張ポートを**呼ばない**（逆も然り）。

---

## 3. 無料 LLM 停止・枯渇時の独立稼働と雑談モジュール分離境界

### 3.1 運営コアの LLM 非依存構造

```mermaid
graph LR
    subgraph OpsCore["core/ops/ (運営コア・LLM 非依存)"]
        Domain[domain/types.ts]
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

- **`core/ops/`** は **一切の LLM 呼び出しを行わない**。拡張ポート（`ports/*.ts`）も呼ばない。
- **`ports/qa.ts` `ports/knowledge.ts` `ports/chat-persona.ts` `ports/governance.ts`** は Phase 2/3 で実装時に `platform/llm` に依存する。
- OpenRouter `:free` 予算：`rate-budget-guard.ts` で **分単位（20 req/分）**、**日単位（50 req/日・JST）** の二重制御。枯渇検知時は `ChatPersonaHealthStatus.degraded` 等で **雑談ポートのみ停止・調査を簡易化・運営コアへ通知** する縮退契約を定義。

### 3.2 雑談モジュール独立分離境界（マイクロサービス的疎結合契約）

| 項目 | 内容 |
|------|------|
| **ポート契約** | `ports/chat-persona.ts` に `ChatPersonaPort` インターフェースを定義：`chat(request)`、`getHealthStatus()`、`validateConfig(config)` |
| **ペルソナ固定** | 実装は **ティラピコ口調見本 B（隣で話す常連）** に限定。他ペルソナ・モード切替は非目標。 |
| **独立デプロイ可能性** | 同一プロセス内では DI で切替、将来的には別プロセス・別サービス（HTTP/gRPC）へ切り出し可能な契約粒度とする。 |
| **障害非波及** | 雑談ポートが例外・タイムアウト・レート枯渇しても `core/ops` へ伝播しない（`Result<T,E>` で境界吸収・`getHealthStatus()` で監視）。 |
| **会話履歴取得** | `ChatPersonaRequest.conversationHistory` で外部から渡す。核心ロジック（区切り判定・話題抽出）はポート実装側に閉じ込める。 |

---

## 4. データモデルと非公開／公開の物理分離

### 4.1 単一初期マイグレーション：`migrations/001_initial_v2.sql`

```sql
-- VRC-AI-Bot v2 Initial Schema
-- Single initial migration replacing 001-019 legacy migrations

-- Schema migrations tracking table
CREATE TABLE schema_migrations (
    filename TEXT PRIMARY KEY,
    checksum TEXT NOT NULL,
    applied_at TEXT NOT NULL
);

-- Weekly meetup occurrences (JST Monday dates)
-- One row per weekly meeting occurrence; skip dates are explicit rows with is_skipped=1
CREATE TABLE meetup_occurrences (
    event_date TEXT PRIMARY KEY,                    -- YYYY-MM-DD in JST (Monday)
    meetup_number INTEGER NOT NULL,                 -- Sequential number from firstEventDate
    title_override TEXT,                            -- Optional title override
    note_override TEXT,                             -- Optional note override
    is_skipped INTEGER NOT NULL DEFAULT 0 CHECK (is_skipped IN (0, 1)),
    updated_at TEXT NOT NULL                        -- ISO8601 UTC
);

-- LT Tickets (PRIVATE area: application content & internal notes)
-- Sensitive fields: private_notes, draft_*, ticket_channel_id
CREATE TABLE lt_tickets (
    ticket_id TEXT PRIMARY KEY,
    guild_id TEXT NOT NULL,
    ticket_channel_id TEXT NOT NULL UNIQUE,         -- Discord private channel ID
    applicant_user_id TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('open', 'proposed', 'confirmed', 'closed', 'archived')),
    private_notes TEXT NOT NULL DEFAULT '',         -- Internal operator notes (never public)
    draft_title TEXT NOT NULL DEFAULT '',
    draft_speaker_name TEXT NOT NULL DEFAULT '',
    draft_summary TEXT NOT NULL DEFAULT '',
    proposed_event_date TEXT,                       -- YYYY-MM-DD when proposed
    proposed_slot_index INTEGER,                    -- Slot index when proposed
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    closed_at TEXT,
    archived_at TEXT
);

-- LT Registrations (PUBLIC area only: fields safe for public export)
-- No private notes, no ticket_channel_id, no applicant_user_id
CREATE TABLE lt_registrations (
    registration_id TEXT PRIMARY KEY,
    ticket_id TEXT REFERENCES lt_tickets(ticket_id),
    guild_id TEXT NOT NULL,
    event_date TEXT NOT NULL,                       -- YYYY-MM-DD
    slot_index INTEGER NOT NULL CHECK (slot_index >= 1),
    public_speaker_name TEXT NOT NULL,
    public_title TEXT NOT NULL,
    public_summary TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL CHECK (status IN ('confirmed', 'cancelled')),
    confirmed_by_user_id TEXT NOT NULL,
    confirmed_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    cancelled_at TEXT,
    cancel_reason TEXT
);

-- Unique active slot per meetup (guild, event_date, slot_index)
CREATE UNIQUE INDEX uq_lt_registrations_active_slot
ON lt_registrations(guild_id, event_date, slot_index)
WHERE status = 'confirmed';

-- Unique active ticket (one confirmed registration per ticket)
CREATE UNIQUE INDEX uq_lt_registrations_active_ticket
ON lt_registrations(ticket_id)
WHERE ticket_id IS NOT NULL AND status = 'confirmed';

-- Scheduled deliveries for weekly announcement deduplication
-- Primary key prevents duplicate delivery for same event_key + occurrence_date
CREATE TABLE scheduled_deliveries (
    event_key TEXT NOT NULL,
    occurrence_date TEXT NOT NULL,                  -- YYYY-MM-DD
    channel_id TEXT NOT NULL,
    message_id TEXT,
    payload_hash TEXT NOT NULL,                     -- Hash of embed/content for idempotency
    delivered_at TEXT NOT NULL,                     -- ISO8601 UTC
    PRIMARY KEY (event_key, occurrence_date)
);

-- VRC Event Calendar submission tracking
CREATE TABLE vrc_calendar_submissions (
    event_date TEXT PRIMARY KEY,                    -- YYYY-MM-DD
    status TEXT NOT NULL CHECK (status IN ('unsubmitted', 'submitted')),
    content_hash TEXT NOT NULL,                     -- Hash of submitted content for change detection
    submitted_by_user_id TEXT,
    submitted_at TEXT,
    note TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL
);

-- Discord opening notice history
CREATE TABLE opening_notices (
    event_date TEXT PRIMARY KEY,                    -- YYYY-MM-DD
    channel_id TEXT NOT NULL,
    message_id TEXT,
    announced_by_user_id TEXT NOT NULL,
    announced_at TEXT NOT NULL,                     -- ISO8601 UTC
    extra_note TEXT NOT NULL DEFAULT ''
);

-- LLM Budget Usage (OpenRouter free tier tracking)
CREATE TABLE llm_budget_usage (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    provider TEXT NOT NULL,
    model TEXT NOT NULL,
    requested_at TEXT NOT NULL,                     -- ISO8601 UTC
    jst_date TEXT NOT NULL,                         -- YYYY-MM-DD in JST
    outcome TEXT NOT NULL CHECK (outcome IN ('ok', 'rate_limited', 'error'))
);

CREATE INDEX idx_llm_budget_usage_requested_at ON llm_budget_usage(requested_at);
CREATE INDEX idx_llm_budget_usage_jst_date ON llm_budget_usage(jst_date);
```

### 4.2 非公開／公開の物理分離設計根拠

| テーブル | 分類 | 公開側への到達経路 | 設計根拠 |
|----------|------|-------------------|----------|
| `lt_tickets` | **非公開** | **なし**（リポジトリ層で `PublicLtRegistration` のみ公開） | 申請本文・私的メモ・やり取り（`private_notes`、`draft_*`、`ticket_channel_id`、`applicant_user_id`）が告知・カレンダー・エクスポートへ構造的に到達不能。`lt_registrations` だけが公開ビュー。 |
| `lt_registrations` | 公開用 | `OpsRepository.listConfirmedRegistrationsByDate` → 週次告知 / カレンダー準備 / 開場告知 / VRC.08 エクスポート | 部分ユニークインデックス `uq_lt_registrations_active_slot` / `uq_lt_registrations_active_ticket` で同時承諾排他。公開フィールドのみ保持。 |
| `meetup_occurrences` | 公開用 | 全告知・カレンダー・開場告知の基準データ | 開催回マスタとして単一情報源。`event_date` が主キー。 |
| `scheduled_deliveries` | 内部 | 再起動時の重複防止判定のみ | 複合主キー `(event_key, occurrence_date)` と `payload_hash` で同一内容再送を検知。 |
| `vrc_calendar_submissions` | 運営管理 | Discord 上の状態表示・手動提出導線のみ | 第三者サイトへの自動送信経路なし。`content_hash` で変更検知。 |
| `opening_notices` | 運営管理 | Discord 投稿履歴のみ | VRChat 自動送信経路なし。 |
| `llm_budget_usage` | 内部 | `rate-budget-guard.ts`・縮退判定のみ | 予算制御用。外部公開なし。 |
| `schema_migrations` | 内部 | マイグレーション適用状況管理のみ | チェックサムによる整合性検証。 |

> **物理分離の実装契約**：
> - `core/ops/domain/types.ts` で `LtTicketRecord`（非公開）と `PublicLtRegistration`（公開）を別型として定義。
> - `OpsRepository` は `createTicket` / `updateTicketProposal` で `LtTicketRecord` を扱い、`listConfirmedRegistrationsByDate` で `PublicLtRegistration` のみ返す。
> - `PublicMeetupExportBundle`（`visibility: 'server_public'`）には `PublicLtRegistration` のみ含まれる。

---

## 5. 主要シーケンス（Mermaid 図）

### 5.1 LT チケット受付→空き枠提案→承諾即確定（同時承諾排他含む）→クローズ/アーカイブ

```mermaid
sequenceDiagram
    participant User as 申請者
    participant Bot as Bot (core/ops)
    participant Staff as 運営
    participant DB as SQLite (IMMEDIATE TX)

    Note over User,DB: 1. パネル設置・ボタン押下
    Bot->>Bot: LTパネルメッセージ投稿（ボタン: "LT申請"）
    User->>Bot: ボタン「LT申請」クリック
    Bot->>Bot: 権限確認（申請可能ロール）
    Bot->>DB: BEGIN IMMEDIATE
    Bot->>DB: INSERT INTO lt_tickets (ticket_id, guild_id, ticket_channel_id, applicant_user_id, status='open')
    Bot->>DB: COMMIT
    Bot->>Bot: プライベートチケットチャンネル作成（運営ロール＋申請者のみ閲覧可）
    Bot->>User: モーダル表示（演題・公開名・概要入力）

    Note over User,DB: 2. 申請内容入力
    User->>Bot: モーダル送信
    Bot->>DB: BEGIN IMMEDIATE
    Bot->>DB: UPDATE lt_tickets SET draft_title, draft_speaker_name, draft_summary, status='proposed'
    Bot->>DB: COMMIT

    Note over User,DB: 3. 空き枠提案（運営が実施）
    Staff->>Bot: /lt-propose コマンド（チケットID・開催日・スロット番号指定）
    Bot->>DB: BEGIN IMMEDIATE
    Bot->>DB: UPDATE lt_tickets SET proposed_event_date, proposed_slot_index
    Bot->>DB: COMMIT
    Bot->>User: 提案通知（ボタン: "この日程で確定" / "辞退"）

    Note over User,DB: 4. 承諾即確定（排他制御：部分ユニークインデックス＋IMMEDIATEトランザクション）
    User->>Bot: ボタン「この日程で確定」押下
    Bot->>DB: BEGIN IMMEDIATE
    Bot->>DB: INSERT INTO lt_registrations (registration_id, ticket_id, guild_id, event_date, slot_index, public_speaker_name, public_title, public_summary, status='confirmed', confirmed_by_user_id, confirmed_at, updated_at)
    alt 枠空きあり（ユニークインデックス制約 OK）
        Bot->>DB: UPDATE lt_tickets SET status='confirmed'
        Bot->>DB: COMMIT
        Bot->>User: 「登録確定」通知
        Bot->>Staff: 運営通知チャンネルへ「新規LT確定」投稿
    else 枠埋まり（ユニークインデックス制約違反 → slot_conflict / ticket_already_confirmed）
        Bot->>DB: ROLLBACK
        Bot->>User: 「満席のため登録できませんでした / 既に確定済みです」通知
    end

    Note over User,DB: 5. 運営調整
    Staff->>Bot: /lt-edit コマンド（日程変更・演題修正・取消）
    Bot->>DB: BEGIN IMMEDIATE
    alt 日程変更
        Bot->>DB: UPDATE lt_registrations SET event_date, slot_index, public_title, public_summary, updated_at
        Bot->>DB: UPDATE lt_tickets SET proposed_event_date, proposed_slot_index
    else 取消
        Bot->>DB: UPDATE lt_registrations SET status='cancelled', cancelled_at, cancel_reason
        Bot->>DB: UPDATE lt_tickets SET status='closed'
    end
    Bot->>DB: COMMIT
    Bot->>Staff: 修正完了通知
    Bot->>User: 変更通知（チケットチャンネルへ）

    Note over User,DB: 6. クローズ/アーカイブ
    Staff->>Bot: /lt-close または /lt-archive コマンド
    Bot->>DB: UPDATE lt_tickets SET status='closed'|'archived', closed_at|archived_at
    Bot->>Bot: ロック＆アーカイブ（Discordチャンネル権限変更・リネーム）
```

### 5.2 週次告知（月曜 18:00 JST・21:00 前 catch-up・重複防止）＆ VRC カレンダー準備＆ 1 コマンド Discord 開場告知

```mermaid
sequenceDiagram
    participant Scheduler as In-Process Scheduler
    participant AnnounceSvc as announcement-service (core/ops)
    participant DB as SQLite
    participant Discord as platform/discord (DiscordGatewayImpl)
    participant Staff as 運営
    participant VRCForm as vrceve.com (人間操作)

    Note over Scheduler,VRCForm: A. 週次告知自動送信（月曜 18:00 JST 本番）
    Scheduler->>AnnounceSvc: triggerWeeklyAnnouncement(eventDate)
    AnnounceSvc->>DB: getScheduledDelivery('weekly_announcement', eventDate)
    alt 未送信 (record not found)
        AnnounceSvc->>DB: listConfirmedRegistrationsByDate(guildId, eventDate)
        AnnounceSvc->>AnnounceSvc: 確定LT収集・Embed組立（PublicMeetupExportEntry 構造）
        AnnounceSvc->>Staff: プレビューEmbed送信（ボタン: 承認/調整/テスト送信・@everyone なし）
        Staff->>Bot: 「承認」ボタン押下
        AnnounceSvc->>Discord: postWeeklyAnnouncement(channelId, content="@everyone 今週の集会告知", embed, allowedMentions: {parse:['everyone']})
        AnnounceSvc->>DB: recordScheduledDelivery({event_key:'weekly_announcement', occurrence_date:eventDate, channel_id, message_id, payload_hash, delivered_at})
        AnnounceSvc->>DB: upsertVrcCalendarSubmission({event_date:eventDate, status:'unsubmitted', content_hash, updated_at})
    else 送信済み (record exists かつ payload_hash 一致)
        AnnounceSvc->>Scheduler: スキップ（重複防止）
    end

    Note over Scheduler,VRCForm: B. 当日 21:00 前 catch-up（起動時 1 回のみ）
    Scheduler->>AnnounceSvc: onStartupCatchup()
    AnnounceSvc->>DB: 当日分の weekly_announcement が未送信 かつ now < 21:00 JST なら送信フローAへ

    Note over Scheduler,VRCForm: C. VRC イベントカレンダー準備
    AnnounceSvc->>DB: getVrcCalendarSubmission(eventDate)
    alt unsubmitted
        AnnounceSvc->>AnnounceSvc: 同一開催データからフォーム入力用 JSON 生成（content_hash 計算）
        AnnounceSvc->>DB: upsertVrcCalendarSubmission({event_date, status:'unsubmitted', content_hash, updated_at})
        AnnounceSvc->>Staff: 「カレンダー入力データ準備完了」通知＋JSON・手順案内・`/vrc-calendar-submit` コマンド案内
        Staff->>VRCForm: 公式フォームで手動入力・送信
        Staff->>Bot: /vrc-calendar-submit コマンド
        Bot->>DB: upsertVrcCalendarSubmission({event_date, status:'submitted', content_hash, submitted_by_user_id, submitted_at, updated_at})
    end

    Note over Scheduler,VRCForm: D. 1 コマンド Discord 開場告知（VRChat側は人間運用・対象外）
    Staff->>Bot: /opening-notice コマンド（eventDate 指定）
    Bot->>DB: getOpeningNotice(eventDate)
    alt 未投稿
        Bot->>Discord: postOpeningNotice(channelId, content="@everyone 開場しました", embed, allowedMentions: {parse:['everyone']})
        Bot->>DB: recordOpeningNotice({event_date:eventDate, channel_id, message_id, announced_by_user_id, announced_at, extra_note})
        Bot->>Staff: 「Discord投稿完了（message_id 記録）。VRChat側は公式手順で実施してください」案内
    else 投稿済み
        Bot->>Staff: 「既に投稿済みです（message_id: xxx）」案内
    end
```

---

## 6. 安全な Discord 長文分割送信契約と常時稼働・復旧境界

### 6.1 長文分割送信契約（`platform/discord/safe-message-splitter.ts` 実装仕様）

| 要件 | 詳細 |
|------|------|
| **コードフェンス保護** | `` `` `` ブロックを跨いで分割しない。ブロック内で上限を超える場合は前チャンク末尾を ```` ``` ```` で閉じ、次チャンク先頭を ```` ```lang ```` で再開する。 |
| **サロゲートペア安全** | Unicode 代用対（絵文字等）を文字境界で分断しない。`findSafeCutPosition` でハイサロゲート/ローサロゲートを検知し安全位置で分割。 |
| **句読点・URL・メンション保護** | `。`,`、`、`https://`、`<@...>`、`<#...>` を行頭・行末に孤立させない。分割位置を調整して直前・直後に結合。 |
| **全チャンク `allowedMentions` 制御** | **全チャンク**で `allowedMentions: { parse: [], repliedUser: false }` をデフォルト指定。明示許可時のみ先頭チャンクで `@everyone` 等を許可（`firstChunkAllowedMentions`）。 |
| **チャンクヘッダー継承** | 先頭チャンクのみ `embed`・`components`・`files` を保持。2チャンク目以降はスレッド内継続投稿として扱う。 |

### 6.2 常時稼働・復旧境界（OCI Always Free 想定）

| 領域 | 設計 |
|------|------|
| **設定注入** | `.env` ファイルをリポジトリ外からマウント・注入。`app/config.ts` で zod 検証し、不足・不正なら起動失敗。 |
| **SQLite 永続化** | WAL モード（`PRAGMA journal_mode = WAL`）有効化。`SqliteClient` で `foreign_keys = ON`、`busy_timeout = 5000`、`synchronous = NORMAL`。 |
| **オンラインバックアップ** | `scripts/ops/backup.ts`：`sqlite3_backup` API 相当で稼働中に `.backup` ファイル生成。日次 cron でオブジェクトストレージへアップロード。 |
| **再起動時整合性** | 起動時 `lifecycle.ts` で `scheduled_deliveries` スキャン → 複合主キー `(event_key, occurrence_date)` と `payload_hash` 一致なら再送せずスキップ、**不一致なら `failed` 記録して手動確認へ**。 |
| **OCI インスタンス回収対策** | 7 日間低稼働指標回避のため、**週次告知送信・LT 受付・ヘルスチェックエンドポイント** で定期負荷を発生。無意味な CPU 負荷はかけない。 |
| **Graceful Shutdown** | `SIGTERM` 受信で `lifecycle.ts` → Discord Gateway 切断・DB 接続クローズ・進行中トランザクション完了待ち（最大 30 秒）・その後強制終了。 |

---

## 7. アーキテクチャ境界テスト方針（機械検証で担保）

| テスト種別 | 対象 | ツール・方法 | 合格基準 |
|------------|------|--------------|----------|
| **循環依存検出** | 全 `src/` | `madge --circular --extensions ts src/` | 0 件 |
| **層間違反検出** | `core/ops/**` → `platform/llm/**` / `ports/**` 等 | カスタム ESLint ルール / `tsc` + 解析スクリプト | 0 件 |
| **神ファイル上限** | 全 `.ts` ファイル | `wc -l` + `import` 解析 | 500 行・依存 10 以下（超過は警告・レビュー必須） |
| **ポート契約整合** | `ports/*.ts` インターフェース | TypeScript 型チェック | `pnpm typecheck` pass |
| **DB スキーマ整合** | `001_initial_v2.sql` ↔ `OpsRepository` 実装 | マイグレーション適用後スキーマ比較 | 不整合 0 |
| **長文分割契約** | `safe-message-splitter.ts` | プロパティベーステスト（コードフェンス・サロゲート・句読点・URL・メンション） | 全ケース pass |

> これらは CI パイプライン（`pnpm test:arch`）に組み込み、マージ必須ゲートとする。

---

## 8. Phase 2/3 拡張ポート契約（実装済みインターフェース・実装は後フェーズ）

### 8.1 `ports/knowledge.ts`（Phase 2）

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

### 8.2 `ports/qa.ts`（Phase 2）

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

### 8.3 `ports/chat-persona.ts`（Phase 3・独立分離境界）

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

### 8.4 `ports/governance.ts`（Phase 2）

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
  pattern: string; // Regex pattern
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
| **運営コア** | `core/ops/` 配下のドメイン・ポート群。LLM 非依存で LT・告知・権限・予算管理を担う。 |
| **拡張ポート** | `ports/` 配下のインターフェース。Phase 2/3 で実装され、運営コアからは**呼ばない**（逆依存なし）。 |
| **公開用フィールド** | `lt_registrations` 等、告知・カレンダー・エクスポートへ出力される最小限のデータ（`PublicLtRegistration`）。 |
| **非公開本体** | `lt_tickets` 等、申請本文・私的メモ・やり取りを含み、公開側へ構造的に到達不能なデータ（`LtTicketRecord`）。 |
| **部分ユニークインデックス** | `uq_lt_registrations_active_slot` / `uq_lt_registrations_active_ticket` のように、特定条件下のみ一意性を強制する SQLite インデックス。同時承諾排他に使用。 |
| **IMMEDIATE トランザクション** | `BEGIN IMMEDIATE` で開始し、即座に排他ロックを取得する SQLite トランザクションモード。`SqliteClient.runImmediateTransaction` で実装。競合防止に必須。 |
| **配信キー** | `scheduled_deliveries.event_key`。`weekly_announcement` / `opening_notice` 等、重複防止の識別子。 |
| **ペイロードハッシュ** | 送信内容のハッシュ（`scheduled_deliveries.payload_hash`）。再起動時の同一内容再送検知に使用。 |
| **縮退** | 無料 LLM 枯渇時に雑談を停止・調査を簡易化し、運営コアへ影響を出さないモード遷移（`ChatPersonaHealthStatus.degraded` で監視）。 |
| **マイクロサービス的疎結合** | 同一プロセス内では DI で、将来は別プロセス・HTTP/gRPC で置換可能なポート契約粒度。 |

---

> **以上**。本書は `docs/requirements.md` と対をなし、実装フェーズにおける**公開境界・依存制約・データ契約・品質要求**の正本となります。実装裁量の詳細はコード・テスト・レビューで決め、本書を変更せずに実装を進めます。