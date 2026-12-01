# chromectl

A local, scriptable interface to the Chrome session you already use. The planned first slice lets a client such as [Cue](https://github.com/dstoc/cue) list tabs across connected profiles and focus one without starting a debug session.

**Status:** repository scaffold. Only `--help` and `--version` work today. Running the binary neither connects to Chrome nor modifies a profile.

```sh
cargo run --locked -- --help
scripts/all-checks.sh
```

Read the [proposal](docs/proposal.md) for the CLI/JSON contract, native host registration and milestones; the [manifesto](manifesto.md) for project boundaries; and [AGENTS.md](AGENTS.md) for checks and contribution conventions.

The release workflow prepares draft releases only. Publishing starts once a tagged Linux binary and its version-matched extension can be packaged and tested together. No installable browser integration ships from this scaffold.
