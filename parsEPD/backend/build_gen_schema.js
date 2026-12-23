const fs = require("fs");
const src = require("../frontend/src/lib/openepd_validation_schema.json");

// Strip every nested `required` (the compile-breaker) and every `default`.
function transform(node) {
	if (Array.isArray(node)) return node.map(transform);
	if (node && typeof node === "object") {
		const out = {};
		for (const [k, v] of Object.entries(node)) {
			if (k === "required" || k === "default") continue;
			out[k] = transform(v);
		}
		return out;
	}
	return node;
}
let gen = transform(src);

// Tighten metric leaves: any object with `mean` + `unit` -> keep ONLY those,
// close the object so the value can't be misfiled into dist/rsd.
function tightenLeaves(node) {
	if (Array.isArray(node)) return node.forEach(tightenLeaves);
	if (node && typeof node === "object") {
		if (node.type === "object" && node.properties?.mean && node.properties?.unit) {
			node.properties = {
				mean: { type: ["number", "string", "null"] },
				unit: { type: "string" },
			};
			node.additionalProperties = false;
		}
		for (const v of Object.values(node)) tightenLeaves(v);
	}
}
tightenLeaves(gen);

// Add specs (root is additionalProperties:false, so it's otherwise forbidden).
gen.properties.specs = { type: "object" };

fs.writeFileSync("openepd_generation_schema.json", JSON.stringify(gen, null, 2));
console.log("wrote openepd_generation_schema.json");
