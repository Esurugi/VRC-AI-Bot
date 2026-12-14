# 実 Discord 隔離ギルド テスト手順書・チェックリスト（Phase 1）

この手順書は、**本番サーバーや本番 DB を一切汚染せず**、手元の隔離テスト用 Discord サーバーで VRC-AI-Bot v2 Phase 1（運営コア）の全機能を手早く（目安 5〜10 分）実機検証するためのガイドです。

> **安全ガード（前提）**
> - Phase 1 運営コアは **OpenRouter 等の LLM API キー不要**（完全 LLM 非依存）で稼働します。
> - スラッシュコマンド登録（`pnpm discord:register-commands`）は **ギルド限定（`DISCORD_GUILD_ID` 必須）** であり、グローバル登録はコード上で禁止されています。また `BOT_OPS_CONFIG_PATH` の `guildId` と不一致の場合は登録を拒否します。
> - テスト用環境ファイル（`.env.test`）、テスト用設定（`config/ops-config.test.json`）、テスト用 SQLite DB（`./.tmp/test-guild.sqlite`）はすべて `.gitignore` 対象です。秘密値や実ギルド ID をコミットしないでください。

---

## 1. 事前準備（Discord 側：3〜5 分）

### 1.1 テスト用 Discord Application / Bot の用意
1. [Discord Developer Portal](https://discord.com/developers/applications) で **テスト専用** の Application を作成（または既存のテスト専用 Bot を使用）。
   - **本番サーバーに参加している Bot のトークンは流用しないでください。**
2. **General Information** から **Application ID**（`DISCORD_APPLICATION_ID`）を控える。
3. **Bot** タブで Bot Token（`DISCORD_BOT_TOKEN`）を取得する。
4. **Privileged Gateway Intents**：Phase 1 は `Guilds` Intent のみ使用します。**Presence / Server Members / Message Content Intent はすべて OFF のままで動作します。**

### 1.2 隔離テスト用 Discord サーバーの構成
テスト専用の新しい Discord サーバーを作成し、Discord 設定の「詳細設定 → 開発者モード」を ON にして、以下の ID を右クリックでコピーします。

| 作成物 | 種別 | 設定先キー | 備考 |
|--------|------|------------|------|
| テスト用サーバー本体 | ギルド | `DISCORD_GUILD_ID` / `guildId` | 本番ギルド ID は絶対に入れない |
| `#announce`（仮称） | テキスト or アナウンス CH | `announceChannelId` | 週次告知・開場告知の本番相当出力先 |
| `#lt-panel`（仮称） | テキスト CH | `ltPanelChannelId` | `/ops panel` の申請パネル設置先（`announceChannelId` と別 CH 必須） |
| `LT Tickets`（仮称） | カテゴリー | `ticketCategoryId` | 専用プライベートチケット CH の生成先（省略可・設定推奨） |
| `#bot-test`（仮称） | テキスト CH | `BOT_TEST_CHANNEL_ID` | `/ops test-weekly`・`/ops test-opening` 専用出力先（上記 3 つと別 CH 必須） |
| `OpsStaff`（仮称） | ロール | `operatorRoleIds` | 運営ロール（`@everyone` は禁止）。**テストする自分のアカウントへ付与しておく** |

> **1 アカウントでテストする場合の補足**
> 運営ロールを自分に付与した状態でも、LT 申請ボタン（`lt:apply`）→ モーダル入力 → `/ops propose` → 承諾ボタン（`lt:accept`）まで 1 人で通貫検証できます。一般参加者の権限拒否を検証したい場合は、サブアカウントを使うか一時的に自分の運営ロールを外して操作してください。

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
エラーが出た場合は `[ERR]` 行の案内に従って `.env.test` または `config/ops-config.test.json` を修正してください。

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

登録されるコマンド：
- `/ops`（14 サブコマンド：`panel`, `propose`, `adjust`, `cancel`, `close`, `archive`, `preview`, `meetup`, `calendar`, `export`, `submitted`, `test-weekly`, `test-opening`, `opening`）
- `/vrc-calendar-submit`

---

## 3. Bot の起動と停止

### 起動（開発モード）
```bash
pnpm dev -- --env .env.test
```

起動に成功すると次のようなログが出ます（トークンは出力されません）：
```text
[Ops] Ready: guild=<テストギルドID> app=<AppID> db=./.tmp/test-guild.sqlite testChannel=<テストCH ID> (press Ctrl+C to stop)
```

### 安全な停止（Graceful Shutdown）
ターミナルで **`Ctrl + C`** を押します。定期タイマー停止・処理中インタラクション完了待ち・Discord 切断・SQLite クローズを経て `[Ops] Shutdown complete.` で終了します。

---

## 4. 実機テスト チェックリスト（全 Phase 1 機能）

テスト対象の日付 `YYYY-MM-DD` には、**現在時刻（JST）より未来の月曜日** を 1 つ選んで使用してください（例：次の月曜日）。

> **日付に関する注意**
> - LT 枠の提案・確定・調整は **開催時刻（月曜 21:00 JST）より前の月曜日** が対象です。
> - 週次告知の自動送信は **毎週月曜 18:00〜21:00 JST** 窓内のみ発火します。窓外や別曜日のテストには `/ops preview` と `/ops test-weekly` を使用します。
> - `/ops opening`（本番相当の 1 コマンド開場告知）は **実行当日の JST 日付が月曜日（かつ `firstEventDate` 以降・非休会）** のときに送信されます。月曜日以外の曜日に検証したい場合は、`/ops test-opening date:YYYY-MM-DD` で任意月曜の開場 Embed を `#bot-test` へ送信確認できます。

### チェック 1：LT 受付パネル → 専用プライベートチャンネル → 申請 → 提案 → 即確定 → 運営調整
- [ ] **パネル設置**：任意のチャンネルで `/ops panel` を実行 → `#lt-panel` に「LT登壇の申し込み」メッセージと「申し込む」ボタンが投稿される。
- [ ] **専用チャンネル生成**：`#lt-panel` の「申し込む」をクリック → `LT Tickets` カテゴリー配下に `lt-...` プライベートチャンネルが作成され、エフェメラル返信でリンクが返る。
- [ ] **ACL 可視性確認**：作成された `lt-...` チャンネルの権限設定で、`@everyone` がチャンネル閲覧拒否、申請者・Bot・運営ロールのみ閲覧許可になっている。
- [ ] **非公開ドラフト入力**：`lt-...` 内の「申請内容を入力」ボタン → モーダルに **非公開目印（例：`PRIVATE_SECRET_NOTE_999`）** を含めて送信 →「申請受付済み。まだ登壇は確定していません。」が投稿される。
- [ ] **空き日程提案（版付き）**：同じ `lt-...` チャンネル内で運営が `/ops propose date:<未来の月曜> slot:1 speaker:公開発表者 title:公開タイトル summary:公開概要` を実行 →「未確定の提案」と「この内容で登壇を確定」ボタンが表示される（**非公開目印は入れない**）。
- [ ] **承諾による即確定**：申請者が「この内容で登壇を確定」ボタンをクリック →「登壇確定：`<日付>` 第1枠／登録ID `<reg_...>`」が投稿される。
  - **再押下（重複防止）**：同じボタンをもう一度押しても「確定できませんでした。」となり二重登録されない。
- [ ] **運営手動調整**：同じ `lt-...` 内で `/ops adjust registration:<reg_...> date:<未来の月曜> slot:2 speaker:変更後発表者 title:変更後タイトル summary:変更後概要` → 処理完了。
- [ ] **運営取消＆枠再利用**：必要に応じ別テストまたは確認後に `/ops cancel registration:<reg_...> reason:PRIVATE_CANCEL_REASON` を実行 → 枠が解放される（告知やエクスポートに取消理由が出ないことも確認）。
- [ ] **チケット終了 → アーカイブ（順序必須）**：まず `/ops close` を実行してチケットを終了（`closed`）し、続いて `/ops archive` を実行 → チャンネル名が `archived-lt-...` に変わり、一般/運営の書き込みがロックされる（`/ops close` 前に `/ops archive` を実行すると仕様通り拒否される）。

### チェック 2：週次告知プレビュー・開催情報編集・手動テスト送信
- [ ] **プレビュー**：`/ops preview date:<確定LTがある月曜>` → エフェメラルで週次告知 Embed が表示され、確定済み LT のみが反映されている（非公開ドラフトや取消 LT は含まれない）。
- [ ] **開催タイトル／補足／休会編集**：`/ops meetup date:<未来の月曜> title:テスト回タイトル note:補足メモ skip:false` → `/ops preview` で反映を確認。
- [ ] **テスト送信（`@everyone` なし・本番台帳不汚染）**：`/ops test-weekly date:<確定LTがある月曜>` → `#bot-test`（`BOT_TEST_CHANNEL_ID`）へ `【テスト】` 付き・`@everyone` なしで Embed が届く。複数回実行しても送信可能で、`#announce` には投稿されない。

### チェック 3：VRC イベントカレンダー準備・手動提出状態管理
- [ ] **準備データ生成**：`/ops calendar date:<確定LTがある月曜>` → `calendar.txt`（JSON・公式フォーム URL・`hash`・`unsubmitted`）が添付返却される。外部サイトへの自動送信は行われない。
- [ ] **不正ハッシュ拒否**：`/vrc-calendar-submit date:<同月曜> hash:wrong-hash state:true` → 拒否される。
- [ ] **正常提出記録**：返却された `hash` を指定して `/vrc-calendar-submit date:<同月曜> hash:<正しいhash> state:true` → 処理完了。再度 `/ops preview` で `カレンダー：submitted` になっている。

### チェック 4：1 コマンド Discord 開場告知（VRChat 本体は対象外）
- [ ] **テスト送信（いつでも検証可）**：`/ops test-opening date:<確定LTがある月曜>` → `#bot-test` へ `【テスト】` 付き・`@everyone` なしで開場告知 Embed（VRC グループ URL・確定済み LT 一覧）が届く。
- [ ] **本番相当 1 コマンド送信（月曜 JST のみ）**：月曜日に `/ops opening` を実行 → `#announce` へ `@everyone 開場しました` + 開場 Embed が 1 回だけ投稿される。2 回目を実行すると「すでに投稿済みです。」となり二重送信されない。

### チェック 5：公開データ境界エクスポート（VRC.08 / VRC.02.03-02）
- [ ] **エクスポート**：`/ops export date:<確定LTがある月曜>` → `meetup-public.json` が添付返却される。
- [ ] **非公開非漏洩確認**：`meetup-public.json`・週次告知・カレンダー `calendar.txt`・開場告知のいずれにも、以下が **1 文字も含まれない** こと：
  - 申請ドラフトの非公開目印（例：`PRIVATE_SECRET_NOTE_999`）
  - 取消理由（例：`PRIVATE_CANCEL_REASON`）
  - 内部 ID（`ticketId` / `registrationId` / `applicantUserId`）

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
| スラッシュコマンドが Discord に出てこない | `pnpm discord:register-commands -- --env .env.test` 未実行、または招待時に `applications.commands` スコープが外れていた。 |
| `/ops` を実行しても「操作できませんでした。」 | 実行ユーザーに `operatorRoleIds` のロールが付いていない、または `date` が月曜以外／過去日時／休会日。 |
| `/ops opening` が「操作できませんでした。」 | 実行当日の JST 日付が月曜でない、または `firstEventDate` より前。月曜以外の確認は `/ops test-opening` を使用。 |
| チケット作成や `/ops archive` が失敗する | Bot に `ManageChannels` / `ManageRoles` / スレッド関連権限が不足、または Bot ロールの階層が運営ロールより下。招待 URL の権限で再招待しロール順位を確認。 |
| `/ops test-weekly` や `/ops test-opening` が失敗する | `.env.test` に `BOT_TEST_CHANNEL_ID` が未設定、または本番チャンネル（`announceChannelId` 等）と重複している。 |
