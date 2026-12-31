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

設定の初期ファイルは `npm start -- --init-settings user` で作れます。`npm start -- --show-config` で有効な設定を確認できます。エージェント固有の環境変数には `PLEIAD_AGENT_` が付きます。モデル接続先は OpenAI、OpenAI 互換、Anthropic、ChatGPT でログイン、外部のコーディング CLI から選べます。

指示ファイルは 1 つにつき既定 6,000 字までシステムプロンプトに入ります。上限は `context.instructionMaxChars`（1 以上の整数）で変えられます。上限で切ったときは、会話のイベント記録にファイルパスと字数だけが残り、本文は残りません。

### ChatGPT でログイン

利用者自身の PC では、対象の ChatGPT プランで利用できるモデルを選べます。`pleiad-agent auth login` でブラウザーを開き、ログインしてプラン利用を許可します。`pleiad-agent auth models` に表示されたモデルを、設定の `type: "openai-chatgpt"` の接続先で `defaultModel` に指定してください。複数の登録を使う場合は `pleiad-agent auth status` で確認した登録 ID を `authProfile` に指定できます。

以前 Pleiad Agent の Codex ログインを使っていた場合も、`pleiad-agent auth login` でログインし直してください。解除は `pleiad-agent auth logout <登録ID>` です。利用上限に達した場合は [ChatGPT の利用状況](https://chatgpt.com/settings/usage) を確認してから `pleiad-agent auth resume-usage <登録ID>` で再開できます。利用上限による API キーなどへの自動切り替えはありません。

## アプリから使う

Node.js からは `createAgentSession` で会話を作ります。ブラウザーで使うときは、シェルで `PLEIAD_AGENT_SERVE_TOKEN` を設定し、`npm start -- serve` を実行します。既定の接続先は `127.0.0.1:7777` です。[アプリから使うときの接続仕様](docs/host-contract.md)

## 開発

```sh
npm run lint
npm test
```

変更の作り方は [CONTRIBUTING.md](CONTRIBUTING.md)、ライセンスと派生元は [LICENSE](LICENSE) と [NOTICE](NOTICE) にあります。
