#!/usr/bin/env node
// What a container image CONTAINS cryptographically, as observations for
// cbom.mjs: the certificates and keys in its file system, and the libraries
// that implement cryptography. cbom.mjs then writes the CBOM; this tool only
// reads scanner output and the files it points at.
//
//   node cbom-image.mjs --theia theia.json [--sbom sbom.cdx.json] [--files DIR]
//        --subject registry.example/app@sha256:... [--timestamp 2026-12-07T00:00:00Z]
//        [--trust-store /opt/app/ca/] > observations.json
//   node cbom.mjs observations.json > cbom.json && node validate.mjs cbom.json
//
// Inputs
//   --theia  the CycloneDX 1.6 or 1.7 document of CBOMkit-theia (`cbomkit-theia dir
//            <rootfs>` or `image <ref>`): certificates with their public keys,
//            and the private-key hits of its secrets plugin.
//   --sbom   optional: a CycloneDX SBOM of the same image (syft, trivy). Its
//            components whose name belongs to a known crypto library become
//            "library" assets. Without it the CBOM lists no libraries.
//   --files  optional: a directory holding copies of the files that may hold a
//            private key, at their path in the image (DIR/srv/app/tls.key).
//            Every PEM "PRIVATE KEY" block in them is parsed.
//   --trust-store  more path prefixes that count as trust stores (repeatable).
//
// Why parse. A scanner that matches the text "-----BEGIN RSA PRIVATE KEY-----"
// finds it in libssh, in libcrypto and in the MIME magic database: they hold
// the marker, not a key. Measured on one distribution image: eight private-key
// hits, none of them a key. And a pattern can miss what is there: the scanner
// tested here did not report an OpenSSH or an encrypted PKCS#8 key. So a
// private key is listed only when its block parses as one -- with node's
// crypto for PKCS#1/PKCS#8/SEC1, by its header for OpenSSH and encrypted keys
// (whose algorithm stays unreadable and is said to be). A block that does not
// parse is not a key, and is reported on stderr as dropped. Without --files
// nothing can be parsed, and the scanner's private-key hits are only reported
// on stderr: an unverified hit is not put into a BOM as a key.
//
// Certificates. One asset per certificate, however many files hold it (a
// distribution ships its CA roots as a bundle, a p11-kit store and one file
// per root): the same subject, issuer, validity and public key are one asset
// with several locations. The public key's algorithm, size and curve are read
// from its SubjectPublicKeyInfo, not from the scanner's name for it. A
// certificate found only in trust-store paths carries
// grundschutz-worksheets:trust-anchor=true: the image trusts it, nobody here
// holds its key, and a policy on key sizes should read it differently from a
// certificate that the software in the image presents.
//
// Libraries. Listed by name from the SBOM against the table below. That says
// the code is in the image, not that anything calls it, and not which of its
// algorithms are used: no scanner can tell that from a binary reliably.
//
// What this does not see: keys inside PKCS#12 or Java key stores, secrets
// that are not cryptographic keys (API tokens: that is secret scanning), and
// algorithms compiled into binaries.
//
// Deterministic for the same inputs. No dependencies. Node 24 or later.

import { createHash, createPrivateKey, createPublicKey } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const P = "grundschutz-worksheets";

// Trust stores of the common distributions and runtimes.
const TRUST_STORES = [
  "/etc/ssl/certs/", "/etc/ssl/ca-bundle.pem", "/etc/ssl/cert.pem", "/etc/pki/", "/usr/share/pki/",
  "/var/lib/ca-certificates/", "/usr/share/ca-certificates/", "/usr/local/share/ca-certificates/",
  "/etc/ca-certificates/", "/usr/lib/ssl/certs/", "/usr/lib/ssl/cert.pem",
];
const TRUST_STORE_PATTERNS = [/\/lib\/security\/cacerts$/, /\/certifi\/cacert\.pem$/, /\/ca-bundle\.crt$/, /\/cacert\.pem$/];

// Crypto libraries by package or module name. The family groups the names one
// project ships under (openssl, libopenssl3, libssl3, libcrypto3 ...).
export const CRYPTO_LIBRARIES = [
  ["openssl", /^(lib)?openssl(\d[\w.-]*)?$|^lib(ssl|crypto)[\d.-]*$|^openssl-(libs|provider-[\w-]+)$/i],
  ["libressl", /^libressl/i],
  ["boringssl", /^boringssl/i],
  ["gnutls", /^(lib)?gnutls/i],
  ["nss", /^(mozilla-)?nss$|^libnss3|^(lib)?freebl/i],
  ["libgcrypt", /^libgcrypt/i],
  ["nettle", /^(lib)?nettle|^libhogweed/i],
  ["libsodium", /^libsodium/i],
  ["mbedtls", /^(lib)?mbed(tls|crypto|x509)/i],
  ["wolfssl", /^(lib)?wolfssl/i],
  ["leancrypto", /^(lib)?leancrypto/i],
  ["libxcrypt", /^libxcrypt|^libcrypt\d/i],
  ["libssh", /^libssh(\d|-|$)/i],
  ["libssh2", /^libssh2/i],
  ["openssh", /^openssh/i],
  ["gnupg", /^(gnupg|gpg2?|libksba|libassuan)$/i],
  ["kerberos", /^(krb5|libkrb5|heimdal)/i],
  ["p11-kit", /^(lib)?p11-kit/i],
  ["go-stdlib", /^stdlib$/],
  ["go-x-crypto", /^golang\.org\/x\/crypto$/],
  ["rustls", /^(rustls|ring|aws-lc-rs|aws-lc-sys)$/],
  ["bouncycastle", /^(bc(prov|pkix|fips|util)|bcprov-jdk)/i],
  ["python-cryptography", /^(cryptography|pycryptodome|pycryptodomex|pynacl|pyopenssl)$/i],
  ["php-crypto", /^(php\d*-(openssl|sodium)|phpseclib\/phpseclib|paragonie\/(sodium_compat|halite)|defuse\/php-encryption)$/i],
  ["jwt", /^(firebase\/php-jwt|lcobucci\/jwt|web-token\/[\w-]+|jsonwebtoken|jose|github\.com\/golang-jwt\/jwt(\/v\d)?)$/i],
  ["node-crypto", /^(node-forge|crypto-js|bcrypt|bcryptjs|tweetnacl|@noble\/(curves|hashes))$/i],
];

export function cryptoFamily(name, purl = "") {
  // Go modules are listed by path; the stdlib entry is only the toolchain's.
  if (name === "stdlib" && !/^pkg:golang\//.test(purl)) return null;
  for (const [family, re] of CRYPTO_LIBRARIES) if (re.test(name)) return family;
  return null;
}

const abs = (p) => (String(p).startsWith("/") ? String(p) : `/${p}`);
const shortHash = (s) => createHash("sha256").update(s).digest("hex").slice(0, 16);

export function isTrustStore(path, extra = []) {
  return [...TRUST_STORES, ...extra].some((p) => (p.endsWith("/") ? path.startsWith(p) : path === p))
    || TRUST_STORE_PATTERNS.some((re) => re.test(path));
}

// A public key (DER SubjectPublicKeyInfo) -> an algorithm spec for cbom.mjs.
export function publicKeySpec(der) {
  const k = createPublicKey({ key: der, format: "der", type: "spki" });
  return keySpec(k.asymmetricKeyType, k.asymmetricKeyDetails);
}

function keySpec(type, d = {}) {
  if (type === "rsa" || type === "rsa-pss") return { name: "RSA", size: d.modulusLength };
  if (type === "ec") return { name: "ECDSA", curve: d.namedCurve };
  if (type === "ed25519") return { name: "EdDSA", curve: "Ed25519" };
  if (type === "ed448") return { name: "EdDSA", curve: "Ed448" };
  if (type === "x25519" || type === "x448") return { name: type.toUpperCase() };
  if (type === "dsa") return { name: "DSA", size: d.modulusLength };
  if (type === "dh") return { name: "DH" };
  const ml = String(type).match(/^ml-(kem|dsa)-(\d+)$/);
  if (ml) return { name: `ML-${ml[1].toUpperCase()}`, parameter: Number(ml[2]) };
  throw new Error(`unknown key type ${type}`);
}

// The scanner's name for a certificate signature -> an algorithm spec.
// The scanner's names for them changed with CBOMkit-theia 1.3.0 (CycloneDX
// 1.7): `SHA256-RSA` became `RSA-PKCS1-1.5-SHA-256`, `ECDSA-SHA256` became
// `ECDSA-SHA-256`. Both spellings mean the same scheme and give the same spec;
// cbom.mjs reads `SHA256` and `SHA-256` alike. Anything else is still refused.
export function signatureSpec(name) {
  let m = String(name).match(/^(SHA\d*|MD5|MD2)-RSA(PSS)?$/i);
  if (m) return { name: "RSA", hash: m[1], ...(m[2] && { scheme: "PSS" }) };
  m = String(name).match(/^RSA-PKCS1-1\.5-(SHA-?\d+|MD5|MD2)$/i);
  if (m) return { name: "RSA", hash: m[1] };
  m = String(name).match(/^RSA(?:SSA)?-PSS-(SHA-?\d+)$/i);
  if (m) return { name: "RSA", hash: m[1], scheme: "PSS" };
  m = String(name).match(/^ECDSA-(SHA-?\d+)$/i);
  if (m) return { name: "ECDSA", hash: m[1] };
  m = String(name).match(/^DSA-(SHA-?\d+)$/i);
  if (m) return { name: "DSA", hash: m[1] };
  if (/^(Ed25519|Ed448)$/i.test(name)) return { name: "EdDSA", curve: name };
  m = String(name).match(/^ML-DSA-(44|65|87)$/i);
  if (m) return { name: "ML-DSA", parameter: Number(m[1]) };
  throw new Error(`unknown signature algorithm ${name}`);
}

// --- Private keys: parse, do not match. -------------------------------------
const PEM_KEY = /-----BEGIN ((?:[A-Z0-9]+ )*)PRIVATE KEY-----\r?\n([\s\S]*?)-----END \1PRIVATE KEY-----/g;

function sshString(buf, off) {
  const n = buf.readUInt32BE(off);
  if (n > buf.length - off - 4) throw new Error("truncated");
  return [buf.subarray(off + 4, off + 4 + n), off + 4 + n];
}

// openssh-key-v1: magic, cipher, kdf, kdf options, key count, public key blob.
function openSshKey(b64) {
  const buf = Buffer.from(b64.replace(/\s+/g, ""), "base64");
  const magic = "openssh-key-v1\0";
  if (buf.subarray(0, magic.length).toString("latin1") !== magic) throw new Error("not openssh-key-v1");
  let off = magic.length;
  let cipher;
  [cipher, off] = sshString(buf, off);
  [, off] = sshString(buf, off); // kdf name
  [, off] = sshString(buf, off); // kdf options
  off += 4; // number of keys
  let pub;
  [pub, off] = sshString(buf, off);
  let type;
  let p = 0;
  [type, p] = sshString(pub, p);
  type = type.toString("latin1");
  const encrypted = cipher.toString("latin1") !== "none";
  if (type === "ssh-ed25519") return { spec: { name: "EdDSA", curve: "Ed25519" }, encrypted };
  if (type === "ssh-ed448") return { spec: { name: "EdDSA", curve: "Ed448" }, encrypted };
  if (type === "ssh-rsa") {
    [, p] = sshString(pub, p); // e
    const [n] = sshString(pub, p);
    const bits = (n[0] === 0 ? n.length - 1 : n.length) * 8;
    return { spec: { name: "RSA", size: bits }, encrypted };
  }
  const ec = type.match(/^ecdsa-sha2-nistp(256|384|521)$/);
  if (ec) return { spec: { name: "ECDSA", curve: `P-${ec[1]}` }, encrypted };
  if (type === "ssh-dss") return { spec: { name: "DSA" }, encrypted };
  throw new Error(`unknown OpenSSH key type ${type}`);
}

// Every PEM private-key block of one file -> { key | dropped } per block.
export function privateKeysIn(text) {
  const out = [];
  for (const m of text.matchAll(PEM_KEY)) {
    const label = m[1].trim();
    const body = m[2];
    try {
      if (label === "OPENSSH") {
        const k = openSshKey(body);
        out.push({ format: "OpenSSH", spec: k.spec, ...(k.encrypted && { encrypted: true }) });
      } else if (label === "ENCRYPTED") {
        // PKCS#8 EncryptedPrivateKeyInfo: a valid DER SEQUENCE, contents sealed.
        const der = Buffer.from(body.replace(/\s+/g, ""), "base64");
        if (der.length < 64 || der[0] !== 0x30) throw new Error("not DER");
        out.push({ format: "PKCS#8", spec: null, encrypted: true, unreadable: "encrypted PKCS#8" });
      } else if (/^Proc-Type:\s*4,ENCRYPTED/m.test(body)) {
        const name = { RSA: "RSA", EC: "ECDSA", DSA: "DSA" }[label];
        if (!name) throw new Error(`encrypted ${label} key`);
        out.push({ format: "PEM", spec: { name }, encrypted: true });
      } else {
        const k = createPrivateKey({ key: m[0], format: "pem" });
        out.push({ format: label ? `PEM ${label}` : "PKCS#8", spec: keySpec(k.asymmetricKeyType, k.asymmetricKeyDetails) });
      }
    } catch (e) {
      out.push({ dropped: `${label || "PKCS#8"} PRIVATE KEY block does not parse (${e.message.split("\n")[0]})` });
    }
  }
  return out;
}

// A certificate's public key and signature algorithm, as references to other
// components. CycloneDX 1.6 has a field for each (subjectPublicKeyRef,
// signatureAlgorithmRef); 1.7 lists them in relatedCryptographicAssets with a
// type, and CBOMkit-theia writes 1.7 from 1.3.0 on (`publicKey`, `algorithm`).
// Both are read: the scanner image is moved by a bot, and the form it writes
// is not ours to choose.
export function certificateRefs(cp) {
  const related = Array.isArray(cp.relatedCryptographicAssets) ? cp.relatedCryptographicAssets : [];
  const of = (...types) => related.find((r) => types.includes(r?.type))?.ref;
  return {
    publicKey: cp.subjectPublicKeyRef ?? of("publicKey", "public-key"),
    signature: cp.signatureAlgorithmRef ?? of("signatureAlgorithm", "signature-algorithm", "algorithm"),
  };
}

// --- The observations. -------------------------------------------------------
export function observations({ theia, sbom, filesDir, subject, timestamp, trustStores = [] }) {
  const log = [];
  const assets = [];
  const comps = theia?.components ?? [];
  if (!Array.isArray(comps)) throw new Error("--theia: not a CycloneDX document with components");
  const byRef = new Map(comps.map((c) => [c["bom-ref"], c]));
  const where = (c) => (c.evidence?.occurrences ?? []).map((o) => abs(o.location)).filter(Boolean);
  const errors = [];

  // Certificates, one asset each across files.
  const certs = new Map();
  const certKeys = new Set();
  for (const c of comps) {
    const cp = c.cryptoProperties?.certificateProperties;
    if (c.cryptoProperties?.assetType !== "certificate" || !cp) continue;
    const refs = certificateRefs(cp);
    const keyComp = byRef.get(refs.publicKey);
    const sigComp = byRef.get(refs.signature);
    const spki = keyComp?.cryptoProperties?.relatedCryptoMaterialProperties?.value;
    if (keyComp) certKeys.add(keyComp["bom-ref"]);
    const name = cp.subjectName || c.name;
    if (!spki) { errors.push(`certificate ${name}: no public key value from the scanner`); continue; }
    let publicKey, signature;
    try {
      publicKey = publicKeySpec(Buffer.from(spki, "base64"));
      signature = signatureSpec(sigComp?.name);
    } catch (e) {
      errors.push(`certificate ${name} at ${where(c).join(", ")}: ${e.message}`);
      continue;
    }
    const key = [cp.subjectName, cp.issuerName, cp.notValidBefore, cp.notValidAfter, spki].join("\n");
    const id = `cert/${shortHash(key)}`;
    if (!certs.has(id)) {
      certs.set(id, { id, type: "certificate", evidence: "observed", locations: [], subject: cp.subjectName, issuer: cp.issuerName,
        ...(cp.notValidBefore && { notBefore: cp.notValidBefore }), ...(cp.notValidAfter && { notAfter: cp.notValidAfter }),
        publicKey, signature, spkiSha256: createHash("sha256").update(Buffer.from(spki, "base64")).digest("hex") });
    }
    certs.get(id).locations.push(...where(c));
  }
  for (const a of certs.values()) {
    a.locations = [...new Set(a.locations)].sort();
    const anchor = a.locations.every((l) => isTrustStore(l, trustStores));
    a.properties = [
      { name: `${P}:trust-anchor`, value: String(anchor) },
      { name: `${P}:spki-sha256`, value: a.spkiSha256 },
    ];
    delete a.spkiSha256;
    assets.push(a);
  }

  // Private keys: candidate files from the scanner's hits and from --files.
  const hits = new Set();
  for (const c of comps) {
    const t = c.cryptoProperties?.relatedCryptoMaterialProperties?.type;
    if (t === "private-key") for (const l of where(c)) hits.add(l);
  }
  const keyFiles = new Set(hits);
  const walk = (dir, rel = "") => {
    for (const e of readdirSafe(join(dir, rel))) {
      const r = `${rel}/${e.name}`;
      if (e.isDirectory()) walk(dir, r);
      else if (e.isFile()) keyFiles.add(r);
    }
  };
  if (filesDir) walk(filesDir);
  const privateLocations = new Set();
  const keys = new Map();
  for (const path of [...keyFiles].sort()) {
    const file = filesDir ? join(filesDir, path) : null;
    if (!file || !existsSync(file) || !statSync(file).isFile()) {
      log.push(`unverified -- ${path}: the scanner reports a private key; the file was not provided, so nothing is listed`);
      continue;
    }
    const found = privateKeysIn(readFileSync(file).toString("latin1"));
    if (!found.length) {
      if (hits.has(path)) log.push(`dropped -- ${path}: the scanner's private-key hit, but no PEM private-key block in the file`);
      continue;
    }
    found.forEach((k, i) => {
      if (k.dropped) { log.push(`dropped -- ${path}: ${k.dropped}`); return; }
      privateLocations.add(path);
      const id = `key/${shortHash(`${path}#${i}`)}`;
      keys.set(id, {
        id, type: "key", evidence: "observed", keyType: "private-key", location: path,
        name: `private key in ${path}`,
        algorithm: k.spec, ...(k.unreadable && { unreadable: k.unreadable }),
        properties: [
          { name: `${P}:key-format`, value: k.format },
          { name: `${P}:encrypted`, value: String(Boolean(k.encrypted)) },
        ],
      });
      if (k.spec && !k.spec.size && k.spec.name === "RSA") log.push(`note -- ${path}: RSA key, size unreadable (encrypted)`);
    });
  }
  for (const k of keys.values()) assets.push(k);

  // Public keys on their own (not a certificate's, not beside a private key).
  const pubs = new Map();
  for (const c of comps) {
    const rc = c.cryptoProperties?.relatedCryptoMaterialProperties;
    if (rc?.type !== "public-key" || certKeys.has(c["bom-ref"]) || !rc.value) continue;
    const locs = where(c).filter((l) => !privateLocations.has(l));
    if (!locs.length) continue;
    let spec;
    try {
      spec = publicKeySpec(Buffer.from(rc.value, "base64"));
    } catch (e) {
      errors.push(`public key at ${locs.join(", ")}: ${e.message}`);
      continue;
    }
    const id = `pub/${shortHash(rc.value)}`;
    if (!pubs.has(id)) pubs.set(id, { id, type: "key", evidence: "observed", keyType: "public-key", name: `public key ${spec.name}`, locations: [], algorithm: spec });
    pubs.get(id).locations.push(...locs);
  }
  for (const a of pubs.values()) { a.locations = [...new Set(a.locations)].sort(); assets.push(a); }

  // Crypto libraries from the SBOM.
  const libs = new Map();
  for (const c of sbom?.components ?? []) {
    const family = cryptoFamily(c.name, c.purl);
    if (!family) continue;
    const id = `lib/${c.name}@${c.version ?? ""}`;
    const locs = [
      ...(c.evidence?.occurrences ?? []).map((o) => o.location),
      ...(c.properties ?? []).filter((p) => /^syft:location:\d+:path$/.test(p.name)).map((p) => p.value),
    ].filter(Boolean).map(abs);
    if (!libs.has(id)) libs.set(id, { id, type: "library", evidence: "observed", name: c.name, ...(c.version && { version: c.version }), ...(c.purl && { purl: c.purl }), family, locations: [] });
    libs.get(id).locations.push(...locs);
  }
  for (const a of libs.values()) {
    a.locations = a.locations.length ? [...new Set(a.locations)].sort() : [subject];
    assets.push(a);
  }

  for (const c of comps) {
    if (c.cryptoProperties?.relatedCryptoMaterialProperties?.type === "key") log.push(`not a cryptographic key -- ${where(c).join(", ")}: ${c.name} (secret scanning, not this BOM)`);
  }
  if (errors.length) throw new Error(errors.join("\n"));
  if (!assets.length) throw new Error("no certificate, key or crypto library found: nothing to write");
  assets.sort((x, y) => x.id.localeCompare(y.id));
  const count = (f) => assets.filter(f).length;
  return {
    log,
    input: {
      timestamp,
      component: { type: "container", name: subject.replace(/@sha256:.*$/, ""), ...(subject.includes("@") && { version: subject.split("@")[1] }) },
      properties: [
        { name: `${P}:subject`, value: subject },
        { name: `${P}:certificates`, value: String(count((a) => a.type === "certificate")) },
        { name: `${P}:trust-anchors`, value: String(count((a) => a.type === "certificate" && a.properties[0].value === "true")) },
        { name: `${P}:private-keys`, value: String(count((a) => a.keyType === "private-key")) },
        { name: `${P}:crypto-libraries`, value: String(count((a) => a.type === "library")) },
      ],
      assets,
    },
  };
}

function readdirSafe(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("/cbom-image.mjs")) {
  const args = process.argv.slice(2);
  const opt = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
  const many = (n) => args.flatMap((a, i) => (a === n ? [args[i + 1]] : []));
  const theiaFile = opt("--theia");
  const subject = opt("--subject");
  if (!theiaFile || !subject) {
    console.error("usage: cbom-image.mjs --theia theia.json --subject image@sha256:... [--sbom sbom.json] [--files DIR] [--timestamp ...Z] [--trust-store PREFIX]");
    process.exit(2);
  }
  const timestamp = opt("--timestamp") ?? new Date().toISOString().replace(/\.\d+Z$/, "Z");
  try {
    const read = (f) => JSON.parse(readFileSync(f, "utf8"));
    const { log, input } = observations({
      theia: read(theiaFile), sbom: opt("--sbom") ? read(opt("--sbom")) : undefined,
      filesDir: opt("--files"), subject, timestamp, trustStores: many("--trust-store"),
    });
    for (const l of log) console.error(`cbom-image: ${l}`);
    const pk = input.assets.filter((a) => a.keyType === "private-key");
    for (const k of pk) console.error(`cbom-image: PRIVATE KEY -- ${k.location}: ${k.algorithm ? JSON.stringify(k.algorithm) : k.unreadable}`);
    console.error(`cbom-image: ${input.properties.slice(1).map((p) => `${p.name.split(":")[1]} ${p.value}`).join(", ")}`);
    process.stdout.write(JSON.stringify(input, null, 2) + "\n");
  } catch (e) {
    console.error(`cbom-image: ${e.message.split("\n").join("\ncbom-image: ")}`);
    process.exit(1);
  }
}
