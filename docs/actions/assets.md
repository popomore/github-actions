# Release assets

Entry point: [`release-assets/action.yml`](../../release-assets/action.yml).
Use this operation to publish an exact file set to GitHub Releases after build
and package validation. [Common inputs](README.md#inputs) provide the resolved `plan`, write mode, credential and receipt path.

Additional `files` is an optional JSON list of exact built paths, overriding the
resolved policy's file list. Globs, duplicate names and workspace escapes fail.
The resolved operation policy supplies `repository` and optional `notes_file`.
A workflow can supply a destination with `repository` and a generated notes file
with `notes-file`. Publication to another repository requires an explicit notes
file. The planned changelog is used only by default for the source repository.

`check-existing: 'true'` with `dry-run: 'false'` reads the distribution state and
returns `exists` and `complete` without modifying the release. `draft-only: 'true'`
keeps a verified upload in draft for product-specific checks before publication.

The operation verifies ownership, resumes only missing draft assets, compares
all file sizes/digests and publishes a distribution manifest. Conflicting bytes,
unowned releases and incomplete published versions fail. No artifact is rebuilt
by a publication retry. Installation/runtime acceptance is only reported when
its configured consumer/verification steps provide matching evidence.

Unit declaration, destination selection and complete workflow examples are in
[flow](../release-flow.md).
