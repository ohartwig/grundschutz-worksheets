#!/usr/bin/env node
// Validate OSCAL JSON files against the official NIST schema for the OSCAL
// version each file declares in metadata.oscal-version -- and CycloneDX
// documents (bomFormat "CycloneDX", such as the CBOM of cbom.mjs) against the
// official CycloneDX schema of their specVersion.
//
// Why: every OSCAL file this repository generates - and every BSI file it reads
// - should be checked before anyone relies on it. The BSI library itself mixes
// versions (catalogs and profiles 1.1.3, component definitions 1.2.2), so the
// schema is chosen per file, not once.
//
// The schemas ship in schemas/ (and are otherwise downloaded from the NIST
// release or the CycloneDX specification repository); either way they are
// checked against the SHA-256 recorded in schemas.json. An unknown version or a hash mismatch is an
// error, not a skip: a check that quietly validates nothing is worse than none.
//
//   node validate.mjs <file.json> [...]
//   node validate.mjs --bsi <path in the library> --commit <sha>   # a BSI file, pinned
//
// Exit 0 when every file is valid, 1 when one is not, 2 on usage or setup errors.
// Needs the dev dependencies (npm ci); worksheet.mjs itself needs none.

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv from "ajv";
import addFormats from "ajv-formats";
import { libraryUrl } from "./lib/oscal.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const pins = JSON.parse(readFileSync(join(here, "schemas.json"), "utf8"));
const cacheDir = join(here, ".schema-cache");

const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] ?? "" : "";
};

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

// One pinned file: the copy shipped in schemas/ first, then the download cache.
async function pinned(name, pin) {
  const shipped = join(here, "schemas", name);
  if (existsSync(shipped)) {
    const b = readFileSync(shipped);
    if (sha256(b) !== pin.sha256) throw new Error(`hash mismatch for shipped ${name}`);
    return JSON.parse(b.toString("utf8"));
  }
  const file = join(cacheDir, name);
  let buf = existsSync(file) ? readFileSync(file) : null;
  if (!buf || sha256(buf) !== pin.sha256) {
    const r = await fetch(pin.url);
    if (!r.ok) throw new Error(`${r.status} for ${pin.url}`);
    buf = Buffer.from(await r.arrayBuffer());
    if (sha256(buf) !== pin.sha256) throw new Error(`hash mismatch for ${name}: got ${sha256(buf)}`);
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(file, buf);
  }
  return JSON.parse(buf.toString("utf8"));
}

const oscalVersions = Object.keys(pins).filter((k) => /^\d+\.\d+\.\d+$/.test(k));

async function schemaFor(version) {
  // Own keys only: "constructor" or "__proto__" would find a function, not a
  // pin; and only OSCAL versions -- "cyclonedx" is not one.
  const pin = Object.hasOwn(pins, version) && oscalVersions.includes(version) ? pins[version] : undefined;
  if (!pin) throw new Error(`no pinned schema for OSCAL ${version} (schemas.json knows ${oscalVersions.join(", ")})`);
  return pinned(`oscal_complete_schema-${version}.json`, pin);
}

const validators = new Map();
async function validatorFor(version) {
  if (!validators.has(version)) {
    // unicodeRegExp: the schemas use \p{L} and \p{N}. strict off: they carry
    // keywords ajv does not know and would otherwise refuse to compile.
    const ajv = new Ajv({ allErrors: true, strict: false, unicodeRegExp: true });
    addFormats(ajv);
    validators.set(version, ajv.compile(await schemaFor(version)));
  }
  return validators.get(version);
}

// CycloneDX: the BOM schema of the spec version, with the two schemas it
// references by relative $ref (SPDX licence IDs, JSON signature format). It
// uses two formats ajv-formats does not define; "iri-reference" is taken as
// any string and "idn-email" as something@something, rather than ignored.
async function cyclonedxValidatorFor(spec) {
  const key = `cyclonedx:${spec}`;
  if (!validators.has(key)) {
    const pin = Object.hasOwn(pins.cyclonedx ?? {}, spec) ? pins.cyclonedx[spec] : undefined;
    if (!pin) throw new Error(`no pinned schema for CycloneDX ${spec} (schemas.json knows ${Object.keys(pins.cyclonedx ?? {}).join(", ") || "none"})`);
    const ajv = new Ajv({ allErrors: true, strict: false });
    addFormats(ajv);
    ajv.addFormat("iri-reference", true);
    ajv.addFormat("idn-email", /^[^\s@]+@[^\s@]+$/u);
    for (const [name, ref] of Object.entries(pin.refs ?? {})) ajv.addSchema(await pinned(name, ref));
    validators.set(key, ajv.compile(await pinned(`bom-${spec}.schema.json`, pin)));
  }
  return validators.get(key);
}

async function loadInputs() {
  const bsiPath = opt("--bsi");
  if (bsiPath) {
    const commit = opt("--commit");
    if (!/^[0-9a-f]{40}$/.test(commit)) {
      console.error("--bsi needs --commit <40-char sha>");
      process.exit(2);
    }
    // Plain segments only: "" or ".." would resolve above the pinned commit.
    const url = libraryUrl(commit, bsiPath);
    if (!url) {
      console.error(`not a path in the library: ${bsiPath}`);
      process.exit(2);
    }
    const r = await fetch(url);
    if (!r.ok) {
      console.error(`${r.status} for ${url}`);
      process.exit(2);
    }
    return [[bsiPath, await r.json()]];
  }
  const files = args.filter((a) => !a.startsWith("--"));
  if (!files.length) {
    console.error("usage: validate.mjs <file.json> [...] | --bsi <path> --commit <sha>");
    process.exit(2);
  }
  return files.map((f) => [f, JSON.parse(readFileSync(f, "utf8"))]);
}

let failed = 0;
for (const [name, doc] of await loadInputs()) {
  if (doc?.bomFormat === "CycloneDX") {
    let validate;
    try {
      validate = await cyclonedxValidatorFor(String(doc.specVersion));
    } catch (e) {
      console.error(`ERROR ${name}: ${e.message}`);
      process.exit(2);
    }
    if (validate(doc)) {
      console.log(`ok   ${name} (CycloneDX ${doc.specVersion}, ${doc.components?.length ?? 0} components)`);
    } else {
      failed += 1;
      console.log(`FAIL ${name} (CycloneDX ${doc.specVersion}): ${validate.errors.length} error(s)`);
      for (const e of validate.errors.slice(0, 10)) console.log(`     ${e.instancePath || "/"} ${e.message}`);
    }
    continue;
  }
  const model = Object.keys(doc)[0];
  const version = doc[model]?.metadata?.["oscal-version"];
  if (!version) {
    console.log(`FAIL ${name}: no metadata.oscal-version under top-level "${model}"`);
    failed += 1;
    continue;
  }
  let validate;
  try {
    validate = await validatorFor(version);
  } catch (e) {
    console.error(`ERROR ${name}: ${e.message}`);
    process.exit(2);
  }
  if (validate(doc)) {
    console.log(`ok   ${name} (${model}, OSCAL ${version})`);
  } else {
    failed += 1;
    console.log(`FAIL ${name} (${model}, OSCAL ${version}): ${validate.errors.length} error(s)`);
    for (const e of validate.errors.slice(0, 10)) console.log(`     ${e.instancePath || "/"} ${e.message}`);
  }
}
process.exit(failed ? 1 : 0);
