#!/usr/bin/env node
// Turn the bills of materials into tables people read: the models a set of
// AI workloads uses and what was observed of them, the cryptography of a
// system per domain, and the inventory of its AI systems.
//
// The BOMs are what aibom.mjs and cbom.mjs write; a governance page that
// lists the same things by hand drifts away from them. This tool renders the
// part of such a page that can be read off the BOMs, so the page can carry it
// as a generated block (where the block goes is the page owner's business,
// not this tool's).
//
//   node bom-view.mjs models aibom-a.json aibom-b.json [--served served.json] [--markdown]
//   node bom-view.mjs crypto cbom.json --domains domains.json [--verdicts verdicts.json] [--markdown]
//   node bom-view.mjs inventory aibom-a.json aibom-b.json [--markdown]
//
// Without --markdown the view is JSON: { view, at, from, digest, rows, notes }.
// `at` is the newest timestamp of the inputs, so the same inputs give the same
// bytes. `digest` is a SHA-256 over the rows without what changes every run
// anyway (call counts and times): two views with the same digest say the same
// thing, and a reader that only wants to hear about a change compares that.
//
// Nothing is judged here that the inputs do not already say. The approval of
// a model is what the AI-BOM read from the governance records, copied, never
// derived: a model that no BOM declares gets the approval the observation
// file brings along, or none. Where the observations and the declarations
// disagree, the row says so in its flags; it never resolves the disagreement
// in either direction.
//
// --served (models): what a provider actually served, in one small form:
//   {
//     "timestamp": "2026-12-07T05:50:15Z",
//     "window": { "start": "2026-12-05T05:50:15Z", "end": "2026-12-07T05:50:15Z" },
//     "served": [                                  null: the log could not be read
//       { "workload": "lead-agent",                the workload the caller belongs to, or null
//         "caller": "role/lead-agent",             the identity that called
//         "model": "eu.vendor.large-4-6",          as the caller passed it
//         "calls": 12, "first": "2026-12-06T10:00:00Z", "last": "2026-12-07T01:00:00Z",
//         "approval": { "status": "rejected", "source": "governance/providers.md" } }   optional
//     ]
//   }
//
// --domains (crypto): which assets belong to which domain, first match wins:
//   { "domains": [ { "name": "TLS", "match": "^crypto/protocol/tls/" },
//                  { "name": "Data keys", "match": "^crypto/key/kms/", "material": "secret-key" } ] }
// `match` is a regular expression on the bom-ref; `material` narrows it to a
// related-crypto-material type. An asset no domain matches is listed under
// "Other", never dropped.
//
// --verdicts (crypto): a policy check's verdict per asset, by bom-ref:
//   { "timestamp": "...", "check": "crypto-policy",
//     "verdicts": [ { "bom-ref": "crypto/key/kms/1", "satisfied": false,
//                     "exception": false, "judged": true } ],
//     "errors": 1 }                                observations that produced no asset
// "Below the floor" counts the unsatisfied ones; a satisfied verdict with
// exception=true is a documented exception and counted apart.
//
// An asset of the CBOM is every component that is not an algorithm, except a
// certificate's public key (it is described with the certificate); and every
// algorithm no other component refers to -- one observed on its own, or one
// that only configuration declares: there the algorithm is the asset.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename } from "node:path";

const NS = "grundschutz-worksheets:";
const APPROVED = new Set(["approved", "approved-with-conditions"]);

const prop = (c, name) => (c?.properties ?? []).find((p) => p.name === NS + name)?.value;
const props = (c, name) => (c?.properties ?? []).filter((p) => p.name === NS + name).map((p) => p.value);
const newest = (times) => times.filter(Boolean).sort().pop() ?? null;

function bomOf(doc, file) {
  if (doc?.bomFormat !== "CycloneDX") throw new Error(`${file}: not a CycloneDX document`);
  return doc;
}

export function digestOf(rows, volatile = []) {
  const strip = (r) => Object.fromEntries(Object.entries(r).filter(([k]) => !volatile.includes(k)));
  return createHash("sha256").update(JSON.stringify(rows.map(strip))).digest("hex");
}

// --- Models ------------------------------------------------------------------

const MODEL_VOLATILE = ["calls", "first", "last"];

export function modelsView(boms, served = null) {
  const rows = [];
  const notes = [];
  const declared = new Set();
  const counted = served && Array.isArray(served.served);
  if (served && !counted) notes.push("The provider's log was not read: no calls are known for this run.");
  const callsOf = (wid, model) => {
    if (!counted) return { calls: null, first: null, last: null };
    const hits = served.served.filter((s) => s.workload === wid && s.model === model);
    return {
      calls: hits.reduce((n, s) => n + (s.calls ?? 0), 0),
      first: hits.map((s) => s.first).filter(Boolean).sort()[0] ?? null,
      last: newest(hits.map((s) => s.last)),
    };
  };
  for (const { bom } of boms) {
    const w = bom.metadata?.component ?? {};
    const wid = prop(w, "workload") ?? w.name;
    const providers = new Map((bom.services ?? []).map((s) => [s["bom-ref"], s]));
    const serviceOf = (ref) => {
      const dep = (bom.dependencies ?? []).find((d) => d.ref === ref);
      return (dep?.dependsOn ?? []).map((r) => providers.get(r)).find(Boolean);
    };
    for (const m of (bom.components ?? []).filter((c) => c.type === "machine-learning-model")) {
      declared.add(`${wid}\u0000${m.name}`);
      const svc = serviceOf(m["bom-ref"]);
      const approval = prop(m, "approval") ?? "not-assessed";
      const pinning = prop(m, "pinning");
      const row = {
        workload: wid,
        workloadName: w.name ?? wid,
        model: m.name,
        modelName: prop(m, "model-name") ?? m.name,
        supplier: m.supplier?.name ?? null,
        service: svc ? [svc.provider?.name, prop(svc, "region")].filter(Boolean).join(", ") || svc.name : null,
        declared: true,
        pinned: pinning === "pinned" ? m.version ?? true : false,
        pinningException: prop(m, "pinning-exception") ?? null,
        approval,
        approvalSource: prop(m, "approval-source") ?? null,
        ...callsOf(wid, m.name),
        flags: [],
      };
      if (!APPROVED.has(approval)) row.flags.push(`not approved in the governance records (${approval})`);
      if (!row.pinned && !row.pinningException) row.flags.push("unpinned without a recorded exception");
      if (counted && row.calls === 0) row.flags.push("no call in the window");
      rows.push(row);
    }
  }
  // Served, but no BOM of that workload declares it: the finding the
  // observation exists for. Summed per workload (or caller) and model.
  const extra = new Map();
  for (const s of counted ? served.served : []) {
    if (s.workload && declared.has(`${s.workload}\u0000${s.model}`)) continue;
    const key = `${s.workload ?? ""}\u0000${s.workload ? "" : s.caller}\u0000${s.model}`;
    const row = extra.get(key) ?? {
      workload: s.workload ?? null,
      workloadName: s.workload ?? null,
      caller: s.workload ? null : s.caller ?? "unknown",
      model: s.model,
      modelName: s.model,
      supplier: null,
      service: null,
      declared: false,
      pinned: null,
      pinningException: null,
      approval: s.approval?.status ?? null,
      approvalSource: s.approval?.source ?? null,
      calls: 0,
      first: null,
      last: null,
      flags: [s.workload ? `served, but the AI-BOM of ${s.workload} does not declare it` : "served to an identity of no AI workload"],
    };
    row.calls += s.calls ?? 0;
    row.first = [row.first, s.first].filter(Boolean).sort()[0] ?? null;
    row.last = newest([row.last, s.last]);
    if (row.approval && !APPROVED.has(row.approval) && !row.flags.some((f) => f.startsWith("not approved"))) {
      row.flags.push(`not approved in the governance records (${row.approval})`);
    }
    extra.set(key, row);
  }
  rows.push(...[...extra.values()].sort((a, b) => `${a.workload ?? "~"}${a.caller ?? ""}${a.model}`.localeCompare(`${b.workload ?? "~"}${b.caller ?? ""}${b.model}`)));
  if (counted && served.window) notes.push(`Calls counted from ${served.window.start} to ${served.window.end}.`);
  return {
    view: "models",
    at: newest([...boms.map((b) => b.bom.metadata?.timestamp), served?.timestamp]),
    from: [...boms.map((b) => ({ file: b.file, serialNumber: b.bom.serialNumber ?? null, timestamp: b.bom.metadata?.timestamp ?? null })),
      ...(served ? [{ file: served.file ?? "served", timestamp: served.timestamp ?? null }] : [])],
    digest: digestOf(rows, MODEL_VOLATILE),
    rows,
    notes,
  };
}

// --- Cryptography ------------------------------------------------------------

export function cryptoView(bom, domains, verdicts = null) {
  const by = new Map((bom.components ?? []).map((c) => [c["bom-ref"], c]));
  const nameOf = (ref) => by.get(ref)?.name ?? ref?.split("/").pop() ?? "?";
  const levelOf = (c) => {
    const p = prop(c, "nistQuantumSecurityLevel");
    if (p !== undefined) return Number(p);
    const a = c.cryptoProperties?.algorithmProperties?.nistQuantumSecurityLevel;
    return Number.isInteger(a) ? a : null;
  };
  const publicKeys = new Set([...by.values()].map((c) => c.cryptoProperties?.certificateProperties?.subjectPublicKeyRef).filter(Boolean));
  const referenced = new Set([...by.values()].flatMap((c) => {
    const cp = c.cryptoProperties ?? {};
    return [cp.relatedCryptoMaterialProperties?.algorithmRef, cp.certificateProperties?.signatureAlgorithmRef,
      ...(cp.protocolProperties?.cryptoRefArray ?? []), ...(cp.protocolProperties?.cipherSuites ?? []).flatMap((s) => s.algorithms ?? [])];
  }).filter(Boolean));
  const assets = [...by.values()].filter((c) => {
    const t = c.cryptoProperties?.assetType;
    if (!t || publicKeys.has(c["bom-ref"])) return false;
    return t !== "algorithm" || !referenced.has(c["bom-ref"]);
  });
  const verdictOf = new Map((verdicts?.verdicts ?? []).map((v) => [v["bom-ref"], v]));
  const compiled = (domains?.domains ?? []).map((d) => ({ ...d, re: new RegExp(d.match) }));
  const domainOf = (c) =>
    compiled.find((d) => d.re.test(c["bom-ref"]) && (!d.material || c.cryptoProperties?.relatedCryptoMaterialProperties?.type === d.material))?.name ?? "Other";
  const order = [...compiled.map((d) => d.name), "Other"];
  const groups = new Map();
  for (const c of assets) {
    const name = domainOf(c);
    const g = groups.get(name) ?? { domain: name, observed: 0, declared: 0, parameters: new Map(), suites: new Set(), groups: new Set(),
      level: null, belowFloor: 0, exceptions: 0, notJudged: 0 };
    groups.set(name, g);
    g[prop(c, "evidence") === "declared" ? "declared" : "observed"] += 1;
    const cp = c.cryptoProperties;
    let label;
    if (cp.assetType === "protocol") {
      const pp = cp.protocolProperties ?? {};
      label = `${String(pp.type ?? "protocol").toUpperCase()} ${pp.version ?? ""}`.trim();
      for (const s of pp.cipherSuites ?? []) g.suites.add(s.name);
      for (const r of pp.cryptoRefArray ?? []) if (by.get(r)?.cryptoProperties?.assetType === "algorithm") g.groups.add(nameOf(r));
    } else if (cp.assetType === "certificate") {
      const cert = cp.certificateProperties ?? {};
      const key = by.get(cert.subjectPublicKeyRef);
      label = [nameOf(key?.cryptoProperties?.relatedCryptoMaterialProperties?.algorithmRef), nameOf(cert.signatureAlgorithmRef)].join(" key, signed ");
    } else if (cp.assetType === "related-crypto-material") {
      label = nameOf(cp.relatedCryptoMaterialProperties?.algorithmRef);
    } else {
      label = c.name;
    }
    if (prop(c, "evidence") === "declared") label += " (declared)";
    g.parameters.set(label, (g.parameters.get(label) ?? 0) + 1);
    const lvl = levelOf(c);
    if (lvl !== null) g.level = g.level === null ? lvl : Math.min(g.level, lvl);
    if (verdicts) {
      const v = verdictOf.get(c["bom-ref"]);
      if (!v || v.judged === false) g.notJudged += 1;
      else if (!v.satisfied) g.belowFloor += 1;
      else if (v.exception) g.exceptions += 1;
    }
  }
  const rows = [...groups.values()]
    .sort((a, b) => order.indexOf(a.domain) - order.indexOf(b.domain))
    .map((g) => ({
      domain: g.domain,
      observed: g.observed,
      declared: g.declared,
      parameters: [...g.parameters].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([label, count]) => ({ label, count })),
      cipherSuites: [...g.suites].sort(),
      groups: [...g.groups].sort(),
      lowestQuantumLevel: g.level,
      ...(verdicts ? { belowFloor: g.belowFloor, exceptions: g.exceptions, notJudged: g.notJudged } : {}),
    }));
  const notes = [];
  if (verdicts?.errors) notes.push(`${verdicts.errors} observation(s) of the ${verdicts.check ?? "policy"} check produced no asset (no handshake, say) and are not in this table.`);
  return {
    view: "crypto",
    at: newest([bom.metadata?.timestamp, verdicts?.timestamp]),
    from: [{ file: bom.file ?? "cbom", serialNumber: bom.serialNumber ?? null, timestamp: bom.metadata?.timestamp ?? null },
      ...(verdicts ? [{ file: verdicts.file ?? "verdicts", timestamp: verdicts.timestamp ?? null }] : [])],
    digest: digestOf(rows),
    rows,
    notes,
  };
}

// --- Inventory of the AI systems ----------------------------------------------

export function inventoryView(boms) {
  const rows = boms.map(({ bom }) => {
    const w = bom.metadata?.component ?? {};
    const models = (bom.components ?? []).filter((c) => c.type === "machine-learning-model");
    const tools = (bom.services ?? []).filter((s) => prop(s, "role") !== "model inference");
    const inference = (bom.services ?? []).filter((s) => prop(s, "role") === "model inference");
    return {
      workload: prop(w, "workload") ?? w.name,
      workloadName: w.name ?? null,
      version: w.version ?? null,
      useCase: prop(w, "use-case") ?? null,
      useCaseName: prop(w, "use-case-name") ?? null,
      useCaseStatus: prop(w, "use-case-status") ?? null,
      riskClass: prop(w, "risk-class") ?? null,
      models: models.map((m) => ({ id: m.name, name: prop(m, "model-name") ?? m.name, roles: prop(m, "roles") ?? null })),
      inference: inference.map((s) => [s.name, s.provider?.name, prop(s, "region")].filter(Boolean)),
      tools: tools.map((s) => s.name),
      dataClasses: props(w, "data-class"),
      oversight: prop(w, "human-oversight") ?? null,
    };
  }).sort((a, b) => a.workload.localeCompare(b.workload));
  return {
    view: "inventory",
    at: newest(boms.map((b) => b.bom.metadata?.timestamp)),
    from: boms.map((b) => ({ file: b.file, serialNumber: b.bom.serialNumber ?? null, timestamp: b.bom.metadata?.timestamp ?? null })),
    digest: digestOf(rows),
    rows,
    notes: [],
  };
}

// --- Markdown -------------------------------------------------------------------

const cell = (v) => String(v ?? "—").replace(/\|/g, "\\|").replace(/\s*\n\s*/g, " ") || "—";
const code = (v) => (v ? `\`${v}\`` : "—");
const day = (t) => (t ? String(t).replace(/\.\d+/, "").replace("T", " ").replace(/:\d\dZ$|Z$/, " UTC") : "—");
const table = (head, rows) => [`| ${head.join(" | ")} |`, `|${head.map(() => "---").join("|")}|`, ...rows.map((r) => `| ${r.map(cell).join(" | ")} |`)].join("\n");

export function markdown(view) {
  let body;
  if (view.view === "models") {
    body = table(["Workload", "Model ID", "Supplier (service)", "Pinned", "Approval (as read)", "First call", "Last call", "Calls", "Flags"],
      view.rows.map((r) => [
        r.workload ? r.workloadName : `— (caller \`${r.caller}\`)`,
        code(r.model),
        r.supplier ? `${r.supplier}${r.service ? ` (${r.service})` : ""}` : "—",
        r.pinned === null ? "—" : r.pinned ? `yes, ${r.pinned === true ? "pinned" : `\`${r.pinned}\``}` : `no: ${r.pinningException ?? "no exception recorded"}`,
        r.approval ? r.approval.replace(/-/g, " ") : "— (not declared, nothing read)",
        day(r.first),
        day(r.last),
        r.calls ?? "not read",
        r.flags.length ? `**${r.flags.join("; ")}**` : "—",
      ]));
  } else if (view.view === "crypto") {
    const judged = view.rows.some((r) => "belowFloor" in r);
    body = table(["Domain", "Assets", "Algorithms and parameters", "Lowest NIST quantum level", ...(judged ? ["Below the floor"] : [])],
      view.rows.map((r) => [
        r.domain,
        r.declared ? `${r.observed} observed, ${r.declared} declared` : `${r.observed} observed`,
        [r.parameters.map((p) => `${p.label} ×${p.count}`).join("; "),
          r.cipherSuites.length ? `suites: ${r.cipherSuites.map(code).join(", ")}` : "",
          r.groups.length ? `groups: ${r.groups.map(code).join(", ")}` : ""].filter(Boolean).join("<br>"),
        r.lowestQuantumLevel ?? "—",
        ...(judged ? [[`**${r.belowFloor}**`, r.exceptions ? `${r.exceptions} documented exception(s)` : "", r.notJudged ? `${r.notJudged} not judged` : ""]
          .filter(Boolean).join(", ").replace(/^\*\*0\*\*/, "0")] : []),
      ]));
  } else if (view.view === "inventory") {
    body = table(["Workload", "Use case", "Risk class", "Models (role)", "Inference", "Tools", "Data classes", "Human oversight"],
      view.rows.map((r) => [
        `${r.workloadName ?? r.workload}${r.version ? ` ${r.version}` : ""}`,
        [r.useCase, r.useCaseName, r.useCaseStatus && `(${r.useCaseStatus})`].filter(Boolean).join(" "),
        r.riskClass,
        r.models.map((m) => `${m.name} \`${m.id}\`${m.roles ? ` (${m.roles})` : ""}`).join("<br>") || "—",
        r.inference.map((s) => s.join(", ")).join("<br>") || "—",
        r.tools.join(", ") || "none declared",
        r.dataClasses.join("; ") || "—",
        r.oversight,
      ]));
  } else {
    throw new Error(`unknown view ${view.view}`);
  }
  return [body, ...view.notes.map((n) => `\n${n}`)].join("\n") + "\n";
}

// --- CLI -------------------------------------------------------------------------

function main(argv) {
  const [kind, ...rest] = argv;
  const opt = (name) => (rest.includes(name) ? rest[rest.indexOf(name) + 1] : null);
  const flags = new Set(["--served", "--domains", "--verdicts"]);
  const files = rest.filter((a, i) => !a.startsWith("--") && !flags.has(rest[i - 1]));
  const read = (f) => ({ ...JSON.parse(readFileSync(f, "utf8")), file: basename(f) });
  if (!["models", "crypto", "inventory"].includes(kind) || !files.length) {
    console.error("usage: bom-view.mjs models|crypto|inventory <bom.json>... [--served f] [--domains f] [--verdicts f] [--markdown]");
    return 2;
  }
  let view;
  if (kind === "crypto") {
    if (files.length !== 1 || !opt("--domains")) {
      console.error("bom-view.mjs crypto: one CBOM and --domains");
      return 2;
    }
    view = cryptoView({ ...bomOf(read(files[0]), files[0]) }, read(opt("--domains")), opt("--verdicts") ? read(opt("--verdicts")) : null);
  } else {
    const boms = files.map((f) => ({ file: basename(f), bom: bomOf(JSON.parse(readFileSync(f, "utf8")), f) }));
    view = kind === "models" ? modelsView(boms, opt("--served") ? read(opt("--served")) : null) : inventoryView(boms);
  }
  process.stdout.write(rest.includes("--markdown") ? markdown(view) : JSON.stringify(view, null, 1) + "\n");
  return 0;
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("bom-view.mjs")) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (e) {
    console.error(`bom-view.mjs: ${e.message}`);
    process.exitCode = 1;
  }
}
