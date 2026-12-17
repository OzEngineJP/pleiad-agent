# アプリから Pleiad Agent を使う

## Node.js

`createAgentSession` をパッケージのルートから読み込みます。作業ディレクトリは `cwd` で指定できます。会話を動かすと `session.events` にメッセージ、ツールの実行、承認などのイベントが流れます。終わったら `session.cleanup()` を呼びます。

```js
import { createAgentSession } from "pleiad-agent";

const session = await createAgentSession({ cwd: process.cwd() });
try {
  session.events.on("assistant.message.completed", (event) => {
    console.log(event.text ?? event.message?.content);
  });
  await session.runTurn("このリポジトリの構成を説明して");
} finally {
  await session.cleanup();
}
```

既定の設定は `pleiad-agent/default-settings` から `DEFAULT_SETTINGS` として読めます。`settings` の土台や、設定画面に出す初期値に使えます。

```js
import { DEFAULT_SETTINGS } from "pleiad-agent/default-settings";
```

ディスプレイを使うツール（`web_browser` / `desktop_action`）が環境になくて無効になったときの通知は、既定では同じ文を 1 プロセスに 1 回だけ `console.warn` に出します。アプリ側で受け取りたい、または出したくないときは、最初のセッションを作る前に `primeDisplayToolAvailability` を呼びます。渡した `logger` が通知を受け取り、`logger: null` なら何も出しません。

```js
import { createAgentSession, primeDisplayToolAvailability } from "pleiad-agent";

primeDisplayToolAvailability({ settings, logger: (line) => appLog(line) });
const session = await createAgentSession({ settings, cwd });
```

## 標準入出力で子プロセスを使う

`pleiad-agent stdio` はホストが子プロセスを起動し、ターンとモデルへの通信を仲介するための入口です。[標準入出力の取り決め](stdio.md)

## ブラウザーと WebSocket

`pleiad-agent serve` は同じポートでブラウザーの画面と WebSocket を提供します。起動前に `PLEIAD_AGENT_SERVE_TOKEN` をシェルで設定し、ブラウザーでは `/?token=…` を開きます。WebSocket クライアントは `/ws` に接続し、`token` クエリで認証します。トークンはシェルと作業ファイルにアクセスできる利用者にだけ渡してください。

接続するとサーバーから `ready` が届きます。クライアントは `{ "kind": "command", "id": "1", "command": "runTurn", "args": { "prompt": "こんにちは" } }` の形で要求を送り、`response` と `event` を受け取ります。接続の引数とコマンド一覧は実装で確認できます。[接続処理](../src/adapters/serve/server.mjs) · [メッセージ形式](../src/adapters/serve/protocol.mjs)

モデルの資格情報は Pleiad Agent のプロセス側に設定します。`view_image` は作業ディレクトリの画像を参照できます。
