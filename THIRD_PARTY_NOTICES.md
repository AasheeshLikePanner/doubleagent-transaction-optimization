# Third-party notices

This repository is independently authored. It contains **no copied or vendored upstream source
code**. Two upstream projects are referenced at runtime and are installed by the user, not
redistributed here.

## DoubleAgent — `islo-labs/doubleagent`

- **License:** MIT. Stated in the upstream `README.md` (`## License` → `MIT`) and declared in
  `crates/core/Cargo.toml` and `crates/cli/Cargo.toml`.
- **Pinned revision studied:** `c507d72b3ad07a1ac53881c129f16397108731b7`.
- **How this repository relates to it:** the integration in `integrations/doubleagent/` *subclasses
  the installed packages* (`GitHub`, `Store`, `Server`) through the SDK's documented override hooks.
  No DoubleAgent file is copied, modified, or redistributed. All DoubleAgent source is read at
  runtime from the user's own checkout.
- **Attribution:** DoubleAgent is the work of Islo Labs. This repository is an independent
  evaluation and optimisation study of their published code; it is not affiliated with or endorsed
  by Islo Labs.
- **Caveats observed upstream:** there is no standalone `LICENSE` file in their tree, the Python
  packages (`sdk/python/pyproject.toml`, `services/github/pyproject.toml`) carry no `license` field,
  and no copyright holder line appears in the tree. The repository-level MIT statement and the Rust
  crate metadata are the basis for the MIT determination above.

## e2e — `e2e-inc/e2e`

- **License:** Apache-2.0.
- **Pinned revision studied:** `2d9c8312ae81`.
- **How this repository relates to it:** nothing from e2e is redistributed. The `examples/e2e/`
  directory contains only independently written scripts that call into the e2e runner installed via
  `npm`. The upstream `trace-1` cache fixtures previously vendored under `fixtures/e2e/` have been
  **deliberately excluded from this repository** to avoid redistributing third-party data under
  Apache-2.0; see `examples/e2e/README.md` for how to regenerate them.

## Node.js

- Node.js is used under its own license (MIT) and is not redistributed here.

## Note on the e2e verdict

The e2e workstream is reported as **NO-GO** in `GO_NO_GO.md`. It is included only as supporting
evidence for the research conclusion, and is not part of this repository's contribution.
