# Pi Durable Threads

The [native authority](native/README.md) runs locally or in a Durable
Object. Pi owns each Thread's persistent log, pending decisions and turn
queue. The Dispatcher routes [Thread operations](../protocol/api/README.md)
to that authority. A Bot names one such Thread.

The [Linux coding pilot](agent/README.md) runs `weave agent` against a private
local Pi service and a trusted Git checkout.

The [cloud pilot](cloud/README.md) runs the TypeScript Dispatcher and
Pi in local workerd. Its [two-device rehearsal](cloud/README.md#rehearse-the-handoff-wve-344)
uses isolated app clients, an emulated R2 bucket and synthetic providers.

From the repository root, with Node 22.19 or newer and the pinned Rust toolchain, run

```sh
npm ci --prefix compute --ignore-scripts
npm ci --prefix durable --ignore-scripts
npm run typecheck --prefix durable
npm test --prefix durable
cargo build -p weave-cli
WEAVE_TEST_DISPATCHER="$PWD/target/debug/weave" npm run test:worker --prefix durable
```

The Worker test uses isolated loopback services, a deterministic model and
fixture Sessions, files and compute. No deployment or model login is needed.

See [AG-UI and the TypeScript client](ag-ui/README.md) for HTTP interaction
and [Thread Templates](../docs/specs/wve-335-templates.md) for reusable pins.
