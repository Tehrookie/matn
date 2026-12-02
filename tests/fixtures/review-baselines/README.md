# Behavioral test fixtures

These files exercise MiniLM ordering and the current-use evaluation contract.

- The Independent120 and script-boundary suites use synthetic text. The three
  Independent120 repetitions had identical inputs and expected decisions.
  The regression replays each of the 120 questions once, including its ranks,
  scores and expected fallback. Stable fixture aliases replace runtime passage
  identifiers. The replay omits trace and collection identifiers, timing,
  host resource measurements, and archived approval records.
- The current-use fixtures are entirely synthetic. They model four selected
  retrieval scopes. Their fingerprints bind the fictional baseline, evidence
  and approval so the tests can exercise changed evidence, missing resources
  and mandatory failures.

Run `npm test` from the repository root. The fixtures cover contract and
ordering behavior. Operating targets require measurements on the installation
being evaluated.
