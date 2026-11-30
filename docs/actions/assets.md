# Release assets

Entry point: [`release-assets/action.yml`](../../release-assets/action.yml).
Use this operation to publish an exact file set to GitHub Releases after build
and package validation. [Common inputs](README.md#common-operation-contract)
provide the original plan/checksum, write mode, credential and receipt path.

Additional `files` is an optional JSON list of exact built paths, overriding the
resolved policy's file list. Globs, duplicate names and workspace escapes fail.
The resolved operation policy supplies `repository` and optional `notes_file`;
a public foreign repository requires explicit public notes. It does not receive
automatically exposed private/source notes.

The operation verifies ownership, resumes only missing draft assets, compares
all file sizes/digests and publishes a distribution manifest. Conflicting bytes,
unowned releases and incomplete published versions fail. No artifact is rebuilt
by a publication retry. Installation/runtime acceptance is only reported when
its configured consumer/verification steps provide matching evidence.

Unit declaration, destination selection and complete workflow examples are in
[semantic-release flow configuration](../flows/semantic-release.md).
