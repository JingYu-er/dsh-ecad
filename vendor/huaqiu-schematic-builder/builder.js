import { A as required, D as children, E as applyEdits, N as resolveKiCadPaths, O as parse, S as alignVendorSymbolIds, T as normalizeCommonUnits, a as snapGrid, c as loadDesignPlan, d as buildFlatCopy, f as listFlatObjects, h as flatTextSize, i as onGrid, j as value, k as quote, n as SCHEMATIC_GRID_MM, p as loadFlatTemplates, r as gridPoint, t as assertSchematicGrid, u as readDesignPlan, v as validatePreviewSchematic, y as assignFootprintText } from "./grid-check-BgWU7a8j.js";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
//#region src/schematic/import-flat.ts
/** Translate and isolate one existing single-sheet circuit for a shared builder. */
/** Prepare a copied module with explicit translation, isolated caches and network names.
* @param source Single-sheet KiCad text with embedded definitions.
* @param spec Unique ASCII module name, translation and source-to-shared net mapping.
* @param projectName Destination project name.
* @param rootId Destination root UUID.
* @param usedReferences References already reserved in the destination.
* @returns Complete import without mutating the source or destination. Unsupported objects fail.
*/
function prepareFlatImport(source, spec, projectName, rootId, usedReferences) {
	if (!/^[A-Za-z][A-Za-z0-9_]*$/u.test(spec.name)) throw new Error("import module name must be an ASCII identifier");
	if (spec.offset.length !== 2 || spec.offset.some((n) => !Number.isFinite(n))) throw new Error(`${spec.name}: offset needs two finite millimetre coordinates`);
	source = alignVendorSymbolIds(source);
	const root = validatePreviewSchematic(source, spec.name);
	if (children(root, "sheet").length) throw new Error(`${spec.name}: import accepts single-sheet sources only; prepare individual child circuits first`);
	const metadata = /* @__PURE__ */ new Set([
		"version",
		"generator",
		"generator_version",
		"uuid",
		"paper",
		"title_block",
		"lib_symbols",
		"sheet_instances",
		"symbol_instances",
		"embedded_fonts"
	]);
	const supported = /* @__PURE__ */ new Set([
		"symbol",
		"wire",
		"junction",
		"no_connect",
		"label",
		"global_label",
		"hierarchical_label",
		"text",
		"text_box",
		"rectangle",
		"polyline",
		"arc",
		"circle",
		"image"
	]);
	const forms = root.items.filter((i) => typeof i !== "string" && !metadata.has(i.head));
	for (const form of forms) if (!supported.has(form.head)) throw new Error(`${spec.name}: unsupported imported object ${form.head}; retain the source and use a supported circuit copy`);
	const cache = children(required(root, "lib_symbols"), "symbol");
	const byId = new Map(cache.map((f) => [value(f), f]));
	if (byId.size !== cache.length) throw new Error(`${spec.name}: duplicate source symbol definitions`);
	const refMap = /* @__PURE__ */ new Map(), cacheIds = /* @__PURE__ */ new Map(), netMap = /* @__PURE__ */ new Map();
	const ports = Object.create(null);
	const reserved = new Set(usedReferences), instanceKeys = /* @__PURE__ */ new Set();
	const net = (name) => {
		if (!netMap.has(name)) netMap.set(name, Object.hasOwn(spec.nets, name) ? spec.nets[name] : `${spec.name}__${name}`);
		const mapped = netMap.get(name);
		if (!mapped.trim()) throw new Error(`${spec.name}: net ${name} maps to an empty name`);
		return mapped;
	};
	const property = (form, name) => {
		const matches = children(form, "property").filter((f) => value(f) === name);
		if (matches.length !== 1) throw new Error(`${spec.name}: symbol needs one ${name} property`);
		return matches[0];
	};
	for (const symbol of forms.filter((f) => f.head === "symbol")) {
		const old = value(property(symbol, "Reference"), 2), id = value(required(symbol, "lib_id"));
		if (!byId.has(id)) throw new Error(`${spec.name}: symbol cache lacks ${id}`);
		if (!refMap.has(old)) {
			const prefix = /^([A-Za-z#][A-Za-z_]*)(\d+|\?)$/u.exec(old)?.[1];
			if (!prefix) throw new Error(`${spec.name}: unsupported source reference ${old}`);
			let number = 1;
			while (reserved.has(`${prefix}${number}`)) number++;
			const next = `${prefix}${number}`;
			reserved.add(next);
			refMap.set(old, next);
		}
		const unit = value(required(symbol, "unit")), key = `${old}:${unit}`;
		if (instanceKeys.has(key) || !/^[1-9][0-9]*$/u.test(unit)) throw new Error(`${spec.name}: duplicate or invalid unit ${key}`);
		instanceKeys.add(key);
		if (!cacheIds.get(id)) cacheIds.set(id, `Imported_${spec.name}:${id.slice(id.indexOf(":") + 1)}`);
	}
	const uuids = /* @__PURE__ */ new Map();
	const nextUuid = (old) => {
		if (!uuids.has(old)) uuids.set(old, randomUUID());
		return uuids.get(old);
	};
	const emit = (form, mode, power = false) => {
		const items = [...form.items];
		if (mode === "object" && [
			"at",
			"xy",
			"start",
			"end",
			"center"
		].includes(form.head)) for (const index of [1, 2]) {
			const n = Number(value(form, index));
			if (!Number.isFinite(n)) throw new Error(`${spec.name}: invalid ${form.head} coordinate`);
			items[index] = String(Number((n + spec.offset[index - 1]).toFixed(6)));
		}
		if (form.head === "uuid") items[1] = quote(nextUuid(value(form)));
		if (mode === "cache" && form.head === "symbol") {
			const original = value(form);
			items[1] = quote(cacheIds.get(original) ?? original);
		}
		if (mode === "object" && form.head === "lib_id") items[1] = quote(cacheIds.get(value(form)));
		if (mode === "object" && form.head === "property" && value(form) === "Reference") items[2] = quote(refMap.get(value(form, 2)));
		if (mode === "object" && power && form.head === "property" && value(form) === "Value") items[2] = quote(net(value(form, 2)));
		if (mode === "object" && [
			"label",
			"global_label",
			"hierarchical_label"
		].includes(form.head)) {
			const name = value(form), at = required(form, "at");
			const anchor = [Number((Number(value(at, 1)) + spec.offset[0]).toFixed(6)), Number((Number(value(at, 2)) + spec.offset[1]).toFixed(6))];
			(ports[name] ??= []).push(anchor);
			items[1] = quote(net(name));
			if (form.head === "hierarchical_label") {
				items[0] = "label";
				return `(${items.filter((i) => typeof i === "string" || i.head !== "shape").map((i) => typeof i === "string" ? i : emit(i, mode, power)).join(" ")})`;
			}
		}
		if (mode === "cache" && form.head === "pin") {
			const electrical = value(form);
			const hidden = form.items.includes("hide") || children(form, "hide").some((f) => f.items.length === 1 || value(f) === "yes");
			if (power || hidden && ["power_in", "power_out"].includes(electrical)) return `(${items.map((i) => typeof i === "string" ? i : i.head === "name" ? `(${[
				i.items[0],
				quote(net(value(i))),
				...i.items.slice(2).map((j) => typeof j === "string" ? j : emit(j, mode, power))
			].join(" ")})` : emit(i, mode, power)).join(" ")})`;
		}
		return `(${items.map((i) => typeof i === "string" ? i : emit(i, mode, power)).join(" ")})`;
	};
	const definitions = [];
	for (const [old, id] of cacheIds) {
		const definition = byId.get(old);
		if (children(definition, "extends").length) throw new Error(`${spec.name}: source cache ${old} must have expanded inheritance`);
		const renamed = emit(definition, "cache", children(definition, "power").length > 0);
		const parsed = parse(renamed), localName = id.slice(id.indexOf(":") + 1);
		const text = `(${parsed.items.map((i) => typeof i === "string" ? i : i.head === "symbol" ? `(symbol ${quote(`${localName}${/(_\d+_\d+)$/u.exec(value(i))?.[1] ?? ""}`)} ${i.items.slice(2).map((j) => typeof j === "string" ? j : renamed.slice(j.start, j.end)).join(" ")})` : renamed.slice(i.start, i.end)).join(" ")})`;
		definitions.push([id, text]);
	}
	const instances = [], graphics = [], objectUuids = [];
	for (const form of forms) {
		if (form.head !== "symbol") graphics.push(emit(form, "object"));
		else {
			const old = value(property(form, "Reference"), 2), reference = refMap.get(old), unit = value(required(form, "unit"));
			const oldId = value(required(form, "lib_id")), libId = cacheIds.get(oldId);
			const power = children(byId.get(oldId), "power").length > 0;
			const text = `(${form.items.filter((i) => typeof i === "string" || !["instances", "lib_name"].includes(i.head)).map((i) => typeof i === "string" ? i : emit(i, "object", power)).join(" ")} (instances (project ${quote(projectName)} (path ${quote(`/${rootId}`)} (reference ${quote(reference)}) (unit ${unit})))) )`;
			instances.push({
				text,
				reference,
				unit,
				libId
			});
		}
		objectUuids.push(nextUuid(value(required(form, "uuid"))));
	}
	for (const key of Object.keys(spec.nets)) if (!netMap.has(key)) throw new Error(`${spec.name}: mapped source network not found: ${key}`);
	for (const old of refMap.keys()) {
		const ids = forms.filter((f) => f.head === "symbol" && value(property(f, "Reference"), 2) === old).map((f) => value(required(f, "lib_id")));
		if (new Set(ids).size > 1) throw new Error(`${spec.name}: ${old} uses different symbols across units`);
	}
	return {
		definitions,
		instances,
		graphics,
		result: {
			references: Object.fromEntries(refMap),
			ports,
			netNames: Object.fromEntries(netMap),
			objectUuids
		}
	};
}
//#endregion
//#region src/schematic/power-layout.ts
const EPS = 1e-6;
const equal = (a, b) => Math.abs(a[0] - b[0]) < EPS && Math.abs(a[1] - b[1]) < EPS;
const contains = (a, b, p) => Math.abs((b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0])) < EPS && p[0] >= Math.min(a[0], b[0]) - EPS && p[0] <= Math.max(a[0], b[0]) + EPS && p[1] >= Math.min(a[1], b[1]) - EPS && p[1] <= Math.max(a[1], b[1]) + EPS;
/** Whether a cardinal lead touches another segment anywhere other than its original anchor. */
function unsafeIntersection(a, b, c, d) {
	const cross = (p, q) => p[0] * q[1] - p[1] * q[0];
	const r = [b[0] - a[0], b[1] - a[1]], s = [d[0] - c[0], d[1] - c[1]];
	const denominator = cross(r, s), offset = [c[0] - a[0], c[1] - a[1]];
	if (Math.abs(denominator) < EPS) {
		if (Math.abs(cross(offset, r)) >= EPS) return false;
		return [c, d].some((p) => contains(a, b, p) && !equal(p, a)) || contains(c, d, b);
	}
	const t = cross(offset, s) / denominator, u = cross(offset, r) / denominator;
	return t > EPS && t <= 1.000001 && u >= -1e-6 && u <= 1.000001;
}
function overlap(a, b, clearance = 0) {
	return a.left - clearance < b.right && b.left < a.right + clearance && a.top - clearance < b.bottom && b.top < a.bottom + clearance;
}
function offsetBounds(bounds, at) {
	return {
		left: bounds.left + at[0],
		right: bounds.right + at[0],
		top: bounds.top + at[1],
		bottom: bounds.bottom + at[1]
	};
}
const centreBox = (at, width, height) => ({
	left: at[0] - width / 2,
	right: at[0] + width / 2,
	top: at[1] - height / 2,
	bottom: at[1] + height / 2
});
function planPowerLabels(labels, objects, geometry, pageSize, options) {
	const clearance = options.clearanceMm ?? .6, maxMove = options.maxMoveMm ?? 5.08;
	if (!Number.isFinite(clearance) || clearance < 0 || clearance > 3) throw new Error("Power clearanceMm must be between 0 and 3");
	if (!Number.isFinite(maxMove) || maxMove < 0 || maxMove > 10.16) throw new Error("Power maxMoveMm must be between 0 and 10.16");
	const ids = new Set(labels.map((label) => label.uuid));
	const obstacles = objects.filter((object) => !ids.has(object.uuid) && ![
		"rectangle",
		"junction",
		"no_connect"
	].includes(object.type));
	const placed = [];
	const leads = [];
	const placements = {};
	const diagnostics = {
		plannedCount: labels.length,
		rotatedCount: 0,
		movedCount: 0,
		candidateCount: 0,
		unresolved: [],
		unmeasuredObjectUuids: obstacles.filter((o) => !o.bounds).map((o) => o.uuid)
	};
	const inside = (box) => box.left >= 0 && box.top >= 0 && box.right <= pageSize[0] && box.bottom <= pageSize[1];
	const ordered = [...labels].sort((a, b) => (a.module ?? "").localeCompare(b.module ?? "") || a.at[0] - b.at[0] || a.at[1] - b.at[1] || a.net.localeCompare(b.net));
	for (const label of ordered) {
		const locations = [[...label.at]];
		for (const distance of [
			2.54,
			5.08,
			7.62,
			10.16
		].filter((d) => d <= maxMove + EPS)) for (const [dx, dy] of [
			[0, 1],
			[0, -1],
			[1, 0],
			[-1, 0]
		]) locations.push([label.at[0] + dx * distance, label.at[1] + dy * distance]);
		let best;
		for (const at of locations) {
			const moved = !equal(at, label.at);
			if (moved && (obstacles.some((o) => o.type === "wire" && o.from && o.to && unsafeIntersection(label.at, at, o.from, o.to) || o.pins?.some((pin) => contains(label.at, at, pin.at) && !equal(pin.at, label.at))) || leads.some((lead) => unsafeIntersection(label.at, at, lead.from, lead.to)) || ordered.some((other) => other.uuid !== label.uuid && contains(label.at, at, other.at) && !equal(other.at, label.at)))) continue;
			const leadBox = centreBox([(label.at[0] + at[0]) / 2, (label.at[1] + at[1]) / 2], Math.abs(at[0] - label.at[0]) + .05, Math.abs(at[1] - label.at[1]) + .05);
			if (moved && obstacles.some((o) => o.type !== "wire" && o.bounds && overlap(leadBox, o.bounds))) continue;
			if (moved && placed.some((o) => overlap(leadBox, o.body) || overlap(leadBox, o.text))) continue;
			for (const angle of [
				0,
				90,
				270,
				180
			]) {
				const metrics = geometry(label.net, angle), body = offsetBounds(metrics.body, at);
				if (!inside(body)) continue;
				const [width, height] = metrics.textSize;
				const cx = (body.left + body.right) / 2, cy = (body.top + body.bottom) / 2;
				const textPositions = [
					[cx, body.bottom + clearance + height / 2],
					[cx, body.top - clearance - height / 2],
					[body.left - clearance - width / 2, cy],
					[body.right + clearance + width / 2, cy]
				];
				if (cy < at[1] - EPS) [textPositions[0], textPositions[1]] = [textPositions[1], textPositions[0]];
				if (cx < at[0] - EPS) textPositions.unshift(textPositions.splice(2, 1)[0]);
				if (cx > at[0] + EPS) textPositions.unshift(textPositions.splice(3, 1)[0]);
				for (let textIndex = 0; textIndex < textPositions.length; textIndex++) {
					diagnostics.candidateCount++;
					const valueAt = textPositions[textIndex], text = centreBox(valueAt, width, height);
					if (!inside(text)) continue;
					const conflicts = obstacles.filter((o) => {
						if (!o.bounds) return false;
						return !(o.type === "wire" && o.from && o.to && contains(o.from, o.to, at)) && overlap(body, o.bounds, clearance) || overlap(text, o.bounds, clearance);
					}).map((o) => o.uuid);
					for (const other of placed) if ([other.body, other.text].some((box) => overlap(body, box, clearance) || overlap(text, box, clearance))) conflicts.push(other.uuid);
					for (const lead of leads) {
						const bounds = centreBox([(lead.from[0] + lead.to[0]) / 2, (lead.from[1] + lead.to[1]) / 2], Math.abs(lead.to[0] - lead.from[0]) + .05, Math.abs(lead.to[1] - lead.from[1]) + .05);
						if (overlap(body, bounds, clearance) || overlap(text, bounds, clearance)) conflicts.push("planned-power-lead");
					}
					if (moved && overlap(text, leadBox, clearance)) conflicts.push("own-power-lead");
					const unique = [...new Set(conflicts)];
					const score = unique.length * 1e4 + (moved ? 100 + Math.abs(at[0] - label.at[0]) + Math.abs(at[1] - label.at[1]) : 0) + (angle === 0 ? 0 : angle === 180 ? 20 : 10) + textIndex;
					if (!best || score < best.score) best = {
						at,
						angle,
						valueAt,
						body,
						text,
						score,
						conflicts: unique
					};
				}
			}
		}
		if (!best) throw new Error(`POWER_PLACEMENT_UNAVAILABLE: no safe in-page candidate for ${label.net} at ${label.at.join(",")}`);
		placements[label.uuid] = {
			at: best.at,
			angle: best.angle,
			valueAt: best.valueAt
		};
		placed.push({
			uuid: label.uuid,
			body: best.body,
			text: best.text
		});
		if (best.angle !== 0) diagnostics.rotatedCount++;
		if (!equal(best.at, label.at)) {
			diagnostics.movedCount++;
			leads.push({
				from: label.at,
				to: best.at
			});
		}
		if (best.conflicts.length) diagnostics.unresolved.push({
			uuid: label.uuid,
			net: label.net,
			at: best.at,
			obstacleUuids: best.conflicts
		});
	}
	return {
		placements,
		diagnostics
	};
}
//#endregion
//#region src/schematic/builder.ts
/** Script API for model-planned single-sheet circuits; no automatic topology or routing. */
/** Region-local script operations; changing its origin in the script moves the regenerated group. */
var ModuleRegion = class {
	schematic;
	origin;
	/** Keep one planned origin for symbols, properties, wire bends and annotations.
	* @param schematic Owning sheet. @param origin Planned top-left sheet coordinate.
	*/
	constructor(schematic, origin) {
		this.schematic = schematic;
		this.origin = origin;
	}
	/** Convert a region-relative coordinate to sheet coordinates.
	* @param local Millimetres from the region's top-left. @returns Sheet coordinate.
	*/
	at(local) {
		const p = point(local);
		return [this.origin[0] + p[0], this.origin[1] + p[1]];
	}
	/** Place an instance with region-relative position and explicit property anchors.
	* @param spec Actual symbol and local placement. @returns Instance UUID.
	*/
	addSymbol(spec) {
		return this.schematic.addSymbol({
			...spec,
			at: this.at(spec.at),
			...spec.referenceAt ? { referenceAt: this.at(spec.referenceAt) } : {},
			...spec.valueAt ? { valueAt: this.at(spec.valueAt) } : {}
		});
	}
	/** Resolve a placed pin as a region-relative coordinate.
	* @param reference Placed instance. @param number Actual pin number. @returns Local coordinate.
	*/
	pin(reference, number) {
		const p = this.schematic.pin(reference, number);
		return [p[0] - this.origin[0], p[1] - this.origin[1]];
	}
	endpoint(input) {
		return Array.isArray(input) ? this.at(input) : input;
	}
	/** Route local points or named pins through local explicit bends.
	* @param from Local point or pin. @param to Local point or pin. @param via Local bends.
	* @returns Segment UUIDs.
	*/
	wire(from, to, via = []) {
		return this.schematic.wire(this.endpoint(from), this.endpoint(to), via.map((p) => this.at(p)));
	}
	/** Add a local network label.
	* @param name Network name. @param at Local point or pin. @param angle Orthogonal angle. @returns UUID.
	*/
	label(name, at, angle = 0) {
		return this.schematic.label(name, this.endpoint(at), angle);
	}
	/** Mark an explicit branch or intentionally unused pin.
	* @param kind Marker kind. @param at Local point or pin. @returns UUID.
	*/
	marker(kind, at) {
		return this.schematic.marker(kind, this.endpoint(at));
	}
	/** Add an explicitly connected child-sheet port at a local point or actual pin.
	* @param name Port name. @param at Local point or actual pin. @param angle Text rotation.
	* @returns Label UUID.
	*/
	hierarchicalLabel(name, at, angle = 0) {
		return this.schematic.hierarchicalLabel(name, this.endpoint(at), angle);
	}
};
function point(at) {
	if (at.length !== 2 || at.some((n) => !Number.isFinite(n))) throw new Error("coordinates require two finite millimetre values");
	return gridPoint(at);
}
function definition(source, name, chain = []) {
	const root = parse(source);
	if (root.head !== "kicad_symbol_lib") throw new Error("libraryPath must contain a kicad_symbol_lib");
	const matches = children(root, "symbol").filter((f) => value(f) === name);
	if (matches.length !== 1) throw new Error(`symbol ${name}: expected one library definition, found ${matches.length}`);
	if (chain.includes(name)) throw new Error(`symbol inheritance cycle: ${[...chain, name].join(" -> ")}`);
	const f = matches[0], parent = children(f, "extends")[0];
	if (!parent) return source.slice(f.start, f.end);
	const base = definition(source, value(parent), [...chain, name]), baseForm = parse(base);
	const own = f.items.filter((i) => typeof i !== "string" && i.head !== "extends");
	const key = (i) => i.head === "property" ? `property:${value(i)}` : i.head;
	if (own.some((i) => i.head === "symbol")) throw new Error(`derived symbol ${name}: custom body overrides are unsupported; use an expanded library`);
	const retained = baseForm.items.filter((i) => typeof i !== "string" && !own.some((o) => key(o) === key(i)));
	return `(symbol ${quote(name)} ${retained.map((i) => base.slice(i.start, i.end)).join("\n")} ${own.map((i) => source.slice(i.start, i.end)).join("\n")})`;
}
function powerDefinitions(spec) {
	const library = readFileSync(spec.libraryPath, "utf8"), forms = /* @__PURE__ */ new Map();
	const selections = Object.entries(spec.nets);
	if (!selections.length) throw new Error("POWER_SYMBOL_MAPPING_INVALID: provide explicitly shared networks");
	for (const [net, libId] of selections) {
		const separator = libId.indexOf(":");
		if (!net || separator < 1 || separator === libId.length - 1) throw new Error("POWER_SYMBOL_MAPPING_INVALID: use exact net names and Library:Symbol IDs");
		const form = parse(definition(library, libId.slice(separator + 1)));
		const val = children(form, "property").find((p) => value(p) === "Value");
		const pins = children(form, "symbol").flatMap((s) => children(s, "pin"));
		const pin = pins[0], at = pin && children(pin, "at")[0], length = pin && children(pin, "length")[0];
		if (!children(form, "power").length || !val || value(val, 2) !== net || pins.length !== 1 || !at || Number(value(at, 1)) !== 0 || Number(value(at, 2)) !== 0 || !length || Number(value(length)) !== 0) throw new Error(`POWER_SYMBOL_MAPPING_INVALID: ${libId} must be a power symbol with Value ${net} and one zero-length pin at its origin; do not merge or rename power domains`);
		forms.set(net, form);
	}
	return forms;
}
/** Symbol-local points of a placed unit, split into body graphics and pin ends. */
function unitExtent(sections, unit) {
	const graphics = [], pins = [];
	const pair = (form) => [Number(value(form, 1)), Number(value(form, 2))];
	const add = (list, x, y) => {
		if (Number.isFinite(x) && Number.isFinite(y)) list.push([x, y]);
	};
	for (const section of sections) {
		const suffix = /_(\d+)_(\d+)$/u.exec(value(section));
		if (!suffix) continue;
		const sectionUnit = Number(suffix[1]);
		if (sectionUnit !== 0 && sectionUnit !== unit) continue;
		for (const shape of section.items) {
			if (typeof shape === "string") continue;
			if (shape.head === "rectangle") {
				const start = children(shape, "start")[0], end = children(shape, "end")[0];
				if (start && end) {
					const a = pair(start), b = pair(end);
					add(graphics, a[0], a[1]);
					add(graphics, b[0], b[1]);
				}
			} else if (shape.head === "circle") {
				const center = children(shape, "center")[0], radius = children(shape, "radius")[0];
				if (center && radius) {
					const c = pair(center), r = Number(value(radius, 1));
					add(graphics, c[0] - r, c[1] - r);
					add(graphics, c[0] + r, c[1] + r);
				}
			} else if (shape.head === "arc") for (const key of [
				"start",
				"mid",
				"end"
			]) {
				const f = children(shape, key)[0];
				if (f) {
					const a = pair(f);
					add(graphics, a[0], a[1]);
				}
			}
			else if (shape.head === "polyline" || shape.head === "bezier") {
				const pts = children(shape, "pts")[0];
				if (pts) for (const xy of children(pts, "xy")) {
					const a = pair(xy);
					add(graphics, a[0], a[1]);
				}
			} else if (shape.head === "pin") {
				const at = children(shape, "at")[0], length = children(shape, "length")[0];
				if (at) {
					const x = Number(value(at, 1)), y = Number(value(at, 2)), l = length ? Number(value(length, 1)) : 0;
					add(pins, x, y);
					const radians = (Number(value(at, 3)) || 0) * Math.PI / 180;
					add(pins, x + l * Math.cos(radians), y + l * Math.sin(radians));
				}
			}
		}
	}
	return {
		graphics,
		pins
	};
}
/** Axis-aligned sheet bounds of symbol-local points under one placement transform. */
function boundsOf(points, at, angle, mirror) {
	if (points.length === 0) return void 0;
	const radians = angle * Math.PI / 180, cos = Math.cos(radians), sin = Math.sin(radians);
	let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
	for (const [lx, ly] of points) {
		const rx = lx * cos - ly * sin, ry = lx * sin + ly * cos;
		const x = at[0] + (mirror === "y" ? -rx : rx), y = at[1] - (mirror === "x" ? -ry : ry);
		if (x < minX) minX = x;
		if (x > maxX) maxX = x;
		if (y < minY) minY = y;
		if (y > maxY) maxY = y;
	}
	return {
		minX,
		maxX,
		minY,
		maxY,
		centerX: (minX + maxX) / 2,
		centerY: (minY + maxY) / 2
	};
}
/** Reference and value share one side: power symbols away from their pin, other bodies by aspect. */
function fieldAnchors(sections, unit, at, angle, mirror, isPower) {
	const extent = unitExtent(sections, unit), gap = 2.54;
	const body = boundsOf(extent.graphics, at, angle, mirror);
	const all = boundsOf(extent.graphics.concat(extent.pins), at, angle, mirror);
	if (!all) return void 0;
	if (isPower && body) {
		const pins = boundsOf(extent.pins, at, angle, mirror);
		const above = pins === void 0 || body.centerY < pins.centerY;
		const edge = above ? body.minY : body.maxY, step = above ? -2.54 : gap;
		return [[body.centerX, edge + step * 2], [body.centerX, edge + step]];
	}
	if (all.maxX - all.minX >= all.maxY - all.minY) return [[all.centerX, all.minY - gap * 2], [all.centerX, all.minY - gap]];
	const sideX = all.maxX + gap * 1.5;
	return [[sideX, all.centerY - gap / 2], [sideX, all.centerY + gap / 2]];
}
/** Build a circuit through explicit script calls; generation errors throw before save. */
var Schematic = class Schematic {
	options;
	rootId = randomUUID();
	definitions = /* @__PURE__ */ new Map();
	instances = [];
	graphics = [];
	references = /* @__PURE__ */ new Map();
	placedPins;
	frames = [];
	regions = [];
	importedModules = /* @__PURE__ */ new Set();
	objectModules = /* @__PURE__ */ new Map();
	requiredPowerSymbols;
	templates;
	designPlan;
	/** Load validated templates. @param options Project identity, page and template directory. */
	constructor(options) {
		this.options = options;
		const { path, sha256 } = loadDesignPlan(options.designPlan);
		if (options.designPlan && process.env.DSH_DESIGN_BRIEF_PATH) {
			const runnerPlan = loadDesignPlan();
			if (path !== runnerPlan.path || sha256 !== runnerPlan.sha256) throw new Error("DESIGN_PLAN_MISMATCH: script and runner must use the same saved plan version");
		}
		this.designPlan = {
			path,
			sha256
		};
		if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/u.test(options.projectName)) throw new Error("projectName must be an ASCII filename without an extension");
		if (![
			"A4",
			"A3",
			"A2",
			"A1",
			"A0"
		].includes(options.paper)) throw new Error("unsupported paper size");
		this.requiredPowerSymbols = { ...options.requiredPowerSymbols };
		for (const [net, libId] of Object.entries(this.requiredPowerSymbols)) if (!net.trim() || typeof libId !== "string" || !/^[^:]+:[^:]+$/u.test(libId)) throw new Error("POWER_SYMBOLS_REQUIRED: use explicit non-empty networks and Library:Symbol IDs");
		this.templates = loadFlatTemplates(options.templateDir);
	}
	/** Reserve a non-overlapping fixed module frame before placing its circuit.
	* @param spec Model-planned size, origin, title and explanation.
	* @returns Local-coordinate operations; no content fitting or automatic placement is performed.
	*/
	region(spec) {
		const origin = [...point(spec.origin)], size = point(spec.size);
		if (!spec.name.trim() || size.some((n) => n <= 0)) throw new Error("region requires a name and positive width/height");
		if (this.regions.some((r) => r.name === spec.name)) throw new Error(`duplicate region: ${spec.name}`);
		const end = [origin[0] + size[0], origin[1] + size[1]];
		const overlap = this.regions.find((r) => origin[0] < r.end[0] && end[0] > r.start[0] && origin[1] < r.end[1] && end[1] > r.start[1]);
		if (overlap) throw new Error(`region ${spec.name} overlaps ${overlap.name}; change origin or size in the layout plan`);
		this.regions.push({
			name: spec.name,
			start: origin,
			end
		});
		this.frames.push({
			name: spec.name,
			description: spec.description,
			start: origin,
			end
		});
		return new ModuleRegion(this, origin);
	}
	source() {
		return `(kicad_sch (version 20250114) (generator "model_script") (uuid ${quote(this.rootId)})
      (paper ${quote(this.options.paper)}) (title_block (title ${quote(this.options.title)}))
      (lib_symbols ${[...this.definitions.values()].join("\n")})
      ${this.instances.join("\n")} ${this.graphics.join("\n")}
      (sheet_instances (path "/" (page "1"))))\n`;
	}
	/** Persist source-reference mappings in scripts after importModule returns final references. */
	assignFootprints(mappings) {
		const patched = assignFootprintText(this.source(), mappings);
		const instances = children(parse(patched), "symbol").map((form) => patched.slice(form.start, form.end));
		this.instances.splice(0, this.instances.length, ...instances);
	}
	/** Merge an existing single-sheet circuit, isolating private nets and renumbering instances.
	* @param spec Source path, unique module name, global translation and explicit shared nets.
	* @returns Reference map, translated label anchors, net names and object UUIDs for frames.
	*/
	importModule(spec) {
		spec = {
			...spec,
			offset: gridPoint(spec.offset)
		};
		if (this.importedModules.has(spec.name)) throw new Error(`duplicate imported module: ${spec.name}`);
		const used = new Set([...this.references.keys()].map((key) => key.slice(0, key.lastIndexOf(":"))));
		const sourceText = readFileSync(spec.sourcePath, "utf8");
		assertSchematicGrid(sourceText);
		const prepared = prepareFlatImport(sourceText, spec, this.options.projectName, this.rootId, used);
		const footprints = {};
		if (spec.footprintMappingPath) {
			const mapping = JSON.parse(readFileSync(spec.footprintMappingPath, "utf8"));
			if (mapping.version !== 1 || mapping.sourceHash !== createHash("sha256").update(sourceText).digest("hex") || !mapping.mappings || typeof mapping.mappings !== "object" || Array.isArray(mapping.mappings)) throw new Error("Footprint mapping does not match current module source; localize it again");
			for (const [ref, id] of Object.entries(mapping.mappings)) {
				const target = prepared.result.references[ref];
				if (!target || typeof id !== "string" || !/^[^:\r\n]+:[^:\r\n]+$/.test(id)) throw new Error(`Invalid/stale module footprint mapping: ${ref}`);
				footprints[target] = id;
			}
		}
		for (const [id] of prepared.definitions) if (this.definitions.has(id)) throw new Error(`imported cache already exists: ${id}`);
		for (const [id, text] of prepared.definitions) this.definitions.set(id, text);
		for (const instance of prepared.instances) {
			this.references.set(`${instance.reference}:${instance.unit}`, instance.libId);
			this.instances.push(instance.text);
		}
		this.graphics.push(...prepared.graphics);
		for (const uuid of prepared.result.objectUuids) this.objectModules.set(uuid, spec.name);
		this.placedPins = void 0;
		this.importedModules.add(spec.name);
		if (Object.keys(footprints).length) this.assignFootprints(footprints);
		return prepared.result;
	}
	/** Place a symbol using its actual library definition, expanding simple inheritance.
	* @param spec Exact library symbol and model-selected placement.
	* @returns UUID for grouping this instance in a frame.
	*/
	addSymbol(spec) {
		this.placedPins = void 0;
		const at = point(spec.at), angle = spec.angle ?? 0, unit = spec.unit ?? 1;
		if (!/^[A-Za-z#][A-Za-z0-9_]*\d+$/u.test(spec.reference)) throw new Error(`invalid reference: ${spec.reference}`);
		if (![
			0,
			90,
			180,
			270
		].includes(angle) || !Number.isInteger(unit) || unit < 1) throw new Error(`invalid angle or unit for ${spec.reference}`);
		if (spec.mirror !== void 0 && !["x", "y"].includes(spec.mirror)) throw new Error(`invalid mirror for ${spec.reference}`);
		const separator = spec.libId.indexOf(":");
		if (separator < 1 || separator === spec.libId.length - 1) throw new Error("libId requires Library:Symbol");
		const key = `${spec.reference}:${unit}`;
		if (this.references.has(key)) throw new Error(`duplicate instance: ${key}`);
		for (const [existing, libId] of this.references) if (existing.startsWith(`${spec.reference}:`) && libId !== spec.libId) throw new Error(`reference ${spec.reference} uses different symbols`);
		const symbolName = spec.libId.slice(separator + 1);
		const raw = normalizeCommonUnits(definition(readFileSync(spec.libraryPath, "utf8"), symbolName)), form = parse(raw);
		const sections = children(form, "symbol");
		for (const section of sections) {
			const suffix = /_(\d+)_(\d+)$/u.exec(value(section));
			if (!suffix || ![0, unit].includes(Number(suffix[1])) || ![0, 1].includes(Number(suffix[2]))) continue;
			for (const pin of children(section, "pin")) {
				const at = children(pin, "at")[0];
				if (!at || ![Number(value(at, 1)), Number(value(at, 2))].every(onGrid)) throw new Error(`SYMBOL_PIN_OFF_GRID: ${spec.libId} pin ${value(children(pin, "number")[0])} requires a 50 mil (1.27 mm) compatible library symbol. Do not round pin geometry independently of the circuit.`);
			}
		}
		if (!sections.some((s) => {
			const m = /_(\d+)_(\d+)$/u.exec(value(s));
			return m && Number(m[1]) === unit && [0, 1].includes(Number(m[2]));
		})) throw new Error(`symbol ${spec.libId} has no unit ${unit}`);
		const rename = (f, name) => {
			const first = raw.indexOf(quote(value(f)), f.start);
			return {
				start: first,
				end: first + quote(value(f)).length,
				text: quote(name)
			};
		};
		const normalized = applyEdits(raw, [rename(form, spec.libId), ...sections.map((section) => {
			const suffix = /_(\d+)_(\d+)$/u.exec(value(section));
			if (!suffix) throw new Error(`invalid symbol unit name: ${value(section)}`);
			return rename(section, `${symbolName}_${suffix[1]}_${suffix[2]}`);
		})]);
		const ordered = parse(normalized).items.filter((i) => typeof i !== "string").sort((a, b) => Number(a.head === "symbol") - Number(b.head === "symbol"));
		const cached = `(symbol ${quote(spec.libId)} ${ordered.map((f) => normalized.slice(f.start, f.end)).join("\n")})`;
		const previous = this.definitions.get(spec.libId);
		if (previous && previous !== cached) throw new Error(`inconsistent library definition: ${spec.libId}`);
		const defaultProperty = (name) => children(form, "property").find((p) => value(p) === name);
		const hiddenProperty = (name) => {
			const p = defaultProperty(name);
			if (!p) return false;
			if (children(p, "hide").length > 0 || p.items.slice(2).includes("hide")) return true;
			const effects = children(p, "effects")[0];
			return effects ? children(effects, "hide").length > 0 || effects.items.includes("hide") : false;
		};
		const val = spec.value ?? (defaultProperty("Value") ? value(defaultProperty("Value"), 2) : symbolName);
		const footprint = spec.footprint ?? (defaultProperty("Footprint") ? value(defaultProperty("Footprint"), 2) : "");
		const uuid = randomUUID();
		const anchors = fieldAnchors(sections, unit, at, angle, spec.mirror, children(form, "power").length > 0);
		const referenceAt = point(spec.referenceAt ?? (anchors ? anchors[0] : [at[0], at[1] - 5.08]));
		const valueAt = point(spec.valueAt ?? (anchors ? anchors[1] : [at[0], at[1] - 2.54]));
		const fieldAngle = spec.fieldAngle ?? ([90, 270].includes(angle) ? 90 : 0);
		const property = (name, text, p, hide = false) => `(property ${quote(name)} ${quote(text)} (at ${p[0]} ${p[1]} ${fieldAngle}) (effects (font (size 1.27 1.27))${hide ? " (hide yes)" : ""}))`;
		this.definitions.set(spec.libId, cached);
		this.references.set(key, spec.libId);
		this.instances.push(`(symbol (lib_id ${quote(spec.libId)}) (at ${at[0]} ${at[1]} ${angle}) (unit ${unit}) ${spec.mirror ? `(mirror ${spec.mirror})` : ""}
      (in_bom yes) (on_board yes) (dnp no) (uuid ${quote(uuid)})
      ${property("Reference", spec.reference, referenceAt, spec.hideReference ?? hiddenProperty("Reference"))} ${property("Value", val, valueAt, spec.hideValue ?? hiddenProperty("Value"))}
      ${property("Footprint", footprint, at, true)} ${property("Datasheet", defaultProperty("Datasheet") ? value(defaultProperty("Datasheet"), 2) : "", at, true)}
      (instances (project ${quote(this.options.projectName)} (path ${quote(`/${this.rootId}`)} (reference ${quote(spec.reference)}) (unit ${unit})))))`);
		return uuid;
	}
	/** Read every placed pin in one catalog, including rotation and mirror transforms.
	* @returns Instance identities, exact sheet pins and explicit pin errors; no connectivity is inferred.
	*/
	pinCatalog() {
		this.placedPins ??= listFlatObjects(this.source()).filter((object) => object.type === "symbol");
		return this.placedPins.map((o) => ({
			...o,
			...o.at ? { at: [...o.at] } : {},
			...o.pins ? { pins: o.pins.map((p) => ({
				...p,
				at: [...p.at]
			})) } : {}
		}));
	}
	/** Resolve a placed symbol's numbered pin; ambiguous multi-unit matches fail.
	* @param reference Placed reference. @param number Actual library pin number.
	* @returns Transformed sheet coordinates in millimetres.
	*/
	pin(reference, number) {
		const objects = this.pinCatalog().filter((o) => o.reference === reference);
		if (objects.length === 0) throw new Error(`reference not placed: ${reference}`);
		const error = objects.find((o) => o.pinError);
		if (error) throw new Error(`${reference}: ${error.pinError}`);
		const matches = objects.flatMap((o) => o.pins ?? []).filter((p) => p.number === number);
		if (matches.length !== 1) throw new Error(`${reference}.${number}: expected one placed pin, found ${matches.length}`);
		return matches[0].at;
	}
	endpoint(input) {
		return Array.isArray(input) ? point(input) : this.pin(input.reference, input.pin);
	}
	/** Add explicitly routed orthogonal wire segments; no junctions are inferred.
	* @param from Pin or coordinate. @param to Pin or coordinate. @param via Explicit intermediate bends.
	* @returns UUIDs of generated segments for frame grouping.
	*/
	wire(from, to, via = []) {
		const points = [
			this.endpoint(from),
			...via.map(point),
			this.endpoint(to)
		].filter((p, i, all) => i === 0 || p[0] !== all[i - 1][0] || p[1] !== all[i - 1][1]);
		if (points.length < 2) throw new Error("wire collapses on the 50 mil (1.27 mm) grid; increase the lead length");
		const segments = [], ids = [];
		for (let i = 1; i < points.length; i++) {
			const a = points[i - 1], b = points[i];
			if (a[0] === b[0] && a[1] === b[1] || a[0] !== b[0] && a[1] !== b[1]) throw new Error("wire needs nonzero orthogonal segments; supply explicit via coordinates");
			const id = randomUUID();
			ids.push(id);
			segments.push(`(wire (pts (xy ${a[0]} ${a[1]}) (xy ${b[0]} ${b[1]})) (stroke (width ${this.templates.style.wireWidth}) (type default)) (uuid ${quote(id)}))`);
		}
		this.graphics.push(...segments);
		return ids;
	}
	/** Add a local electrical label at a pin or wire point.
	* @param name Exact network name. @param at Explicit anchor. @param angle Text rotation.
	* @returns Label UUID for grouping.
	*/
	label(name, at, angle = 0) {
		if (!name || ![
			0,
			90,
			180,
			270
		].includes(angle)) throw new Error("label needs a name and orthogonal angle");
		const p = this.endpoint(at), id = randomUUID();
		const justify = angle === 180 || angle === 270 ? "right" : "left";
		this.graphics.push(`(label ${quote(name)} (at ${p[0]} ${p[1]} ${angle}) (effects (font (size 1.27 1.27)) (justify ${justify} bottom)) (uuid ${quote(id)}))`);
		return id;
	}
	/** List only explicitly selected local/global labels in this build, before conversion.
	* UUIDs are fresh each build; select by module/net/coordinates and use this returned UUID.
	* @param nets Exact shared networks, never a heuristic power-name filter.
	* @returns Detached label records in sheet millimetres; hierarchical labels are excluded.
	*/
	powerLabelCatalog(nets) {
		if (!Array.isArray(nets) || !nets.length || nets.some((net) => typeof net !== "string" || !net.trim())) throw new Error("POWER_LABEL_INVALID: provide explicit shared network names");
		const selected = new Set(nets);
		return this.graphics.flatMap((graphic) => {
			const form = parse(graphic);
			if (form.head !== "label" && form.head !== "global_label") return [];
			const net = value(form);
			if (!selected.has(net)) return [];
			const anchor = children(form, "at")[0], identity = children(form, "uuid")[0];
			if (!anchor || !identity) throw new Error(`POWER_LABEL_INVALID: ${net} needs at and uuid`);
			const uuid = value(identity), module = this.objectModules.get(uuid);
			return [{
				uuid,
				net,
				at: point([Number(value(anchor, 1)), Number(value(anchor, 2))]),
				angle: anchor.items.length > 3 ? Number(value(anchor, 3)) : 0,
				type: form.head,
				...module ? { module } : {}
			}];
		});
	}
	/** Verify constructor-declared power-symbol delivery requirements before publication.
	* Each exact net must have a genuine power definition, matching libId and Value,
	* and no unconverted local/global label. Does not infer or merge power domains.
	* @returns Per-net completion counts; throws without mutating the sheet on failure.
	*/
	checkPowerSymbols() {
		const nets = Object.keys(this.requiredPowerSymbols);
		if (!nets.length) return [];
		const labels = this.powerLabelCatalog(nets);
		const statuses = nets.map((net) => {
			const libId = this.requiredPowerSymbols[net];
			const definitionText = this.definitions.get(libId);
			return {
				net,
				libId,
				symbolCount: definitionText !== void 0 && children(parse(definitionText), "power").length > 0 ? this.instances.filter((instance) => {
					const form = parse(instance), id = children(form, "lib_id")[0];
					const val = children(form, "property").find((property) => value(property) === "Value");
					return id && value(id) === libId && val && value(val, 2) === net;
				}).length : 0,
				remainingLabelUuids: labels.filter((label) => label.net === net).map((label) => label.uuid)
			};
		});
		const incomplete = statuses.filter((status) => !status.symbolCount || status.remainingLabelUuids.length);
		if (incomplete.length) throw new Error(`POWER_SYMBOLS_REQUIRED: ${incomplete.map((status) => `${status.net}: ${status.symbolCount} power symbols, ${status.remainingLabelUuids.length} unconverted labels`).join("; ")}. Convert current-build labels or report the unresolved requirement; do not remove power symbols to avoid layout overlaps.`);
		return statuses;
	}
	/** Plan bounded cardinal rotations, readable text positions and safe short straight leads.
	* Does not mutate the sheet; consume placements in replacePowerLabels in this same build.
	* Unresolved conservative overlaps are returned, not presented as a clean layout.
	*/
	planPowerPlacements(spec) {
		const forms = powerDefinitions(spec), cache = /* @__PURE__ */ new Map();
		const geometry = (net, angle) => {
			const key = `${net}:${angle}`, existing = cache.get(key);
			if (existing) return existing;
			const form = forms.get(net);
			const points = unitExtent(children(form, "symbol"), 1).graphics;
			const extent = boundsOf(points, [0, 0], angle, void 0) ?? {
				minX: -.1,
				maxX: .1,
				minY: -.1,
				maxY: .1
			};
			const result = {
				body: {
					left: extent.minX - .12,
					right: extent.maxX + .12,
					top: extent.minY - .12,
					bottom: extent.maxY + .12
				},
				textSize: flatTextSize(net, [1.27, 1.27], this.templates.style)
			};
			cache.set(key, result);
			return result;
		};
		return planPowerLabels(this.powerLabelCatalog(Object.keys(spec.nets)), listFlatObjects(this.source(), this.templates.style), geometry, {
			A4: [297, 210],
			A3: [420, 297],
			A2: [594, 420],
			A1: [841, 594],
			A0: [1189, 841]
		}[this.options.paper], spec);
	}
	/** Replace explicitly shared local/global power labels using zero-length-pin power symbols.
	* @param spec Trusted library, exact net map and optional label-UUID placements with caller-routed bends.
	* @returns Replaced labels with retained UUIDs and network names; moved anchors receive explicit connecting wires.
	*/
	replacePowerLabels(spec) {
		powerDefinitions(spec);
		const prepared = new Schematic(this.options);
		const used = new Set([...this.references.keys()].map((key) => key.slice(0, key.lastIndexOf(":"))));
		let counter = 0;
		const replacements = [], retained = [];
		const extraWires = [];
		const convertedIds = /* @__PURE__ */ new Set();
		const wireGroups = /* @__PURE__ */ new Map();
		for (const graphic of this.graphics) {
			const form = parse(graphic);
			if (!["label", "global_label"].includes(form.head)) {
				retained.push(graphic);
				continue;
			}
			const net = value(form);
			const libId = Object.hasOwn(spec.nets, net) ? spec.nets[net] : void 0;
			if (libId === void 0) {
				retained.push(graphic);
				continue;
			}
			const anchor = children(form, "at")[0], identity = children(form, "uuid")[0];
			if (!anchor || !identity) throw new Error(`POWER_LABEL_INVALID: ${net} needs at and uuid`);
			const at = point([Number(value(anchor, 1)), Number(value(anchor, 2))]), uuid = value(identity);
			let reference;
			do {
				counter += 1;
				reference = `#PWR${counter}`;
			} while (used.has(reference));
			used.add(reference);
			const placement = spec.placements?.[uuid];
			const target = placement ? point(placement.at) : at;
			if (placement) {
				if (target[0] !== at[0] || target[1] !== at[1]) {
					const start = prepared.graphics.length;
					wireGroups.set(uuid, prepared.wire(at, target, placement.via ?? []));
					extraWires.push(...prepared.graphics.slice(start));
				} else if (placement.via?.length) throw new Error(`POWER_LABEL_INVALID: ${uuid} has bends but no moved anchor`);
			}
			prepared.addSymbol({
				libraryPath: spec.libraryPath,
				libId,
				reference,
				value: net,
				at: target,
				...placement?.angle !== void 0 ? { angle: placement.angle } : {},
				...placement?.valueAt ? { valueAt: placement.valueAt } : {},
				hideReference: true
			});
			convertedIds.add(uuid);
			const index = prepared.instances.length - 1, instance = prepared.instances[index];
			const oldId = children(parse(instance), "uuid")[0];
			prepared.instances[index] = applyEdits(instance, [{
				start: oldId.start,
				end: oldId.end,
				text: `(uuid ${quote(uuid)})`
			}]).replace(quote(`/${prepared.rootId}`), quote(`/${this.rootId}`));
			replacements.push({
				uuid,
				reference,
				net,
				libId,
				at: target
			});
		}
		for (const uuid of Object.keys(spec.placements ?? {})) if (!convertedIds.has(uuid)) throw new Error(`POWER_LABEL_INVALID: placement ${uuid} does not select a mapped label`);
		for (const [id, cached] of prepared.definitions) if (this.definitions.has(id) && this.definitions.get(id) !== cached) throw new Error(`inconsistent library definition: ${id}`);
		for (const [id, cached] of prepared.definitions) this.definitions.set(id, cached);
		for (const [key, id] of prepared.references) this.references.set(key, id);
		this.placedPins = void 0;
		this.instances.push(...prepared.instances);
		this.graphics.splice(0, this.graphics.length, ...retained, ...extraWires);
		for (const frame of this.frames) if (frame.autoBounds && frame.objectUuids) frame.objectUuids = [...frame.objectUuids, ...frame.objectUuids.flatMap((uuid) => wireGroups.get(uuid) ?? [])];
		return replacements;
	}
	/** Locate conservative overlaps around power symbols and their visible fields.
	* @returns Suspected object intersections; attached wire endpoints are excluded. Review hints in preview.
	*/
	powerLayoutWarnings() {
		const objects = listFlatObjects(this.source(), this.templates.style);
		const powers = objects.filter((o) => o.type === "symbol" && o.libId && children(parse(this.definitions.get(o.libId)), "power").length > 0);
		const warnings = [];
		for (const power of powers) {
			if (!power.bounds) continue;
			for (const other of objects) {
				if (other.uuid === power.uuid || !other.bounds || [
					"rectangle",
					"junction",
					"no_connect"
				].includes(other.type)) continue;
				if (other.type === "wire" && [other.from, other.to].some((p) => p && power.at && p[0] === power.at[0] && p[1] === power.at[1])) continue;
				const a = power.bounds, b = other.bounds;
				if (a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom) warnings.push({
					code: "POWER_LAYOUT_OVERLAP",
					uuid: power.uuid,
					reference: power.reference,
					otherUuid: other.uuid,
					otherType: other.type
				});
			}
		}
		return warnings;
	}
	/** Add a passive hierarchy port connected at an explicit anchor; no connection is inferred.
	* @param name Port name. @param at Actual pin or sheet coordinate. @param angle Text rotation.
	* @returns Label UUID for a generated child sheet.
	*/
	hierarchicalLabel(name, at, angle = 0) {
		if (!name || ![
			0,
			90,
			180,
			270
		].includes(angle)) throw new Error("hierarchical label needs a name and orthogonal angle");
		const p = this.endpoint(at), id = randomUUID();
		this.graphics.push(`(hierarchical_label ${quote(name)} (shape passive) (at ${p[0]} ${p[1]} ${angle}) (effects (font (size 1.27 1.27)) (justify left bottom)) (uuid ${quote(id)}))`);
		return id;
	}
	/** Add an explicit branch junction or intentionally unconnected pin marker.
	* @param kind Marker kind. @param at Pin or coordinate.
	* @returns Marker UUID.
	*/
	marker(kind, at) {
		if (!["junction", "no_connect"].includes(kind)) throw new Error("unsupported marker");
		const p = this.endpoint(at), id = randomUUID();
		this.graphics.push(`(${kind} (at ${p[0]} ${p[1]}) ${kind === "junction" ? "(diameter 0) (color 0 0 0 0)" : ""} (uuid ${quote(id)}))`);
		return id;
	}
	/** Add a module frame with manual bounds or explicitly grouped automatic bounds.
	* @param frame Visible title, explanation and range selection; omitted excludeUuids resolves to an empty list.
	*/
	frame(frame) {
		this.frames.push(frame.autoBounds ? {
			...frame,
			excludeUuids: frame.excludeUuids ?? []
		} : frame);
	}
	/** Serialize the current design with existing frame and project templates.
	* @returns Schematic text, project JSON text, resolved frames and edit counts.
	*/
	render() {
		loadDesignPlan(this.designPlan);
		this.checkPowerSymbols();
		assertSchematicGrid(this.source());
		if (!this.instances.length) throw new Error("place at least one symbol before rendering");
		return buildFlatCopy(this.source(), this.options.projectName, {
			removeReferences: [],
			removeUuids: [],
			removeTextUuids: [],
			setValues: [],
			setLabels: [],
			addWires: [],
			frames: this.frames
		}, this.templates);
	}
	/** Write a new output pair without overwriting existing files; use a unique candidate directory.
	* @param directory Explicit output directory; created recursively when absent.
	* @returns Written paths, resolved frames and conservative power-layout warnings from the saved design. Errors may leave a partial pair.
	*/
	save(directory) {
		const result = this.render(), schematicPath = join(directory, `${this.options.projectName}.kicad_sch`), projectPath = join(directory, `${this.options.projectName}.kicad_pro`);
		if (existsSync(schematicPath) || existsSync(projectPath)) throw new Error(`output already exists: ${directory}; choose a unique candidate directory`);
		mkdirSync(directory, { recursive: true });
		writeFileSync(schematicPath, result.schematic, { flag: "wx" });
		writeFileSync(projectPath, result.project, { flag: "wx" });
		return {
			schematicPath,
			projectPath,
			frames: result.resolvedFrames,
			layoutWarnings: this.powerLayoutWarnings(),
			designPlan: { ...this.designPlan }
		};
	}
};
//#endregion
//#region src/schematic/label-leads.ts
/** Explicit, reusable label fanout. Caller chooses outward direction and clear lanes.
* Coordinates stay in the target's coordinate system (sheet or region).
* This does not infer pin orientation, avoid obstacles or validate connectivity.
*/
function attachPinLabel(target, spec) {
	const { reference, pin, net, direction, length = 5.08, lane = 0, pitch = 2.54 } = spec;
	const v = {
		left: [-1, 0],
		right: [1, 0],
		up: [0, -1],
		down: [0, 1]
	}[direction];
	if (!v || !net.trim() || !Number.isFinite(length) || length <= 0 || !Number.isInteger(lane) || !Number.isFinite(pitch) || pitch <= 0) throw new Error("Label lead needs a net, outward direction, positive length/pitch and integer lane");
	const round = (n) => Math.round(n * 1e6) / 1e6;
	const start = target.pin(reference, pin).map(round);
	const elbow = [round(start[0] + v[0] * length), round(start[1] + v[1] * length)];
	const end = [round(elbow[0] - v[1] * lane * pitch), round(elbow[1] + v[0] * lane * pitch)];
	target.wire(start, end, lane ? [elbow] : []);
	return {
		at: end,
		label: target.label(net, end, direction === "left" ? 180 : 0)
	};
}
/** One side of a symbol: straight leads and labels over wires by default.
* Does not infer pin sides or reroute existing connections. Inspect warnings in preview.
*/
function attachPinLabels(target, spec) {
	const { reference, pins, direction, length = 5.08, alignAt, minPitch = 1.8, textPosition = "overWire" } = spec;
	const horizontal = direction === "left" || direction === "right";
	const sign = direction === "left" || direction === "up" ? -1 : 1;
	const axis = horizontal ? 0 : 1, other = horizontal ? 1 : 0;
	if (![
		"left",
		"right",
		"up",
		"down"
	].includes(direction) || !reference?.trim() || !Array.isArray(pins) || !pins.length || !Number.isFinite(length) || length <= 0 || !Number.isFinite(minPitch) || minPitch <= 0 || !["overWire", "outside"].includes(textPosition) || alignAt !== void 0 && !Number.isFinite(alignAt)) throw new Error("Label group needs pins, direction and positive length/minPitch; alignAt must be finite");
	const seen = /* @__PURE__ */ new Set(), round = (n) => Math.round(n * 1e6) / 1e6;
	const planned = pins.map(({ pin, net }) => {
		if (!pin?.trim() || !net?.trim() || seen.has(pin)) throw new Error("Label group needs unique pins and nonempty nets");
		seen.add(pin);
		const start = target.pin(reference, pin).map(round);
		if (start.length !== 2 || start.some((n) => !Number.isFinite(n))) throw new Error("Label group pin coordinates must be finite");
		return {
			pin,
			net,
			start
		};
	});
	const edge = sign < 0 ? Math.min(...planned.map((p) => p.start[axis])) : Math.max(...planned.map((p) => p.start[axis]));
	const textSpan = (net) => Array.from(net).length * 1.27 + 2.54;
	const leadLength = textPosition === "overWire" ? Math.max(length, ...planned.map((p) => textSpan(p.net))) : length;
	const baseline = round(alignAt ?? edge + sign * leadLength);
	if (planned.some((p) => sign * (baseline - p.start[axis]) <= 0)) throw new Error("Label baseline must be outside every selected pin");
	const ordered = [...planned].sort((a, b) => a.start[other] - b.start[other]);
	if (ordered.some((p, i) => i > 0 && p.start[other] === ordered[i - 1].start[other])) throw new Error("Selected pins share a lead track; split the group or connect a common bus explicitly");
	const warnings = ordered.flatMap((p, i) => i > 0 && p.start[other] - ordered[i - 1].start[other] < minPitch ? [{
		code: "LABEL_PITCH_TIGHT",
		pins: [ordered[i - 1].pin, p.pin],
		pitch: round(p.start[other] - ordered[i - 1].start[other])
	}] : []);
	const shortLeads = textPosition === "overWire" ? planned.filter((p) => Math.abs(baseline - p.start[axis]) + 1e-6 < textSpan(p.net)).map((p) => p.pin) : [];
	const angles = textPosition === "overWire" ? {
		left: 0,
		right: 180,
		up: 270,
		down: 90
	} : {
		left: 180,
		right: 0,
		up: 90,
		down: 270
	};
	return {
		items: planned.map(({ pin, net, start }) => {
			const end = [...start];
			end[axis] = baseline;
			const at = [...end];
			if (textPosition === "overWire") at[axis] = round(at[axis] - sign * Math.min(1.27, Math.abs(end[axis] - start[axis]) / 2));
			target.wire(start, end);
			return {
				pin,
				net,
				at,
				end,
				label: target.label(net, at, angles[direction])
			};
		}),
		warnings: [...warnings, ...shortLeads.length ? [{
			code: "LABEL_LEAD_SHORT",
			pins: shortLeads
		}] : []]
	};
}
//#endregion
export { ModuleRegion, SCHEMATIC_GRID_MM, Schematic, attachPinLabel, attachPinLabels, gridPoint, loadDesignPlan, readDesignPlan, resolveKiCadPaths, snapGrid };
