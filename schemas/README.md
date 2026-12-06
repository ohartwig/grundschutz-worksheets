# OSCAL and CycloneDX JSON schemas

Copies of `oscal_complete_schema.json` from the NIST OSCAL releases
([v1.1.3](https://github.com/usnistgov/OSCAL/releases/tag/v1.1.3),
[v1.2.2](https://github.com/usnistgov/OSCAL/releases/tag/v1.2.2),
[v1.2.3](https://github.com/usnistgov/OSCAL/releases/tag/v1.2.3)), unchanged.
`validate.mjs` checks each against the SHA-256 in `../schemas.json` before use.

They are kept here so that validation works where github.com and its release
downloads are unreachable - for example on IPv6-only CI runners, which can
fetch raw.githubusercontent.com but not github.com.

OSCAL is a work of the U.S. National Institute of Standards and Technology and
is not subject to copyright in the United States; see the
[NIST OSCAL license](https://github.com/usnistgov/OSCAL/blob/main/LICENSE.md).

## CycloneDX

`bom-1.6.schema.json`, with the two schemas it references
(`spdx.schema.json`, `jsf-0.82.schema.json`), from the CycloneDX specification
repository at tag
[1.6.1](https://github.com/CycloneDX/specification/tree/1.6.1/schema),
unchanged. Pinned with their source URL and SHA-256 under `cyclonedx` in
`../schemas.json`:

| File | SHA-256 |
|---|---|
| `bom-1.6.schema.json` | `efc54d749e32a6e16abd19394b80b4c67d846e12c782e04505130375f94ea541` |
| `spdx.schema.json` | `c41917196639055e9f9670811bac23ef777732144f3ff5a2f39686f61580dbe6` |
| `jsf-0.82.schema.json` | `8bae002c25e723db7ee1f26afde680ae1a2b1a8f6b4b4b0fd65dc3becb090aae` |

CycloneDX is an OWASP project published under the
[Apache License 2.0](https://github.com/CycloneDX/specification/blob/1.6.1/LICENSE).
