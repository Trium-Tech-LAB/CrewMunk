# E5-GIT-01 — Evidence matching and local Git integration

This replacement check covers part of criteria F26 to F28 of the [E5 backlog](../../13_IMPLEMENTATION_BACKLOG.md#e5--vérifier-prévisualiser-approuver-intégrer). The historical acceptance tests and the remote scenario S1 remain to be qualified.

```sh
node --test quality/e5/git-local.test.mjs
```

With Node 26 and Git, each run creates its own temporary bare repository and imports only the objects of the E5 gallery tracked in the repository. The four tests check the commit SHAs, the candidate's tree, the fingerprints of the two HTML files and of the diff, the reuse of an attempt's two refs, the two distinct decisions and the atomic rejection of a stale base. The first output prints the fingerprints of the local evidence. The temporary repository is deleted at the end of the runs.

The candidate comes from the manual gallery. The identities, the pull request marker and the protection policy are simulated. Git really verifies the objects and the expected state of its ref before writing. What remains to be exercised: the effective rules, the checks with their identity, human approvals and the merge of an E4 candidate in an authorised acceptance repository.

## E5-GIT-02 — verify objects read-only

The same command exercises the
`@crewmunk/git-integration` module. The test imports a synthetic bundle
into a temporary bare repository. The check rejects symbolic
revisions, out-of-scope paths, a different parent and altered
fingerprints. A local setting of the diff context does not change
the gallery fingerprint. The review also verified the rejection of a
two-parent commit, of a link in the tree and of a blob presented as a
commit. The module assumes a bare repository controlled by the integrator.
The check of a protected GitHub merge remains separate.
[Receipt](../../implementation/evidence/e5-local/review/GIT_OBJECT_VERIFICATION_RESULT.json).

## E5-GIT-03 — verify the approved scope

The same candidate modifies the witness file and adds a notes
file. The verifier receives exact fingerprints in both
cases. With both paths approved, it returns the list of
changes. With only the witness file approved, it rejects the
candidate. The list must come from the authorisation of the change.
[Receipt](../../implementation/evidence/e5-local/review/GIT_CANDIDATE_SCOPE_RESULT.json).
