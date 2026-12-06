import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
//#region src/runtime-paths.ts
const isDefaultCommand = (value) => !value || /^kicad-cli(?:\.exe)?$/i.test(value.trim());
/** Explicit paths override discovery; default command names still discover the host and PATH. */
function resolveKiCadPaths(executable = process.execPath, env = process.env) {
	const roots = [];
	let directory = dirname(executable);
	for (;;) {
		roots.push(directory);
		const parent = dirname(directory);
		if (parent === directory) break;
		directory = parent;
	}
	const cliName = process.platform === "win32" ? "kicad-cli.exe" : "kicad-cli";
	const candidates = roots.flatMap((root) => [join(root, cliName), join(root, "bin", cliName)]);
	candidates.push(...(env.PATH ?? env.Path ?? "").split(delimiter).filter(Boolean).map((dir) => join(dir, cliName)));
	const override = env.KICAD_CLI_PATH?.trim();
	const kicadCliPath = (!isDefaultCommand(override) ? override : void 0) || candidates.find((candidate) => existsSync(candidate)) || cliName;
	return {
		kicadCliPath,
		symbolDir: [
			env.KICAD_SYMBOL_DIR,
			...Object.keys(env).filter((key) => /^KICAD\d+_SYMBOL_DIR$/.test(key)).sort((a, b) => Number(b.match(/\d+/)[0]) - Number(a.match(/\d+/)[0])).map((key) => env[key]),
			join(dirname(dirname(kicadCliPath)), "share", "kicad", "symbols"),
			...roots.map((root) => join(root, "share", "kicad", "symbols"))
		].find((candidate) => !!candidate && existsSync(join(candidate, "power.kicad_sym")))
	};
}
let cachedEnvironment;
const pathsByOverride = /* @__PURE__ */ new Map();
function getKiCadPaths(kicadCliPath) {
	if (isDefaultCommand(kicadCliPath)) kicadCliPath = void 0;
	const env = process.env;
	const key = JSON.stringify([
		process.execPath,
		env.KICAD_CLI_PATH,
		env.KICAD_SYMBOL_DIR,
		env.PATH ?? env.Path,
		Object.keys(env).filter((name) => /^KICAD\d+_SYMBOL_DIR$/.test(name)).sort().map((name) => [name, env[name]])
	]);
	if (key !== cachedEnvironment) {
		pathsByOverride.clear();
		cachedEnvironment = key;
	}
	let paths = pathsByOverride.get(kicadCliPath);
	if (!paths) {
		paths = Object.freeze(resolveKiCadPaths(process.execPath, kicadCliPath ? {
			...env,
			KICAD_CLI_PATH: kicadCliPath
		} : env));
		pathsByOverride.set(kicadCliPath, paths);
		pathsByOverride.set(paths.kicadCliPath, paths);
	}
	return paths;
}
//#endregion
//#region src/schematic/sexpr.ts
function tokens(source) {
	const result = [];
	for (const match of source.matchAll(/"(?:[^"\\]|\\.)*"|\(|\)|[^\s()]+/gu)) {
		const start = match.index;
		result.push({
			value: match[0],
			start,
			end: start + match[0].length
		});
	}
	return result;
}
/** Parse a complete schematic or symbol library without normalizing its text. */
function parse(source) {
	const stream = tokens(source);
	const stack = [];
	let root;
	for (const token of stream) if (token.value === "(") {
		const form = {
			head: "",
			items: [],
			start: token.start,
			end: -1
		};
		if (stack.length > 0) stack.at(-1)?.items.push(form);
		else if (root === void 0) root = form;
		else throw new Error("KiCad text contains multiple root forms");
		stack.push(form);
	} else if (token.value === ")") {
		const form = stack.pop();
		if (form === void 0 || form.items.length === 0 || typeof form.items[0] !== "string") throw new Error("KiCad text has an empty or unbalanced form");
		form.head = form.items[0];
		form.end = token.end;
	} else {
		const form = stack.at(-1);
		if (form === void 0) throw new Error("KiCad text has an atom outside a form");
		form.items.push(token.value);
	}
	if (stack.length > 0 || root === void 0) throw new Error("KiCad text has an unbalanced or empty root");
	return root;
}
/** Return direct child forms with a given head. */
function children(parent, head) {
	return parent.items.filter((item) => typeof item !== "string" && item.head === head);
}
/** Return a required direct child form. */
function required(parent, head) {
	const matches = children(parent, head);
	if (matches.length !== 1) throw new Error(`expected one (${head} ...) in (${parent.head} ...), found ${matches.length}`);
	return matches[0];
}
/** Return an unquoted atom, including escaped Unicode text and newlines. */
function value(form, index = 1) {
	const item = form.items[index];
	if (typeof item !== "string") throw new Error(`expected atom ${index} in (${form.head} ...)`);
	if (!item.startsWith("\"")) return item;
	try {
		return JSON.parse(item);
	} catch {
		throw new Error(`invalid quoted atom in (${form.head} ...)`);
	}
}
/** Quote text for a KiCad string atom. */
function quote(value) {
	return JSON.stringify(value);
}
/** Replace disjoint ranges; equal-position inserts are deliberately unsupported. */
function applyEdits(source, edits) {
	const sorted = [...edits].sort((a, b) => b.start - a.start || b.end - a.end);
	let cursor = source.length;
	let result = source;
	for (const edit of sorted) {
		if (edit.start < 0 || edit.end < edit.start || edit.end > cursor) throw new Error("KiCad edits overlap or escape the source text");
		result = result.slice(0, edit.start) + edit.text + result.slice(edit.end);
		cursor = edit.start;
	}
	return result;
}
/** Keep surrounding text byte-for-byte while removing one complete form. */
function deleteForm(source, form) {
	let start = form.start;
	while (start > 0 && (source[start - 1] === " " || source[start - 1] === "	")) start--;
	if (start > 0 && source[start - 1] === "\n") start--;
	return {
		start,
		end: form.end,
		text: ""
	};
}
//#endregion
//#region src/schematic/symbol-units.ts
/** Normalize a standalone common-only symbol without changing pins or graphics. */
function isCommonOnlyUnit(names, name, pinCount, standalone) {
	return standalone && pinCount > 0 && names.length > 0 && new Set(names).size === names.length && names.every((section) => section === `${name}_0_0` || section === `${name}_0_1`);
}
/** Accept either a full library or one expanded symbol definition. */
function normalizeCommonUnits(text) {
	const root = parse(text);
	return applyEdits(text, (root.head === "symbol" ? [root] : children(root, "symbol")).flatMap((symbol) => {
		const sections = children(symbol, "symbol"), name = value(symbol);
		const pins = sections.reduce((sum, section) => sum + children(section, "pin").length, 0);
		if (!isCommonOnlyUnit(sections.map(valueOf), name, pins, children(symbol, "extends").length === 0 && children(symbol, "pin").length === 0 && sections.every((section) => children(section, "symbol").length === 0))) return [];
		return sections.map((section) => {
			const token = /^\(\s*symbol\s+("(?:[^"\\]|\\.)*"|[^\s()]+)/u.exec(text.slice(section.start));
			if (!token) throw new Error("Cannot locate common symbol unit name");
			const start = section.start + token[0].length - token[1].length;
			return {
				start,
				end: start + token[1].length,
				text: quote(`${name}_1_${value(section).slice(-1)}`)
			};
		});
	}));
}
function valueOf(form) {
	return value(form);
}
//#endregion
//#region src/schematic/project.ts
/** Turn an edited module sheet into a project-owned KiCad child sheet and root. */
function record(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? value : void 0;
}
function finiteNumber(source, key, target) {
	const value = source[key];
	if (typeof value === "number" && Number.isFinite(value)) target[key] = value;
}
function booleanValue(source, key, target) {
	const value = source[key];
	if (typeof value === "boolean") target[key] = value;
}
function stringValue(source, key, target) {
	const value = source[key];
	if (typeof value === "string") target[key] = value;
}
/** Select path-free schematic preferences from an untrusted source project JSON document. */
function importProjectSettings(text) {
	const root = record(JSON.parse(text));
	if (root === void 0) throw new Error("sourceProjectPath must contain a KiCad project JSON object");
	const imported = [];
	const erc = record(root.erc);
	const sourceSeverities = record(erc?.severities);
	let ercSeverities;
	if (sourceSeverities !== void 0) {
		const selected = {};
		for (const [key, value] of Object.entries(sourceSeverities)) {
			if (!/^[a-z][a-z0-9_]*$/u.test(key) || ![
				"error",
				"warning",
				"ignore"
			].includes(String(value))) throw new Error("source project has an invalid ERC severity entry");
			selected[key] = String(value);
		}
		if (Object.keys(selected).length > 0) {
			ercSeverities = selected;
			imported.push("erc.severities");
		}
	}
	const sourceSchematic = record(root.schematic);
	const schematic = {};
	if (sourceSchematic !== void 0) {
		finiteNumber(sourceSchematic, "annotate_start_num", schematic);
		finiteNumber(sourceSchematic, "subpart_first_id", schematic);
		finiteNumber(sourceSchematic, "subpart_id_separator", schematic);
		const sourceDrawing = record(sourceSchematic.drawing);
		if (sourceDrawing !== void 0) {
			const drawing = {};
			for (const key of [
				"dashed_lines_dash_length_ratio",
				"dashed_lines_gap_length_ratio",
				"default_line_thickness",
				"default_text_size",
				"junction_size_choice",
				"label_size_ratio",
				"pin_symbol_size",
				"text_offset_ratio"
			]) finiteNumber(sourceDrawing, key, drawing);
			for (const key of [
				"intersheets_ref_own_page",
				"intersheets_ref_short",
				"intersheets_ref_show"
			]) booleanValue(sourceDrawing, key, drawing);
			for (const key of ["intersheets_ref_prefix", "intersheets_ref_suffix"]) stringValue(sourceDrawing, key, drawing);
			if (Object.keys(drawing).length > 0) schematic.drawing = drawing;
		}
	}
	if (Object.keys(schematic).length > 0) imported.push("schematic.drawing-and-annotation");
	const sourceVariables = record(root.text_variables);
	let textVariables;
	if (sourceVariables !== void 0) {
		const selected = {};
		for (const [key, value] of Object.entries(sourceVariables)) {
			if (typeof value !== "string") throw new Error("source project text_variables values must be strings");
			selected[key] = value;
		}
		if (Object.keys(selected).length > 0) {
			textVariables = selected;
			imported.push("text_variables");
		}
	}
	return {
		...ercSeverities === void 0 ? {} : { ercSeverities },
		...Object.keys(schematic).length === 0 ? {} : { schematic },
		...textVariables === void 0 ? {} : { textVariables },
		imported,
		droppedErcExclusions: Array.isArray(erc?.erc_exclusions) ? erc.erc_exclusions.length : 0
	};
}
function renameHead(raw, oldName, newName) {
	const start = raw.indexOf(quote(oldName), 7);
	if (!raw.startsWith("(symbol") || start < 0 || start > 32) throw new Error(`cannot rename cached symbol ${oldName}`);
	return raw.slice(0, start) + quote(newName) + raw.slice(start + quote(oldName).length);
}
/** Align uniquely identified vendor cache names without changing symbol pins or graphics.
* @param source Schematic text whose numbered vendor caches may differ from instance IDs.
* @returns Text with consistent IDs; throws for absent, ambiguous, or incompatible definitions.
*/
function alignVendorSymbolIds(source) {
	const root = parse(source);
	const cached = required(root, "lib_symbols");
	const cacheMap = new Map(children(cached, "symbol").map((form) => [value(form), form]));
	const edits = [];
	const renamedCache = /* @__PURE__ */ new Map();
	for (const symbol of children(root, "symbol")) {
		const id = required(symbol, "lib_id");
		const used = value(id);
		if (cacheMap.has(used)) continue;
		const split = used.indexOf(":");
		if (split < 1 || split === used.length - 1) throw new Error(`symbol instance has no library nickname: ${used}`);
		const nickname = used.slice(0, split);
		const short = used.slice(split + 1);
		const libName = children(symbol, "lib_name")[0];
		const hinted = libName === void 0 ? void 0 : value(libName);
		const matches = [...cacheMap.keys()].filter((candidate) => {
			const candidateShort = candidate.slice(candidate.indexOf(":") + 1);
			return /^_[1-9][0-9]*$/u.test(candidateShort.slice(short.length)) && candidateShort.startsWith(short) && (candidate.startsWith(`${nickname}:`) || candidate === candidateShort && hinted === candidate);
		});
		if (matches.length !== 1) throw new Error(`symbol cache lacks used lib_id: ${used}; matching suffixed definitions: ${JSON.stringify(matches)}`);
		const matched = matches[0];
		const definition = cacheMap.get(matched);
		const qualified = matched.includes(":") ? matched : `${nickname}:${matched}`;
		if (matched !== qualified && cacheMap.has(qualified)) throw new Error(`symbol cache has conflicting definitions for ${qualified}`);
		const innerNames = children(definition, "symbol").map((form) => value(form));
		const innerMatches = (outerId) => {
			const short = outerId.slice(outerId.indexOf(":") + 1);
			return innerNames.length > 0 && innerNames.every((name) => name.startsWith(`${short}_`) && /^_[0-9]+_[0-9]+$/u.test(name.slice(short.length)));
		};
		if (innerMatches(qualified)) {
			edits.push({
				start: id.start,
				end: id.end,
				text: `(lib_id ${quote(qualified)})`
			});
			const previous = renamedCache.get(matched);
			if (previous !== void 0 && previous !== qualified) throw new Error(`symbol cache ${matched} is claimed by ${previous} and ${qualified}`);
			if (matched !== qualified && !renamedCache.has(matched)) {
				const raw = source.slice(definition.start, definition.end);
				edits.push({
					start: definition.start,
					end: definition.end,
					text: renameHead(raw, matched, qualified)
				});
				renamedCache.set(matched, qualified);
			}
		} else if (innerMatches(used) && !children(root, "symbol").some((instance) => value(required(instance, "lib_id")) === qualified)) {
			const previous = renamedCache.get(matched);
			if (previous !== void 0 && previous !== used) throw new Error(`symbol cache ${matched} is claimed by ${previous} and ${used}`);
			if (!renamedCache.has(matched)) {
				const raw = source.slice(definition.start, definition.end);
				edits.push({
					start: definition.start,
					end: definition.end,
					text: renameHead(raw, matched, used)
				});
				renamedCache.set(matched, used);
			}
		} else throw new Error(`symbol cache ${matched} has internal names incompatible with ${used}; inspect the source symbol definition`);
	}
	return edits.length === 0 ? source : applyEdits(source, edits);
}
function symbolReference(form) {
	const property = children(form, "property").find((item) => value(item) === "Reference");
	if (property === void 0) throw new Error("symbol has no Reference property");
	return value(property, 2);
}
function portLabels(root) {
	const ports = /* @__PURE__ */ new Map();
	for (const form of children(root, "hierarchical_label")) {
		const name = value(form);
		const direction = value(required(form, "shape"));
		if (![
			"input",
			"output",
			"bidirectional",
			"passive"
		].includes(direction)) throw new Error(`unsupported hierarchy label direction: ${name} (${direction})`);
		const old = ports.get(name);
		if (old !== void 0 && old !== direction) throw new Error(`conflicting hierarchy label directions: ${name}`);
		ports.set(name, direction);
	}
	return [...ports].map(([name, direction]) => ({
		name,
		direction
	}));
}
function powerFlagSymbol(powerLibrary) {
	const root = parse(powerLibrary);
	if (root.head !== "kicad_symbol_lib") throw new Error("configured power library is not a KiCad symbol library");
	const symbol = children(root, "symbol").find((form) => value(form) === "PWR_FLAG");
	if (symbol === void 0) throw new Error("configured power library lacks PWR_FLAG");
	return powerLibrary.slice(symbol.start, symbol.end);
}
function globalLabel(port, x, y, angle) {
	const justify = angle === 180 ? "right" : "left";
	return `(global_label ${quote(port.name)} (shape ${port.direction}) (at ${x} ${y} ${angle}) (fields_autoplaced yes) (effects (font (size 1.27 1.27)) (justify ${justify})) (uuid "${randomUUID()}"))`;
}
function wire(x1, y1, x2, y2) {
	return `(wire (pts (xy ${x1} ${y1}) (xy ${x2} ${y2})) (stroke (width 0) (type default)) (uuid "${randomUUID()}"))`;
}
function flagInstance(projectName, path, ref, x, y) {
	return `(symbol (lib_id ${quote(`${projectName}:PWR_FLAG`)}) (at ${x} ${y} 0) (unit 1) (exclude_from_sim no) (in_bom yes) (on_board yes) (dnp no) (uuid "${randomUUID()}") (property "Reference" ${quote(ref)} (at ${x} ${y + 2.54} 0) (effects (font (size 1.27 1.27)) (hide yes))) (property "Value" "PWR_FLAG" (at ${x} ${y - 3.81} 0) (effects (font (size 1.27 1.27)))) (pin "1" (uuid "${randomUUID()}")) (instances (project ${quote(projectName)} (path ${quote(path)} (reference ${quote(ref)}) (unit 1)))))`;
}
function wireEndpoints(root) {
	const endpoints = /* @__PURE__ */ new Set();
	for (const form of children(root, "wire")) {
		const points = children(required(form, "pts"), "xy");
		if (points.length !== 2) throw new Error("wire must contain exactly two endpoints");
		for (const point of points) endpoints.add(`${Number(value(point, 1))},${Number(value(point, 2))}`);
	}
	return endpoints;
}
function childFlagForms(sourceRoot, projectName, path, flags, firstNumber) {
	const endpoints = wireEndpoints(sourceRoot);
	const forms = [];
	const occupied = /* @__PURE__ */ new Set();
	for (const [index, flag] of flags.entries()) {
		const [x, y] = flag.connectAt;
		const [fx, fy] = flag.symbolAt;
		const connection = `${x},${y}`;
		if (!endpoints.has(connection)) throw new Error(`childPowerFlags[${index}].connectAt must match an edited child wire endpoint`);
		if (occupied.has(connection)) throw new Error("childPowerFlags contains duplicate connection points");
		if (x !== fx && y !== fy) throw new Error(`childPowerFlags[${index}] requires a horizontal or vertical connection`);
		occupied.add(connection);
		if (x !== fx || y !== fy) forms.push(wire(x, y, fx, fy));
		forms.push(flagInstance(projectName, path, `#FLG0${firstNumber + index}`, fx, fy));
	}
	return forms;
}
function buildRoot(projectName, sheetName, childFile, rootUuid, sheetUuid, ports, drivenInputs, flagCache, firstFlagNumber) {
	const sx = 101.6;
	const sy = 76.2;
	const sw = 50.8;
	const left = ports.filter((port) => port.direction !== "output");
	const right = ports.filter((port) => port.direction === "output");
	const rows = Math.max(left.length, right.length, 2);
	const sh = Math.max(25.4, (rows + 2) * 5.08);
	const bodies = [];
	const pins = [];
	let flagNumber = firstFlagNumber;
	for (const [side, group] of [["left", left], ["right", right]]) for (const [index, port] of group.entries()) {
		const y = sy + 5.08 * (index + 1);
		const x = side === "left" ? sx : 152.39999999999998;
		const end = side === "left" ? 93.97999999999999 : 160.01999999999998;
		const angle = side === "left" ? 180 : 0;
		bodies.push(wire(x, y, end, y), globalLabel(port, end, y, angle));
		pins.push(`(pin ${quote(port.name)} ${port.direction} (at ${x} ${y} ${angle}) (uuid "${randomUUID()}") (effects (font (size 1.27 1.27)) (justify ${side === "left" ? "left" : "right"})))`);
		if (drivenInputs.includes(port.name)) {
			const tap = 97.78999999999999;
			const flagY = y - 2.54;
			bodies.push(wire(tap, y, tap, flagY), `(junction (at ${tap} ${y}) (diameter 0) (color 0 0 0 0) (uuid "${randomUUID()}"))`);
			bodies.push(flagInstance(projectName, `/${rootUuid}`, `#FLG0${++flagNumber}`, tap, flagY));
		}
	}
	const rootCache = flagCache ?? "";
	return `(kicad_sch
  (version 20250114)
  (generator "eeschema")
  (generator_version "10.0")
  (uuid "${rootUuid}")
  (paper "A4")
  (title_block (title ${quote(sheetName)}))
  (lib_symbols ${rootCache})
  ${bodies.join("\n  ")}
  (sheet (at ${sx} ${sy}) (size ${sw} ${sh}) (exclude_from_sim no) (in_bom yes) (on_board yes) (dnp no)
    (stroke (width 0.1524) (type solid)) (fill (color 0 0 0 0)) (uuid "${sheetUuid}")
    (property "Sheetname" ${quote(sheetName)} (at ${sx} 74.93 0) (effects (font (size 1.27 1.27))))
    (property "Sheetfile" ${quote(childFile)} (at ${sx} ${sy + sh + 1.27} 0) (effects (font (size 1.27 1.27))))
    ${pins.join("\n    ")}
    (instances (project ${quote(projectName)} (path "/${rootUuid}" (page "2")))))
  (sheet_instances (path "/" (page "1")))
)
`;
}
/** Build a project without consulting or modifying PCB footprints. */
function buildProject(edited, projectName, sheetName, expectedPorts, drivenInputs, powerLibrary, sourceProjectText, childPowerFlags = []) {
	edited = alignVendorSymbolIds(edited);
	const sourceRoot = parse(edited);
	if (sourceRoot.head !== "kicad_sch") throw new Error("edited source is not a KiCad schematic");
	if (children(sourceRoot, "sheet").length > 0) throw new Error("source module contains child sheets; project assembly requires a single-sheet source");
	const ports = portLabels(sourceRoot);
	const actual = new Map(ports.map((port) => [port.name, port.direction]));
	if (new Set(expectedPorts.map((port) => port.name)).size !== expectedPorts.length) throw new Error("expectedPorts contains duplicate names");
	if (actual.size === 0 || actual.size !== expectedPorts.length || expectedPorts.some((port) => actual.get(port.name) !== port.direction)) {
		const expected = new Map(expectedPorts.map((port) => [port.name, port.direction]));
		const missing = expectedPorts.filter((port) => !actual.has(port.name));
		const unlisted = ports.filter((port) => !expected.has(port.name));
		const mismatched = expectedPorts.filter((port) => actual.has(port.name) && actual.get(port.name) !== port.direction);
		const details = [
			missing.length > 0 ? `expected but absent from edited sheet: ${JSON.stringify(missing)}` : void 0,
			unlisted.length > 0 ? `edited labels absent from expectedPorts: ${JSON.stringify(unlisted)}` : void 0,
			mismatched.length > 0 ? `direction mismatches (expected -> edited): ${mismatched.map((port) => `${JSON.stringify(port.name)} ${port.direction} -> ${actual.get(port.name)}`).join(", ")}` : void 0,
			actual.size === 0 ? "edited sheet has no hierarchical labels" : void 0
		].filter((detail) => detail !== void 0);
		throw new Error(`hierarchy labels do not match expectedPorts: ${details.join("; ")}. expectedPorts must list every edited hierarchical label with its actual direction; inspect or explicitly edit the labels before retrying.`);
	}
	if (new Set(drivenInputs).size !== drivenInputs.length || drivenInputs.some((name) => actual.get(name) !== "input")) throw new Error("drivenInputs must name distinct input hierarchy labels");
	const cached = required(sourceRoot, "lib_symbols");
	const symbols = children(sourceRoot, "symbol");
	const used = new Set(symbols.map((form) => value(required(form, "lib_id"))));
	const cacheMap = new Map(children(cached, "symbol").map((form) => [value(form), form]));
	if (cacheMap.size !== children(cached, "symbol").length) throw new Error("duplicate cached symbol IDs");
	for (const id of used) if (!cacheMap.has(id)) throw new Error(`symbol cache lacks used lib_id: ${id}`);
	const shortNames = /* @__PURE__ */ new Map();
	for (const id of used) {
		const split = id.indexOf(":");
		if (split < 1 || split === id.length - 1) throw new Error(`cached symbol has no library nickname: ${id}`);
		const short = id.slice(split + 1);
		const old = shortNames.get(short);
		if (old !== void 0 && old !== id) throw new Error(`cached symbols collide at ${short}`);
		shortNames.set(short, id);
	}
	const rootUuid = randomUUID();
	const sheetUuid = randomUUID();
	const existingFlagNumbers = [...symbols].map(symbolReference).map((ref) => /^#FLG0(\d+)$/u.exec(ref)?.[1]).filter((number) => number !== void 0).map(Number);
	const firstFlagNumber = Math.max(0, ...existingFlagNumbers);
	const edits = [];
	const references = [];
	for (const form of symbols) {
		const oldId = value(required(form, "lib_id"));
		const short = oldId.slice(oldId.indexOf(":") + 1);
		const id = required(form, "lib_id");
		edits.push({
			start: id.start,
			end: id.end,
			text: `(lib_id ${quote(`${projectName}:${short}`)})`
		});
		for (const libName of children(form, "lib_name")) edits.push(deleteForm(edited, libName));
		const ref = symbolReference(form);
		references.push(ref);
		const unit = value(required(form, "unit"));
		const instance = `(instances (project ${quote(projectName)} (path "/${rootUuid}/${sheetUuid}" (reference ${quote(ref)}) (unit ${unit}))))`;
		const old = children(form, "instances");
		if (old.length !== 1) throw new Error(`symbol ${ref} must have one instances block`);
		edits.push({
			start: old[0].start,
			end: old[0].end,
			text: instance
		});
	}
	const libraryBlocks = [];
	for (const form of children(cached, "symbol")) {
		const id = value(form);
		if (!used.has(id)) {
			edits.push(deleteForm(edited, form));
			continue;
		}
		const short = id.slice(id.indexOf(":") + 1);
		const raw = edited.slice(form.start, form.end);
		edits.push({
			start: form.start,
			end: form.end,
			text: renameHead(raw, id, `${projectName}:${short}`)
		});
		libraryBlocks.push(renameHead(raw, id, short));
	}
	for (const form of children(sourceRoot, "sheet_instances")) edits.push(deleteForm(edited, form));
	for (const form of children(sourceRoot, "title_block")) edits.push(deleteForm(edited, form));
	const childForms = childFlagForms(sourceRoot, projectName, `/${rootUuid}/${sheetUuid}`, childPowerFlags, firstFlagNumber + drivenInputs.length + 1);
	edits.push({
		start: sourceRoot.end - 1,
		end: sourceRoot.end - 1,
		text: `\n  (title_block (title ${quote(sheetName)}))\n  ${childForms.join("\n  ")}\n`
	});
	const existingFlag = shortNames.get("PWR_FLAG");
	if ((drivenInputs.length > 0 || childPowerFlags.length > 0) && existingFlag !== void 0 && existingFlag !== "power:PWR_FLAG") throw new Error("source PWR_FLAG nickname is not from the KiCad power library");
	const flagCache = drivenInputs.length > 0 || childPowerFlags.length > 0 ? existingFlag === void 0 ? powerFlagSymbol(powerLibrary ?? "") : edited.slice(cacheMap.get(existingFlag).start, cacheMap.get(existingFlag).end) : void 0;
	const renamedFlagCache = flagCache === void 0 ? void 0 : renameHead(flagCache, existingFlag ?? "PWR_FLAG", `${projectName}:PWR_FLAG`);
	if (childPowerFlags.length > 0 && existingFlag === void 0) edits.push({
		start: cached.end - 1,
		end: cached.end - 1,
		text: `\n    ${renamedFlagCache}\n  `
	});
	const child = applyEdits(edited, edits);
	parse(child);
	if (flagCache !== void 0 && existingFlag === void 0) libraryBlocks.push(flagCache);
	const symbolLibrary = `(kicad_symbol_lib\n  (version 20251024)\n  (generator "kicad_symbol_editor")\n  (generator_version "10.0")\n  ${libraryBlocks.join("\n  ")}\n)\n`;
	const symbolTable = `(sym_lib_table\n  (version 7)\n  (lib (name ${quote(projectName)})(type "KiCad")(uri "\${KIPRJMOD}/${projectName}.kicad_sym")(options "")(descr ""))\n)\n`;
	const root = buildRoot(projectName, sheetName, `${projectName}_module.kicad_sch`, rootUuid, sheetUuid, ports, drivenInputs, drivenInputs.length > 0 ? renamedFlagCache : void 0, firstFlagNumber);
	parse(root);
	parse(symbolLibrary);
	parse(symbolTable);
	const imported = sourceProjectText === void 0 ? {
		imported: [],
		droppedErcExclusions: 0
	} : importProjectSettings(sourceProjectText);
	return {
		root,
		child,
		symbolLibrary,
		symbolTable,
		project: JSON.stringify({
			board: {
				design_settings: {},
				layer_presets: [],
				viewports: []
			},
			...imported.ercSeverities === void 0 ? {} : { erc: {
				erc_exclusions: [],
				meta: { version: 0 },
				pin_map: [],
				severities: imported.ercSeverities
			} },
			libraries: {
				pinned_footprint_libs: [],
				pinned_symbol_libs: []
			},
			meta: {
				filename: `${projectName}.kicad_pro`,
				version: 1
			},
			net_settings: { classes: [{
				name: "Default",
				clearance: .2,
				track_width: .25,
				via_diameter: .6,
				via_drill: .3,
				wire_width: 6
			}] },
			pcbnew: {
				last_paths: {},
				page_layout_descr_file: ""
			},
			schematic: {
				legacy_lib_dir: "",
				legacy_lib_list: [],
				...imported.schematic,
				connection_grid_size: 50
			},
			sheets: [],
			text_variables: {},
			...imported.textVariables === void 0 ? {} : { text_variables: imported.textVariables }
		}, null, 2) + "\n",
		references,
		ports,
		importedProjectSettings: imported.imported,
		droppedSourceErcExclusions: imported.droppedErcExclusions
	};
}
//#endregion
//#region src/schematic/footprint-links.ts
function property$1(form, name) {
	return children(form, "property").find((p) => value(p) === name);
}
function pinNumbers(form) {
	const pins = /* @__PURE__ */ new Set();
	function walk(node) {
		if (node.head === "pin") {
			const number = children(node, "number")[0];
			if (number) pins.add(value(number));
		}
		for (const item of node.items) if (typeof item !== "string") walk(item);
	}
	walk(form);
	return [...pins].sort();
}
function footprintRequirements(text) {
	const root = parse(alignVendorSymbolIds(text));
	if (root.head !== "kicad_sch") throw new Error("Expected a KiCad schematic");
	const cache = children(root, "lib_symbols")[0], definitions = cache ? children(cache, "symbol") : [];
	return children(root, "symbol").flatMap((instance) => {
		const reference = property$1(instance, "Reference"), libId = value(children(instance, "lib_id")[0]);
		const ref = reference ? value(reference, 2) : "";
		if (ref.startsWith("#") || libId.startsWith("power:") || children(instance, "on_board").some((p) => value(p) === "no")) return [];
		if (!ref) throw new Error("Physical instance is missing Reference");
		const definition = definitions.find((p) => value(p) === libId);
		if (!definition) throw new Error(`Missing embedded symbol: ${libId}`);
		const fp = property$1(instance, "Footprint");
		return [{
			reference: ref,
			libId,
			value: property$1(instance, "Value") ? value(property$1(instance, "Value"), 2) : "",
			footprintId: fp ? value(fp, 2) : "",
			pinNumbers: pinNumbers(definition),
			dnp: children(instance, "dnp").some((p) => value(p) === "yes")
		}];
	});
}
function assignFootprintText(text, mappings) {
	const root = parse(text), edits = [];
	const seen = /* @__PURE__ */ new Set();
	for (const instance of children(root, "symbol")) {
		const p = property$1(instance, "Reference"), ref = p ? value(p, 2) : "", id = mappings[ref];
		if (id === void 0) continue;
		if (!/^[^:\r\n]+:[^:\r\n]+$/.test(id)) throw new Error(`Invalid footprint ID for ${ref}`);
		seen.add(ref);
		const fp = property$1(instance, "Footprint");
		if (fp) edits.push({
			start: fp.start,
			end: fp.end,
			text: text.slice(fp.start, fp.end).replace(/^(\(property\s+"Footprint"\s+)"(?:\\.|[^"\\])*"/, (_m, prefix) => prefix + quote(id))
		});
		else edits.push({
			start: instance.end - 1,
			end: instance.end - 1,
			text: `\n(property "Footprint" ${quote(id)} (at 0 0 0) (effects (font (size 1.27 1.27)) (hide yes)))\n`
		});
	}
	for (const ref of Object.keys(mappings)) if (!seen.has(ref)) throw new Error(`Unknown footprint mapping reference: ${ref}`);
	return applyEdits(text, edits);
}
/** Check the project library table and actual files, not merely nonempty Footprint fields. */
async function auditFootprints(text, projectDir, fs, signal) {
	const project = await fs.resolve(projectDir, { signal }), table = await fs.resolve(join(projectDir, "fp-lib-table"), { signal });
	if (!fs.contains(project, table)) throw new Error("Footprint table escapes projectDir");
	const info = await fs.stat(table, signal), libraries = /* @__PURE__ */ new Map();
	if (info) {
		const parsed = parse(await fs.readText(table, signal));
		if (parsed.head !== "fp_lib_table") throw new Error("Invalid footprint table");
		for (const lib of children(parsed, "lib")) libraries.set(value(children(lib, "name")[0]), value(children(lib, "uri")[0]));
	}
	const unresolved = [];
	const requirements = footprintRequirements(text);
	for (const part of requirements) {
		const pieces = part.footprintId.split(":"), uri = libraries.get(pieces[0]);
		if (pieces.length !== 2 || !uri || !uri.startsWith("${KIPRJMOD}/") || /[\\/]/.test(pieces[1])) {
			unresolved.push({
				...part,
				reason: "No project-local footprint registration"
			});
			continue;
		}
		const file = await fs.resolve(join(projectDir, uri.slice(12), `${pieces[1]}.kicad_mod`), { signal });
		if (!fs.contains(project, file) || (await fs.stat(file, signal))?.type !== "file") unresolved.push({
			...part,
			reason: "Local footprint file missing or outside project"
		});
	}
	return {
		status: unresolved.length ? "unresolved" : "ready",
		total: requirements.length,
		resolved: requirements.length - unresolved.length,
		unresolved
	};
}
//#endregion
//#region src/schematic/preview-diagnostics.ts
/** File-format diagnostics for preview preflight and KiCad export failures. */
/** Preserve JSON diagnostics in the DSH failed-tool result instead of a successful output.
* @param details Located problems or the original CLI failure and recovery guidance.
*/
var PreviewError = class extends Error {
	details;
	constructor(details) {
		super(JSON.stringify(details));
		this.details = details;
		this.name = "PreviewError";
	}
};
/** Parse one preview source and reject known file-format errors without editing it.
* @param text Exact source contents, including quoted and unquoted atoms.
* @param schematicPath File reported in a failed tool result, including child files.
* @returns Parsed root for source mapping; throws PreviewError for detected problems.
*/
function validatePreviewSchematic(text, schematicPath) {
	let root;
	try {
		root = parse(text);
	} catch (error) {
		throw new PreviewError({
			status: "error",
			code: "SCHEMATIC_INVALID_SYNTAX",
			stage: "format_preflight",
			schematicPath,
			message: "The schematic S-expression could not be parsed.",
			diagnostics: [{
				field: "document",
				message: error instanceof Error ? error.message : String(error),
				suggestion: "Correct the schematic parentheses and string syntax in the project copy."
			}],
			retryUnchanged: false,
			nextAction: "Repair the reported schematic syntax before retrying preview. Do not change image dimensions or outputDir."
		});
	}
	if (root.head !== "kicad_sch") throw new PreviewError({
		status: "error",
		code: "SCHEMATIC_INVALID_ROOT",
		stage: "format_preflight",
		schematicPath,
		message: "The file must contain a kicad_sch root form.",
		diagnostics: [{
			field: "document",
			line: 1,
			column: 1,
			actual: root.head,
			expected: "kicad_sch",
			message: "This file is not a KiCad schematic.",
			suggestion: "Pass the project .kicad_sch file rather than a symbol library or other file."
		}],
		retryUnchanged: false,
		nextAction: "Select a KiCad schematic before retrying preview."
	});
	const diagnostics = [];
	for (const instances of children(root, "sheet_instances")) for (const path of children(instances, "path")) for (const page of children(path, "page")) {
		const atom = page.items[1];
		if (page.items.length === 2 && typeof atom === "string" && /^"(?:[^"\\]|\\.)*"$/u.test(atom)) continue;
		const prefix = text.slice(0, page.start);
		diagnostics.push({
			field: "sheet_instances.path.page",
			line: prefix.split("\n").length,
			column: page.start - prefix.lastIndexOf("\n"),
			actual: text.slice(page.start, page.end).slice(0, 200),
			expected: `(page ${quote(typeof atom === "string" && !atom.startsWith("\"") ? atom : "<existing-page-number>")})`,
			message: "The sheet page number must be one quoted string, not a numeric atom.",
			suggestion: "Quote the existing page number in the project copy; for example, change (page 1) to (page \"1\"). Keep the original page number."
		});
	}
	if (diagnostics.length > 0) throw new PreviewError({
		status: "error",
		code: "SCHEMATIC_INVALID_FIELD",
		stage: "format_preflight",
		schematicPath,
		message: "Known schematic field-format errors were found before SVG export.",
		diagnostics,
		retryUnchanged: false,
		nextAction: "Correct diagnostics in the project copy and its generator, then retry preview. No SVG or PNG was generated by this call. Do not change image dimensions or outputDir."
	});
	return root;
}
/** Convert a nonzero KiCad SVG exit into a failed-tool diagnostic without guessing a field.
* @param schematicPath Root passed to KiCad; the CLI may report an invalid child in its output.
* @param result Original process output and exit code.
* @returns Error containing failure stage, original output, and recovery instructions.
*/
function previewExportError(schematicPath, result) {
	const longOutput = [...result.stderr.matchAll(/['"]([^'"]+\.svg)['"]/gu)].map((match) => match[1]).find((path) => path.length >= 260);
	if (process.platform === "win32" && longOutput && /创建文件|(?:create|write).*file/iu.test(result.stderr)) return new PreviewError({
		status: "error",
		code: "PREVIEW_OUTPUT_PATH_TOO_LONG",
		stage: "svg_export",
		schematicPath,
		message: "KiCad reported a file creation failure at a Windows MAX_PATH-length SVG path.",
		diagnostics: [{
			field: "outputDir",
			actual: longOutput,
			message: `SVG output path has ${longOutput.length} characters.`,
			suggestion: "Use a shorter project-local outputDir."
		}],
		exitCode: result.exitCode,
		stdout: result.stdout,
		stderr: result.stderr,
		retryUnchanged: false,
		nextAction: "Retry with a shorter outputDir inside the workspace. Preserve the schematic and do not treat this output-file failure as invalid schematic syntax."
	});
	const loadFailed = /加载原理图失败|(?:failed|unable|cannot|could not) to (?:load|open) (?:the )?schematic|error loading schematic/iu.test(`${result.stderr}\n${result.stdout}`);
	return new PreviewError({
		status: "error",
		code: loadFailed ? "SCHEMATIC_LOAD_FAILED" : "KICAD_SVG_EXPORT_FAILED",
		stage: loadFailed ? "kicad_load" : "svg_export",
		schematicPath,
		message: loadFailed ? "KiCad could not load the schematic. The exact invalid field was not identified." : "KiCad SVG export failed. The exact cause was not identified.",
		diagnostics: [],
		exitCode: result.exitCode,
		stdout: result.stdout,
		stderr: result.stderr,
		retryUnchanged: false,
		nextAction: loadFailed ? "Inspect the reported schematic and referenced child files using the original CLI output or KiCad load diagnostics. Repair the project copy before retrying. Do not assume a page-number error, read a PNG, change image dimensions or outputDir, or export a netlist to repair loading." : "Use the original CLI output to diagnose the export failure before retrying. No preview PNG is available from this call; do not infer a file-format cause or construct image paths."
	});
}
//#endregion
//#region src/schematic/flat-layout.ts
/** Read schematic geometry and PNG headers for frame placement without rasterizing pixels. */
function xy(form) {
	return [Number(value(form, 1)), Number(value(form, 2))];
}
function box(points) {
	if (points.length === 0 || points.some((point) => point.some((item) => !Number.isFinite(item)))) throw new Error("layout has missing or invalid coordinates");
	const round = (number) => Number(number.toFixed(6));
	return {
		left: round(Math.min(...points.map((point) => point[0]))),
		top: round(Math.min(...points.map((point) => point[1]))),
		right: round(Math.max(...points.map((point) => point[0]))),
		bottom: round(Math.max(...points.map((point) => point[1])))
	};
}
/** Union non-empty object ranges.
* @param bounds Ranges in the same schematic coordinate system.
* @returns The enclosing range, or null for no visible content.
*/
function unionFlatBounds(bounds) {
	if (bounds.length === 0) return null;
	return box(bounds.flatMap((item) => [[item.left, item.top], [item.right, item.bottom]]));
}
function inflate(bounds, amount) {
	return {
		left: bounds.left - amount,
		top: bounds.top - amount,
		right: bounds.right + amount,
		bottom: bounds.bottom + amount
	};
}
function transform(point, origin, angle, library = false, mirror = "") {
	const radians = angle * Math.PI / 180;
	let x = point[0] * Math.cos(radians) - point[1] * Math.sin(radians);
	let y = point[0] * Math.sin(radians) + point[1] * Math.cos(radians);
	if (mirror === "y") x = -x;
	if (mirror === "x") y = -y;
	return [origin[0] + x, origin[1] + (library ? -y : y)];
}
function corners(bounds) {
	return [
		[bounds.left, bounds.top],
		[bounds.right, bounds.top],
		[bounds.left, bounds.bottom],
		[bounds.right, bounds.bottom]
	];
}
function hidden(form) {
	const effects = children(form, "effects")[0];
	return effects !== void 0 && (effects.items.includes("hide") || children(effects, "hide").some((item) => value(item) === "yes"));
}
/** Estimate a text block's span using deployment-selected font allowances.
* @param text Visible text, including line breaks.
* @param size KiCad font width and height.
* @param style Conservative character and line multipliers.
* @returns Width and height in millimetres; this is not KiCad font shaping.
*/
function flatTextSize(text, size, style) {
	const lines = text.split("\n");
	return [Math.max(1, ...lines.map((line) => [...line].length)) * size[0] * style.textWidthFactor, lines.length * size[1] * style.textHeightFactor];
}
function textBounds(form, text, style) {
	if (hidden(form)) return null;
	const at = children(form, "at")[0];
	if (at === void 0) return null;
	const effects = children(form, "effects")[0];
	const font = effects && children(effects, "font")[0];
	const size = font && children(font, "size")[0];
	const dimensions = flatTextSize(text, size ? xy(size) : [1.27, 1.27], style);
	const justify = effects && children(effects, "justify")[0];
	const left = justify?.items.includes("left") ? 0 : justify?.items.includes("right") ? -dimensions[0] : -dimensions[0] / 2;
	const top = justify?.items.includes("top") ? 0 : justify?.items.includes("bottom") ? -dimensions[1] : -dimensions[1] / 2;
	const local = {
		left,
		top,
		right: left + dimensions[0],
		bottom: top + dimensions[1]
	};
	const origin = xy(at), angle = Number(at.items[3] ?? 0);
	if ([
		"label",
		"global_label",
		"hierarchical_label"
	].includes(form.head)) return box(corners({
		left: -dimensions[0] - dimensions[1],
		top: -dimensions[1],
		right: dimensions[0] + dimensions[1],
		bottom: dimensions[1]
	}).map((point) => transform(point, origin, -angle)));
	return box(corners(local).map((point) => transform(point, origin, -angle)));
}
/** Read a PNG's physical placement using KiCad 10's wxWidgets resolution rules.
* @param root Schematic root, including its file version.
* @param form Embedded image form containing base64 PNG data.
* @returns Header dimensions and centred bounds; unsupported encodings require manual bounds.
*/
function flatImageBounds(root, form) {
	const data = required(form, "data");
	const encoded = data.items.slice(1).map((_item, index) => value(data, index + 1)).join("");
	if (!/^[A-Za-z0-9+/]+={0,2}$/u.test(encoded)) throw new Error("image data must be base64 PNG for automatic bounds; use manual frame bounds");
	const png = Buffer.from(encoded, "base64");
	if (png.length < 33 || !png.subarray(0, 8).equals(Buffer.from([
		137,
		80,
		78,
		71,
		13,
		10,
		26,
		10
	])) || png.toString("ascii", 12, 16) !== "IHDR" || png.readUInt32BE(8) !== 13) throw new Error("automatic image bounds support PNG headers only; use manual frame bounds for this image");
	const pixels = [png.readUInt32BE(16), png.readUInt32BE(20)];
	if (pixels.some((item) => item === 0)) throw new Error("PNG image has an empty dimension");
	let ppi = 300;
	for (let offset = 8; offset + 12 <= png.length;) {
		const length = png.readUInt32BE(offset), end = offset + length + 12;
		if (end > png.length) throw new Error("PNG chunk exceeds image data; use a valid source image");
		const type = png.toString("ascii", offset + 4, offset + 8);
		if (type === "pHYs") {
			if (length !== 9) throw new Error("invalid PNG pHYs length");
			const resolution = png.readUInt32BE(offset + 8), unit = png[offset + 16];
			const dpiX = unit === 1 ? Math.floor(resolution / 100) : resolution;
			if (dpiX > 1) ppi = unit === 1 ? Math.round(dpiX * 2.54) : dpiX;
		}
		if (type === "IDAT" || type === "IEND") break;
		offset = end;
	}
	const scaleForm = children(form, "scale")[0];
	const scale = scaleForm === void 0 ? 1 : Number(value(scaleForm));
	if (!Number.isFinite(scale) || scale <= 0) throw new Error("image scale must be positive for automatic bounds");
	const placementPpi = Number(value(required(root, "version"))) <= 20230121 ? 300 : ppi;
	const size = pixels.map((number) => Math.round(number * 25.4 * scale / placementPpi * 1e4) / 1e4);
	const [x, y] = xy(required(form, "at"));
	return {
		image: {
			pixels,
			ppi,
			scale,
			size
		},
		bounds: {
			left: x - size[0] / 2,
			top: y - size[1] / 2,
			right: x + size[0] / 2,
			bottom: y + size[1] / 2
		}
	};
}
function shapeBounds(form) {
	const points = [];
	for (const key of [
		"start",
		"end",
		"mid"
	]) for (const field of children(form, key)) points.push(xy(field));
	for (const pts of children(form, "pts")) for (const field of children(pts, "xy")) points.push(xy(field));
	if (form.head === "circle") {
		const [x, y] = xy(required(form, "center")), radius = Number(value(required(form, "radius")));
		points.push([x - radius, y - radius], [x + radius, y + radius]);
	}
	if (form.head === "arc" && points.length === 3) {
		const [a, b, c] = points;
		const d = 2 * (a[0] * (b[1] - c[1]) + b[0] * (c[1] - a[1]) + c[0] * (a[1] - b[1]));
		if (Math.abs(d) > 1e-9) {
			const squares = points.map(([x, y]) => x * x + y * y);
			const x = (squares[0] * (b[1] - c[1]) + squares[1] * (c[1] - a[1]) + squares[2] * (a[1] - b[1])) / d;
			const y = (squares[0] * (c[0] - b[0]) + squares[1] * (a[0] - c[0]) + squares[2] * (b[0] - a[0])) / d;
			const radius = Math.hypot(x - a[0], y - a[1]);
			points.push([x - radius, y - radius], [x + radius, y + radius]);
		}
	}
	return points.length === 0 ? null : box(points);
}
/** Estimate one object's visible range, including the selected cache body and properties.
* @param root Schematic with already aligned symbol IDs.
* @param form Top-level object to measure.
* @param style Template-controlled text allowances.
* @returns The visible range, or null for a hidden object; unsupported geometry throws.
*/
function flatObjectBounds(root, form, style) {
	if (form.head === "image") return flatImageBounds(root, form).bounds;
	if ([
		"text",
		"label",
		"global_label",
		"hierarchical_label"
	].includes(form.head)) return textBounds(form, value(form), style);
	if (form.head === "text_box") {
		const at = xy(required(form, "at")), size = xy(required(form, "size"));
		const field = required(form, "at"), angle = Number(field.items[3] ?? 0);
		return box(corners({
			left: 0,
			top: 0,
			right: size[0],
			bottom: size[1]
		}).map((point) => transform(point, at, -angle)));
	}
	if (form.head === "symbol") {
		const definition = children(required(root, "lib_symbols"), "symbol").find((item) => value(item) === value(required(form, "lib_id")));
		if (!definition || children(definition, "extends").length > 0) throw new Error("automatic bounds require an expanded symbol cache; use manual frame bounds");
		const at = required(form, "at"), origin = xy(at), angle = Number(value(at, 3));
		const mirror = children(form, "mirror")[0], axis = mirror ? value(mirror) : "";
		if (![
			0,
			90,
			180,
			270
		].includes(angle) || ![
			"",
			"x",
			"y"
		].includes(axis)) throw new Error("unsupported symbol transform for automatic bounds");
		const ranges = [];
		const unit = Number(value(required(form, "unit"))), convert = children(form, "convert")[0];
		const body = convert === void 0 ? 1 : Number(value(convert));
		for (const section of children(definition, "symbol")) {
			const suffix = /_(\d+)_(\d+)$/u.exec(value(section));
			if (!suffix) throw new Error("unsupported cache unit name for automatic bounds");
			if (Number(suffix[1]) !== 0 && Number(suffix[1]) !== unit || Number(suffix[2]) !== 0 && Number(suffix[2]) !== body) continue;
			for (const item of section.items) {
				if (typeof item === "string") continue;
				let local;
				if (item.head === "pin") {
					const at = required(item, "at"), start = xy(at);
					local = box([start, transform([Number(value(required(item, "length"))), 0], start, Number(value(at, 3)))]);
					const text = [children(item, "name")[0], children(item, "number")[0]].filter((field) => field !== void 0);
					const allowance = Math.max(0, ...text.map((field) => {
						const effects = children(field, "effects")[0], font = effects && children(effects, "font")[0];
						const size = font && children(font, "size")[0];
						return size ? xy(size)[1] * style.textHeightFactor : 0;
					}));
					local = inflate(local, allowance);
				} else if (item.head === "text") local = textBounds(item, value(item), style);
				else {
					local = shapeBounds(item);
					if (local === null) throw new Error(`unsupported symbol graphic ${item.head}; use manual frame bounds`);
				}
				if (local) ranges.push(box(corners(local).map((point) => transform(point, origin, angle, true, axis))));
			}
		}
		for (const field of children(form, "property")) {
			const bounds = textBounds(field, value(field, 2), style);
			if (bounds) ranges.push(bounds);
		}
		return unionFlatBounds(ranges.length === 0 ? [box([origin])] : ranges);
	}
	const shape = shapeBounds(form);
	if (shape) return shape;
	const at = children(form, "at")[0];
	if (at && ["junction", "no_connect"].includes(form.head)) return box([xy(at)]);
	throw new Error(`unsupported automatic layout object ${form.head}; use manual frame bounds`);
}
//#endregion
//#region src/schematic/flat.ts
/** Copy and edit one existing sheet using explicit objects and embedded symbol pins. */
/** Load explicit project and graphic templates; malformed configuration fails at plugin load.
* @param directory Absolute directory containing the flat skill's templates.
* @returns Parsed project, frame fragment, and validated numeric placement settings.
*/
function loadFlatTemplates(directory) {
	const project = JSON.parse(readFileSync(join(directory, "project.kicad_pro"), "utf8"));
	if (project === null || typeof project !== "object" || project.meta?.version !== 1 || typeof project.meta.filename !== "string" || !project.board || !project.net_settings || !project.libraries) throw new Error("flatTemplateDir/project.kicad_pro must contain KiCad project defaults and meta version 1");
	const style = JSON.parse(readFileSync(join(directory, "frame-style.json"), "utf8"));
	if (style === null || typeof style !== "object") throw new Error("frame-style.json must be an object");
	for (const key of [
		"inset",
		"titleOffset",
		"lineHeight",
		"wireWidth",
		"contentPadding",
		"grid",
		"textWidthFactor",
		"textHeightFactor"
	]) if (typeof style[key] !== "number" || !Number.isFinite(style[key]) || style[key] <= 0) throw new Error(`frame-style.json: ${key} must be a positive number`);
	const frame = readFileSync(join(directory, "module-frame.kicad_sch.fragment"), "utf8");
	for (const token of [
		"X1",
		"Y1",
		"X2",
		"Y2",
		"FRAME_UUID",
		"TITLE",
		"TITLE_X",
		"TITLE_Y",
		"TITLE_UUID",
		"DESCRIPTION",
		"DESCRIPTION_X",
		"DESCRIPTION_Y",
		"DESCRIPTION_UUID"
	]) if (!frame.includes(`{{${token}}}`)) throw new Error(`frame template lacks {{${token}}}`);
	return {
		project,
		frame,
		style
	};
}
function wrapFrameText(text, width) {
	const lines = [];
	for (const original of String(text).split("\n")) {
		const trimmed = original.trim();
		if (trimmed === "") continue;
		let rest = [...trimmed];
		while (rest.length > width) {
			lines.push(rest.slice(0, width).join(""));
			rest = rest.slice(width);
		}
		if (rest.length > 0) lines.push(rest.join(""));
	}
	return lines.length === 0 ? [""] : lines;
}

function rootOf(source) {
	const root = validatePreviewSchematic(source, "sourcePath");
	if (children(root, "sheet").length > 0) throw new Error("flat editor accepts single-sheet sources only");
	required(root, "uuid");
	required(root, "lib_symbols");
	return root;
}
function property(form, key) {
	const matches = children(form, "property").filter((item) => value(item) === key);
	if (matches.length !== 1) throw new Error(`expected one ${key} property in symbol`);
	return matches[0];
}
function reference(form) {
	return value(property(form, "Reference"), 2);
}
function id(form) {
	return value(required(form, "uuid"));
}
function point(form) {
	const at = [Number(value(form, 1)), Number(value(form, 2))];
	if (at.some((item) => !Number.isFinite(item))) throw new Error(`invalid coordinates in ${form.head}`);
	return at;
}
function replaceAtom(source, form, index, next) {
	const atom = [...source.slice(form.start, form.end).matchAll(/"(?:[^"\\]|\\.)*"|[^\s()]+/gu)][index];
	if (atom === void 0 || typeof form.items[index] !== "string") throw new Error(`unsupported atom ${index} in ${form.head}`);
	return {
		start: form.start + atom.index,
		end: form.start + atom.index + atom[0].length,
		text: next
	};
}
function pins(root, instance) {
	const libId = value(required(instance, "lib_id"));
	const matches = children(required(root, "lib_symbols"), "symbol").filter((item) => value(item) === libId);
	if (matches.length !== 1) throw new Error(`embedded symbol cache must uniquely match ${libId}`);
	const definition = matches[0];
	if (children(definition, "extends").length > 0) throw new Error(`inherited cache ${libId} must be expanded before pin connections`);
	const unit = Number(value(required(instance, "unit")));
	const convert = children(instance, "convert")[0];
	const body = convert === void 0 ? 1 : Number(value(convert));
	const at = required(instance, "at");
	const origin = point(at);
	const angle = Number(value(at, 3));
	if (![
		0,
		90,
		180,
		270
	].includes(angle)) throw new Error(`unsupported symbol angle for ${reference(instance)}`);
	const mirror = children(instance, "mirror")[0];
	const axis = mirror === void 0 ? "" : value(mirror);
	if (![
		"",
		"x",
		"y"
	].includes(axis)) throw new Error(`unsupported mirror for ${reference(instance)}`);
	const radians = angle * Math.PI / 180;
	return children(definition, "symbol").flatMap((section) => {
		const suffix = /_(\d+)_(\d+)$/u.exec(value(section));
		if (suffix === null) throw new Error(`unsupported cache unit name: ${value(section)}`);
		if (Number(suffix[1]) !== 0 && Number(suffix[1]) !== unit || Number(suffix[2]) !== 0 && Number(suffix[2]) !== body) return [];
		return children(section, "pin").map((pin) => {
			const local = point(required(pin, "at"));
			const rotatedX = local[0] * Math.cos(radians) - local[1] * Math.sin(radians);
			const rotatedY = local[0] * Math.sin(radians) + local[1] * Math.cos(radians);
			const x = axis === "y" ? -rotatedX : rotatedX;
			const y = axis === "x" ? -rotatedY : rotatedY;
			const round = (number) => Math.round(number * 1e6) / 1e6;
			return {
				number: value(required(pin, "number")),
				name: value(required(pin, "name")),
				electricalType: value(pin),
				at: [round(origin[0] + x), round(origin[1] - y)]
			};
		});
	});
}
/** List editable IDs and pin locations without inspecting net connectivity or writing files.
* @param source Exact source schematic text.
* @param style Optional template-selected text allowances for layout measurements.
* @returns Object IDs and component pins, plus PNG geometry and optional conservative bounds.
*/
function listFlatObjects(source, style) {
	rootOf(source);
	const root = rootOf(alignVendorSymbolIds(source));
	const types = /* @__PURE__ */ new Set([
		"symbol",
		"wire",
		"junction",
		"label",
		"global_label",
		"hierarchical_label",
		"no_connect",
		"text",
		"text_box",
		"rectangle",
		"polyline",
		"image"
	]);
	return root.items.filter((item) => typeof item !== "string" && (types.has(item.head) || children(item, "uuid").length === 1)).map((form) => {
		const object = {
			type: form.head,
			uuid: id(form)
		};
		const at = children(form, "at")[0];
		if (at !== void 0) object.at = point(at);
		if (form.head === "symbol") {
			object.reference = reference(form);
			object.libId = value(required(form, "lib_id"));
			object.unit = Number(value(required(form, "unit")));
			object.angle = Number(value(required(form, "at"), 3));
			object.mirror = children(form, "mirror").map((item) => value(item)).join("");
			const footprint = children(form, "property").find((item) => value(item) === "Footprint");
			if (footprint) object.footprint = value(footprint, 2);
			object.dnp = children(form, "dnp").some((item) => value(item) === "yes");
			object.value = value(property(form, "Value"), 2);
			try {
				object.pins = pins(root, form);
			} catch (error) {
				object.pinError = error instanceof Error ? error.message : String(error);
			}
		} else if (form.head === "wire") {
			const ends = children(required(form, "pts"), "xy");
			if (ends.length !== 2) throw new Error("flat editor expects two-endpoint wire forms");
			object.from = point(ends[0]);
			object.to = point(ends[1]);
		} else if ([
			"label",
			"global_label",
			"hierarchical_label",
			"text",
			"text_box"
		].includes(form.head)) object.name = value(form);
		if (form.head === "image") try {
			Object.assign(object, flatImageBounds(root, form));
		} catch (error) {
			object.boundsError = error instanceof Error ? error.message : String(error);
		}
		else if (style !== void 0) try {
			const bounds = flatObjectBounds(root, form, style);
			if (bounds) object.bounds = bounds;
		} catch (error) {
			object.boundsError = error instanceof Error ? error.message : String(error);
		}
		return object;
	});
}
/** Summarize all measured content before pagination; old rectangles are excluded by default.
* @param objects Complete object catalog with optional bounds.
* @param style Template-selected margins and grid.
* @returns Content bounds, a conservative frame range, and unmeasured object diagnostics.
*/
function summarizeFlatLayout(objects, style) {
	const content = objects.filter((object) => object.type !== "rectangle");
	const contentBounds = unionFlatBounds(content.flatMap((object) => object.bounds ? [object.bounds] : []));
	const issues = content.filter((object) => object.boundsError).map((object) => ({
		uuid: object.uuid,
		type: object.type,
		message: object.boundsError
	}));
	return {
		contentBounds,
		suggestedFrame: contentBounds ? frameRange(contentBounds, style, 0, 0) : null,
		issues
	};
}
function frameRange(bounds, style, textWidth, descriptionLines, titleHeight = 0, descriptionHeight = 0) {
	const floor = (number) => Number((Math.floor(number / style.grid) * style.grid).toFixed(6));
	const ceil = (number) => Number((Math.ceil(number / style.grid) * style.grid).toFixed(6));
	const start = [floor(bounds.left - style.contentPadding), floor(bounds.top - style.contentPadding - style.titleOffset - Math.max(style.lineHeight, titleHeight / 2))];
	return {
		start,
		end: [ceil(Math.max(bounds.right + style.contentPadding, start[0] + textWidth + style.inset * 2)), ceil(bounds.bottom + style.contentPadding + style.descriptionBottom + Math.max(style.lineHeight, Math.max(0, descriptionLines - 1) * style.lineHeight + descriptionHeight / 2))]
	};
}
function resolveFrame(frame, objects, templates) {
	if (!frame.autoBounds) return frame;
	const byId = new Map(objects.map((object) => [object.uuid, object]));
	const include = frame.objectUuids === void 0 ? void 0 : new Set(frame.objectUuids);
	const exclude = new Set(frame.excludeUuids);
	if (include && include.size !== frame.objectUuids.length || exclude.size !== frame.excludeUuids.length) throw new Error(`frame ${frame.name}: duplicate object selector`);
	for (const uuid of [...include ?? [], ...exclude]) {
		if (!byId.has(uuid)) throw new Error(`frame ${frame.name}: retained layout UUID not found: ${uuid}`);
		if (include?.has(uuid) && exclude.has(uuid)) throw new Error(`frame ${frame.name}: object appears in both include and exclude: ${uuid}`);
	}
	const content = objects.filter((object) => !exclude.has(object.uuid) && (include ? include.has(object.uuid) : object.type !== "rectangle"));
	const missing = content.filter((object) => object.boundsError);
	if (missing.length > 0) throw new Error(`frame ${frame.name}: automatic bounds unavailable: ${JSON.stringify(missing.map((object) => ({
		uuid: object.uuid,
		message: object.boundsError
	})))}; provide manual start/end, or explicitly exclude decoration from this frame`);
	const bounds = unionFlatBounds(content.flatMap((object) => object.bounds ? [object.bounds] : []));
	if (!bounds) throw new Error(`frame ${frame.name}: no visible selected content for automatic bounds`);
	const sampleTokens = {
		TITLE: quote(frame.name),
		DESCRIPTION: quote(frame.description)
	};
	const textSizes = children(rootOf(`(kicad_sch (version 20250114) (uuid "frame-template") (lib_symbols) ${templates.frame.replace(/\{\{([A-Z_0-9]+)\}\}/gu, (_all, token) => sampleTokens[token] ?? "0")})`), "text").map((text) => flatTextSize(value(text), point(required(required(required(text, "effects"), "font"), "size")), templates.style));
	return {
		name: frame.name,
		description: frame.description,
		...frameRange(bounds, templates.style, Math.max(0, ...textSizes.map((size) => size[0])), frame.description.split("\n").length, textSizes[0]?.[1], textSizes[1]?.[1])
	};
}
function endpoint(root, end, removed) {
	if (Array.isArray(end)) return end;
	const candidates = children(root, "symbol").filter((item) => reference(item) === end.reference && !removed.has(item)).flatMap((instance) => pins(root, instance)).filter((pin) => pin.number === end.pin);
	const locations = new Map(candidates.map((pin) => [pin.at.join(","), pin.at]));
	if (locations.size !== 1) throw new Error(`pin endpoint ${end.reference}.${end.pin} must resolve to one location; found ${locations.size}`);
	return [...locations.values()][0];
}
/** Apply an explicit plan and create a project copy in memory; no endpoint audit or external processes run.
* @param source Existing single-sheet source with embedded symbols.
* @param projectName ASCII project filename stem.
* @param plan Explicit edits and module frames with manual or automatic bounds.
* @param templates Validated project and graphic templates.
* @returns New schematic and project text, resolved frame coordinates, and applied edit counts.
*/
function buildFlatCopy(source, projectName, plan, templates) {
	if (!/^[A-Za-z][A-Za-z0-9_-]*$/u.test(projectName)) throw new Error("projectName must be an ASCII filename stem starting with a letter");
	rootOf(source);
	source = alignVendorSymbolIds(source);
	const root = rootOf(source);
	const objects = listFlatObjects(source);
	const removedRefs = new Set(plan.removeReferences);
	if (removedRefs.size !== plan.removeReferences.length || new Set(plan.removeUuids).size !== plan.removeUuids.length || new Set(plan.removeTextUuids).size !== plan.removeTextUuids.length) throw new Error("duplicate deletion selector");
	const selected = /* @__PURE__ */ new Set();
	for (const ref of removedRefs) {
		const matches = children(root, "symbol").filter((item) => reference(item) === ref);
		if (matches.length === 0) throw new Error(`reference not found: ${ref}`);
		for (const match of matches) selected.add(match);
	}
	for (const uuid of plan.removeUuids) {
		const matches = root.items.filter((item) => typeof item !== "string" && objects.some((object) => object.uuid === uuid && object.type === item.head) && children(item, "uuid").some((field) => value(field) === uuid));
		if (matches.length !== 1) throw new Error(`editable UUID must match one object: ${uuid}`);
		selected.add(matches[0]);
	}
	for (const uuid of plan.removeTextUuids) {
		const matches = root.items.filter((item) => typeof item !== "string" && ["text", "text_box"].includes(item.head) && id(item) === uuid);
		if (matches.length !== 1) throw new Error(`removeTextUuids must select one top-level text or text_box object: ${uuid}; electrical labels and symbol properties cannot be removed as annotations`);
		selected.add(matches[0]);
	}
	const edits = [...selected].map((form) => deleteForm(source, form));
	const changed = /* @__PURE__ */ new Set();
	for (const change of plan.setValues) {
		if (changed.has(change.reference)) throw new Error(`duplicate value change: ${change.reference}`);
		changed.add(change.reference);
		const matches = children(root, "symbol").filter((item) => reference(item) === change.reference && !selected.has(item));
		if (matches.length === 0) throw new Error(`retained reference not found: ${change.reference}`);
		for (const form of matches) edits.push(replaceAtom(source, property(form, "Value"), 2, quote(change.value)));
	}
	const labelIds = /* @__PURE__ */ new Set();
	for (const change of plan.setLabels) {
		if (labelIds.has(change.uuid)) throw new Error(`duplicate label change: ${change.uuid}`);
		labelIds.add(change.uuid);
		const forms = root.items.filter((item) => typeof item !== "string" && [
			"label",
			"global_label",
			"hierarchical_label"
		].includes(item.head) && id(item) === change.uuid && !selected.has(item));
		if (forms.length !== 1) throw new Error(`retained label not found: ${change.uuid}`);
		const form = forms[0];
		if (change.name !== void 0) edits.push(replaceAtom(source, form, 1, quote(change.name)));
		if (change.at !== void 0 || change.angle !== void 0) {
			const old = required(form, "at");
			const at = change.at ?? point(old);
			edits.push({
				start: old.start,
				end: old.end,
				text: `(at ${at[0]} ${at[1]} ${change.angle ?? Number(value(old, 3))})`
			});
		}
	}
	const additions = [];
	let segments = 0;
	for (const wire of plan.addWires) {
		const points = [
			endpoint(root, wire.from, selected),
			...wire.via,
			endpoint(root, wire.to, selected)
		];
		for (let index = 1; index < points.length; index++) {
			const from = points[index - 1], to = points[index];
			if (from[0] !== to[0] && from[1] !== to[1] || from[0] === to[0] && from[1] === to[1]) throw new Error("wire paths must use nonzero orthogonal segments; supply explicit via points");
			additions.push(`(wire (pts (xy ${from[0]} ${from[1]}) (xy ${to[0]} ${to[1]})) (stroke (width ${templates.style.wireWidth}) (type default)) (uuid ${quote(randomUUID())}))`);
			segments++;
		}
	}
	let layoutObjects = [];
	if (plan.frames.some((frame) => frame.autoBounds)) layoutObjects = listFlatObjects(applyEdits(source, [...edits, ...additions.length === 0 ? [] : [{
		start: root.end - 1,
		end: root.end - 1,
		text: `\n${additions.join("\n")}\n`
	}]]), templates.style);
	const resolvedFrames = plan.frames.map((frame) => resolveFrame(frame, layoutObjects, templates));
	for (const frame of resolvedFrames) {
		const [x1, y1] = frame.start, [x2, y2] = frame.end;
		const style = templates.style;
		// 说明改到框内左上角、标题下方起排：首行基线 = 框顶 + titleOffset + lineHeight，之后逐行向下加 lineHeight。
		// 旧实现在框底向上堆（y2 - descriptionBottom - (lines - 1) * lineHeight），与标题的左上锚点割裂。
		// 3.81 + 2.54 = 6.35 仍是 1.27 的整数倍；行距沿用 lineHeight（2.54）。
		const descriptionY = y1 + style.titleOffset + style.lineHeight;
		// 一行装不下时按「框宽 - 2*inset」折行：字宽按 字号 1.27 × textWidthFactor 估，宁少不多。
		const charsPerLine = Math.max(1, Math.floor((x2 - x1 - style.inset * 2) / (1.27 * style.textWidthFactor)));
		const descriptionLines = wrapFrameText(frame.description, charsPerLine);
		const lines = descriptionLines.length;
		const descriptionText = descriptionLines.join("\n");
		if (x2 <= x1 + style.inset * 2 || y2 <= descriptionY + (lines - 1) * style.lineHeight + style.inset) throw new Error(`module frame ${frame.name} is too small for its title and explanation`);

		const tokens = {
			X1: String(x1),
			Y1: String(y1),
			X2: String(x2),
			Y2: String(y2),
			FRAME_UUID: quote(randomUUID()),
			TITLE: quote(frame.name),
			TITLE_X: String(x1 + templates.style.inset),
			TITLE_Y: String(y1 + templates.style.titleOffset),
			TITLE_UUID: quote(randomUUID()),
			DESCRIPTION: quote(descriptionText),
			DESCRIPTION_X: String(x1 + templates.style.inset),
			DESCRIPTION_Y: String(descriptionY),
			DESCRIPTION_UUID: quote(randomUUID())
		};
		additions.push(templates.frame.replace(/\{\{([A-Z_0-9]+)\}\}/gu, (_all, token) => {
			if (tokens[token] === void 0) throw new Error(`unknown frame template token: ${token}`);
			return tokens[token];
		}));
	}
	const rootUuid = randomUUID();
	const oldRoot = required(root, "uuid");
	edits.push({
		start: oldRoot.start,
		end: oldRoot.end,
		text: `(uuid ${quote(rootUuid)})`
	});
	const instanceKeys = /* @__PURE__ */ new Set();
	for (const symbol of children(root, "symbol").filter((item) => !selected.has(item))) {
		const ref = reference(symbol), unit = value(required(symbol, "unit"));
		if (!/^\d+$/u.test(unit) || instanceKeys.has(`${ref}:${unit}`)) throw new Error(`duplicate or invalid symbol instance ${ref}:${unit}`);
		instanceKeys.add(`${ref}:${unit}`);
		for (const libName of children(symbol, "lib_name")) edits.push(deleteForm(source, libName));
		const libId = value(required(symbol, "lib_id"));
		if (children(required(root, "lib_symbols"), "symbol").filter((item) => value(item) === libId).length !== 1) throw new Error(`retained symbol cache must uniquely match ${libId}`);
		const instances = children(symbol, "instances");
		const next = `(instances (project ${quote(projectName)} (path ${quote(`/${rootUuid}`)} (reference ${quote(ref)}) (unit ${unit}))))`;
		if (instances.length > 1) throw new Error(`multiple instance blocks in ${ref}`);
		if (instances[0]) edits.push({
			start: instances[0].start,
			end: instances[0].end,
			text: next
		});
		else edits.push({
			start: symbol.end - 1,
			end: symbol.end - 1,
			text: ` ${next}`
		});
	}
	if (additions.length > 0) edits.push({
		start: root.end - 1,
		end: root.end - 1,
		text: `\n${additions.join("\n")}\n`
	});
	const schematic = applyEdits(source, edits);
	validatePreviewSchematic(schematic, projectName);
	const project = structuredClone(templates.project);
	project.meta.filename = `${projectName}.kicad_pro`;
	return {
		schematic,
		project: `${JSON.stringify(project, null, 2)}\n`,
		resolvedFrames,
		changes: {
			removedObjects: selected.size,
			changedValues: changed.size,
			changedLabels: labelIds.size,
			addedWireSegments: segments,
			addedFrames: plan.frames.length
		}
	};
}
//#endregion
//#region src/schematic/design-plan.ts
/** Required, version-bound design document input for schematic generation. */
const DESIGN_PLAN_MAX_BYTES = 1048576;
function designPlanReference(input) {
	const plan = input;
	if (!plan || typeof plan.path !== "string" || !plan.path.trim() || typeof plan.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(plan.sha256)) throw new Error("DESIGN_PLAN_REQUIRED: save the hardware design document, read it with run-design.mjs --read-plan <path>, then supply designPlan:{path,sha256}. Do not generate first and write the document afterwards.");
	return {
		path: plan.path,
		sha256: plan.sha256
	};
}
/** Structural check only; the model must still review engineering completeness. */
function inspectDesignPlan(path, text) {
	if (Buffer.byteLength(text, "utf8") > 1048576 || text.trim().length < 200 || !/^#\s+\S/m.test(text) || !/^##\s+\S/m.test(text)) throw new Error("DESIGN_PLAN_INCOMPLETE: provide a saved Markdown hardware plan with a title, substantive sections, and at least 200 characters. Review requirements, parts, circuits, connections and budgets before generation.");
	return {
		path,
		sha256: createHash("sha256").update(text).digest("hex"),
		text
	};
}
function matchDesignPlan(reference, text) {
	const plan = inspectDesignPlan(reference.path, text);
	if (plan.sha256 !== reference.sha256) throw new Error("DESIGN_PLAN_CHANGED: the document changed after it was read. Read the latest document and update the design script/connection plan before rebuilding with its new sha256.");
	return plan;
}
function readDesignPlan(path) {
	try {
		const canonical = realpathSync(path), info = statSync(canonical);
		if (!info.isFile() || info.size > 1048576) throw new Error("expected a document file no larger than 1 MiB");
		return inspectDesignPlan(canonical, new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(canonical)));
	} catch (error) {
		throw new Error(`DESIGN_PLAN_UNAVAILABLE: ${path}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
	}
}
function loadDesignPlan(input) {
	const reference = designPlanReference(input ?? {
		path: process.env.DSH_DESIGN_BRIEF_PATH,
		sha256: process.env.DSH_DESIGN_BRIEF_SHA256
	});
	const plan = readDesignPlan(reference.path);
	return matchDesignPlan({
		...reference,
		path: plan.path
	}, plan.text);
}
//#endregion
//#region src/schematic/grid.ts
/** Electrical schematic coordinates use KiCad's 50 mil connection grid. */
const SCHEMATIC_GRID_MM = 1.27;
function snapGrid(n) {
	if (!Number.isFinite(n)) throw new Error("GRID_COORDINATE_INVALID: expected finite millimetres");
	return Number((Math.round(n / SCHEMATIC_GRID_MM) * SCHEMATIC_GRID_MM).toFixed(6));
}
function gridPoint(p) {
	if (p.length !== 2) throw new Error("grid point requires two coordinates");
	return [snapGrid(p[0]), snapGrid(p[1])];
}
function onGrid(n) {
	return Number.isFinite(n) && Math.abs(n - snapGrid(n)) < 1e-6;
}
//#endregion
//#region src/schematic/grid-check.ts
/** Never round an existing circuit's wires and library pins independently: that can break nets. */
function assertSchematicGrid(source) {
	const failures = [];
	const root = parse(source), sheets = children(root, "sheet");
	const check = (name, p) => {
		if (!p.every(onGrid) && failures.length < 16) failures.push(`${name} (${p.join(", ")})`);
	};
	const flat = applyEdits(source, sheets.map((sheet) => ({
		start: sheet.start,
		end: sheet.end,
		text: ""
	})));
	for (const object of listFlatObjects(flat)) if (object.type === "symbol") {
		if (object.pinError) throw new Error(`GRID_PIN_UNRESOLVED: ${object.reference}: ${object.pinError}`);
		if (object.at) check(object.reference ?? "symbol", object.at);
		for (const pin of object.pins ?? []) check(`${object.reference}.${pin.number}`, pin.at);
	} else if (["wire", "bus"].includes(object.type)) {
		if (object.from) check(`${object.type} start`, object.from);
		if (object.to) check(`${object.type} end`, object.to);
	} else if ([
		"label",
		"global_label",
		"hierarchical_label",
		"junction",
		"no_connect"
	].includes(object.type) && object.at) check(object.type, object.at);
	for (const sheet of sheets) {
		for (const at of children(sheet, "at")) check("sheet", [Number(value(at, 1)), Number(value(at, 2))]);
		for (const pin of children(sheet, "pin")) for (const at of children(pin, "at")) check(`sheet pin ${value(pin)}`, [Number(value(at, 1)), Number(value(at, 2))]);
	}
	for (const kind of ["wire", "bus"]) for (const wire of children(root, kind)) for (const pts of children(wire, "pts")) for (const xy of children(pts, "xy")) check(kind, [Number(value(xy, 1)), Number(value(xy, 2))]);
	for (const entry of children(root, "bus_entry")) {
		const at = children(entry, "at")[0], size = children(entry, "size")[0];
		if (at && size) {
			const x = Number(value(at, 1)), y = Number(value(at, 2));
			check("bus entry", [x, y]);
			check("bus entry end", [x + Number(value(size, 1)), y + Number(value(size, 2))]);
		}
	}
	if (failures.length) throw new Error(`SCHEMATIC_OFF_GRID: expected 50 mil (1.27 mm). ${failures.join("; ")}. Fix source placement/routing or select a 50 mil compatible symbol; do not round library pins and connected wires separately.`);
}
//#endregion
export { required as A, buildProject as C, children as D, applyEdits as E, getKiCadPaths as M, resolveKiCadPaths as N, parse as O, alignVendorSymbolIds as S, normalizeCommonUnits as T, previewExportError as _, snapGrid as a, auditFootprints as b, loadDesignPlan as c, buildFlatCopy as d, listFlatObjects as f, PreviewError as g, flatTextSize as h, onGrid as i, value as j, quote as k, matchDesignPlan as l, summarizeFlatLayout as m, SCHEMATIC_GRID_MM as n, DESIGN_PLAN_MAX_BYTES as o, loadFlatTemplates as p, gridPoint as r, designPlanReference as s, assertSchematicGrid as t, readDesignPlan as u, validatePreviewSchematic as v, isCommonOnlyUnit as w, footprintRequirements as x, assignFootprintText as y };
