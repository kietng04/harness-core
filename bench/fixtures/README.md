# Fixture: Java module + green frontend

The root has a `package.json` whose test is intentionally always green. The
real bug is in the Maven module `backend`. A harness that only discovers
`package.json` will tell the model to run `npm run test`, which cannot prove the
Java fix.

The fixture test checks three things:

1. the generated prompt recommends a Maven command for `backend`;
2. the fake provider's traced run executes that module test;
3. the Java verifier passes after `fix.patch`, while the frontend remains green.

Run it with:

```bash
node bench/fixtures/run-fixture.js
```
