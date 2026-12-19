# 会話ログ更新 v2（試作 / meta-log-v2）

管理ID: LOG-CONVERTER-V2-001 / 2026-12-19 JST / 試作版 `2.0.0-alpha.1`

Instagram / Messenger の Meta エクスポート ZIP または個別 JSON を、既存の会話ログ ZIP（通常版・完全統合版）へ安全に照合・追記する静的 Web アプリです。ビルド不要の HTML/CSS/ES Modules + Web Worker で完結し、外部通信・Pyodide・AI API・サーバーを使いません。

> **注意**：本試作は第1段階として Meta（Instagram / Messenger）のエクスポートのみを対象とします。LINE / ChatGPT 等は別フェーズです。既存の `meta-log/` および `meta-log-python/web/` は変更していません。

## 更新ZIPの収録ルール

入力は読み取り専用です。対応表で識別した通常・統合ログは、更新のない会話も含めて最新版1件ずつを収録します。旧版の日時、送信者、本文、統合ラベルが順序と重複数を保って次の版へ引き継がれた場合だけ旧版を省きます。新着がなくても旧版の整理だけで保存できます。

登録外のファイルは版番号に似た名前でも保持します。同じ会話の候補が複数フォルダにある場合、旧版にしかない発言がある場合、履歴の継承を検証できない場合は保存を停止します。元ZIPは保管してください。

## 起動方法

`file://` では ES Modules / Worker が制限されるため、ローカル HTTP サーバーで開いてください。

```sh
cd meta-log-v2
python3 -m http.server 4182 --bind 127.0.0.1
# http://127.0.0.1:4182/ をブラウザで開く
```

## 主なファイル構成

- `index.html` — 画面（CSP: `connect-src 'none'`、固定ID対応）
- `style.css` — Yuuki Tools 系セージグリーン・白基調UI
- `app.js` — UI制御（`textContent` のみ、状態無効化・Worker/Blob解放）
- `worker.js` — 解析・変換・ZIP生成・SHA-256検証をバックグラウンド実行
- `engine.js` — 純粋関数コア（通常版境界照合、完全統合版多重集合整合、監査レポート）
- `archive-builder.js` — 未変更メンバー保持＋SHA-256再検証付きZIPビルダー
- `meta-parser.js` — Meta JSON探索・数値ページ順・欠番/衝突検査・安定ソート
- `mapping.js` — `schema_version: "reconstructed-1.0"` 厳格検証（旧形式拒否・未知フィールド保持）
- `encoding.js` — 厳格UTF-8・BOM/CRLF保持・Meta Latin-1文字化け修復・SHA-256・CRC-32
- `safe-path.js` — パストラバーサル/絶対パス/制御文字/NFC衝突検査・非ロケール比較
- `inflate-raw.js` — ゼロ依存RFC 1951展開（展開中バイト上限強制・圧縮爆弾防御）
- `zip-reader.js` / `zip-writer.js` — `Blob.slice()` ZIP/ZIP64リーダー＆決定論的ライター
- `tests/` — Node単体テスト・固定fixture受入テスト・Playwrightテンプレート

## テストコマンド

```sh
# Node 単体テスト（実行済み: 33/33 PASS）
npm test

# 添付 fixtures/ がある環境での T01 固定期待値試験
export FIXTURES_DIR=/absolute/path/to/fixtures
node --test tests/fixed-fixture.test.mjs

# ブラウザ試験（Playwright導入済み環境のみ）
npm ci
npm run build:worker
npx playwright install chromium webkit
npm run test:browser
```

## 制限・未確認事項

- 固定試験には開発キットの合成 fixtures ディレクトリを指定してください。ブラウザ試験には Python 3 も必要です。実ログは使用しません。
- 入力を有効化する前に生成済み worker-source.js を読込みます。Worker は固定のコードだけから Blob として起動します。配信時はビルド不要です。worker.js とその依存の変更後は必ず npm run build:worker を実行し、生成物も更新してください。
- ZIP 5GiB、目次32MiB・10万項目、読取対象の圧縮前後各32MiB、JSON・対応表・既存TXT合計256MiB、既存ZIPコピー対象の圧縮後合計256MiBを上限とします。再読込や出力検証でさらに制限されます。使用メモリの上限ではありません。
- 独立評価は BASELINE_AUDIT.md と VALIDATION.md 末尾を参照してください。承認前の公開・入口変更は禁止です。
- 5GiB実ZIP、iPad/iPhone Safari実機メモリ限界・ファイルピッカー・Blob保存挙動は未確認。
- 11月版参照Python（`schema_version: 1`）および旧JS版（`schemaVersion: 2`）との互換性・自動変換は保証しません。
- 出力ZIPの圧縮方式は決定論的な STORE（未変更メンバーは元圧縮方式のrawバイトをそのまま保持）です。
