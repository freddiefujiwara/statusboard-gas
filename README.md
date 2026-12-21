# statusboard-gas

StatusBoardウィジェット（Scriptable）用の集約API。Google Apps Scriptで動く。
設計の正本は [statusboard の DESIGN.md](https://github.com/freddiefujiwara/statusboard/blob/main/DESIGN.md)。

ウィジェットはこのGASへ1回だけGETし、このGASが各GASのAPI（`/exec`）を
並行に呼んで小さいJSONに整形する。自前のスプレッドシートは持たない。
集約結果は2分キャッシュし、個別ソースの失敗・未設定はそのセクションだけ
`null` にして全体は返す（ウィジェット側は「—」表示）。

状態: Apps Scriptプロジェクトは作成済み（2026-12-18、Googleドライブ `API/` 配下）。
コード反映・Webアプリデプロイは未実施（clasp認証失効のため。ブラウザの
Apps Scriptエディタ、またはCI用シークレット設定後に実施する）。

| 環境 | プロジェクト名 | スクリプトID |
|---|---|---|
| 本番 | `statusboard-gas` | `1IfV5OHeNbfstjMsdQrW_U7fzUiR-_xBzFWxnr783jd6XG5UDESHCAogh` |
| staging | `statusboard-gas-staging` | `1xDX1GHdxe9_xnT6RYvC0TYDRHOxSpzfFb0AFsLjJVVXON8ECYVWclAUN` |

デプロイID・`/exec` URLはデプロイ後にここへ追記する。
各ソースはスクリプトプロパティを設定したものから順に有効になる。

## API

```
GET <statusboard-gas /exec>?token=<STATUSBOARD_TOKEN>
```

認証失敗時は `{ "ok": false }` のみを返す（セクションの有無も漏らさない）。

成功時（値はすべてダミー例）:

```json
{
  "ok": true,
  "generatedAt": "2030-01-02T03:04:05+09:00",
  "weather": {
    "summary": "くもり", "icon": "☁️",
    "tempMax": 10, "tempMin": 2, "precipChance": 20,
    "asOf": "2030-01-02T01:00:00+09:00"
  },
  "events": {
    "today": [
      { "start": "2030-01-02T10:00:00+09:00", "title": "予定B" }
    ],
    "tomorrow": [
      { "start": "2030-01-03T08:00:00+09:00", "title": "予定A" }
    ],
    "upcoming": [
      { "start": "2030-01-02T10:00:00+09:00", "title": "予定B" },
      { "start": "2030-01-20T09:00:00+09:00", "title": "予定C" }
    ],
    "next": { "start": "2030-01-02T10:00:00+09:00", "title": "予定B" },
    "asOf": "2030-01-02T03:04:05+09:00"
  },
  "health": {
    "weightDeltaKg": -0.3, "weightAsOf": "2030-01-02T07:10:00+09:00",
    "sleepMinutes": 402, "sleepAsOf": "2030-01-02",
    "stepsPreviousDay": 12345, "stepsAsOf": "2030-01-01"
  },
  "asset": {
    "netAssets": 10000000, "delta": 12345, "deltaPercent": 0.4,
    "asOf": "2030-01-02T07:30:00+09:00"
  },
  "tasks": { "dueToday": 3, "overdue": 1, "asOf": "2030-01-02T03:04:05+09:00" },
  "reader": { "unread": 42, "snsUnread": 5,
    "snsUnreadBySns": { "x": 2, "instagram": 2, "threads": 1 },
    "asOf": "2030-01-02T03:04:05+09:00" },
  "gmail": { "unread": 5, "asOf": "2030-01-02T03:04:05+09:00" },
  "social": {
    "followers": 1000, "followersDelta": 12,
    "newComments": 2, "reactions": 3,
    "reactionsBySns": { "x": 1, "instagram": 1, "threads": 1 },
    "asOf": "2030-01-02T02:00:00+09:00"
  },
  "ai": { "unreadReplies": 1, "pending": 0, "asOf": "2030-01-02T03:04:05+09:00" },
  "alarm": { "nextAt": "2030-01-02T20:05:00+09:00", "label": "リマインド" }
}
```

約束:

- セクションは `weather` / `events` / `health` / `asset` / `tasks` /
  `reader` / `gmail` / `social` / `ai` / `alarm` の10つ。
  取得失敗・未設定・形式不一致のセクションはキーごとではなく `null`。
- 各数値には測定・確認時点（`asOf` 等）を付ける。体重は測定時刻、
  資産は集計時刻、睡眠は起床日（`sleepAsOf`、日付のみ）、
  前日の歩数は対象日（`stepsAsOf`、日付のみ）。
- 時刻はすべてAsia/TokyoのISO 8601（オフセット付き）。
- 上流レスポンスの想定外フィールドは落とす（ホワイトリスト整形）。

表示との対応: 左上=天気、左下=現在時刻以降30日先までの予定（`events.upcoming`）を近い順に表示件数分（明日分は「明日」、それ以降は日付付き。`upcoming` が無い間は今日・明日にフォールバック）、
右上2列×2行=資産の上下（`asset.deltaPercent`）・フォロワー数の上下
（`social.followersDelta`）・反応（`social.reactions`）・睡眠
（`health.sleepMinutes`）。

## 設定（スクリプトプロパティ）

値はこのリポジトリに書かない。Apps Scriptのスクリプトプロパティに置く。

| プロパティ | 内容 |
|---|---|
| `STATUSBOARD_TOKEN` | ウィジェットが提示する専用トークン |
| `URLFETCH_STATS_TOKEN` | `action=urlfetch_stats`（UrlFetch集計）専用トークン。ウィジェット用トークンでは読めず、未設定時は集計を返さない |
| `<SECTION>_GAS_URL` | ソースGASの `/exec` URL（例: `TASKS_GAS_URL`） |
| `<SECTION>_GAS_TOKEN` | そのソース用の読み取り専用トークン（必要な場合） |
| `AVAILABLE_GMAILS` | /smartboard へGoogleログインできるメールアドレス（カンマ区切り） |
| `GOOGLE_OAUTH_CLIENT_ID` | Google IDトークン検証用のクライアントID |
| `SMARTBOARD_OWNER_SESSIONS` | 管理用（自動生成）。Googleログインのセッションをハッシュで保持 |
| `SMARTBOARD_SHARE_SESSIONS` | 管理用（自動生成）。マジックリンクのセッションをハッシュで保持 |

## /smartboard のログイン

Web版（`/smartboard/`）はトークンを埋め込まず、ログイン後にこのGASから
`STATUSBOARD_TOKEN` を受け取る。未ログインではデータもトークンも返さない。

- `GET ?action=exchange_session&id_token=...`
  → `{session_token, expires_at, ttl_seconds}`（30日。許可メールのみ）
- `GET ?action=issue_share&session_token=...`
  → `{share_token, expires_at, ttl_seconds}`（1か月。再発行で旧リンク無効）
- `GET ?action=revoke_share&session_token=...` → `{revoked:true}`
- `GET ?action=revoke_session&session_token=...` → `{revoked:true}`
- `GET ?action=smartboard_token&session_token=...`（または `share_token=...`）
  → `{statusboard_token}`。有効なセッションがなければ
  `{status:401,error:"unauthorized"}` のみ。

URL未設定のセクションは `null` で返るため、ソースは1つずつ有効化できる。

上流へのリクエストは `<URL>?action=<action>&token=<token>`。
actionは `tasks` が既存の `list`、`weather` が既存RSS（`rss`）、
`asset` が既存RSS（`dashboard_rss`）、他は `statusboard_summary`。
weather/assetはRSSで同じ数字が取れるため専用要約APIは閉じる方針
（`WEATHER_GAS_TOKEN` / `ASSET_GAS_TOKEN` にはRSSトークンを入れる）。

## 実装済み／スタブの区別

- 実装済み: `doGet` のトークン認証（未設定時はfail closed）、
  `UrlFetchApp.fetchAll` による並行取得、2分キャッシュ、部分失敗、
  全セクションのホワイトリスト整形。
- `tasks`: 既存 `action=list` の結果から期限件数を集計する実装済み。
  プロパティ設定だけで有効化できる。
- `social`: social-gas の `action=statusboard_summary`（平坦な
  `followers` / `followersDelta` / `newComments` / `reactions` / `reactionsBySns` / `asOf`）
  を受ける整形は実装済み。プロパティ設定だけで有効化できる。
  入れ子形の旧 `sns_counts` は使わない。
- その他セクション: 整形は実装済みだが、上流に要約APIがまだ無いため
  実質スタブ（URL未設定の間は `null`）。

## 次に必要な作業（他GASへの要約API追加）

各GASに、読み取り専用・要約のみ・専用トークンの
`action=statusboard_summary` を追加する。既存のセッションや共有リンク
（フルアクセス）は流用しない。

| GAS | 必要なaction | 返してほしい内容 |
|---|---|---|
| calendar-gas | `statusboard_summary` | 今日・明日と、現在時刻以降30日先までの予定（`upcoming`、タイトル付き）と次の予定。タイトルを返さない既存ダイジェストとは専用トークンで分ける |
| weather-gas | `statusboard_summary` | 今日の天気要約・最高/最低気温・降水確率・確認時点（RSS解析の代替） |
| health-gas | `statusboard_summary` | 体重増減と測定時刻、睡眠時間と起床日、前日の歩数と対象日 |
| asset-gas | `statusboard_summary` | 純資産・前日比（額と％）・集計時刻 |
| reader-gas | `statusboard_summary` | 全体の未読数・SNS未読数（`snsUnread`、個人タブの通知系5フィード。取れないときは `null`）とそのSNS別内訳（`snsUnreadBySns`）・確認時点 |
| gmail-gas | `statusboard_summary` | 未読数・確認時点（RSS解析の代替） |
| ai-gas | `statusboard_summary` | 未読返信数・処理中件数（既存 `API_TOKEN` は強すぎるため読み取り専用に分ける） |
| alarm-gas | `statusboard_summary` | 次の発話時刻とラベル（繰り返し＋単発の両方） |

あわせて必要な作業:

- Apps Scriptプロジェクト作成とデプロイ、スクリプトプロパティ設定。
- ウィジェット側: トークンのKeychain保存と実データ取得への切り替え
  （statusboardリポジトリ側）。
- CI追加（`.github/workflows/` はMCP経由でpushできないため別途）。

## テスト

```
npm install
npm test
```

vitestで純粋ロジック（`src/aggregate.js`）を検証する:
認証（fail closed含む）、部分失敗、キャッシュ、整形、期限集計。
フィクスチャはダミーデータのみ。
