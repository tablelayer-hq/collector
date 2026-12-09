# Contributing

Contributions are accepted under the [Developer Certificate of Origin](https://developercertificate.org/).
Sign off every commit (`git commit -s`), which adds a `Signed-off-by` line certifying
that you wrote the change or have the right to submit it under the project licence.

Before opening a pull request run `pnpm check`. Changes to what leaves the network
(policy, redaction, payload shape) need a test in `packages/policy/test` that proves no
value of a classified field can be serialised.

Product and binary names come from `brand/brand.json`; never write them as literals.
