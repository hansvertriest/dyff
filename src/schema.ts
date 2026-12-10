/**
 * One JSON format for the base index, the PR overlay and the merged result.
 *
 * Node ids are stable across branches: "<file path>#<Class>.<member>" for class
 * members, "<file path>#<name>" for top-level declarations and "<file path>"
 * for the file itself (imports and other top-level code).
 */

export const SCHEMA_VERSION = 1;

export type IndexKind = 'base' | 'overlay' | 'merged';

export type NodeKind =
  | 'file'
  | 'class'
  | 'method'
  | 'constructor'
  | 'function'
  | 'variable'
  | 'interface'
  | 'type'
  | 'enum'
  /** A vue-router route record. */
  | 'route'
  /** A test case: an `it` or `test` call in a test file. */
  | 'test';

export type ChangeStatus = 'added' | 'modified' | 'removed';

/** A diff line. `o` is the line number on the old side, `n` on the new side. */
export interface DiffLine {
  t: '+' | '-' | ' ';
  text: string;
  o?: number;
  n?: number;
}

export interface Hunk {
  header: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: DiffLine[];
}

export interface Change {
  status: ChangeStatus;
  /** Only the hunk lines that fall inside this node. */
  hunks: Hunk[];
  signatureChanged?: boolean;
  previousSignature?: string;
  /** Line range on the base side, for modified and removed nodes. */
  previousRange?: [number, number];
  /** Id on the base side when the file was renamed, or when a test case kept its body but got a new title. */
  previousId?: string;
  /** A test case's description on the base side, for modified test cases. */
  previousTestCase?: TestCase;
  /** Set when the declaration's `@mechanic`/`@entity` tags changed, which counts as a change even when its code did not. */
  modelChanged?: boolean;
  /** The model tags on the base side when they changed; absent when the declaration had none. */
  previousModel?: ModelTag;
  /** What a modified or removed test case referred to on the base side (merged only): what its body no longer reaches, or what it used to cover. */
  previousUses?: string[];
}

/** What a test case checks, in words: its title, the suites around it and its assertions. No code. */
export interface TestCase {
  /** The test's own title. */
  title: string;
  /** Titles of the enclosing `describe` blocks, outermost first. */
  suites: string[];
  /** One plain sentence per assertion, in source order (e.g. "expects service.findOne(1) to equal { id: 1 }"). */
  expects: string[];
  /** Set when the test is skipped, focused or only a placeholder. */
  mode?: 'skip' | 'only' | 'todo';
}

/** A test case that reaches a node through references. */
export interface TestedBy {
  /** Id of the test case node. */
  test: string;
  /** Reference steps from the test to the node: 1 when the test refers to it itself. */
  steps: number;
}

/** An entry point: an HTTP route, message pattern, GraphQL operation, schedule, event handler or vue-router page. */
export interface Route {
  type: 'http' | 'message' | 'graphql' | 'schedule' | 'event' | 'page';
  /** HTTP verb, the decorator name for other types, or PAGE. */
  verb: string;
  /** Path relative to the controller (http), or the pattern/name. */
  path: string;
  /** Controller prefix joined with the path (http, excluding the global prefix), or the parent routes' paths joined with it (page). */
  fullPath?: string;
}

export interface Injection {
  /** Constructor parameter name. */
  param: string;
  kind: 'class' | 'token' | 'repository' | 'decorator';
  /** Class id, string token (quoted), or external name. */
  token: string;
  /** Node id the injection resolves to, when known. Filled in at finalize time for string tokens. */
  target?: string;
  /** Name of the decorator that set the token, e.g. Inject or InjectRepository. */
  decorator?: string;
  forwardRef?: boolean;
  optional?: boolean;
}

/** Whether a model tag names a mechanic (a piece of logic with one owner) or an entity (data the feature depends on). */
export type ModelKind = 'mechanic' | 'entity';

/** The fields of a mechanic or entity, as in the structural model. Mechanics use the first five, entities `holds`, `invariants` and `dependsOn`. */
export interface ModelFields {
  /** What it does, in one sentence (`@responsibility`). */
  responsibility?: string;
  /** The knowledge its consumers never need (`@hides`). */
  hides?: string;
  /** Inputs to outputs, in plain terms (`@interface`). */
  interface?: string;
  /** Ids of the mechanics and entities it depends on (`@dependsOn a, b`). */
  dependsOn?: string[];
  /** The naive approach and why it is worse (`@rejected`). */
  rejected?: string;
  /** What an entity holds (`@holds`). */
  holds?: string;
  /** Rules that must always be true of an entity, one per `@invariant` tag. */
  invariants?: string[];
}

/** The structural-model tags in a declaration's JSDoc: `@mechanic <id>` or `@entity <id>`, and the fields when this is the home declaration. */
export interface ModelTag extends ModelFields {
  kind: ModelKind;
  /** Kebab-case slug, unique per repo (`unit-conversion`). */
  id: string;
  /** Ids of further `@mechanic`/`@entity` tags on the same declaration. A symbol belongs to one, so these are ignored and reported. */
  extraIds?: string[];
}

export interface SymbolNode {
  id: string;
  kind: NodeKind;
  name: string;
  file: string;
  /** Module id (directory of the owning *.module.ts, or an implicit folder group). */
  module: string;
  /** 1-based inclusive line range, decorators included. */
  range: [number, number];
  /** First line of the JSDoc block right above the declaration, when it has one. The node's diff slice starts here, so it shows tag changes. */
  docStart?: number;
  /** Id of the containing class, for members. */
  parent?: string;
  exported?: boolean;
  /** Normalized parameter list and return type; used to detect signature changes. */
  signature?: string;
  /** Hash of the node's source text. */
  hash: string;
  decorators?: string[];
  route?: Route;
  injects?: Injection[];
  /** Outgoing references: ids of nodes this node refers to (exact, via the type checker). */
  uses: string[];
  /** The subset of `uses` that only occur in type positions (annotations, generics, implements). */
  typeUses?: string[];
  /** The subset of `uses` that are called, constructed with `new` or rendered as a JSX tag. */
  calls?: string[];
  /** Incoming references: ids of nodes that refer to this one. Derived from `uses`. */
  references: string[];
  /** Set when the node lives in a test file. */
  test?: boolean;
  /** The description of a test case node (kind "test"). */
  testCase?: TestCase;
  /** Test cases that reach this node, nearest first. Only in a merged index, and only on nodes outside test files. */
  testedBy?: TestedBy[];
  /** The mechanic or entity the declaration is tagged with in its JSDoc (for a file node: in the file's leading JSDoc block). Members and a file's symbols without a tag of their own belong to their class's or file's. */
  model?: ModelTag;
  change?: Change;
}

export interface ModuleImport {
  /** Name as written, e.g. UsersModule or TypeOrmModule. */
  name: string;
  /** Node id of the module class when it is in this codebase. */
  classId?: string;
  /** Module id, derived from classId. */
  module?: string;
  external: boolean;
  /** forRoot / forRootAsync / register / forFeature ... */
  dynamic?: string;
  forwardRef?: boolean;
}

export interface Provider {
  /** Class id, quoted string token, or external name. */
  token: string;
  /** How the provider is defined. */
  via: 'class' | 'useClass' | 'useValue' | 'useFactory' | 'useExisting' | 'unknown';
  /** Node id the provider resolves to (class, factory function, ...). */
  target?: string;
  /** Factory dependencies (`inject: [...]`). */
  inject?: string[];
}

export interface ModuleInfo {
  id: string;
  name: string;
  /** False for implicit folder groups (e.g. src/common) that have no *.module.ts. */
  declared: boolean;
  file?: string;
  classId?: string;
  global?: boolean;
  imports: ModuleImport[];
  providers: Provider[];
  /** Controller class ids. */
  controllers: string[];
  /** Exported class ids, module ids or tokens. */
  exports: string[];
  change?: { status: ChangeStatus };
}

export interface FileImport {
  spec: string;
  /** Resolved project-relative path (path aliases and index files resolved). */
  resolved?: string;
  names: string[];
  typeOnly?: boolean;
}

export interface FileInfo {
  path: string;
  module: string;
  test: boolean;
  hash: string;
  imports: FileImport[];
  change?: {
    status: ChangeStatus | 'renamed';
    oldPath?: string;
    additions: number;
    deletions: number;
    hunks: Hunk[];
    /** Imports on the base side, with renamed paths mapped to their new path. Only in a merged index; absent for added files. */
    previousImports?: FileImport[];
    /** A .vue file's changed <template> and <style> blocks, each with its own hunks (they belong to no symbol). */
    sections?: { name: 'template' | 'style'; hunks: Hunk[] }[];
  };
}

export interface PrInfo {
  /** What the change is, when it is not a whole branch (e.g. a post in dyffle watch). */
  title?: string;
  baseRef?: string;
  baseCommit?: string;
  headCommit?: string;
  /** Every path the diff touches, after the change (old path for deletions). */
  changedFiles: string[];
  deletedFiles: string[];
  renamedFiles: { from: string; to: string }[];
  /** Symbols that existed on the base side and are gone, with their old range and hunks. */
  deletedSymbols: SymbolNode[];
  /** Base id -> new id, for symbols in renamed files. */
  renamedSymbols: Record<string, string>;
  /** Changed files the indexer skipped (not TypeScript, or outside the project). */
  unindexedFiles: { path: string; oldPath?: string; status: string; additions: number; deletions: number; hunks: Hunk[] }[];
}

export interface DanglingReference {
  from: string;
  to: string;
  file: string;
  /** Likely new name, when an added symbol with the same parent looks like a rename. */
  maybeRenamedTo?: string;
}

export interface SignatureChange {
  id: string;
  before?: string;
  after?: string;
  /** Callers outside the PR: places the reviewer should check. */
  callersOutsidePr: string[];
  /** Callers the PR also touched. */
  callersInPr: string[];
}

export interface ModuleEdge {
  from: string;
  to: string;
  via: 'module-import' | 'file-import';
  forwardRef?: boolean;
}

export interface AffectedRoute {
  routeId: string;
  route: Route;
  /** The changed symbol the chain starts from. */
  changed: string;
  /** changed -> ... -> routeId */
  chain: string[];
}

export interface TestReach {
  id: string;
  /** Test files whose code reaches this symbol through references. */
  testFiles: string[];
  /** The test cases among them that reach it, nearest first. */
  testCases?: TestedBy[];
}

export interface Checks {
  danglingReferences: DanglingReference[];
  signatureChanges: SignatureChange[];
  newModuleDependencies: ModuleEdge[];
  removedModuleDependencies: ModuleEdge[];
  /** Module cycles in the merged graph whose modules were not already one cycle on the base side. */
  newCycles: string[][];
  /** All module cycles in the merged graph. */
  cycles: string[][];
  /** File import cycles in the merged graph whose files were not already one cycle on the base side. */
  newFileCycles: string[][];
  /** All file import cycles in the merged graph (runtime imports between non-test files). */
  fileCycles: string[][];
  affectedRoutes: AffectedRoute[];
  tests: TestReach[];
  untested: string[];
  summary: {
    filesChanged: number;
    additions: number;
    deletions: number;
    symbols: Record<ChangeStatus, number>;
    changedModules: string[];
    affectedModules: string[];
  };
}

export interface Index {
  schemaVersion: number;
  kind: IndexKind;
  tool: { name: string; version: string };
  generatedAt: string;
  /** Absolute path the index was built from (informational). */
  root: string;
  commit?: string;
  /** Value passed to app.setGlobalPrefix, if found. */
  globalPrefix?: string;
  modules: ModuleInfo[];
  files: FileInfo[];
  nodes: SymbolNode[];
  pr?: PrInfo;
  checks?: Checks;
  /** The structural model derived from the `model` tags on the nodes. In base and merged indexes, not in an overlay. */
  model?: Model;
  /** What the change did to the model: base model against merged model. Only in a merged index. */
  modelDiff?: ModelDiff;
  /** The design overlay the model was compared with (`dyffle.design.json` or `--design`), when one was given. */
  design?: Design;
  /** The model linked to that design: a status per id, edge checks and problems. Set wherever `model` is, when there is a design. */
  designLink?: DesignLink;
}

/** A mechanic or entity of the model with the code that belongs to it. */
export interface ModelElement extends ModelFields {
  kind: ModelKind;
  id: string;
  /** Node id of the home declaration: the first tagged one, in path order, that carries fields. */
  home?: string;
  /** Ids of the nodes that belong to it: tagged ones, and members and file symbols they cover. Like files and implementations, left out by `dyffle model --no-symbols`. */
  symbols?: string[];
  /** Files of those nodes. */
  files?: string[];
  /** Implementations: nodes outside test files and outside this element that refer to its nodes. */
  implementations?: string[];
  /** Ids of the other mechanics and entities its nodes refer to, to compare with `dependsOn`. */
  uses: string[];
}

export interface ModelWarning {
  /**
   * unknown-id: a tagged id with fields nowhere. conflict: a second declaration with fields, or the
   * same id as both mechanic and entity. several-ids: more than one id on one declaration.
   * unknown-dependency: a `dependsOn` id that is in the model nowhere.
   */
  type: 'unknown-id' | 'conflict' | 'several-ids' | 'unknown-dependency';
  id: string;
  /** For unknown-dependency: the id it depends on. */
  dependency?: string;
  /** The nodes involved, the winning one first. Left out by `dyffle model --no-symbols`. */
  nodes?: string[];
  message: string;
}

/** The structural model of a codebase, as `dyffle model` prints it. */
export interface Model {
  modelVersion: 1;
  /** Where it comes from: the tags in the code. */
  source: 'code';
  mechanisms: ModelElement[];
  entities: ModelElement[];
  warnings: ModelWarning[];
}

/** How one mechanic or entity fared in a change. Elements the change left alone are not listed. */
export interface ModelElementDiff {
  kind: ModelKind;
  id: string;
  /** added or removed: the id is tagged on one side only. changed: its kind or fields differ. touched: only its code or its nodes changed. */
  status: 'added' | 'removed' | 'changed' | 'touched';
  /** The fields that differ, for a changed element (`kind`, `responsibility`, `dependsOn`, ...). */
  fields?: string[];
  /** The base-side values of those fields (a field absent here was not set on the base side). */
  previous?: ModelFields & { kind?: ModelKind };
  /** How many of its nodes the change added, modified and removed. */
  counts: { added: number; modified: number; removed: number };
  /** Those nodes: added and modified ones as they belong on the merged side, removed ones on the base side. Like the retag lists, left out by `dyffle model --no-symbols`. */
  symbols?: { added: string[]; modified: string[]; removed: string[] };
  /** Nodes that moved to it from another element, or from none. */
  retaggedIn?: string[];
  /** Nodes that moved from it to another element, or to none. */
  retaggedOut?: string[];
}

/** What a change did to the model, as `dyffle model` prints it under `diff` for a merged index. */
export interface ModelDiff {
  mechanisms: ModelElementDiff[];
  entities: ModelElementDiff[];
  /** Nodes on both sides whose element changed. `from` or `to` is absent when the node had or has none. Left out by `dyffle model --no-symbols`. */
  retagged?: { symbol: string; from?: string; to?: string }[];
}

/** A mechanic or entity as a design plans it: the fields of the model, without links to code. */
export interface DesignElement extends ModelFields {
  kind: ModelKind;
  id: string;
}

/** A rule of the design that holds across elements. */
export interface DesignRule {
  id: string;
  text: string;
  /** Ids of the mechanics and entities it constrains. */
  appliesTo?: string[];
}

/** A question the design leaves open, with the options and the ids an answer would change. */
export interface DesignQuestion {
  id: string;
  question: string;
  options?: string[];
  affects?: string[];
}

/**
 * A design overlay (`dyffle.design.json`): a model planned before or beside the code. Same shape as
 * `dyffle model --no-symbols` output, with `source: "design"`, plus rules and open questions.
 * Other keys of that output (`uses`, `warnings`, `diff`) may be present and are ignored.
 */
export interface Design {
  modelVersion: 1;
  source: 'design';
  title?: string;
  mechanisms: DesignElement[];
  entities: DesignElement[];
  rules?: DesignRule[];
  openQuestions?: DesignQuestion[];
}

/**
 * How an id of the design or the code stands: planned (in the design, tagged nowhere), built (in both,
 * every field the design sets equal), differs (in both, some field differs), untracked (tagged, not in the design).
 */
export type DesignStatus = 'planned' | 'built' | 'differs' | 'untracked';

/** One field where the design and the code disagree. A value is absent when that side does not set it. */
export interface DesignDifference {
  /** `kind` or a field of the model (`responsibility`, `dependsOn`, ...). */
  field: string;
  design?: unknown;
  code?: unknown;
}

/** An id of the design or the code, with its status against the other side. */
export interface DesignLinkElement {
  kind: ModelKind;
  id: string;
  status: DesignStatus;
  /** For differs: the fields that differ, in model order. */
  differences?: DesignDifference[];
  /** Ids its code uses without declaring them in `dependsOn`. */
  undeclared?: string[];
  /** Ids in its `dependsOn` (code side) that are tagged but that its code never uses. */
  unused?: string[];
  /** Node id of its home declaration in the code. Left out by `dyffle model --no-symbols`. */
  home?: string;
}

/**
 * Something `dyffle model check` reports. Errors: conflict and several-ids. Warnings: unknown-id,
 * unknown-dependency (a dependency in neither the code nor the design), differs, untracked,
 * undeclared-dependency, unused-dependency, unknown-reference (a design id, rule or question naming an id
 * in neither side) and planned-dependency (code depending on an id the design plans but nobody tagged yet).
 */
export interface ModelProblem {
  severity: 'error' | 'warning';
  type: ModelWarning['type'] | 'differs' | 'untracked' | 'undeclared-dependency' | 'unused-dependency' | 'unknown-reference' | 'planned-dependency';
  id: string;
  message: string;
  /** The nodes involved. Left out by `dyffle model --no-symbols`. */
  nodes?: string[];
}

/** A model linked to a design, as `dyffle model` prints it under `design`. */
export interface DesignLink {
  title?: string;
  counts: Record<DesignStatus, number>;
  mechanisms: DesignLinkElement[];
  entities: DesignLinkElement[];
  /** Carried from the design, for display. */
  rules: DesignRule[];
  openQuestions: DesignQuestion[];
}

/** The result of `dyffle model check`: the model's warnings and the design link's problems, errors first. */
export interface ModelCheck {
  errors: number;
  warnings: number;
  problems: ModelProblem[];
}
