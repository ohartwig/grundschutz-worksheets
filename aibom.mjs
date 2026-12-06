#!/usr/bin/env node
// Write an AI bill of materials (AI-BOM) as CycloneDX 1.6, one document per
// AI workload: the models it calls, each with a model card, the service that
// serves them, the tools the agent may use, and what the governance of the
// workload says about them -- use case, data classes, approval, pinning.
//
// The input is what a workload's configuration declares, already joined with
// its governance records, in one small normalised form (below). This tool
// knows nothing about where the configuration lives or which provider serves
// the model. It checks that the declaration is complete, names every model by
// the identifier it is called with, and writes the BOM.
//
// Declared only. An AI-BOM describes what the configuration says a workload
// uses; every component carries grundschutz-worksheets:evidence=declared. It
// never says that a model was called: which models were actually served is
// an observation, and belongs to the check that compares it with this BOM.
//
// Consumed, not trained. The models are hosted and called through an API. A
// model card therefore has no training approach and no datasets -- by design,
// not by gap -- and says so as the property grundschutz-worksheets:training.
//
// Pinned, or the reason why not. A model either names the version it is
// pinned to ("version"), or says why it is not ("unpinned": the provider
// issues no versioned identifier, say) -- an unpinned model without a reason
// is an error. The reason becomes the properties
// grundschutz-worksheets:pinning=unversioned and
// grundschutz-worksheets:pinning-exception, so the gap is on the record
// rather than an empty field.
//
// Input (JSON):
//   {
//     "timestamp": "2026-12-06T03:00:00Z",
//     "workload": {
//       "id": "review-agent", "name": "Merge request review agent",
//       "version": "1.4.0",                                                     optional
//       "description": "Reviews merge requests and may block a merge",          optional
//       "useCase": { "id": "UC-1", "name": "Code review",
//                    "status": "Approved with conditions",                      optional
//                    "source": "governance/use-cases.md" },                     optional
//       "dataClasses": ["Source code"],
//       "riskClass": "Limited",                                                 optional
//       "oversight": "A person can revert every merge"                          optional
//     },
//     "services": [
//       { "id": "inference", "name": "Model inference API", "provider": "Example Cloud",
//         "endpoints": ["https://inference.example-cloud.test"],
//         "region": "eu-north-1",                                               optional
//         "authenticated": true, "trustZone": "provider" }                      optional
//     ],
//     "models": [
//       { "id": "vendor.model-2-20260101-v1:0", "name": "Model 2", "supplier": "Vendor",
//         "service": "inference", "roles": ["review"],
//         "version": "20260101-v1:0",                    the pinned version, or:
//         "unpinned": { "reason": "the provider issues no versioned ID",
//                       "reference": "governance/models.md" },                  optional
//         "inferenceProfile": "eu.vendor.model-2",                               optional
//         "routing": ["eu-central-1", "eu-north-1"],                             optional: regions it may reach
//         "approval": { "status": "approved-with-conditions",
//                       "source": "governance/providers.md" },
//         "task": "text-generation", "inputs": ["text"], "outputs": ["text"],    optional
//         "location": "config/review.py (MODEL_ID)" }
//     ],
//     "tools": [                                                                optional
//       { "id": "tickets", "name": "Ticket MCP server", "kind": "mcp",
//         "endpoints": ["https://mcp.example.test"], "provider": "Example" }
//     ]
//   }
// Every workload, service, model and tool may carry
// "properties": [{ "name": "...", "value": "..." }], passed through as they
// are (use a namespace of your own in the name).
//
// Approval status: approved | approved-with-conditions | in-review |
// not-assessed | rejected | withdrawn -- what the provider assessment says
// about the model, not whether it is good.
//
//   node aibom.mjs workload.json > aibom.json && node validate.mjs aibom.json
//   node aibom.mjs workload.json --inventory > inventory.json
//
// --inventory writes the models in the inventory form ssp.mjs reads
// ("inventory" in its system file), so the security plan lists the models of
// every AI workload next to whatever else it inventories.
//
// Deterministic: the same input gives the same bytes. The serial number
// derives from the timestamp and the content, so two runs differ in it.
//
// No dependencies. Node 24 (LTS) or later.

import { readFileSync } from "node:fs";
import { sha256, uuid5 as uuid5From } from "./lib/oscal.mjs";

const UUID_NS = "8e0f5a71-46c2-4c1b-9d3e-2a7b6c5d4e19";
const P = "grundschutz-worksheets";
export const APPROVAL = ["approved", "approved-with-conditions", "in-review", "not-assessed", "rejected", "withdrawn"];
const TRAINING = "none: a hosted model, consumed through an API; no training, fine-tuning or dataset of the operator";

const prop = (name, value) => ({ name: `${P}:${name}`, value: String(value) });
const own = (o) => (o?.properties ?? []).map((p) => ({ name: String(p.name), value: String(p.value) }));
const ID = /^[A-Za-z0-9][\w.:@/+-]*$/;

export function buildAibom(input) {
  const uuid5 = uuid5From(UUID_NS);
  if (Number.isNaN(Date.parse(input?.timestamp ?? "")) || !/Z$/.test(input.timestamp)) throw new Error("timestamp must be an ISO date-time in UTC (…Z)");
  const w = input.workload;
  const errors = [];
  if (!w?.id || !ID.test(w.id)) errors.push("workload: an id is required (letters, digits, . _ - : / @ +)");
  if (!w?.name) errors.push("workload: a name is required");
  if (!w?.useCase?.id || !w.useCase.name) errors.push("workload: useCase needs an id and a name -- an AI workload without a use case is not governed");
  if (!Array.isArray(w?.dataClasses) || !w.dataClasses.length || !w.dataClasses.every((d) => typeof d === "string" && d))
    errors.push("workload: dataClasses must list what the workload sends to its models");
  const models = input.models ?? [];
  const services = input.services ?? [];
  const tools = input.tools ?? [];
  if (!Array.isArray(models) || !models.length) errors.push("no models: an AI-BOM of nothing says nothing");
  const refs = new Set(["workload"]);
  const claim = (r, what) => {
    if (refs.has(r)) errors.push(`${what}: listed twice`);
    refs.add(r);
  };
  for (const s of services) {
    if (!s.id || !ID.test(s.id)) errors.push(`a service without a valid id: ${JSON.stringify(s).slice(0, 100)}`);
    else claim(`service/${s.id}`, `service ${s.id}`);
    if (!s.name || !s.provider) errors.push(`service ${s.id}: name and provider are required`);
    if (!Array.isArray(s.endpoints) || !s.endpoints.length) errors.push(`service ${s.id}: endpoints -- where are the models called?`);
  }
  const serviceIds = new Set(services.map((s) => s.id));
  for (const m of models) {
    if (!m.id || !ID.test(m.id)) {
      errors.push(`a model without a valid id: ${JSON.stringify(m).slice(0, 100)}`);
      continue;
    }
    claim(`model/${m.id}`, `model ${m.id}`);
    if (!m.name || !m.supplier) errors.push(`model ${m.id}: name and supplier are required`);
    if (!m.service || !serviceIds.has(m.service)) errors.push(`model ${m.id}: service ${m.service ?? "(none)"} is not a service of this input`);
    if (!Array.isArray(m.roles) || !m.roles.length) errors.push(`model ${m.id}: roles -- what is it used for in the workload?`);
    if (!m.location) errors.push(`model ${m.id}: no location -- where is it declared?`);
    if (m.version && m.unpinned) errors.push(`model ${m.id}: pinned to ${m.version} and unpinned at once`);
    if (!m.version && !m.unpinned?.reason) errors.push(`model ${m.id}: not pinned and no reason given -- an unpinned model says why`);
    if (m.version && !String(m.id).includes(String(m.version))) errors.push(`model ${m.id}: the pinned version ${m.version} is not part of the identifier it is called with`);
    if (!APPROVAL.includes(m.approval?.status)) errors.push(`model ${m.id}: approval.status must be one of ${APPROVAL.join(", ")}`);
    if (m.routing && (!Array.isArray(m.routing) || !m.routing.every((r) => typeof r === "string" && r))) errors.push(`model ${m.id}: routing must be a list of regions`);
  }
  for (const t of tools) {
    if (!t.id || !ID.test(t.id)) errors.push(`a tool without a valid id: ${JSON.stringify(t).slice(0, 100)}`);
    else claim(`tool/${t.id}`, `tool ${t.id}`);
    if (!t.name || !t.kind) errors.push(`tool ${t.id}: name and kind are required`);
    if (!Array.isArray(t.endpoints) || !t.endpoints.length) errors.push(`tool ${t.id}: endpoints are required`);
  }
  if (errors.length) throw new Error(errors.join("\n"));

  const useCase = `${w.useCase.id}: ${w.useCase.name}`;
  const components = models.map((m) => ({
    type: "machine-learning-model",
    "bom-ref": `model/${m.id}`,
    supplier: { name: m.supplier },
    name: m.id,
    ...(m.version && { version: String(m.version) }),
    description: `${m.name}, ${m.roles.join(", ")} in ${w.name}`,
    modelCard: {
      modelParameters: {
        ...(m.task && { task: m.task }),
        ...(m.inputs?.length && { inputs: m.inputs.map((format) => ({ format })) }),
        ...(m.outputs?.length && { outputs: m.outputs.map((format) => ({ format })) }),
      },
      considerations: {
        useCases: [useCase],
        ...(w.oversight && { technicalLimitations: [`human oversight: ${w.oversight}`] }),
      },
      properties: [prop("training", TRAINING)],
    },
    properties: [
      prop("evidence", "declared"),
      prop("model-name", m.name),
      prop("roles", m.roles.join(", ")),
      prop("use-case", w.useCase.id),
      prop("pinning", m.version ? "pinned" : "unversioned"),
      ...(m.unpinned ? [prop("pinning-exception", m.unpinned.reason + (m.unpinned.reference ? ` (${m.unpinned.reference})` : ""))] : []),
      prop("approval", m.approval.status),
      ...(m.approval.source ? [prop("approval-source", m.approval.source)] : []),
      ...(m.inferenceProfile ? [prop("inference-profile", m.inferenceProfile)] : []),
      ...(m.routing?.length ? [prop("routing", [...m.routing].sort().join(", "))] : []),
      ...own(m),
    ],
    evidence: { occurrences: [{ location: m.location }] },
  }));
  components.sort((x, y) => x["bom-ref"].localeCompare(y["bom-ref"]));

  const flows = w.dataClasses.map((classification) => ({ flow: "inbound", classification, name: "prompt" }));
  const svc = [
    ...services.map((s) => ({
      "bom-ref": `service/${s.id}`,
      provider: { name: s.provider },
      name: s.name,
      endpoints: [...s.endpoints],
      ...(s.authenticated !== undefined && { authenticated: Boolean(s.authenticated) }),
      ...(s.trustZone && { trustZone: s.trustZone }),
      data: flows,
      properties: [prop("evidence", "declared"), prop("role", "model inference"), ...(s.region ? [prop("region", s.region)] : []), ...own(s)],
    })),
    ...tools.map((t) => ({
      "bom-ref": `tool/${t.id}`,
      ...(t.provider && { provider: { name: t.provider } }),
      name: t.name,
      endpoints: [...t.endpoints],
      ...(t.authenticated !== undefined && { authenticated: Boolean(t.authenticated) }),
      properties: [prop("evidence", "declared"), prop("role", `agent tool (${t.kind})`), ...own(t)],
    })),
  ].sort((x, y) => x["bom-ref"].localeCompare(y["bom-ref"]));

  const dependencies = [
    { ref: "workload", dependsOn: [...components.map((c) => c["bom-ref"]), ...tools.map((t) => `tool/${t.id}`)].sort() },
    ...[...models].sort((a, b) => a.id.localeCompare(b.id)).map((m) => ({ ref: `model/${m.id}`, dependsOn: [`service/${m.service}`] })),
  ];
  const content = sha256(JSON.stringify({ w, components, svc, dependencies }));
  return {
    bomFormat: "CycloneDX",
    specVersion: "1.6",
    serialNumber: `urn:uuid:${uuid5(`aibom:${input.timestamp}:${content}`)}`,
    version: 1,
    metadata: {
      timestamp: input.timestamp,
      tools: { components: [{ type: "application", name: "grundschutz-worksheets aibom.mjs" }] },
      component: {
        type: "application",
        "bom-ref": "workload",
        name: w.name,
        ...(w.version && { version: String(w.version) }),
        ...(w.description && { description: w.description }),
        properties: [
          prop("workload", w.id),
          prop("use-case", w.useCase.id),
          prop("use-case-name", w.useCase.name),
          ...(w.useCase.status ? [prop("use-case-status", w.useCase.status)] : []),
          ...(w.useCase.source ? [prop("use-case-source", w.useCase.source)] : []),
          ...w.dataClasses.map((d) => prop("data-class", d)),
          ...(w.riskClass ? [prop("risk-class", w.riskClass)] : []),
          ...(w.oversight ? [prop("human-oversight", w.oversight)] : []),
          ...own(w),
        ],
      },
      properties: [
        prop("evidence", "declared"),
        prop("models", components.length),
        prop("models-unpinned", models.filter((m) => !m.version).length),
        prop("tools", tools.length),
      ],
    },
    components,
    services: svc,
    dependencies,
  };
}

// The BOM's models in the inventory form of ssp.mjs. The item ID names the
// workload, so the same model in two workloads is two items.
export function inventory(bom) {
  const v = (o, n) => o.properties?.find((p) => p.name === `${P}:${n}`)?.value;
  const wl = bom.metadata.component;
  return {
    source: `CycloneDX AI-BOM ${bom.serialNumber} (${bom.metadata.timestamp})`,
    items: bom.components.map((c) => ({
      id: `ai/${v(wl, "workload")}/${c["bom-ref"]}`,
      type: "machine-learning-model",
      description: `${v(c, "model-name")} (${c.name}), ${v(c, "roles")} in ${wl.name}, ${v(c, "use-case")}; declared at ${c.evidence.occurrences.map((o) => o.location).join(", ")}`,
      props: [
        { name: "bom-ref", value: c["bom-ref"] },
        { name: "model-id", value: c.name },
        { name: "workload", value: v(wl, "workload") },
        { name: "use-case", value: v(c, "use-case") },
        { name: "approval", value: v(c, "approval") },
        { name: "pinning", value: v(c, "pinning") },
        { name: "evidence", value: v(c, "evidence") },
      ],
    })),
  };
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("/aibom.mjs")) {
  const args = process.argv.slice(2);
  const file = args.find((a) => !a.startsWith("--"));
  if (!file) {
    console.error("usage: aibom.mjs <workload.json> [--inventory]");
    process.exit(2);
  }
  let bom;
  try {
    bom = buildAibom(JSON.parse(readFileSync(file, "utf8")));
  } catch (e) {
    console.error(`aibom: ${e.message.split("\n").join("\naibom: ")}`);
    process.exit(1);
  }
  const out = args.includes("--inventory") ? inventory(bom) : bom;
  const unpinned = bom.metadata.properties.find((p) => p.name === `${P}:models-unpinned`).value;
  console.error(`aibom: ${bom.metadata.component.name}: ${bom.components.length} models (${unpinned} unpinned), ${bom.services.length} services and tools`);
  process.stdout.write(JSON.stringify(out, null, 2) + "\n");
}
