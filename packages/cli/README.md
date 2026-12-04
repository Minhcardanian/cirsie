# Cirsie CLI

Cirsie reads Midnight Compact compiler artifacts locally. Inspect a circuit, trace an instruction's inputs, compare builds, or send lint results to CI. Findings identify values to review. The decoder reports partial coverage for unsupported instructions and skips lint on a partial decode.

Install the release tarball with Node.js 22 or later.

```sh
npm install --global ./cirsie-0.5.0.tgz
cirsie --help
```

Run these commands from the project containing your compiled artifacts.

```sh
cirsie analyze build/zkir/update.zkir --json
cirsie lint build/zkir/update.zkir --sarif
cirsie trace build/zkir/update.zkir '#3' --direction forward
cirsie diff before/update.zkir after/update.zkir --fail-on lint,instructions:+5%
```

Exit status 0 means the command succeeded, 1 means a gate matched, and 2 indicates a usage or input error. For an MCP client, use `cirsie` as the command and `mcp` as its argument. The server reads and writes JSON-RPC over stdio. [Command and configuration reference](https://github.com/Minhcardanian/cirsie#use-cirsie-from-a-terminal-ci-or-an-agent)
