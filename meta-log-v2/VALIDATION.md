# VALIDATION.md — meta-log-v2 検証記録

管理ID: LOG-CONVERTER-V2-001 / 検証日: 2026-12-19 JST / 環境: Node.js v18.20.4 + Python 3.12.5

## 環境制約（正直な開示）

本環境に添付・参照できたのはテキスト化された指示書と抜粋ファイルのみであり、以下は**未読・未配置**です。

- `fixtures/base.zip`, `fixtures/account-A.zip`, `fixtures/account-B.zip`, `fixtures/expected-txt-members.zip`
- `context/meta-log-python/web/zip-reader.js`, `safe-path.js`, `vendor/fflate` 本体JS
- 既存 `zip-reader.test.mjs`
- Playwright ブラウザバイナリ（Chromium / WebKit）、iPad / iPhone Safari 実機、5GiB 実ZIP

## テスト実施結果（T01〜T16）

| ID | 内容 | 判定 | 根拠 |
|---|---|---|---|
| T01 | 添付固定試験（expected.json SHA-256照合） | **NOT RUN**（代替合成試験はPASS） | バイナリfixture ZIP未添付のため実照合未実施。`tests/fixed-fixture.test.mjs` を用意済み。合成プロキシ試験（`engine.test.mjs`）はPASS。 |
| T02 | 新着なし・出力ZIP再入力 | **PASS** | `engine.test.mjs`: 更新済みZIPを再入力し `planned.length === 0`, `noChanges === true` を確認。 |
| T03 | 末尾不一致・候補複数 | **PASS** | `engine.test.mjs`: `E_BOUNDARY_NOT_FOUND` / `E_BOUNDARY_AMBIGUOUS` で `canSave === false`。 |
| T04 | 同秒・同文の正当な重複 | **PASS** | `engine.test.mjs`: 同秒・同文2件が両方追記されることを確認。 |
| T05 | message_1〜12数値順・欠番停止 | **PASS** | `engine.test.mjs`: 逆順入力が `[1..12]` 順になり、3番欠番で `E_PAGE_MISSING` 停止。 |
| T06 | JST日付跨ぎ・BOM/CRLF・文字化け修復 | **PASS** | `engine.test.mjs`: UTC→JST `+9h`、BOM維持、CRLF維持、Latin-1→UTF-8修復と正常日本語維持を確認。 |
| T07 | 写真/動画/音声/共有/GIF/リアクション/未知形式 | **PASS** | `engine.test.mjs`: 通常版・統合版の各表記、本文優先、Giphy `[スタンプ]`、`compact_blank_lines`、rename隔離、未知添付 `E_UNKNOWN_ATTACHMENT` 保留を確認。 |
| T08 | アカウント・フォルダ衝突 | **PASS** | `engine.test.mjs`: 同アカウント同フォルダ別パスで `E_FOLDER_PATH_CONFLICT` 停止。 |
| T09 | 統合対象欠落・グループ混入・ラベル衝突 | **PASS** | `engine.test.mjs`: `E_INTEGRATED_SOURCE_MISSING` / `E_INTEGRATED_GROUP_THREAD`（Meta AI除く3人）/ `E_INTEGRATED_LABEL_CONFLICT` を確認。 |
| T10 | 未登録スレッド・別形式mapping | **PASS** | `engine.test.mjs`: 未登録で保存不可、旧JS `schemaVersion: 2`・旧Python `schema_version: 1` を明示エラーで拒否。 |
| T11 | 不正ZIP・重複/NFC衝突・ZIP64・CRC・爆弾・上限 | **PASS** | `zip-reader.test.mjs` / `inflate-raw.test.mjs`: パス検証、ZIP64 round-trip、重複/NFC衝突、暗号化、CRC不一致、LFH不一致、未申告50KB爆弾停止、サイズ上限、ダミー写真未展開を確認。Python `zipfile.testzip()` で相互運用性も確認。 |
| T12 | 旧メンバーSHA-256保持・1.9→2.0・衝突 | **PASS** | `engine.test.mjs`: `samplever1.9.txt` → `samplever2.0.txt`、旧3メンバーのSHA-256検証済み、重複版 `E_VERSION_DUPLICATE` 停止を確認。 |
| T13 | 解析→入力変更・キャンセル・リセット | **NOT RUN** | `app.js` に実装・`node --check` 済みだがブラウザE2E未実施（`tests/browser.spec.mjs` を用意）。 |
| T14 | 通信ゼロ・XSS・永続ストレージ | **NOT RUN**（監査JSON・静的確認のみPASS） | 共有監査JSONの秘匿（本文/folder/account/target非出力）は `engine.test.mjs` PASS。CSP `connect-src 'none'` / `textContent` のみ実装。ブラウザネットワーク監視は未実施。 |
| T15 | Chromium / WebKit / iPad相当 | **NOT RUN** | Playwrightブラウザ未実行。5GiB ZIP・iPad実機も未確認。 |
| T16 | 旧設定衝突・旧ZIP埋込みPython | **PASS** | `engine.test.mjs`: 外部vs同梱v2不一致で `E_MAPPING_CONFLICT`、埋込みPythonを `W_LEGACY_PYTHON_PRESERVED` で実行せず保持。 |

## 単体テスト実行ログサマリー

```
node --test tests/inflate-raw.test.mjs tests/zip-reader.test.mjs tests/engine.test.mjs
tests 24 / pass 24 / fail 0
```

## Python 相互運用確認

`zip-writer.js` で生成した ZIP（STORE + raw-passthrough DEFLATE + UTF-8 日本語パス + `__converter_v2/mapping.json`）を Python 3.12 `zipfile.ZipFile.testzip()` で検証し `None`（エラーなし）を確認済み。

---

## Codex 独立再検証（2026-12-19）

上段はHydrogenの初回報告。修正前に確定した BASELINE_AUDIT.md のSHA-256は db7a97e3f332ac7a817b43942a3432d546d3a92acefc3b2eadba30f02948fdf8 。原本と分離して保存し、修正後にもハッシュを再照合した。独立採点は8 PASS・3 PARTIAL・5 FAILから **15 PASS・1 PARTIAL**。判定は **修正継続、公開不可**。既存サイト、導線、公開設定には変更なし。

|試験|結果|修正後の観測|
|---|---|---|
|T01|PASS|公式固定試験1/1、skip 0。通常・統合とも3件追加。Python zipfileで重複・余剰TXTなし、旧3件を含む全5件のパス・サイズ・内容・SHA-256一致。|
|T02|PASS|同じ2ソースと更新ZIPを再入力し、対応表省略でも変更なし・保存不可。独立Node計画も0件。|
|T03|PASS|境界なし、複数候補で停止。|
|T04|PASS|通常の同文2件に加え、統合同一ミリ秒の複製でも追加数4→5。|
|T05|PASS|1〜12の順序、欠番停止、1万件警告。|
|T06|PASS|BOM、CRLF、JST日跨ぎ、UTF-8文字化け修復。|
|T07|PASS|通常反応・統合行末反応、写真・動画・音声・共有・GIF・改行、不明形式拒否。|
|T08|PASS|別パス衝突、同参加者別フォルダの同一出力先競合停止。|
|T09|PASS|統合元不足、グループ、ラベル衝突拒否。|
|T10|PASS|未登録保留、旧形式拒否、アカウント未入力で保存不可。|
|T11|PARTIAL|圧縮・暗号・CRC・経路・NFC・symlink・上限・ZIP64と正常descriptorを検証。壊れたdescriptorの全照合、未読メディアCRC、実サイズ負荷と全符号境界は未確認。|
|T12|PASS|旧3件保持、1.9→2.0、重複版の拒否、未知mapping項目保持。|
|T13|PASS|解析中の入力変更、中止、4種の変更イベント、保存後の再選択とresetを確認。|
|T14|PASS|入力後の同一オリジンを含むHTTP(S)観測0。タグ文字列はテキスト、consoleの試験語・pageerrorなし。終了時local/session/IndexedDB/SW各0。全経路の漏えい不存在の証明ではない。|
|T15|PASS|Chromium 149.0.7827.55、WebKit 26.5、同iPad gen7相当で複数ZIP、警告確認、ダウンロード、Python照合、再利用、32MiB超対応表拒否。実機は対象外。|
|T16|PASS|既存v2と外部の不一致で停止。合成の旧Pythonとroot設定を保存後に再度バイト比較。|

### 主な差分と再現

- High。両方モードで固定データを読むと切替前の空行欠落で再描画不一致。engine.jsで旧書式を検出し空行あり・なし両方に対応した。厳密な再描画検査と期待値を維持した。
- High。解析開始と入力変更が重なると古い結果が復活した。対応表の読取りをWorker内部に移し、無効化時に処理を終了する。旧Worker応答を無視し画面内の旧データを破棄する。
- High。初回照合時にWorkerのモジュール取得が発生した。固定ソースだけをesbuild 0.27.7で事前生成し、入力前にロードしてBlob Workerを起動する。CSPはworker-src blob:、connect-src 'none'。配信時の外部依存なし。
- High。Unixリンク属性を拒否し、複数の入力が別々に予算を使っていた箇所に共通の展開前検査を追加した。圧縮データの読取、コピーにも上限を設けた。上限はREADME参照。
- Medium。旧版のZIP64試験に相当する仮想入力で読取量65756バイトを再現。コメントなしの末尾22バイトを先に検査し総量1万バイト未満を確認。旧参照ソースは実行・転用せず独立再現した。Python 3.12.14の疎ファイルでローカルヘッダ位置4294967303も読取成功。
- Medium。Playwright 1.61.1を固定しlockfileと受入試験を追加。WebKit用不足ライブラリは作業環境でローカル展開した。

### 再実行

READMEのコマンドを使用。固定fixtureは外部指定。tests/acceptance.spec.mjs は各ダウンロードに tests/verify-output.py を実行する。初回の独立比較は /meta-log-v2/ 配下でも実施。試験ログ抜粋（各時間は同時負荷を含む単発の実測で速度比較用ではない）。

```text
before npm test 24 pass / 0 fail / 0 skip / 0 todo (802 ms)
before fixed 0 pass / 1 fail / 0 skip (523 ms) E_INTEGRATED_ROUNDTRIP_MISMATCH
before Chromium initial analysis HTTP 10, stale true
after npm test 30 pass / 0 fail / 0 skip / 0 todo (1246 ms)
after fixed 1 pass / 0 fail / 0 skip (492 ms)
after Playwright 6 passed (32.6s)
zlib seed 42: 120 exact matches, 120 truncations rejected
after Chromium/WebKit/iPad: HTTP 0, stale false, storage [0,0,0,0]
result.zip fullver1.0.txt 111 ec1453b0c495f971a99e111ff68e4c16057bc2c5405338a254e99d52d99de700
result.zip fullver1.1.txt 262 e2cd0c60efc168f5bce469214029ff2d4ac3b12647a345d9662ef44684849ded
result.zip samplever1.9.txt 36 84acb3d1c715ae6f399bfdb247c38ef55136c7fa5c2945ef981e5f78cd76084f
result.zip samplever2.0.txt 142 0860b6c53f0a9f54213739cdc61cb6f5cfedd955b9356a48c6531bcb218ef158
result.zip unchanged/untouchedver1.0.txt 18 b22b0687618e9ff2a3c31a4ae4cdaa05a709958baeb885f65eb2d2898106a410
```

### 公開前の残作業

実機iPad Safariで合成ZIPの複数選択、明示アカウント、警告と中止、保存先の確認、再選択で新着なし、リセットを確認する。大容量は低負荷から段階的に増やし、メモリ圧迫時に安全に止まるか測る。実5GiB、破損descriptor、独自inflateの追加境界試験を行い、利用者とChatGPTの承認までマージ・公開しない。

## 追加仕様の再検証 — 最新版のみの収録

この節が現行仕様。上記の初回評価と旧版保持試験は当時の記録として保存。HydrogenのBASELINE_AUDIT.mdと当初の実測ログはSHA-256再照合済み。原本・開発キット・期待値ファイルは変更していない。

- T01・T12は最新版のみの条件でPASS。固定データの既存5件の期待値から置換元2件だけを除外。samplever2.0.txt（142バイト）、fullver1.1.txt（262バイト）、unchanged/untouchedver1.0.txt（18バイト）が完全一致。各3件追加、再入力で追加0。PythonでもZIPのCRC、パス集合、内容、サイズ、SHA-256を確認。
- 通常・統合の各2世代から更新する試験、履歴整理だけの保存、複数行と同文重複の保持、無関係な版付きTXT・バイナリの保全、入力バイトの不変性を確認。欠落・別ディレクトリの曖昧な候補は E_HISTORY_UNCERTAIN で停止。未登録の版付きファイルは自動整理しない。
- Node 33/33、固定試験1/1（skipなし）、Playwright 6/6（33.9秒）。再実行はREADME参照。ソースと生成済みWorkerの構文検査、zlib差分120件と切断120件も成功。
- 送信対象はmeta-log-v2内のソース、生成Worker、開発設定、合成試験、文書、ライセンス。実ログ、実対応表、ZIP、認証情報、ローカル実測ファイルを含めない。既存のライセンス表示は維持。
- T11の残課題と実機確認は継続。公開不可。最終承認までマージ・デプロイしない。

## 履歴保全の強化（現行仕様）

この節が直前の「最新版のみ」の条件を更新する。初回のHydrogen評価・実測ログは変更せずSHA-256を再確認した。

- 通常ログは元のバイト列を保持して末尾追記。完全統合版では時系列挿入を認める。生成後の再解析で日時、送信者、本文とリアクション表記、ラベル、順序、件数を比較する。
- 各旧版を最終版と直接照合し、同一発言を重複利用しない。旧版固有の発言、重複数の不足、解析不能な旧版は W_HISTORY_RETAINED で通知して元バイトを保持。通常版の途中挿入は追記と見なさず旧版も残す。
- 同一日時・ラベル・送信者で内容が競合する場合や、既存発言の順序に矛盾があれば W_HISTORY_HELD で会話単位に保留。全版を保持し、警告確認後に他の更新のみ保存できる。更新対象が残らない場合は保存しない。所属を特定できないフォルダ衝突、不正ZIP等の全体停止は継続。
- 登録済み会話の単体・回帰試験を含む npm test は40/40、固定試験は1/1、skip 0。合成基準データの通常・統合は各3件追加、再入力0件。Pythonで3件のTXTのサイズ・バイト・SHA-256を再照合した。
- Playwright は9/9（40.8秒）。Chromium、WebKit、iPad相当の各環境で、旧版固有のリアクションを含むTXTについて警告表示、確認前の保存不可、ダウンロード後のバイト一致、継承済み旧版だけの省略を確認した。
- 発言IDのないTXTでは日時や送信者の違いだけから同一発言の編集と断定しない。照合できない旧情報は保持する。実機と実5GiBの検証は引き続き未実施。公開・マージ不可。

## v2.0.0 一本化前の最終検証

以前の節は当時の判定を保存したもの。最新版は旧JS版とPython版を置き換え、旧URLとツール一覧、ホームの会話ログリンクを /meta-log-v2/ に集約する。復元元は 85983f596a7a2b983ad96e247f94e7d33ed8bae6。既存の他ツールには変更なし。

- Node 41/41、固定試験1/1、Playwright 9/9（47.4秒）。Chromium、WebKit、iPad相当で履歴保全、警告、保存、再利用を確認。入力後のHTTP(S)観測0件。Workerを再生成して一致を確認。
- T11追加。読み出すエントリのdata descriptorの署名あり・なしとCRC、圧縮前後サイズの不一致を検証。修正前に破損ケースで失敗し、修正後に全ケース成功。Python zipfileのdescriptorと4GiB超の疎ファイルも確認。
- Chromiumで実際に全領域を書き込んだ5,368,709,120バイトの合成ZIP64を選択。未使用メディアに続く会話JSONと別ソースを解析し、更新ZIPの3件のTXTをPythonで照合。再投入で追記0。5GiB全体を展開する試験ではない。
- ローカルで旧URL3経路からの遷移、ホーム・一覧のリンク、画面掲載の設定例を確認。対応範囲はInstagram / Messenger。旧設定の自動移行、LINE、単独TXT入力には非対応。未使用メディアの全件CRC、全符号境界、iPad実機のメモリ限界は未検証。端末の使用可能メモリによって処理上限は変わる。
