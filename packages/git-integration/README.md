# Verifying a local Git candidate

`verifyGitCandidate` re-reads, in a canonical bare repository managed by
the integrator, the designated commits, the parent and the tree of the
candidate, the two blobs of the declared file and the full diff.
It compares the expected fingerprints. The integrator provides the list
of approved paths separately. The witness file must be modified, and
every modified path must belong to this list. The list of changes is
returned with the fingerprints. The function limits the output and the
duration of each Git command. It leaves the refs untouched.

The repository, its objects, its attributes and its configuration fall
within the integrator's trust boundary. Publication operations, GitHub
rules, external checks and authorised merging follow their own
acceptance tests.
[E5-GIT-02 check](../../quality/e5/GIT_LOCAL.md).

## Prepare the publication pack

`preparePublicationPack(repo, evidence, approvedPaths, commitSha256)` returns a
`Buffer` for a recipient that already has the approved base. The integrator
gives the server the full SHA of the candidate, the approved paths and the
SHA-256 of the raw bytes returned by `git cat-file commit <candidateSha>`.
This fingerprint also covers the identities, the message, the signatures and the
other headers of the commit. It must match the publication authorisation
for the target repository and audience.

Preparation opens a temporary bare view over the source objects and applies
`verifyGitCandidate` to it. It computes the objects reachable from the candidate
and removes all those the base already has, including its historical
versions. Git builds the pack from the retained identifiers only.
Preparation reindexes the pack with strict checking, disconnects the source
objects, compares the received inventory and verifies the commit fingerprint in this pack.

The limit is 65,536 objects visited per history, 256 published objects,
1 MiB per published object and 4 MiB for their total and for the compressed pack.
Each Git command gets five seconds. The acceptance test sends the pack
to a real `git receive-pack` on a temporary bare repository and checks its objects
after `git gc`. Run it with
`node --test quality/e5/publication-pack.test.mjs`.

## Classify an R0 documentation change

`classifyR0Documentation(gitDir, baseSha, headSha, allowedPaths)` returns a
SHA-256 fingerprint when the change is admissible. `null` sends the candidate back to human
review, including when an object is missing or the read budget is exhausted.
The base and the head are full SHA-1 commit identifiers in a canonical bare
repository. The head must have the base as its only parent.

The manifest names one to eight files that the project uses as passive
prose. `isR0DocumentPath(path)` accepts `README.md` at the root and explicit
ASCII names ending in `.md` or `.txt` under `docs/`, up to three subdirectories deep
and 160 characters. Names of checks, instructions, policies,
mandates and forge configuration are excluded. The integrator must know
how these files are used in the project to add them to the manifest.

The check compares the raw Git tree entries, down to the modified blobs,
in a private bare view. It also examines deleted entries and empty
trees. Only adding or modifying a regular `100644` file
is admitted. Both versions of the text must be limited to non-empty UTF-8
prose, with simple Markdown headings or bullet lists. Markdown links,
fenced code, HTML, directives and explicit mentions of policy
or mandate require human review. Ambiguous paths, including
case collisions in the traversed directories, also require it.

The fingerprint binds the rules version, the two commits, the sorted manifest and the
SHA-256 of the contents before and after each change. Reading also verifies
the Git identifier of each opened object. It is bounded to 64 objects, 16 KiB
per commit or blob, 64 KiB per tree, 512 KiB in total and a five-second budget
for Git commands. Run the acceptance test with
`node --test packages/git-integration/test/r0-documentation.test.mjs`.
