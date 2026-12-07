# Release trust keys

`crewmunk-pilot-ed25519.pub` (SPKI, PEM text) is the public half of the Ed25519 key that signs the
release manifests and packages of the E9 pilot host (D41, owner, 2026-11-29: "Oui, génère-la").
It is the `TRUST_KEY` of `infra/update-host-release.mjs init` and of
`infra/install-host-release.mjs`.

- SPKI SHA-256: `db9435527b2391e1867cb0af3b0a7acc50fd7facad91b6f6e76de8cfecf471e6`.
- The private half lives only in the owner's macOS login Keychain, generic password service
  `crewmunk-release-signing`, account `crewmunk-pilot-ed25519` (PKCS#8 PEM, hex-encoded by
  `security`). It is never written to disk, printed, committed or copied to the VPS.
- Signing reads it with `security find-generic-password -s crewmunk-release-signing -a
  crewmunk-pilot-ed25519 -w` into memory and writes raw Ed25519 signatures as `<file>.sig`, the
  format the verifiers check. A release-signing script arrives with the VPS deploy runbook lot.
- Losing the Keychain item means a new key and a new `init` trust on the host; the owner may keep
  a copy in a password manager.
