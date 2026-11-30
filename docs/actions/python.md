# Release Python

Entry point: [`release-python/action.yml`](../../release-python/action.yml).
Use it to validate and upload wheel/sdist distributions. [Common inputs](README.md#common-operation-contract)
include the exact plan/checksum; optional `files` supplies the built paths.
The caller installs its pinned twine and packaging dependencies.

Resolved settings identify `package`, upload `repository_url` and version JSON
`index_json_url`. Both wheel and sdist are required. Metadata is checked against
the plan's PEP 440 projection and twine validation runs before upload. Existing
filenames require matching SHA-256; only missing files are uploaded, and the
index must confirm every expected digest.

A Python project that distributes only files can select the assets operation;
a public index is not mandatory. Target/index choice, version injection and
workflow composition belong in [flow configuration](../flows/semantic-release.md).
