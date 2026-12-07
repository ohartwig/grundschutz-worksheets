#!/usr/bin/env node
// Write a cryptographic bill of materials (CBOM) as CycloneDX 1.6: which
// algorithms, keys, certificates and protocols a system uses, each with its
// NIST quantum security level and the place it was found.
//
// The input is a list of observations a check has already made -- a TLS
// handshake, a key's metadata, a JSON Web Key Set, a DNSKEY record -- in one
// small normalised form. This tool knows nothing about how they were made or
// which system they come from. It names the algorithms behind every asset,
// looks up their security levels in one table (below), and writes the BOM.
// An algorithm the table does not know is an error, not an asset without a
// level: a CBOM is read for exactly that level, and a gap in it would read as
// "nothing to migrate".
//
// Observed and declared are kept apart. An asset a check saw is "observed";
// one that only configuration states (a key type in a config file, the
// algorithms a relying party offers) is "declared", and carries that as the
// property grundschutz-worksheets:evidence. A CBOM never says that a declared
// asset runs. An algorithm that only declared assets use is a component of its
// own under crypto/declared/algorithm/, apart from the observed one of the
// same name under crypto/algorithm/.
//
// Input (JSON):
//   {
//     "timestamp": "2026-12-06T03:00:00Z",
//     "component": { "name": "Example platform", "version": "2026-12-06" },   optional
//     "assets": [
//       { "id": "tls/example.org", "type": "protocol", "evidence": "observed",
//         "location": "https://example.org:443", "context": "default client",   optional
//         "protocol": "tls", "version": "1.3",
//         "cipherSuites": ["TLS_AES_256_GCM_SHA384"], "groups": ["X25519MLKEM768"],
//         "certificate": "cert/example.org" },                                    optional: id of a certificate asset
//       { "id": "cert/example.org", "type": "certificate", "evidence": "observed",
//         "location": "https://example.org:443",
//         "subject": "CN=example.org", "issuer": "CN=Example CA",
//         "notBefore": "2026-12-01T00:00:00Z", "notAfter": "2027-03-01T00:00:00Z",
//         "publicKey": { "name": "ECDSA", "curve": "P-384" },
//         "signature": { "name": "ECDSA", "hash": "SHA-384" } },
//       { "id": "kms/key-1", "type": "key", "evidence": "observed",
//         "location": "aws-kms:eu-central-1", "keyType": "private-key",          public-key | private-key | secret-key
//         "algorithm": { "name": "RSA", "size": 4096 }, "usage": ["sign", "verify"],
//         "state": "active", "created": "2026-01-01T00:00:00Z" },               optional
//       { "id": "key/sealed", "type": "key", "evidence": "observed",
//         "location": "/srv/app/sealed.key", "keyType": "private-key",
//         "algorithm": null, "unreadable": "encrypted PKCS#8" },                 algorithm hidden: say why
//       { "id": "lib/openssl", "type": "library", "evidence": "observed",
//         "locations": ["/usr/lib64/libssl.so.3"], "name": "openssl", "version": "3.5.3",
//         "purl": "pkg:rpm/opensuse/openssl@3.5.3", "family": "openssl" },        purl, family optional
//       { "id": "webauthn/rp", "type": "algorithm", "evidence": "declared",
//         "location": "config/webauthn.yaml", "algorithm": { "name": "EdDSA", "curve": "Ed25519" },
//         "usage": ["verify"] }
//     ]
//   }
// Every asset may carry "properties": [{ "name": "...", "value": "..." }],
// passed through as they are (use a namespace of your own in the name).
// "locations" (a list) may stand in for "location" where the same asset was
// found in several places -- one certificate in three trust-store files.
// A key whose algorithm cannot be read (an encrypted private key) is listed
// with "algorithm": null and "unreadable" saying why; it carries no level,
// and nothing else may leave out its algorithm.
// A "library" is software that implements cryptography (a crypto library a
// package inventory lists). It is a CycloneDX library component, not a
// cryptographic asset, and carries no level: it says the code is there, not
// which of its algorithms anything uses.
// The top-level "component" may name its CycloneDX "type" (default
// "platform"; "container" for an image), and "properties" are copied into
// metadata.properties after the counts.
//
// Algorithms ("algorithm", "publicKey", "signature"):
//   RSA        size; hash for a signature scheme (RSA-SHA256), scheme PSS
//   ECDSA      curve P-256 | P-384 | P-521 (or secp256r1 ...), hash
//   ECDH       curve, or a group name; EdDSA curve Ed25519 | Ed448
//   DSA        size (strength as for RSA of the same modulus)
//   AES        size 128 | 192 | 256, mode GCM | CCM | CBC | ...
//   ChaCha20-Poly1305, SHA-1, SHA-256, SHA-384, SHA-512, SHA3-*
//   HMAC       hash
//   ML-KEM     parameter 512 | 768 | 1024; ML-DSA 44 | 65 | 87
//   X25519, X448, X25519MLKEM768, SecP256r1MLKEM768, SecP384r1MLKEM1024
// TLS cipher suites in IANA (TLS_AES_256_GCM_SHA384,
// TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256) or OpenSSL form
// (ECDHE-ECDSA-AES128-GCM-SHA256) are split into their algorithms.
//
// Levels. nistQuantumSecurityLevel is NIST's post-quantum security category
// (1: AES-128 key search, 2: SHA-256 collision, 3: AES-192, 4: SHA-384,
// 5: AES-256); 0 where none is met, which is every algorithm that rests on
// factoring or discrete logarithms. A hybrid has the level of its strongest
// part. classicalSecurityLevel is the strength in bits against a classical
// attacker, from NIST SP 800-57 Part 1, Table 2 -- for RSA the largest
// tabulated modulus not above the key's, so RSA-4096 counts as 128.
// Algorithms carry the level in algorithmProperties, where CycloneDX has it;
// every other asset carries the lowest level of the algorithms it uses as the
// property grundschutz-worksheets:nistQuantumSecurityLevel, so a reader of one
// certificate or one key sees its level without following references.
//
//   node cbom.mjs observations.json > cbom.json && node validate.mjs cbom.json
//   node cbom.mjs observations.json --inventory > inventory.json
//
// --inventory writes the assets in the inventory form ssp.mjs reads
// ("inventory" in its system file), so the security plan lists the
// cryptographic assets next to whatever else it inventories.
//
// Deterministic: the same input gives the same bytes. The serial number
// derives from the timestamp and the content, so two runs differ in it.
//
// No dependencies. Node 24 (LTS) or later.

import { readFileSync } from "node:fs";
import { sha256, uuid5 as uuid5From } from "./lib/oscal.mjs";

const UUID_NS = "3b9f6c1e-2d47-4e8a-9c05-7f1e8d2a6b43";
const P = "grundschutz-worksheets";

// --- The table: what each algorithm is and how strong. ---------------------
const CURVES = {
  "P-256": { curve: "secp256r1", short: "P256", classical: 128 },
  "P-384": { curve: "secp384r1", short: "P384", classical: 192 },
  "P-521": { curve: "secp521r1", short: "P521", classical: 256 },
  secp256k1: { curve: "secp256k1", short: "secp256k1", classical: 128 },
  Ed25519: { curve: "Curve25519", short: "Ed25519", classical: 128 },
  Ed448: { curve: "Curve448", short: "Ed448", classical: 224 },
  X25519: { curve: "Curve25519", short: "X25519", classical: 128 },
  X448: { curve: "Curve448", short: "X448", classical: 224 },
};
const CURVE_ALIASES = {
  secp256r1: "P-256", prime256v1: "P-256", "nistp256": "P-256", p256: "P-256",
  secp384r1: "P-384", "nistp384": "P-384", p384: "P-384",
  secp521r1: "P-521", "nistp521": "P-521", p521: "P-521",
  ed25519: "Ed25519", ed448: "Ed448", x25519: "X25519", x448: "X448", secp256k1: "secp256k1",
};
// NIST SP 800-57 Part 1 Rev. 5, Table 2: modulus bits -> security strength.
const RSA_STRENGTH = [[15360, 256], [7680, 192], [3072, 128], [2048, 112], [1024, 80]];
const HASHES = {
  "SHA-1": { classical: 80, quantum: 0 },
  "SHA-224": { classical: 112, quantum: 1 },
  "SHA-256": { classical: 128, quantum: 2 },
  "SHA-384": { classical: 192, quantum: 4 },
  "SHA-512": { classical: 256, quantum: 5 },
  "SHA3-256": { classical: 128, quantum: 2 },
  "SHA3-384": { classical: 192, quantum: 4 },
  "SHA3-512": { classical: 256, quantum: 5 },
};
const AES = { 128: 1, 192: 3, 256: 5 };
const ML_KEM = { 512: [1, 128], 768: [3, 192], 1024: [5, 256] };
const ML_DSA = { 44: [2, 128], 65: [3, 192], 87: [5, 256] };
// Hybrid key exchange groups (draft-ietf-tls-ecdhe-mlkem): classical part, PQ part.
const HYBRIDS = {
  X25519MLKEM768: { curve: "Curve25519", parameter: "768", classical: 128, quantum: 3 },
  SecP256r1MLKEM768: { curve: "secp256r1", parameter: "768", classical: 128, quantum: 3 },
  SecP384r1MLKEM1024: { curve: "secp384r1", parameter: "1024", classical: 192, quantum: 5 },
};
const MODES = { GCM: "gcm", CCM: "ccm", CBC: "cbc", CTR: "ctr", CFB: "cfb", OFB: "ofb", ECB: "ecb" };

const hashName = (h) => {
  if (!h) return "";
  const m = String(h).toUpperCase().match(/^SHA(3)?-?(1|224|256|384|512)?$/);
  if (!m) throw new Error(`unknown hash ${h}`);
  const [, three, bits] = m;
  const u = three ? `SHA3-${bits ?? ""}` : !bits || bits === "1" ? "SHA-1" : `SHA-${bits}`;
  if (!HASHES[u]) throw new Error(`unknown hash ${h}`);
  return u;
};
const curveOf = (c) => {
  const k = CURVES[c] ? c : CURVE_ALIASES[String(c ?? "").toLowerCase()];
  if (!k) throw new Error(`unknown curve ${c}`);
  return k;
};

// One algorithm spec -> its canonical name and algorithmProperties (without
// cryptoFunctions, which the assets that use it add).
export function algorithm(spec) {
  const name = String(spec?.name ?? "");
  const up = name.toUpperCase();
  if (HYBRIDS[name]) {
    const h = HYBRIDS[name];
    return { name, props: { primitive: "kem", parameterSetIdentifier: h.parameter, curve: h.curve, classicalSecurityLevel: h.classical, nistQuantumSecurityLevel: h.quantum } };
  }
  if (up === "RSA") {
    const hash = hashName(spec.hash);
    const size = spec.size === undefined ? undefined : Number(spec.size);
    if (size !== undefined && !(Number.isInteger(size) && size > 0)) throw new Error(`RSA: size must be a positive integer, got ${spec.size}`);
    // Without size and hash: RSA as a cipher suite names it, key size unknown.
    const pss = /PSS/i.test(spec.scheme ?? "");
    // Encryption (key transport) and signature are different schemes on the
    // same key type; their names keep them apart in the BOM.
    const n = spec.encrypt ? ["RSAES-PKCS1-v1_5", size].filter(Boolean).join("-")
      : ["RSA" + (pss ? "SSA-PSS" : ""), size, hash.replace("-", "")].filter(Boolean).join("-");
    const classical = size ? (RSA_STRENGTH.find(([b]) => size >= b)?.[1] ?? 0) : undefined;
    return {
      name: n,
      props: {
        primitive: spec.encrypt ? "pke" : "signature",
        ...(size && { parameterSetIdentifier: String(size) }),
        ...(((!pss && hash) || spec.encrypt) && { padding: "pkcs1v15" }),
        ...(classical !== undefined && { classicalSecurityLevel: classical }),
        nistQuantumSecurityLevel: 0,
      },
    };
  }
  if (up === "ECDSA" || up === "EC" || up === "ECDH" || up === "EDDSA" || CURVES[name] || CURVE_ALIASES[name.toLowerCase()]) {
    // A bare curve name: X25519 and X448 are key agreement, Ed25519/Ed448 signatures.
    const bare = !["ECDSA", "EC", "ECDH", "EDDSA"].includes(up);
    const c = spec.curve || bare ? curveOf(bare ? name : spec.curve) : null;
    const hash = hashName(spec.hash);
    const agree = up === "ECDH" || (bare && c.startsWith("X"));
    const edwards = c && c.startsWith("Ed");
    if (up === "EDDSA" && !edwards) throw new Error(`EdDSA needs curve Ed25519 or Ed448, got ${spec.curve}`);
    const n = edwards ? c : agree ? (c ? (c.startsWith("X") ? c : `ECDH-${CURVES[c].short}`) : "ECDH")
      : ["ECDSA", c && CURVES[c].short, hash.replace("-", "")].filter(Boolean).join("-");
    return {
      name: n,
      props: {
        primitive: agree ? "key-agree" : "signature",
        ...(c && { curve: CURVES[c].curve }),
        ...(c && { classicalSecurityLevel: CURVES[c].classical }),
        nistQuantumSecurityLevel: 0,
      },
    };
  }
  if (up === "AES") {
    const size = Number(spec.size);
    if (!AES[size]) throw new Error(`AES: size must be 128, 192 or 256, got ${spec.size}`);
    const mode = spec.mode ? MODES[String(spec.mode).toUpperCase()] : undefined;
    if (spec.mode && !mode) throw new Error(`AES: unknown mode ${spec.mode}`);
    return {
      name: ["AES", size, mode?.toUpperCase()].filter(Boolean).join("-"),
      props: {
        primitive: mode === "gcm" || mode === "ccm" ? "ae" : "block-cipher",
        parameterSetIdentifier: String(size),
        ...(mode && { mode }),
        classicalSecurityLevel: size,
        nistQuantumSecurityLevel: AES[size],
      },
    };
  }
  if (up === "CHACHA20-POLY1305" || up === "CHACHA20POLY1305") {
    return { name: "ChaCha20-Poly1305", props: { primitive: "ae", parameterSetIdentifier: "256", classicalSecurityLevel: 256, nistQuantumSecurityLevel: 5 } };
  }
  if (up === "HMAC") {
    const hash = hashName(spec.hash);
    if (!hash) throw new Error("HMAC needs its hash");
    // The key is as long as the output here (KMS HMAC_256 and the like); a
    // quantum attacker halves a key search, so 256 bits and more are category 5.
    const bits = HASHES[hash].classical * 2;
    return { name: `HMAC-${hash.replace("-", "")}`, props: { primitive: "mac", classicalSecurityLevel: Math.min(bits, 256), nistQuantumSecurityLevel: bits >= 256 ? 5 : bits >= 192 ? 3 : bits >= 128 ? 1 : 0 } };
  }
  if (up === "ML-KEM" || up === "MLKEM") {
    const lv = ML_KEM[Number(spec.parameter)];
    if (!lv) throw new Error(`ML-KEM: parameter must be 512, 768 or 1024, got ${spec.parameter}`);
    return { name: `ML-KEM-${spec.parameter}`, props: { primitive: "kem", parameterSetIdentifier: String(spec.parameter), classicalSecurityLevel: lv[1], nistQuantumSecurityLevel: lv[0] } };
  }
  if (up === "ML-DSA" || up === "MLDSA") {
    const lv = ML_DSA[Number(spec.parameter)];
    if (!lv) throw new Error(`ML-DSA: parameter must be 44, 65 or 87, got ${spec.parameter}`);
    return { name: `ML-DSA-${spec.parameter}`, props: { primitive: "signature", parameterSetIdentifier: String(spec.parameter), classicalSecurityLevel: lv[1], nistQuantumSecurityLevel: lv[0] } };
  }
  if (up === "DSA") {
    const size = spec.size === undefined ? undefined : Number(spec.size);
    if (size !== undefined && !(Number.isInteger(size) && size > 0)) throw new Error(`DSA: size must be a positive integer, got ${spec.size}`);
    const hash = hashName(spec.hash);
    return {
      name: ["DSA", size, hash.replace("-", "")].filter(Boolean).join("-"),
      props: {
        primitive: "signature",
        ...(size && { parameterSetIdentifier: String(size) }),
        ...(size && { classicalSecurityLevel: RSA_STRENGTH.find(([b]) => size >= b)?.[1] ?? 0 }),
        nistQuantumSecurityLevel: 0,
      },
    };
  }
  if (up === "DH" || up === "FFDH") return { name: "DH", props: { primitive: "key-agree", nistQuantumSecurityLevel: 0 } };
  try {
    const h = hashName(name);
    if (h) return { name: h, props: { primitive: "hash", classicalSecurityLevel: HASHES[h].classical, nistQuantumSecurityLevel: HASHES[h].quantum } };
  } catch {
    // falls through to the error below
  }
  throw new Error(`unknown algorithm ${JSON.stringify(spec)}`);
}

// A TLS cipher suite -> the algorithm specs it consists of.
export function cipherSuite(suite) {
  const s = String(suite);
  const tls13 = s.match(/^TLS_(AES_128_GCM|AES_256_GCM|AES_128_CCM|AES_128_CCM_8|CHACHA20_POLY1305)_(SHA256|SHA384)$/);
  const bulk = (cipher) => {
    if (/^CHACHA20[_-]POLY1305$/.test(cipher)) return { name: "ChaCha20-Poly1305" };
    const m = cipher.match(/^AES[_-]?(128|256)(?:[_-](GCM|CCM|CBC))?(?:[_-]8)?$/);
    if (!m) return null;
    return { name: "AES", size: Number(m[1]), mode: m[2] || "CBC" };
  };
  if (tls13) return [bulk(tls13[1]), { name: hashName(tls13[2]) }];
  // IANA: TLS_<kx>_<auth>_WITH_<cipher>_<mac>; OpenSSL: <kx>-<auth>-<cipher>-<mac>.
  let kx, auth, cipher, mac;
  const iana = s.match(/^TLS_(?:(ECDHE|DHE|RSA)_)?(?:(ECDSA|RSA)_)?WITH_(.+)_(SHA|SHA256|SHA384)$/);
  if (iana) [, kx, auth, cipher, mac] = iana;
  else {
    const o = s.match(/^(?:(ECDHE|DHE)-)?(?:(ECDSA|RSA)-)?(AES128|AES256|CHACHA20)(?:-(GCM|CCM|POLY1305))?(?:-(SHA|SHA256|SHA384))?$/);
    if (!o) throw new Error(`unknown cipher suite ${suite}`);
    [, kx, auth] = o;
    cipher = o[3] + (o[4] ? `-${o[4]}` : "");
    // ECDHE-ECDSA-CHACHA20-POLY1305 names no hash: its PRF is SHA-256.
    mac = o[5] ?? "SHA256";
    // OpenSSL names RSA key transport by leaving the key exchange out (AES128-SHA).
    if (!kx && !auth) kx = "RSA";
  }
  const b = bulk(cipher);
  if (!b) throw new Error(`unknown cipher suite ${suite}`);
  const out = [b, { name: hashName(mac) }];
  if (kx === "ECDHE") out.push({ name: "ECDH" });
  if (kx === "DHE") out.push({ name: "DH" });
  // RSA key transport: no forward secrecy, and the reason such suites are named.
  if (kx === "RSA" && !auth) out.push({ name: "RSA", encrypt: true });
  if (auth === "ECDSA") out.push({ name: "ECDSA" });
  if (auth === "RSA") out.push({ name: "RSA" });
  return out;
}

// A TLS group name -> an algorithm spec.
export const group = (g) => {
  if (HYBRIDS[g]) return { name: g };
  const k = CURVE_ALIASES[String(g).toLowerCase()] || (CURVES[g] ? g : null);
  if (k?.startsWith("X")) return { name: k };
  if (k) return { name: "ECDH", curve: k };
  const m = String(g).match(/^(?:MLKEM|ML-KEM-?)(512|768|1024)$/i);
  if (m) return { name: "ML-KEM", parameter: m[1] };
  if (/^ffdhe\d+$/i.test(g)) return { name: "DH" };
  throw new Error(`unknown group ${g}`);
};

// --- The BOM. ----------------------------------------------------------------
export function buildCbom(input) {
  const uuid5 = uuid5From(UUID_NS);
  if (Number.isNaN(Date.parse(input?.timestamp ?? "")) || !/Z$/.test(input.timestamp)) throw new Error("timestamp must be an ISO date-time in UTC (…Z)");
  const assets = input.assets ?? [];
  if (!Array.isArray(assets) || !assets.length) throw new Error("no assets: a CBOM of nothing says nothing");
  const errors = [];
  const ids = new Set();
  for (const a of assets) {
    if (!a.id || typeof a.id !== "string") errors.push(`an asset without an id: ${JSON.stringify(a).slice(0, 120)}`);
    else if (ids.has(a.id)) errors.push(`${a.id}: listed twice`);
    ids.add(a.id);
    if (!["protocol", "certificate", "key", "algorithm", "library"].includes(a.type)) errors.push(`${a.id}: type must be protocol, certificate, key, algorithm or library`);
    if (!["observed", "declared"].includes(a.evidence)) errors.push(`${a.id}: evidence must be observed or declared`);
    if (a.locations !== undefined && (!Array.isArray(a.locations) || !a.locations.length || a.locations.some((l) => !l || typeof l !== "string"))) errors.push(`${a.id}: locations must be a non-empty list of places`);
    else if (!a.location && !a.locations) errors.push(`${a.id}: no location -- where was it found?`);
    if (a.algorithm === null && (a.type !== "key" || !a.unreadable)) errors.push(`${a.id}: only a key may leave out its algorithm, and only with "unreadable" saying why`);
    if (a.type === "library" && !a.name) errors.push(`${a.id}: a library needs its name`);
  }
  if (errors.length) throw new Error(errors.join("\n"));

  // One component per algorithm and kind of evidence: an algorithm that is
  // both observed and only declared somewhere appears twice, so a declared
  // use never hides inside an observed component (or the other way round).
  const algorithms = new Map(); // bom-ref -> { name, props, functions:Set, locations:Map(location -> context), evidence }
  const ref = (kind, id) => `crypto/${kind}/${id}`;
  const places = (a) => [...new Set(a.locations ?? [a.location])].sort();
  const use = (spec, a, functions = []) => {
    let alg;
    try {
      alg = algorithm(spec);
    } catch (e) {
      errors.push(`${a.id}: ${e.message}`);
      return null;
    }
    const r = a.evidence === "observed" ? ref("algorithm", alg.name) : ref("declared/algorithm", alg.name);
    if (!algorithms.has(r)) algorithms.set(r, { name: alg.name, props: alg.props, functions: new Set(), locations: new Map(), evidence: a.evidence });
    const entry = algorithms.get(r);
    for (const f of functions) entry.functions.add(f);
    for (const l of places(a)) entry.locations.set(l, entry.locations.get(l) ?? a.context ?? "");
    return r;
  };
  const levelOf = (refs) => {
    const lv = refs.filter(Boolean).map((r) => algorithms.get(r)?.props.nistQuantumSecurityLevel);
    return lv.length && lv.every((x) => x !== undefined) ? Math.min(...lv) : undefined;
  };
  const occurrence = (a) => ({ evidence: { occurrences: places(a).map((location) => ({ location, ...(a.context && { additionalContext: a.context }) })) } });
  const props = (a, level) => [
    { name: `${P}:evidence`, value: a.evidence },
    ...(level !== undefined ? [{ name: `${P}:nistQuantumSecurityLevel`, value: String(level) }] : []),
    ...(a.properties ?? []).map((p) => ({ name: String(p.name), value: String(p.value) })),
  ];

  const components = [];
  const certificates = new Map(assets.filter((a) => a.type === "certificate").map((a) => [a.id, a]));
  for (const a of assets) {
    if (a.type === "algorithm") {
      // Declared or observed on its own: the algorithm component carries it;
      // what the asset adds is the place and the functions.
      use(a.algorithm, a, a.usage ?? []);
      continue;
    }
    if (a.type === "key") {
      const usage = a.usage ?? [];
      const algRef = a.algorithm === null ? null : use(a.algorithm, a, usage);
      if (!["public-key", "private-key", "secret-key", "key"].includes(a.keyType ?? "key")) errors.push(`${a.id}: keyType must be public-key, private-key, secret-key or key`);
      const size = a.algorithm?.size;
      components.push({
        type: "cryptographic-asset",
        "bom-ref": ref("key", a.id),
        name: a.name || a.id,
        cryptoProperties: {
          assetType: "related-crypto-material",
          relatedCryptoMaterialProperties: {
            type: a.keyType ?? "key",
            id: a.keyId ?? a.id,
            ...(a.state && { state: a.state }),
            ...(algRef && { algorithmRef: algRef }),
            ...(a.created && { creationDate: a.created }),
            ...(a.expires && { expirationDate: a.expires }),
            ...(size && { size: Number(size) }),
          },
        },
        properties: [...props(a, algRef ? levelOf([algRef]) : undefined),
          ...(a.algorithm === null ? [{ name: `${P}:algorithm-unreadable`, value: String(a.unreadable) }] : [])],
        ...occurrence(a),
      });
      continue;
    }
    if (a.type === "library") {
      components.push({
        type: "library",
        "bom-ref": ref("library", a.id),
        name: String(a.name),
        ...(a.version && { version: String(a.version) }),
        ...(a.purl && { purl: String(a.purl) }),
        properties: [...props(a, undefined), ...(a.family ? [{ name: `${P}:crypto-library`, value: String(a.family) }] : [])],
        ...occurrence(a),
      });
      continue;
    }
    if (a.type === "certificate") {
      const keyAlg = use(a.publicKey, a, ["verify"]);
      const sigAlg = use(a.signature, a, ["verify"]);
      const keyRef = ref("key", `${a.id}#public-key`);
      components.push({
        type: "cryptographic-asset",
        "bom-ref": keyRef,
        name: `public key of ${a.subject || a.id}`,
        cryptoProperties: {
          assetType: "related-crypto-material",
          relatedCryptoMaterialProperties: {
            type: "public-key",
            id: `${a.id}#public-key`,
            ...(keyAlg && { algorithmRef: keyAlg }),
            ...(a.publicKey?.size && { size: Number(a.publicKey.size) }),
          },
        },
        properties: props(a, levelOf([keyAlg])),
        ...occurrence(a),
      });
      components.push({
        type: "cryptographic-asset",
        "bom-ref": ref("certificate", a.id),
        name: a.subject || a.id,
        cryptoProperties: {
          assetType: "certificate",
          certificateProperties: {
            ...(a.subject && { subjectName: a.subject }),
            ...(a.issuer && { issuerName: a.issuer }),
            ...(a.notBefore && { notValidBefore: a.notBefore }),
            ...(a.notAfter && { notValidAfter: a.notAfter }),
            ...(sigAlg && { signatureAlgorithmRef: sigAlg }),
            subjectPublicKeyRef: keyRef,
            certificateFormat: a.format || "X.509",
          },
        },
        properties: props(a, levelOf([keyAlg, sigAlg])),
        ...occurrence(a),
      });
      continue;
    }
    // protocol
    if (!["tls", "ssh", "ipsec", "ike", "sstp", "wpa", "other"].includes(a.protocol)) errors.push(`${a.id}: protocol must be tls, ssh, ipsec, ike, sstp, wpa or other`);
    const suites = [];
    const refs = [];
    for (const name of a.cipherSuites ?? []) {
      let parts = [];
      try {
        parts = a.protocol === "tls" ? cipherSuite(name) : [];
      } catch (e) {
        errors.push(`${a.id}: ${e.message}`);
      }
      const algs = [...new Set(parts.map((p) => use(p, a, [])).filter(Boolean))].sort();
      suites.push({ name, ...(algs.length && { algorithms: algs }) });
      refs.push(...algs);
    }
    const groupRefs = [];
    for (const g of a.groups ?? []) {
      let spec;
      try {
        spec = group(g);
      } catch (e) {
        errors.push(`${a.id}: ${e.message}`);
        continue;
      }
      const r = use(spec, a, ["keyderive"]);
      if (r) groupRefs.push(r);
    }
    let certRef;
    if (a.certificate) {
      if (!certificates.has(a.certificate)) errors.push(`${a.id}: certificate ${a.certificate} is not an asset of this input`);
      else certRef = ref("certificate", a.certificate);
    }
    const cryptoRefs = [...new Set([...groupRefs, ...(certRef ? [certRef] : [])])].sort();
    components.push({
      type: "cryptographic-asset",
      "bom-ref": ref("protocol", a.id),
      name: `${a.protocol.toUpperCase()} ${a.version ?? ""}`.trim(),
      cryptoProperties: {
        assetType: "protocol",
        protocolProperties: {
          type: a.protocol,
          ...(a.version && { version: String(a.version) }),
          ...(suites.length && { cipherSuites: suites }),
          ...(cryptoRefs.length && { cryptoRefArray: cryptoRefs }),
        },
      },
      properties: props(a, levelOf([...refs, ...groupRefs])),
      ...occurrence(a),
    });
  }
  if (errors.length) throw new Error(errors.join("\n"));

  for (const [r, e] of [...algorithms].sort(([x], [y]) => x.localeCompare(y))) {
    components.push({
      type: "cryptographic-asset",
      "bom-ref": r,
      name: e.name,
      cryptoProperties: {
        assetType: "algorithm",
        algorithmProperties: {
          ...e.props,
          ...(e.functions.size && { cryptoFunctions: [...e.functions].sort() }),
        },
      },
      properties: [{ name: `${P}:evidence`, value: e.evidence }],
      evidence: {
        occurrences: [...e.locations].sort(([x], [y]) => x.localeCompare(y)).map(([location, context]) => ({ location, ...(context && { additionalContext: context }) })),
      },
    });
  }
  components.sort((x, y) => x["bom-ref"].localeCompare(y["bom-ref"]));
  const content = sha256(JSON.stringify(components));
  const counts = { observed: 0, declared: 0 };
  for (const a of assets) counts[a.evidence]++;
  return {
    bomFormat: "CycloneDX",
    specVersion: "1.6",
    serialNumber: `urn:uuid:${uuid5(`cbom:${input.timestamp}:${content}`)}`,
    version: 1,
    metadata: {
      timestamp: input.timestamp,
      tools: { components: [{ type: "application", name: "grundschutz-worksheets cbom.mjs" }] },
      ...(input.component?.name && {
        component: {
          type: input.component.type ?? "platform",
          "bom-ref": "system",
          name: input.component.name,
          ...(input.component.version && { version: String(input.component.version) }),
        },
      }),
      properties: [
        { name: `${P}:assets-observed`, value: String(counts.observed) },
        { name: `${P}:assets-declared`, value: String(counts.declared) },
        { name: `${P}:algorithms`, value: String(new Set([...algorithms.values()].map((e) => e.name)).size) },
        ...(input.properties ?? []).map((p) => ({ name: String(p.name), value: String(p.value) })),
      ],
    },
    components,
  };
}

// The BOM's assets in the inventory form of ssp.mjs.
export function inventory(bom) {
  const level = (c) =>
    c.cryptoProperties?.algorithmProperties?.nistQuantumSecurityLevel ??
    c.properties?.find((p) => p.name === `${P}:nistQuantumSecurityLevel`)?.value;
  return {
    source: `CycloneDX CBOM ${bom.serialNumber} (${bom.metadata.timestamp})`,
    items: bom.components.map((c) => {
      const where = (c.evidence?.occurrences ?? []).map((o) => o.location);
      const ev = c.properties?.find((p) => p.name === `${P}:evidence`)?.value;
      return {
        id: c["bom-ref"],
        type: "cryptographic-asset",
        description: `${c.cryptoProperties?.assetType ?? c.type} ${c.name}${c.version ? ` ${c.version}` : ""}, ${ev} at ${where.join(", ")}`,
        props: [
          { name: "bom-ref", value: c["bom-ref"] },
          { name: "crypto-asset-type", value: c.cryptoProperties?.assetType ?? c.type },
          ...(level(c) !== undefined ? [{ name: "nist-quantum-security-level", value: String(level(c)) }] : []),
          { name: "evidence", value: ev },
        ],
      };
    }),
  };
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("/cbom.mjs")) {
  const args = process.argv.slice(2);
  const file = args.find((a) => !a.startsWith("--"));
  if (!file) {
    console.error("usage: cbom.mjs <observations.json> [--inventory]");
    process.exit(2);
  }
  let bom;
  try {
    bom = buildCbom(JSON.parse(readFileSync(file, "utf8")));
  } catch (e) {
    console.error(`cbom: ${e.message.split("\n").join("\ncbom: ")}`);
    process.exit(1);
  }
  const out = args.includes("--inventory") ? inventory(bom) : bom;
  const n = bom.components.length;
  const zero = bom.components.filter((c) => c.cryptoProperties?.assetType === "algorithm" && c.cryptoProperties.algorithmProperties.nistQuantumSecurityLevel === 0).length;
  console.error(`cbom: ${n} cryptographic assets, ${bom.metadata.properties[2].value} algorithms (${zero} at quantum level 0)`);
  process.stdout.write(JSON.stringify(out, null, 2) + "\n");
}
