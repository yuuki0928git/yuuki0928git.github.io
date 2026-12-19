# vendor/ について

本開発環境には公開リポジトリの `vendor/fflate` 本体JSファイルが添付されていなかったため、外部CDNや未検証コードへの依存を避ける目的で、標準Web/JSのみのゼロ依存実装（`inflate-raw.js` + `zip-reader.js` + `zip-writer.js`）を採用しました。

- `inflate-raw.js`: 純JS製 RFC 1951 raw DEFLATE 伸長（展開中バイト上限を厳格に強制）
- `zip-reader.js`: `Blob.slice()` ベースの ZIP / ZIP64 リーダー（暗号化・トラバーサル・NFC衝突・CRC・展開爆弾検査付き）
- `zip-writer.js`: 決定論的 ZIP / ZIP64 ライター（未変更メンバーのrawコピー対応）
- `fflate-LICENSE`: 添付 `context/meta-log-python/web/vendor/fflate-LICENSE` を参照用に同梱（現行v2試作コード自体はfflateを実行時に読み込みません）

Codexの独立レビュー時に必要に応じてローカル `fflate 0.8.2` へ差し替える場合は、ライセンス表記と展開中サイズ上限テスト（`tests/zip-reader.test.mjs`）を維持してください。
