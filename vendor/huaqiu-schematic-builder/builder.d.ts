//#region src/schematic/flat-layout.d.ts
/** Axis-aligned range in schematic millimetres. Text ranges are conservative estimates. */
interface FlatBounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}
/** PNG placement metadata; image data is never returned to the model. */
interface FlatImage {
  pixels: [number, number];
  ppi: number;
  scale: number;
  size: [number, number];
}
/** Template-controlled margins, grid, and conservative text metrics. */
interface FlatLayoutStyle {
  contentPadding: number;
  grid: number;
  textWidthFactor: number;
  textHeightFactor: number;
}
//#endregion
//#region src/schematic/flat.d.ts
/** Coordinates in schematic millimetres. */
type FlatPoint = [number, number];
/** Explicit wire endpoint; pin numbers use the retained source symbol cache. */
type FlatEndpoint = FlatPoint | {
  reference: string;
  pin: string;
};
/** One graphic module frame and its visible explanation. */
type FlatFrame = {
  name: string;
  description: string;
} & ({
  start: FlatPoint;
  end: FlatPoint;
  autoBounds?: false;
} | {
  autoBounds: true;
  objectUuids?: string[];
  excludeUuids: string[];
});
/** Final frame coordinates, including automatically calculated ranges. */
interface ResolvedFlatFrame {
  name: string;
  description: string;
  start: FlatPoint;
  end: FlatPoint;
}
/** Supported edits; deleting a component does not delete surrounding wires. */
interface FlatPlan {
  removeReferences: string[];
  removeUuids: string[];
  /** Selected source annotations only; electrical objects are rejected. */
  removeTextUuids: string[];
  setValues: Array<{
    reference: string;
    value: string;
  }>;
  setLabels: Array<{
    uuid: string;
    name?: string;
    at?: FlatPoint;
    angle?: number;
  }>;
  addWires: Array<{
    from: FlatEndpoint;
    to: FlatEndpoint;
    via: FlatPoint[];
  }>;
  frames: FlatFrame[];
}
/** Editable top-level object returned by list action. */
interface FlatObject {
  type: string;
  uuid: string;
  reference?: string;
  libId?: string;
  unit?: number;
  angle?: number;
  mirror?: string;
  footprint?: string;
  dnp?: boolean;
  value?: string;
  name?: string;
  at?: FlatPoint;
  from?: FlatPoint;
  to?: FlatPoint;
  pinError?: string;
  pins?: Array<{
    number: string;
    name: string;
    at: FlatPoint;
    electricalType: string;
  }>;
  bounds?: FlatBounds;
  boundsError?: string;
  image?: FlatImage;
}
/** Deployment-selected templates shared with the flat skill. */
interface FlatTemplates {
  project: Record<string, unknown> & {
    meta: {
      filename: string;
      version: number;
    };
  };
  frame: string;
  style: FlatLayoutStyle & {
    inset: number;
    titleOffset: number;
    descriptionBottom: number;
    lineHeight: number;
    wireWidth: number;
  };
}
/** List editable IDs and pin locations without inspecting net connectivity or writing files.
 * @param source Exact source schematic text.
 * @param style Optional template-selected text allowances for layout measurements.
 * @returns Object IDs and component pins, plus PNG geometry and optional conservative bounds.
 */
declare function listFlatObjects(source: string, style?: FlatLayoutStyle): FlatObject[];
/** Apply an explicit plan and create a project copy in memory; no endpoint audit or external processes run.
 * @param source Existing single-sheet source with embedded symbols.
 * @param projectName ASCII project filename stem.
 * @param plan Explicit edits and module frames with manual or automatic bounds.
 * @param templates Validated project and graphic templates.
 * @returns New schematic and project text, resolved frame coordinates, and applied edit counts.
 */
declare function buildFlatCopy(source: string, projectName: string, plan: FlatPlan, templates: FlatTemplates): {
  schematic: string;
  project: string;
  resolvedFrames: ResolvedFlatFrame[];
  changes: {
    removedObjects: number;
    changedValues: number;
    changedLabels: number;
    addedWireSegments: number;
    addedFrames: number;
  };
};
//#endregion
//#region src/schematic/import-flat.d.ts
/** Explicit module placement and shared network names; other named nets remain private. */
interface FlatImportSpec {
  name: string;
  offset: FlatPoint;
  nets: Record<string, string>;
}
/** Imported object identities, renamed references and source-label anchors on the final sheet. */
interface FlatImportResult {
  references: Record<string, string>;
  ports: Record<string, FlatPoint[]>;
  netNames: Record<string, string>;
  objectUuids: string[];
}
//#endregion
//#region src/schematic/power-layout.d.ts
interface PowerPlacementPlan {
  placements: NonNullable<PowerLabelSpec['placements']>;
  diagnostics: {
    plannedCount: number;
    rotatedCount: number;
    movedCount: number;
    candidateCount: number;
    unresolved: Array<{
      uuid: string;
      net: string;
      at: FlatPoint;
      obstacleUuids: string[];
    }>;
    unmeasuredObjectUuids: string[];
  };
}
interface PowerPlanningOptions extends Pick<PowerLabelSpec, 'libraryPath' | 'nets'> {
  clearanceMm?: number;
  /** Maximum short cardinal lead, 0 disables movement. Default 5.08 mm. */
  maxMoveMm?: number;
}
//#endregion
//#region src/schematic/design-plan.d.ts
interface DesignPlanReference {
  path: string;
  sha256: string;
}
interface DesignPlan extends DesignPlanReference {
  text: string;
}
declare function readDesignPlan(path: string): DesignPlan;
declare function loadDesignPlan(input?: DesignPlanReference): DesignPlan;
//#endregion
//#region src/schematic/builder.d.ts
/** Explicit instance placement in millimetres; library files must be trusted project inputs. */
interface SymbolPlacement {
  libraryPath: string;
  libId: string;
  reference: string;
  at: FlatPoint;
  value?: string;
  angle?: 0 | 90 | 180 | 270;
  mirror?: 'x' | 'y';
  unit?: number;
  footprint?: string;
  referenceAt?: FlatPoint;
  valueAt?: FlatPoint;
  fieldAngle?: number;
  hideReference?: boolean;
  hideValue?: boolean;
}
/** Explicit deployment templates and page choice; no implicit file discovery. */
interface SchematicOptions {
  /** Saved plan version reviewed before generation; runner supplies this via environment. */
  designPlan?: DesignPlanReference;
  projectName: string;
  templateDir: string;
  paper: 'A4' | 'A3' | 'A2' | 'A1' | 'A0';
  title: string;
  /** Explicit shared power nets required before render/save; never inferred from names. */
  requiredPowerSymbols?: Record<string, string>;
}
/** Planned module rectangle; origin and size use sheet millimetres. */
interface ModuleRegionSpec {
  name: string;
  description: string;
  origin: FlatPoint;
  size: FlatPoint;
}
/** Explicit shared-net conversion; library Value must equal each selected network name. */
interface PowerLabelSpec {
  libraryPath: string;
  nets: Record<string, string>;
  placements?: Record<string, {
    at: FlatPoint;
    via?: FlatPoint[];
    angle?: 0 | 90 | 180 | 270;
    valueAt?: FlatPoint;
  }>;
}
/** Conservative power-symbol overlap hint; not an electrical check. */
interface PowerLayoutWarning {
  code: 'POWER_LAYOUT_OVERLAP';
  uuid: string;
  reference: string;
  otherUuid: string;
  otherType: string;
}
/** Converted label identity and final symbol pin position; explicit movement adds connected wire segments. */
interface PowerLabelReplacement {
  uuid: string;
  reference: string;
  net: string;
  libId: string;
  at: FlatPoint;
}
/** Current-build label identity and sheet coordinates; module identifies imported provenance. */
interface PowerLabelEntry {
  uuid: string;
  net: string;
  at: FlatPoint;
  angle: number;
  type: 'label' | 'global_label';
  module?: string;
}
/** Structural completion check, not connectivity or layout verification. */
interface PowerSymbolStatus {
  net: string;
  libId: string;
  symbolCount: number;
  remainingLabelUuids: string[];
}
/** Region-local script operations; changing its origin in the script moves the regenerated group. */
declare class ModuleRegion {
  private readonly schematic;
  private readonly origin;
  /** Keep one planned origin for symbols, properties, wire bends and annotations.
   * @param schematic Owning sheet. @param origin Planned top-left sheet coordinate.
   */
  constructor(schematic: Schematic, origin: FlatPoint);
  /** Convert a region-relative coordinate to sheet coordinates.
   * @param local Millimetres from the region's top-left. @returns Sheet coordinate.
   */
  at(local: FlatPoint): FlatPoint;
  /** Place an instance with region-relative position and explicit property anchors.
   * @param spec Actual symbol and local placement. @returns Instance UUID.
   */
  addSymbol(spec: SymbolPlacement): string;
  /** Resolve a placed pin as a region-relative coordinate.
   * @param reference Placed instance. @param number Actual pin number. @returns Local coordinate.
   */
  pin(reference: string, number: string): FlatPoint;
  private endpoint;
  /** Route local points or named pins through local explicit bends.
   * @param from Local point or pin. @param to Local point or pin. @param via Local bends.
   * @returns Segment UUIDs.
   */
  wire(from: FlatEndpoint, to: FlatEndpoint, via?: FlatPoint[]): string[];
  /** Add a local network label.
   * @param name Network name. @param at Local point or pin. @param angle Orthogonal angle. @returns UUID.
   */
  label(name: string, at: FlatEndpoint, angle?: 0 | 90 | 180 | 270): string;
  /** Mark an explicit branch or intentionally unused pin.
   * @param kind Marker kind. @param at Local point or pin. @returns UUID.
   */
  marker(kind: 'junction' | 'no_connect', at: FlatEndpoint): string;
  /** Add an explicitly connected child-sheet port at a local point or actual pin.
   * @param name Port name. @param at Local point or actual pin. @param angle Text rotation.
   * @returns Label UUID.
   */
  hierarchicalLabel(name: string, at: FlatEndpoint, angle?: 0 | 90 | 180 | 270): string;
}
/** Build a circuit through explicit script calls; generation errors throw before save. */
declare class Schematic {
  private readonly options;
  private readonly rootId;
  private readonly definitions;
  private readonly instances;
  private readonly graphics;
  private readonly references;
  private placedPins;
  private readonly frames;
  private readonly regions;
  private readonly importedModules;
  private readonly objectModules;
  private readonly requiredPowerSymbols;
  private readonly templates;
  private readonly designPlan;
  /** Load validated templates. @param options Project identity, page and template directory. */
  constructor(options: SchematicOptions);
  /** Reserve a non-overlapping fixed module frame before placing its circuit.
   * @param spec Model-planned size, origin, title and explanation.
   * @returns Local-coordinate operations; no content fitting or automatic placement is performed.
   */
  region(spec: ModuleRegionSpec): ModuleRegion;
  private source;
  /** Persist source-reference mappings in scripts after importModule returns final references. */
  assignFootprints(mappings: Record<string, string>): void;
  /** Merge an existing single-sheet circuit, isolating private nets and renumbering instances.
   * @param spec Source path, unique module name, global translation and explicit shared nets.
   * @returns Reference map, translated label anchors, net names and object UUIDs for frames.
   */
  importModule(spec: FlatImportSpec & {
    sourcePath: string;
    footprintMappingPath?: string;
  }): FlatImportResult;
  /** Place a symbol using its actual library definition, expanding simple inheritance.
   * @param spec Exact library symbol and model-selected placement.
   * @returns UUID for grouping this instance in a frame.
   */
  addSymbol(spec: SymbolPlacement): string;
  /** Read every placed pin in one catalog, including rotation and mirror transforms.
   * @returns Instance identities, exact sheet pins and explicit pin errors; no connectivity is inferred.
   */
  pinCatalog(): ReturnType<typeof listFlatObjects>;
  /** Resolve a placed symbol's numbered pin; ambiguous multi-unit matches fail.
   * @param reference Placed reference. @param number Actual library pin number.
   * @returns Transformed sheet coordinates in millimetres.
   */
  pin(reference: string, number: string): FlatPoint;
  private endpoint;
  /** Add explicitly routed orthogonal wire segments; no junctions are inferred.
   * @param from Pin or coordinate. @param to Pin or coordinate. @param via Explicit intermediate bends.
   * @returns UUIDs of generated segments for frame grouping.
   */
  wire(from: FlatEndpoint, to: FlatEndpoint, via?: FlatPoint[]): string[];
  /** Add a local electrical label at a pin or wire point.
   * @param name Exact network name. @param at Explicit anchor. @param angle Text rotation.
   * @returns Label UUID for grouping.
   */
  label(name: string, at: FlatEndpoint, angle?: 0 | 90 | 180 | 270): string;
  /** List only explicitly selected local/global labels in this build, before conversion.
   * UUIDs are fresh each build; select by module/net/coordinates and use this returned UUID.
   * @param nets Exact shared networks, never a heuristic power-name filter.
   * @returns Detached label records in sheet millimetres; hierarchical labels are excluded.
   */
  powerLabelCatalog(nets: readonly string[]): PowerLabelEntry[];
  /** Verify constructor-declared power-symbol delivery requirements before publication.
   * Each exact net must have a genuine power definition, matching libId and Value,
   * and no unconverted local/global label. Does not infer or merge power domains.
   * @returns Per-net completion counts; throws without mutating the sheet on failure.
   */
  checkPowerSymbols(): PowerSymbolStatus[];
  /** Plan bounded cardinal rotations, readable text positions and safe short straight leads.
   * Does not mutate the sheet; consume placements in replacePowerLabels in this same build.
   * Unresolved conservative overlaps are returned, not presented as a clean layout.
   */
  planPowerPlacements(spec: PowerPlanningOptions): PowerPlacementPlan;
  /** Replace explicitly shared local/global power labels using zero-length-pin power symbols.
   * @param spec Trusted library, exact net map and optional label-UUID placements with caller-routed bends.
   * @returns Replaced labels with retained UUIDs and network names; moved anchors receive explicit connecting wires.
   */
  replacePowerLabels(spec: PowerLabelSpec): PowerLabelReplacement[];
  /** Locate conservative overlaps around power symbols and their visible fields.
   * @returns Suspected object intersections; attached wire endpoints are excluded. Review hints in preview.
   */
  powerLayoutWarnings(): PowerLayoutWarning[];
  /** Add a passive hierarchy port connected at an explicit anchor; no connection is inferred.
   * @param name Port name. @param at Actual pin or sheet coordinate. @param angle Text rotation.
   * @returns Label UUID for a generated child sheet.
   */
  hierarchicalLabel(name: string, at: FlatEndpoint, angle?: 0 | 90 | 180 | 270): string;
  /** Add an explicit branch junction or intentionally unconnected pin marker.
   * @param kind Marker kind. @param at Pin or coordinate.
   * @returns Marker UUID.
   */
  marker(kind: 'junction' | 'no_connect', at: FlatEndpoint): string;
  /** Add a module frame with manual bounds or explicitly grouped automatic bounds.
   * @param frame Visible title, explanation and range selection; omitted excludeUuids resolves to an empty list.
   */
  frame(frame: {
    name: string;
    description: string;
  } & ({
    start: FlatPoint;
    end: FlatPoint;
    autoBounds?: false;
  } | {
    autoBounds: true;
    objectUuids?: string[];
    excludeUuids?: string[];
  })): void;
  /** Serialize the current design with existing frame and project templates.
   * @returns Schematic text, project JSON text, resolved frames and edit counts.
   */
  render(): ReturnType<typeof buildFlatCopy>;
  /** Write a new output pair without overwriting existing files; use a unique candidate directory.
   * @param directory Explicit output directory; created recursively when absent.
   * @returns Written paths, resolved frames and conservative power-layout warnings from the saved design. Errors may leave a partial pair.
   */
  save(directory: string): {
    schematicPath: string;
    projectPath: string;
    frames: ResolvedFlatFrame[];
    layoutWarnings: PowerLayoutWarning[];
    designPlan: DesignPlanReference;
  };
}
//#endregion
//#region src/runtime-paths.d.ts
/** Explicit paths override discovery; default command names still discover the host and PATH. */
declare function resolveKiCadPaths(executable?: string, env?: NodeJS.ProcessEnv): {
  kicadCliPath: string;
  symbolDir?: string;
};
//#endregion
//#region src/schematic/label-leads.d.ts
interface LabelTarget {
  pin(reference: string, number: string): FlatPoint;
  wire(from: FlatPoint, to: FlatPoint, via?: FlatPoint[]): unknown;
  label(name: string, at: FlatPoint, angle?: number): unknown;
}
/** Explicit, reusable label fanout. Caller chooses outward direction and clear lanes.
 * Coordinates stay in the target's coordinate system (sheet or region).
 * This does not infer pin orientation, avoid obstacles or validate connectivity.
 */
declare function attachPinLabel(target: LabelTarget, spec: {
  reference: string;
  pin: string;
  net: string;
  direction: 'left' | 'right' | 'up' | 'down';
  length?: number;
  lane?: number;
  pitch?: number;
}): {
  at: FlatPoint;
  label: unknown;
};
/** One side of a symbol: straight leads and labels over wires by default.
 * Does not infer pin sides or reroute existing connections. Inspect warnings in preview.
 */
declare function attachPinLabels(target: LabelTarget, spec: {
  reference: string;
  pins: {
    pin: string;
    net: string;
  }[];
  direction: 'left' | 'right' | 'up' | 'down';
  length?: number;
  alignAt?: number;
  minPitch?: number;
  textPosition?: 'overWire' | 'outside';
}): {
  items: {
    pin: string;
    net: string;
    at: FlatPoint;
    end: FlatPoint;
    label: unknown;
  }[];
  warnings: ({
    code: "LABEL_PITCH_TIGHT";
    pins: string[];
    pitch: number;
  } | {
    code: "LABEL_LEAD_SHORT";
    pins: string[];
  })[];
};
//#endregion
//#region src/schematic/grid.d.ts
/** Electrical schematic coordinates use KiCad's 50 mil connection grid. */
declare const SCHEMATIC_GRID_MM = 1.27;
declare function snapGrid(n: number): number;
declare function gridPoint(p: readonly number[]): [number, number];
//#endregion
export { ModuleRegion, ModuleRegionSpec, PowerLabelEntry, PowerLabelReplacement, PowerLabelSpec, PowerLayoutWarning, type PowerPlacementPlan, type PowerPlanningOptions, PowerSymbolStatus, SCHEMATIC_GRID_MM, Schematic, SchematicOptions, SymbolPlacement, attachPinLabel, attachPinLabels, gridPoint, loadDesignPlan, readDesignPlan, resolveKiCadPaths, snapGrid };