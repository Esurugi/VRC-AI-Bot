# 実 Discord 隔離ギルド テスト手順書・チェックリスト（Phase 1 + Phase 2）

> 雑談の検証には [Phase 3 の試験手順](phase3-operations.md) を併用してください。shadowOnly が止めるのは雑談の投稿です。運営の投稿・外部照会は別に動きます。

この手順書は、**本番サーバーや本番 DB を一切汚染せず**、手元の隔離テスト用 Discord サーバーで VRC-AI-Bot v2 の Phase 1（運営コア既定）および Phase 2（知見・質問・ガバナンス明示有効化）を実機検証するためのガイドです。

> **安全ガード（前提）**
> - **Phase 1 既定互換**：`BOT_PHASE2_CONFIG_PATH` が未設定（または `mode: "off"`）の既定状態では `GatewayIntentBits.Guilds` のみ・登録コマンドは `/open` と `/ops` の 2 コマンドのみで、OpenRouter 等の LLM API キー不要（完全 LLM 非依存）で稼働します。
> - **Phase 2 明示有効化**：`BOT_PHASE2_CONFIG_PATH` に隔離ギルド向け設定 JSON（`config/phase2-config.example.json` 参照）を指定した場合のみ、単一パーサ経由で起動（`pnpm dev:phase2`）・`discord:doctor`・`discord:register-commands` の 3 入口へ連動し、`GuildMessages` / `MessageContent` Intent および非メンション雑談高速検索（RustXNG × DecisionPort）が有効になります。ギルドコマンドは Phase 1 / Phase 2 共通で `/open` と `/ops` のみです（旧 `/workflow-switch` は撤去済み）。設定検証に失敗した場合は Phase 2 を安全に無効化・登録拒否します。
> - スラッシュコマンド登録（`pnpm discord:register-commands`）は **ギルド限定（`DISCORD_GUILD_ID` 必須）** であり、グローバル登録はコード上で禁止されています。また `BOT_OPS_CONFIG_PATH` および `BOT_PHASE2_CONFIG_PATH` の `guildId` と不一致の場合は登録を拒否します。
> - テスト送信機能は **`BOT_TEST_CHANNEL_ID` が設定された検証環境でのみ `/ops` の Ephemeral 運営メニューに表示** されます（本番未設定時は完全非表示）。
> - テスト用環境ファイル（`.env.test`）、テスト用設定（`config/ops-config.test.json`, `config/phase2-config.test.json`）、テスト用 SQLite DB（`./.tmp/test-guild.sqlite`）はすべて `.gitignore` 対象です。秘密値や実ギルド ID をコミットしないでください。

---

## 1. 事前準備（Discord 側：3〜5 分）

### 1.1 テスト用 Discord Application / Bot の用意
1. [Discord Developer Portal](https://discord.com/developers/applications) で **テスト専用** の Application を作成（または既存のテスト専用 Bot を使用）。
   - **本番サーバーに参加している Bot のトークンは流用しないでください。**
2. **General Information** から **Application ID**（`DISCORD_APPLICATION_ID`）を控える。
3. **Bot** タブで Bot Token（`DISCORD_BOT_TOKEN`）を取得する。
4. **Privileged Gateway Intents**：
   - **Phase 1 のみ検証する場合**：`Guilds` Intent のみ使用します。Presence / Server Members / Message Content Intent はすべて OFF のままで動作します。
   - **Phase 2 も検証する場合**：Discord Developer Portal の **Bot → Privileged Gateway Intents** で **Message Content Intent** を ON にします（`Guilds`, `GuildMessages`, `MessageContent` を使用）。

### 1.2 隔離テスト用 Discord サーバーの構成
テスト専用の新しい Discord サーバーを作成し、Discord 設定の「詳細設定 → 開発者モード」を ON にして、以下の ID を右クリックでコピーします。

| 作成物 | 種別 | 設定先キー | 備考 |
|--------|------|------------|------|
| テスト用サーバー本体 | ギルド | `DISCORD_GUILD_ID` / `guildId` | 本番ギルド ID は絶対に入れない |
| `#announce`（仮称） | テキスト or アナウンス CH | `announceChannelId` | 週次告知・開場告知の本番相当出力先 |
| `#lt-panel`（仮称） | テキスト CH | `ltPanelChannelId` | LT 受付パネルの設置先（`announceChannelId` と別 CH 必須） |
| `LT Tickets`（仮称） | カテゴリー | `ticketCategoryId` | 専用プライベートチケット CH の生成先（省略可・設定推奨） |
| `#bot-test`（仮称） | テキスト CH | `BOT_TEST_CHANNEL_ID` | テスト送信専用出力先（上記 3 つと別 CH 必須。設定時のみ `/ops` メニューにテスト送信ボタンが出現） |
| `OpsStaff`（仮称） | ロール | `operatorRoleIds` | 運営ロール（`@everyone` は禁止）。**テストする自分のアカウントへ付与しておく** |

> **1 アカウントでテストする場合の補足**
> 運営ロールを自分に付与した状態でも、LT 申請ボタン（`申し込む`）→ 専用チャンネル作成 → `/ops` → `日程を提案` → `この内容で登壇を確定` まで 1 人で通貫検証できます。一般参加者の権限拒否を検証したい場合は、サブアカウントを使うか一時的に自分の運営ロールを外して操作してください。

---

## 2. ローカル設定ファイルの作成と事前点検（2 分）

作業ディレクトリ（本リポジトリルート）で以下を実行します。

### 2.1 テンプレートをコピーして隔離テスト用に編集

PowerShell の場合：
```powershell
Copy-Item .env.test.example .env.test
Copy-Item config/ops-config.test.example.json config/ops-config.test.json
```

bash の場合：
```bash
cp .env.test.example .env.test
cp config/ops-config.test.example.json config/ops-config.test.json
```

1. `.env.test` を開き、以下を隔離テスト用サーバーの値へ書き換えます：
   - `DISCORD_BOT_TOKEN`
   - `DISCORD_APPLICATION_ID`
   - `DISCORD_GUILD_ID`
   - `BOT_TEST_CHANNEL_ID`
   - （`BOT_DB_PATH=./.tmp/test-guild.sqlite` と `BOT_OPS_CONFIG_PATH=./config/ops-config.test.json` はそのままで OK）
2. `config/ops-config.test.json` を開き、以下を隔離テスト用サーバーの ID へ書き換えます：
   - `guildId`（`.env.test` の `DISCORD_GUILD_ID` と完全一致させる）
   - `announceChannelId`
   - `ltPanelChannelId`
   - `ticketCategoryId`
   - `operatorRoleIds`（運営ロール ID の配列）

### 2.2 オフライン事前点検（ネットワーク通信なし・トークン非露出）

```bash
pnpm discord:doctor -- --env .env.test
```

`Result: READY (0 warning(s))` が出力され、ギルド固定の **Invite URL** が表示されることを確認します。

### 2.3 隔離テスト用サーバーへ Bot を招待

`pnpm discord:doctor` または `pnpm discord:invite -- --env .env.test` で出力された URL をブラウザで開きます。

- URL には `guild_id=<隔離ギルドID>&disable_guild_select=true` が含まれるため、サーバー選択欄が隔離テスト用サーバーに固定されます。
- 付与される必須権限（最小権限・`Administrator` 不要）：
  - `ViewChannel`, `SendMessages`, `SendMessagesInThreads`, `CreatePublicThreads`, `CreatePrivateThreads`, `ManageMessages`, `EmbedLinks`, `AttachFiles`, `ReadMessageHistory`, `MentionEveryone`, `ManageChannels`, `ManageRoles`

### 2.4 Discord API 読取専用チェック ＆ スラッシュコマンド登録

招待後、まず読取専用チェックで Bot 身元・ギルド名・チャンネル種別・ロール存在を確認します（書込操作は行いません）：

```bash
pnpm discord:doctor -- --env .env.test --check-discord
```

出力の `discord.guild` に **隔離テスト用サーバー名が表示されていることを必ず目視確認** してから、コマンドを登録します。

```bash
# まず dry-run で対象ギルドとコマンド名を確認
pnpm discord:register-commands -- --dry-run --env .env.test

# 問題なければ隔離ギルド限定で登録（即時反映）
pnpm discord:register-commands -- --env .env.test
```

登録されるコマンド（短い英語名・完全日本語説明、Phase 1 / Phase 2 共通で 2 コマンドのみ）：
- **`/open`**：【運営】AI集会の開場告知をDiscordへ即時投稿する（1 コマンド即時送信）
- **`/ops`**：【運営】運営メニューを表示する（自分にだけ見えます）

---

## 3. Bot の起動と停止

### 起動（開発モード）
```bash
# Phase 1 運営コア単体起動（既定・LLM 非依存）
pnpm dev -- --env .env.test

# Phase 2 統合起動（BOT_PHASE2_CONFIG_PATH 設定時に知見・質問・ガバナンスを有効化）
pnpm dev:phase2 -- --env .env.test
```

起動に成功すると次のようなログが出ます（トークンや API キーは出力されず、`ready` 非推奨警告も出ません）：
```text
# pnpm dev（Phase 1 運営コア単体）
[Ops] Ready: guild=<テストギルドID> app=<AppID> db=./.tmp/test-guild.sqlite testChannel=<テストCH ID> (press Ctrl+C to stop)

# pnpm dev:phase2（Phase 2 有効時。未設定時は [Phase1-compat]）
[Phase2] Ready: guild=<テストギルドID> app=<AppID> db=./.tmp/test-guild.sqlite testChannel=<テストCH ID> (press Ctrl+C to stop)
```

### 安全な停止（Graceful Shutdown）
ターミナルで **`Ctrl + C`** を押します。定期タイマー停止・処理中インタラクション完了待ち・Discord 切断・SQLite クローズを経て `[Ops] Shutdown complete.`（Phase 2 起動時は `[Phase2] Shutdown complete.`）で終了します。

---

## 4. 実機テスト チェックリスト（全 Phase 1 機能）

> **日付に関する注意**
> - LT 枠の提案・確定・調整は **開催時刻（月曜 21:00 JST）より前の月曜日** が対象です。セレクトメニューおよび提案モーダルには直近の開催予定月曜日が自動で候補表示されます。
> - 週次告知の自動送信は **毎週月曜 18:00〜21:00 JST** 窓内のみ発火します。窓外や別曜日のテストには `/ops` メニューの「週次告知をプレビュー」「【テスト】週次告知をテスト送信」を使用します。
> - `/open`（本番相当の 1 コマンド開場告知）は **実行当日の JST 日付が月曜日（かつ `firstEventDate` 以降・非休会）** のときに送信されます。月曜日以外の曜日に検証したい場合は、`/ops` メニューの「【テスト】開場告知をテスト送信」で任意月曜の開場 Embed を `#bot-test` へ送信確認できます。

### チェック 1：コマンド一覧・日本語 UI・テスト導線の表示確認
- [ ] Discord で `/` を入力した際、表示される Bot コマンドが **`/open`** と **`/ops`** の 2 つだけであり、説明がわかりやすい日本語になっている。
- [ ] 通常チャンネルで `/ops` を実行 → 自分にだけ見える Ephemeral メッセージで **運営メニュー**（`LT受付パネルを設置` / `週次告知をプレビュー` / `開催回を設定` / `VRCカレンダー準備` / `公開データを出力`）が表示される。
- [ ] `.env.test` に `BOT_TEST_CHANNEL_ID` が設定されているため、2 行目に **`【テスト】週次告知をテスト送信`**・**`【テスト】開場告知をテスト送信`** が表示される（未設定の本番環境では非表示）。

### チェック 2：LT 受付パネル → 専用プライベートチャンネル → 提案 → 即確定 → 調整・取消・1 操作アーカイブ
- [ ] **パネル設置**：通常チャンネルで `/ops` → **`LT受付パネルを設置`** → `#lt-panel` に「LT登壇の申し込み」と「申し込む」ボタンが投稿される。
- [ ] **専用チャンネル生成＆チケット即時登録**：`#lt-panel` の「申し込む」をクリック → `LT Tickets` カテゴリー配下に `lt-...` プライベートチャンネルが作成され、Ephemeral 返信でリンクが返る。
- [ ] **ACL 可視性確認**：作成された `lt-...` チャンネルの権限設定で、`@everyone` がチャンネル閲覧拒否、申請者・Bot・運営ロールのみ閲覧許可になっている。
- [ ] **非公開ドラフト入力（任意）**：`lt-...` 内の「申請内容を入力」ボタン → モーダルに **非公開目印（例：`PRIVATE_SECRET_NOTE_999`）** を含めて送信 →「申請内容を受け付けました。まだ登壇は確定していません。」が投稿される。
  - ※フォーム未送信のまま次の `/ops` → `日程を提案` に進んでも正常に提案できることも確認可。
- [ ] **空き日程提案（版付き）**：同じ `lt-...` チャンネル内で運営が `/ops` を実行 → チケット専用 Ephemeral メニューが表示される → **`日程を提案`** → モーダルに未来の月曜・枠番号 `1`・公開用発表者名・演題・概要を入力して送信（**非公開目印は入れない**）→「【未確定の提案】」と「この内容で登壇を確定」ボタンが表示される。
- [ ] **承諾による即確定**：申請者が「この内容で登壇を確定」ボタンをクリック →「登壇が確定しました」が投稿される。
  - **再押下（重複防止）**：同じボタンをもう一度押しても、原因が分かる日本語エラーとなり二重登録されない。
- [ ] **運営手動調整**：同じ `lt-...` 内で `/ops` → **`確定内容を調整`** → 現在の確定内容が初期入力されたモーダルが開く → 枠番号を `2`・タイトルを変更して送信 → 確定内容が更新される。
- [ ] **運営取消＆枠再利用**：同じ `lt-...` 内で `/ops` → **`登壇を取消`** → 取消理由（例：`PRIVATE_CANCEL_REASON`）を入力して送信 → 枠が解放される（チャンネル通知・告知・エクスポートに取消理由が出ないことも確認）。
- [ ] **1 操作で終了＆アーカイブ**：同じ `lt-...` 内で `/ops` → **`終了してアーカイブ`** を 1 回クリック → チケット終了＋アーカイブ記録＋チャンネル名 `archived-lt-...` リネーム＆書き込みロックまで一括完了する。

### チェック 3：週次告知プレビュー・開催回設定・テスト送信
- [ ] **プレビュー**：通常チャンネルで `/ops` → **`週次告知をプレビュー`** → 月曜セレクトメニューから対象日を選択 → Ephemeral で日本語ステータスと週次告知 Embed が表示され、確定済み LT のみが反映されている。
- [ ] **開催回設定**：`/ops` → **`開催回を設定`** → 対象月曜を選択 → モーダルでタイトル上書き・補足メモ・休会欄を入力して保存 → プレビューで反映を確認。
- [ ] **テスト送信（`@everyone` なし・本番台帳不汚染）**：`/ops` → **`【テスト】週次告知をテスト送信`** → 対象月曜を選択 → `#bot-test` へ `【テスト】` 付き・`@everyone` なしで Embed が届く。

### チェック 4：VRC イベントカレンダー準備・ワンクリック提出状態管理
- [ ] **準備データ生成**：`/ops` → **`VRCカレンダー準備`** → 対象月曜を選択 → `calendar.txt`（JSON・公式フォーム URL）と **`提出済みにする`** / **`未提出に戻す`** ボタンが Ephemeral 返却される。外部サイトへの自動送信は行われない。
- [ ] **ワンクリック提出切替**：**`提出済みにする`** をクリック → 提出状態が「提出済み」へ切り替わる。プレビューでも `VRCカレンダー：提出済み` になる。
- [ ] **内容変更時の古いボタン拒否**：開催回設定や LT 変更のあとに、変更前に表示された古いメッセージのボタンをクリック → 「開催内容が更新されたため、古い準備データからは提出状態を切り替えられません」と拒否される。

### チェック 5：1 コマンド Discord 開場告知（`/open`）＆ 公開データ境界確認
- [ ] **テスト送信（いつでも検証可）**：`/ops` → **`【テスト】開場告知をテスト送信`** → 対象月曜を選択 → `#bot-test` へ `【テスト】` 付き・`@everyone` なしで開場告知 Embed が届く。
- [ ] **本番相当 1 コマンド送信（月曜 JST のみ）**：月曜日に `/open` を実行 → `#announce` へ `@everyone 開場しました` + 開場 Embed が 1 回だけ投稿される。2 回目を実行すると「本日の開場告知はすでに投稿済みです」となり二重送信されない（月曜以外に実行すると月曜日でない旨の日本語エラーが返る）。
- [ ] **公開データ出力＆非漏洩確認**：`/ops` → **`公開データを出力`** → 対象月曜を選択 → `meetup-public.json` が添付返却される。`meetup-public.json`・週次告知・`calendar.txt`・開場告知・ターミナルログのいずれにも、以下が **1 文字も含まれない** こと：
  - 申請ドラフトの非公開目印（例：`PRIVATE_SECRET_NOTE_999`）
  - 取消理由（例：`PRIVATE_CANCEL_REASON`）
  - 内部 ID（`ticketId` / `registrationId` / `applicantUserId`）

---

## 4.5 実機テスト チェックリスト（Phase 2 v2 明示有効化時）

`config/phase2-config.example.json` を `config/phase2-config.test.json` へコピーし、隔離テストギルドの `guildId`・`chatSearch.channelIds`・`maintenance.roleIds` を記入して `.env.test` に `BOT_PHASE2_CONFIG_PATH=./config/phase2-config.test.json` を設定します（トークンは JSON に書かない）。テスト検証で Jev 残高を消費しないため、`chatSearch.decisionProvider` を `"openrouter_free"` に設定します。

1. **事前点検・コマンド登録同期**：
   - [ ] `pnpm discord:doctor -- --env .env.test --check-discord` で `phase2.config: [OK]`・`Gateway Intents required: Guilds, GuildMessages, MessageContent`・`Guild commands manifest: /open, /ops`（旧 `/workflow-switch` なし）が表示される。
   - [ ] `pnpm discord:register-commands -- --env .env.test` で隔離ギルドへ `/open`, `/ops` のみが登録される。
2. **統合起動と非メンション雑談高速検索（距離感 B）**：
   - [ ] `pnpm dev:phase2 -- --env .env.test` で単一 Gateway 接続のまま起動する（`OPENROUTER_API_KEY` 未設定でも `/ops` と `/open` は 100% 動作）。
   - [ ] `chatSearch.channelIds` 内の公開チャンネルで、感想・名指し・疑問符単独には無応答であり、未解決の具体的な疑問（Quest PB / Show Avatar、Q4_K_M 等）にのみ 1〜3 文＋ホスト検証済み URL で静かに補足する（`allowedMentions` 無通知）。
   - [ ] 同一論点の 60 秒以内の再投稿、および別人先着回答・元投稿削除時は静かに自己キャンセルされる。
   - [ ] 非公開チャンネル・未許可チャンネルでは完全無反応（外部送信 0）。
3. **知見保存＆ガバナンス Ephemeral UI・再起動耐性**：
   - [ ] 公開 HTTPS URL を添えた自然文保存依頼が成功し、Bot 再起動後も同ギルドの質問・検索から出典付きで引用できる（限定チャンネルの知見は公開先へ漏れない）。
   - [ ] 通常チャンネルで `/ops` を実行すると、既存運営ボタンに加えて **`保守下書きを確認`** / **`審査記録・誤判定取消`** が Ephemeral 表示される（`BOT_TEST_CHANNEL_ID` 未設定時はテスト送信ボタン非表示）。
   - [ ] 保守・審査ロール保持者が「保守下書きを確認」→「新規保守下書きを登録」で下書きを作成し、別メンバーが非公開承認・または違反投稿検知後の誤判定取消を実行した後、Bot を `Ctrl + C` で停止して再起動しても SQLite（`007_phase2_governance.sql`）から状態が復元される。

---

## 5. テスト DB のリセット・後片付け

### テストを最初からやり直す（DB リセット）
Bot を `Ctrl + C` で停止したあと、以下を実行します（`--yes` なしはドライランのため削除しません）：

```bash
# 対象ファイル確認（ドライラン）
pnpm discord:reset-test-db -- --env .env.test

# リセットして空のマイグレーション済み DB を再作成
pnpm discord:reset-test-db -- --yes --env .env.test
```

### 隔離ギルドからスラッシュコマンドを削除する
テスト終了後に隔離ギルドからコマンドを消したい場合：

```bash
pnpm discord:clear-commands -- --dry-run --env .env.test
pnpm discord:clear-commands -- --env .env.test
```

---

## 6. トラブルシューティング

| 症状 | 原因と対処 |
|------|------------|
| `Missing DISCORD_BOT_TOKEN` 等で起動失敗 | `.env.test` のパス指定漏れ（`-- --env .env.test`）または未入力。まず `pnpm discord:doctor -- --env .env.test` を実行。 |
| `Bot is not a member of configured guild ...` | 隔離テスト用サーバーへの招待が未完了、または `DISCORD_GUILD_ID` が別サーバーの ID。招待 URL を開き直す。 |
| スラッシュコマンドが古いまま／出てこない | `pnpm discord:register-commands -- --env .env.test` を再実行して最新の `/open`・`/ops` へ同期する。 |
| `/ops` や `/open` で運営ロール不足エラー | 実行ユーザーに `operatorRoleIds` のロールが付与されているか確認。ターミナルにも理由コード付きで簡潔なログが出ます。 |
| `/open` で月曜以外エラー | 本番の `/open` は実行当日（JST）が月曜日のときのみ送信できます。別曜日の確認は `/ops` メニューの「【テスト】開場告知をテスト送信」を使用。 |
| チケット作成や「終了してアーカイブ」が失敗する | Bot に `ManageChannels` / `ManageRoles` / スレッド関連権限が不足、または Bot ロールの階層が運営ロールより下。招待 URL の権限で再招待しロール順位を確認。 |
| `/ops` メニューにテスト送信ボタンが出ない | `.env.test` に `BOT_TEST_CHANNEL_ID` が未設定（本番仕様として非表示）。テスト環境では本番チャンネルと別のチャンネル ID を設定する。 |
