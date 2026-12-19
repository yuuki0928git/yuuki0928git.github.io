# 会話ログ更新 v2（meta-log-v2）

管理ID: LOG-CONVERTER-V2-001 / 2026-12-19 JST / `2.0.0`

Instagram / Messenger の Meta エクスポート ZIP または個別 JSON を、既存の会話ログ ZIP（通常版・完全統合版）へ安全に照合・追記する静的 Web アプリです。ビルド不要の HTML/CSS/ES Modules + Web Worker で完結し、外部通信・Pyodide・AI API・サーバーを使いません。

> **注意**：v2は Meta（Instagram / Messenger）のエクスポートのみを対象とします。LINE / ChatGPT 等は別フェーズです。旧URLからは `/meta-log-v2/` に移動します。旧実装はコミット `85983f596a7a2b983ad96e247f94e7d33ed8bae6` の `meta-log/` と `meta-log-python/` に保存されています。

## 更新ZIPの収録ルール

入力ZIPは読み取り専用です。通常ログは既存のバイト列を先頭に残して追記します。完全統合版は時系列に沿った途中挿入を許可し、既存発言の相対順序を維持します。生成したTXTを再解析し、日時・送信者・本文・リアクション表記・統合ラベル・順序・重複回数を照合します。

- 旧版ごとに最終出力と直接比較し、継承を確認できた版だけを省きます。通常ログでは元のバイト列が先頭に一致することも必要です。
- 旧版だけの情報や解析できない旧版は元のまま保持します。警告欄でファイル名を確認してください。新着も整理対象もない場合は元ZIPを維持してください。
- 同じ日時・送信者・ラベルで本文やリアクションが競合する場合などは、その会話の全版を保持して更新を保留します。ほかに保存できる更新がある場合は警告確認後に保存できます。対象を識別できないフォルダ衝突や不正なZIPは全体を停止します。
- 登録外のファイルは版番号に似た名前でも保持します。元ZIPは保管してください。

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
# Node 単体テスト（実行済み: 41/41 PASS）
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
- 独立評価は BASELINE_AUDIT.md と VALIDATION.md 末尾を参照してください。
- iPad/iPhone Safari実機メモリ限界・ファイルピッカー・Blob保存挙動は未確認。
- 11月版参照Python（`schema_version: 1`）および旧JS版（`schemaVersion: 2`）との互換性・自動変換は保証しません。
- 出力ZIPの圧縮方式は決定論的な STORE（未変更メンバーは元圧縮方式のrawバイトをそのまま保持）です。
