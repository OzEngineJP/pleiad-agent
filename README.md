# Pleiad Agent

Pleiad Agent は、手元のリポジトリを読んで、コードを書き、試験を実行できるコーディングエージェントです。端末で使うほか、Node.js のアプリに組み込んだり、ブラウザーから使ったりできます。

## 手元で動かす

Node.js 20.19 以上の 20 系、22.13 以上の 22 系、または 24 以上と npm が必要です。このリポジトリのルートで実行します。

```sh
npm ci
npm start -- --help
```

既定では OpenAI の API を使います。シェルに `OPENAI_API_KEY` を設定するか、`npm start -- config set-secret OPENAI_API_KEY` で対話的に登録します。調べたいリポジトリをカレントディレクトリにして、Pleiad Agent の `src/cli.mjs` を Node.js で実行します。引数なしで対話を始め、`-p "このリポジトリの構成を説明して"` で一度だけ質問できます。手元で `npm link` すると、コマンド名は `pleiad-agent` になります。

## 設定とデータ

| 場所 | 内容 |
| --- | --- |
| `~/.pleiad-agent/settings.json` | ユーザー設定 |
| 作業先の `.pleiad-agent/settings.json` | プロジェクトの設定 |
| `~/.pleiad-agent/` | 会話、履歴、認証情報など |

設定の初期ファイルは `npm start -- --init-settings user` で作れます。`npm start -- --show-config` で有効な設定を確認できます。エージェント固有の環境変数には `PLEIAD_AGENT_` が付きます。モデル接続先は OpenAI、OpenAI 互換、Anthropic、Codex の OAuth、外部のコーディング CLI から選べます。

## アプリから使う

Node.js からは `createAgentSession` で会話を作ります。ブラウザーで使うときは、シェルで `PLEIAD_AGENT_SERVE_TOKEN` を設定し、`npm start -- serve` を実行します。既定の接続先は `127.0.0.1:7777` です。[アプリから使うときの接続仕様](docs/host-contract.md)

## 開発

```sh
npm run lint
npm test
```

変更の作り方は [CONTRIBUTING.md](CONTRIBUTING.md)、ライセンスと派生元は [LICENSE](LICENSE) と [NOTICE](NOTICE) にあります。
