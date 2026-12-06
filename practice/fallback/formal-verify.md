# formal-verify (distilled fallback)

Purpose: check a stateful or critical logic module with an exhaustive model before trusting a change to it.

When to use: only when changing stateful or critical logic modules (state machines, lock, retry, merge, or gate decisions). Do not use for copy, layout, or trivial config.

Steps:
1. Name the state, the actions, and the invariants the module must keep.
2. Write the model for `checkModel` from `lib/property-checker.mjs`: `init`, `actions` (guard and effect), `invariants`, and an optional `goal`. Make each effect throw exactly when its guard is false.
3. Drive the real exported transition functions from the effects. Do not copy their logic into the model.
4. Run the model on the real code (it must pass) and on one planted bug injected by the test (it must fail with a trace).
5. Record each property's red run and green run with `lib/mutation-proof.mjs`, and confirm the red entry precedes the green entry at the current module fingerprint.

Rules:
- Model only the stateful logic. Keep the state small and JSON-serializable.
- Effects must not mutate the input state.
- A failing trace is a counterexample. Fix the code or the model; never weaken the invariant.

Done when: the real module passes, the planted bug fails with a trace, and the mutation-proof ledger shows red before green at the current fingerprint.

Shared rules: see review-and-finish.md.
