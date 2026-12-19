# LOG-CONVERTER-V2-001 修正前独立評価
2026-12-19 / Hydrogen 2.0.0-alpha.1 / Node v24.22.3 Linux / Playwright 1.61.1 Chromium 149.0.7827.55・WebKit 26.5 desktop / iPad gen7 エミュレーション。実機なし。
原本 75717 bytes 26項目 展開242053 bytes SHA256 bde8dcd9509422700fcc0f78e9c1e469f5dc67b181dae29fe4fd13d3259b306b
仕様 20項目 展開162348 bytes SHA256 cad4a3520d996c29581dd2d666aa56d6c07c991049c391d7b3ad03f9d3852af1
双方CRC・相対パス確認、別展開し読取専用化。main 85983f596a7a2b983ad96e247f94e7d33ed8bae6。AGENTS.md、Actions workflowなし。Pagesはmainルート。
全JS/MJS node --check 成功。npm test は報告どおり24/24、失敗・skip・todo 0。起動時の外部ライブラリなし。serveはループバック限定。テストは合成のみ。自己報告はT01・13・14・15未実施、他12 PASS。独立判定は8 PASS / 5 FAIL / 3 PARTIAL。公開不可。

|項目|判定|確認範囲と差異|
|---|---|---|
|T01|FAIL|High。FIXTURES_DIR=/workspace/work/spec/fixtures node --test tests/fixed-fixture.test.mjs は失敗1、skip 0。別経路でもsample 3件、fullはE_INTEGRATED_ROUNDTRIP_MISMATCH。切替直前の空行を解析で区切りとし再描画で省略。保存不可のため5ファイル比較不能。|
|T02|PARTIAL|代理データで再入力0件。固定版はT01で停止。|
|T03|PASS|末尾なし・同点とも保存不可。|
|T04|PARTIAL|同秒同文2件を確認。テスト名に反し統合での多重度assert不足。|
|T05|PASS|12ページ順と欠番停止。|
|T06|PASS|JST日跨ぎ、BOM/CRLF、文字化け修復。|
|T07|PASS|添付、GIF、改行、反応の両表現と不明形式停止。|
|T08|PARTIAL|同一フォルダ別パス停止。参加者一致の別グループ独立性は証拠不足。|
|T09|PASS|統合欠落、3人、ラベル重複停止。|
|T10|PASS|未登録・旧schema拒否。|
|T11|FAIL|High。base.zip先頭中央ヘッダのUnix symlink属性を受理。遅延読取前に各ZIPへ同じ残量を渡し、JSON累計と既存ログを合算せず。rawコピー上限も5GiB。|
|T12|PASS|代理で旧3件、1.9→2.0、重複版拒否。|
|T13|FAIL|High。File.textを80ms遅延し解析と同時に新規許可を変更すると旧結果復活。キャンセルも競合。reset後も非表示DOMに結果残存。|
|T14|FAIL|High。初回解析後ChromiumでWorker関連10リクエスト。3環境とも同一オリジン通信あり。外部送信は観測せず。合成タグ名の画像生成なし。終了時local/session/IDB/SW各0。|
|T15|FAIL|3環境でZIP2件・アカウント・対応表選択と保留表示まで。T01により保存不能。|
|T16|PASS|設定衝突拒否と旧Python保持警告。|

旧meta-log-pythonのfflate 0.8.2 inflateSyncに対し独自版は展開中上限を持つ。既存の小型爆弾・CRC・NFC・経路・暗号・複数ブロック試験、seed 42 zlib比較120件と末尾切断120件成功。Python zipfileのdescriptorと疎ファイルoffset 4294967303読取成功。実5GiB、全符号木・距離境界、実機メモリは未確認。維持費は高いが上限制御を維持し今回は置換しない。参考コードの転用なし。
再現は作業ルートから bash run raw、raw/meta-log-v2内で環境変数FIXTURES_DIR設定後 node ../../sparse.mjs と node ../../check.mjs、ルートで bash ui raw before。記録 before.log、before.ui、before.http。既存ブラウザ試験は空入力と外部通信のみで不十分。
