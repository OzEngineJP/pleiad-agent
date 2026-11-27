# 変更を作る

`git worktree` で作業場所を作り、`npm ci` で依存を入れます。`npm test -- tests/対象.test.mjs` で関係する試験を流し、提出前に `npm run lint` と `npm test` を実行します。

不具合を報告するときは、環境、実行したコマンド、期待した結果、起きたことを書いてください。ログを添えるときはキーや個人情報を取り除いてください。[Issue を開く](https://github.com/OzEngineJP/pleiad-agent/issues)
