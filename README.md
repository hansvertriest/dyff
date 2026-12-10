# dyffle

Turn a NestJS or Vue codebase into a JSON graph of modules, files, classes and functions, with each one linked to the exact places it is referenced. Then overlay a pull request on that graph to see what the PR really touches.

For a PR, dyffle reports:

- every changed symbol (added / modified / removed), with its own slice of the diff
- **references the PR breaks**: unchanged code that still calls a symbol the PR removed or renamed
- **signature changes** and the callers outside the PR that should be checked
- **new module dependencies** and **new circular dependencies** (including `forwardRef`)
- **new circular imports between files** (runtime imports; type-only imports and tests don't count)
- **affected routes**: callers are followed upward to HTTP routes, message patterns, GraphQL resolvers, cron jobs and event handlers, e.g. `findOne → OrdersService.createForUser → OrdersController.create → POST /orders/:userId`
- **test reach**: which test cases reach each function, changed or not, described in words (title, suites, assertions) instead of code, and which changed code no test reaches
- **test changes as a diff of descriptions**: a test that was added, removed, renamed, moved to another `describe`, skipped or rewritten shows as −/+ lines of its title and assertions, with the changed words highlighted, never as code

On the map, each changed file or folder box lists what changed inside it: new (+), changed (~) and removed (−) functions, methods, classes and a `.vue` file's Template and Styles, with their line counts, grouped by class or by file, up to 8 rows and then "+ N more". Rows are labelled with the route a new symbol adds, "signature" when its signature changed, "no test" when no test reaches it, and "imports X" when a module gains an import. A box that only uses changed code lists the code in it that does ("calls removed legacyTotal"). Hovering or selecting a row draws its links to what it calls and what calls it; clicking it opens its file's panel at that symbol's diff. When a folder's changes sit deep in subfolders, the map opens the busiest folders a level further while it keeps about six boxes ("· N change areas" in the location bar), joining chains of single folders into one box.

In the viewer, code reads as a spec of its tests. Each file and folder box on the map rolls up its behaviours (test cases that test one of its functions directly), how many changed, and its gaps: untested functions and functions only exercised through their callers. With **Functions in layers** on, a folder that is one module shows its functions in layers by call depth from its entry points (entry points, logic, data and adapters, then what it calls in other modules), each card with its test badge. A folder or module panel starts with its spec: the contract (routes and functions called from outside), then what is inside folded per layer, then what it relies on. A class or file lists each function with its direct tests, a function's panel has its **Tests** (direct first, then "Through …" groups), and a red or amber note marks code no test reaches or that is only tested through its callers. A test case shows what it checks, and the PR summary has **Test changes**.

The analysis uses the TypeScript compiler (via [ts-morph](https://ts-morph.com)), so references are exact: two methods both named `create` are never confused, and path aliases and barrel files are resolved.

## Vue projects

`.vue` single-file components are indexed next to the `.ts` files:

- the `<script>` and `<script setup>` blocks are analyzed with the type checker, so top-level functions and variables become nodes at their real line numbers
- the template counts as a reference from the component to every component it renders (`<OrderRow>` or `<order-row>`) and every name it uses in bindings, events and `{{ }}`. A change to the template or styles marks the component as modified, and shows as its own Template or Styles diff next to the script's symbols
- vue-router route records (`{ path: '/orders/:id', component: ... }`, including `children` and lazy `() => import('./X.vue')`) are entry points, so a changed composable is followed up to the pages that use it: `formatTotal → OrderRow.vue → OrderDetail.vue → PAGE /orders/:id`
- a Vite `tsconfig.json` that only lists `references` is followed to `tsconfig.app.json` for path aliases such as `@/*`

Options API members (`methods`, `computed`, ...) are not separate nodes: they count as part of the component file.

## Install

```sh
npm install --save-dev dyffle
```

Requires Node 18.17+ and git (for `--base-ref`).

## How it works

dyffle works in two layers:

1. **Base index**: the whole codebase on `main`, indexed once (e.g. in CI on every merge) and cached.
2. **PR overlay**: only the files the PR changed. The whole PR branch is loaded so the type checker can resolve references, but only the changed files are walked. Each changed file is re-indexed in full and compared with its base version, so every symbol gets a `change` status.

`merge` swaps the overlay into the base index. References from unchanged files come from the base index (they are identical to `main`), and the checks run against the merged graph.

## CLI

```sh
# On main: index the whole codebase
dyffle index -o base.json

# On the PR branch: index the changed files (diff from the merge base with origin/main)
dyffle overlay --base-ref origin/main -o overlay.json

# Merge, run the checks, and write a Markdown summary
dyffle merge base.json overlay.json -o merged.json
dyffle report merged.json -o report.md

# Or overlay + merge + report in one step
dyffle pr --base base.json --base-ref origin/main -o merged.json --report report.md
```

```sh
# Look at the result
dyffle serve merged.json                    # interactive PR map on http://127.0.0.1:4173
dyffle html merged.json -o pr-map.html      # the same page as one self-contained file
dyffle serve base.json --design dyffle.design.json   # the whole codebase (no PR), e.g. to preview a design on it
dyffle report merged.json --map             # Markdown with a Mermaid module map (renders on GitHub)

# Keep a dyffle section up to date inside a PR description
gh pr view 12 --json body -q .body > body.md
dyffle report merged.json --map --embed-in body.md -o body.md
gh pr edit 12 --body-file body.md
```

`--embed-in` places the report between `<!-- dyffle:start -->` and `<!-- dyffle:end -->` markers: an earlier dyffle section is replaced, the rest of the description is kept.

Instead of `--base-ref` you can pass a diff: `--diff pr.diff`, or `--diff -` for stdin (for example `gh pr diff 123 | dyffle overlay --diff -`). The working tree must be the PR's head, and diff paths must be relative to `--root`. dyffle rebuilds the base version of each changed file by reverse-applying the diff.

| Option | |
| --- | --- |
| `--root <dir>` | Directory node ids are relative to (default: current directory) |
| `--tsconfig <file>` | Compiler options and path aliases (default: `<root>/tsconfig.json`) |
| `--include <glob>` | Files to index, repeatable (default: all `.ts` and `.vue` files under root) |
| `--exclude <glob>` | Extra files to skip, repeatable (`node_modules`, `dist`, `build`, `coverage`, `.dyffle` and `.d.ts` are always skipped) |
| `--depth <n>` | How many caller steps to follow for routes and tests (default 8) |
| `--design <file>` | Design overlay to link the model with, on `index`, `merge`, `pr`, `serve`, `html`, `watch` and `model` (default: `<root>/dyffle.design.json` when it exists). See [the design overlay](#a-design-to-compare-with-dyffledesignjson) |
| `-o, --out <file>` | Write to a file instead of stdout |
| `--pretty` | Indented JSON |
| `-q, --quiet` | No progress output on stderr |

### Commit by commit

`serve` and `html` also take several merged indexes, and the page gets a commit picker (← → and a list) to switch between them. You stay on the same module or folder when it exists in the other one. Each is listed under its file name, in the order given. For example, every commit of a branch against its parent:

```sh
git checkout -q main && dyffle index -q -o base.json
files=()
for c in $(git rev-list --reverse main..feature); do
  git checkout -q $c
  f="$(git log -1 --format='%h %s' | tr '/' '-').json"
  dyffle pr -q --base base.json --base-ref "$c^" -o "$f" && files+=("$f")
  dyffle index -q -o base.json
done
git checkout -q feature
dyffle serve "${files[@]}"
```

### Review comments

In `dyffle serve` or a `dyffle html` page, hover any diff line and click **+** to comment on it. The summary lists your comments and has a box for an overall comment. Comments stay in your browser, per head commit, until you delete them. (Under `dyffle watch` they are kept in the project instead; see below.)

A changed file's sidebar has a **Viewed** switch, and the map shows an eye on boxes that still hold changed files you haven't viewed. A file is viewed for the diff you saw: when its diff changes, it shows as **Changed since viewed** and counts as not viewed again.

**Copy comments** copies JSON that is the body of GitHub's [create a review](https://docs.github.com/en/rest/pulls/reviews#create-a-review-for-a-pull-request) call (`commit_id`, `body`, `comments` with `path`/`line`/`side`), plus a `dyffle.context` list with each comment's line of code and symbol (and, under `watch`, comments outside the diff, which `comments` leaves out). Paste it to Claude to put on the PR, or post it yourself:

```sh
pbpaste | gh api repos/{owner}/{repo}/pulls/12/reviews --input -
```

It has no `event`, so GitHub creates a pending review that you submit from the PR page.

### Live, next to Claude Code: `dyffle watch`

Run dyffle next to a project while you (or Claude Code) work on it:

```sh
dyffle watch --base-ref origin/main
```

It serves the viewer on http://127.0.0.1:4173 and keeps three kinds of dyffle up to date. The commit picker (← → and a list) and the **Changes** panel switch between them:

- **The whole branch, live.** The branch against its merge base with `--base-ref`, rebuilt whenever a file changes. Uncommitted and untracked files are included; ignored ones are not.
- **One per commit.** Every commit on the branch since the merge base, oldest first, each against its parent. Only first parents are followed, so a merged-in branch shows as its merge commit. A commit is built once, from a copy of its files, and cached. When a commit leaves the branch (amend, rebase, reset), its dyffle goes too.
- **Uncommitted.** The working tree against `HEAD`, untracked files included, rebuilt whenever a file changes.

The page updates on its own and stays on the dyffle it shows, also when a new commit appears. While you are writing a review comment it offers the update instead. Snapshots of the working tree are git trees written with a separate index file, so the real git index is not touched. The ref `refs/dyffle/live` points at the tree of the live dyffles, so `git gc` keeps uncommitted work they show; in a linked worktree it is `refs/dyffle/worktrees/<id>/live`, with git's id of that worktree, so sessions on several worktrees of one repository don't overwrite each other's. A session that finds objects missing anyway (from a gc before this ref existed, say) writes them again from the working tree. Everything else lives in `.dyffle/` in the project, which ignores itself in git:

| | |
| --- | --- |
| `.dyffle/live.json` | The merged index of the whole branch, as it is now |
| `.dyffle/commits/<sha>.json` | The merged index of one commit against its parent |
| `.dyffle/base-<commit>.json` | The base index at the merge base, built once (from a copy of that commit, not the working tree) |
| `.dyffle/reviews/<key>.json` | Your review of the whole branch (`live`), a commit (`commit-<sha>`) or the uncommitted changes (`uncommitted`), see below |
| `.dyffle/server.json` | The URL and process of the running `watch` |

Stop `watch` with Ctrl+C. Commit dyffles and reviews are kept, so a restart only builds what is new. Delete `.dyffle/` to start over.

> **Posts are gone.** Earlier versions had a feed of posts (`dyffle post`, `.dyffle/inbox/`). Commits now mark the steps of the work, so `dyffle post` exits with an error. `watch` no longer reads `.dyffle/posts/`, `.dyffle/inbox/` or `.dyffle/state.json`, and you can delete them.

**Reviewing under `watch`.** Comments, the overall comment and viewed files are kept in `.dyffle/reviews/` instead of the browser: one review per dyffle. Every open page shares them (your laptop and your phone, or `localhost` and a network address), and changes made on one page show on the others. The Changes panel shows how many comments each dyffle has.

**Whole files.** A changed file's sidebar has a **Diff | Whole file** switch. The whole file is the file with its diff laid over it: added lines marked, removed lines where they were. An unchanged file shows whole. A symbol's **Show in file** opens its file at the symbol. The text comes from the git tree the dyffle was built from (the commit, or the working tree at the last rebuild), so it matches the map even when the working tree has moved on. Only files in that dyffle are served.

Every line of a whole file takes comments. A comment on a line the diff doesn't show is marked **outside the diff**: GitHub won't take it on a PR, so **Copy comments** leaves it out of `comments` and lists it, with `outsideDiff: true`, in `dyffle.context` (which holds every comment).

A comment on the whole branch or on the uncommitted changes stays on its line while the code moves on. When the line no longer holds the code it was made on, the comment leaves the diff and is listed in the review as **outdated**, with the old code. A commit doesn't change, so its comments don't go outdated.

`dyffle comments` prints every review as Markdown, for Claude to act on, in the picker's order: the whole branch, the commits, then the uncommitted changes. Each has its overall comment, then each comment with its file, line, symbol and code, with outdated ones and ones outside the diff marked:

~~~md
## Commit 3f2a9c1: Add JWT guard

- **src/users/users.controller.ts:14 in `UsersController.findOne`**
  ```
  @Get(':id')
  ```
  Shouldn't this one stay public?
~~~

The files themselves are JSON (`key`, `title`, `headCommit`, `body`, `comments` with `path`/`line`/`side`/`body`/`code`/`symbol` and `outsideDiff`, and `viewed`: path → hash of the diff that was viewed).

To have Claude Code work with it, add this to the project's `CLAUDE.md`:

```md
## dyffle
`dyffle watch` runs next to this project and shows the user a dyffle of the whole branch, of every commit and of the uncommitted changes.
- Commit after each coherent change (a feature step, a fix, a refactor), with a message that says what changed and why: each commit gets its own dyffle for the user to review.
- The user reviews in dyffle. Run `npx dyffle comments` before starting the next step and when the user mentions their review, and address each comment.
```

### Asking about one symbol: `dyffle query`

`dyffle query` tells an agent what a symbol or file is connected to and what the branch did to it, without reading the whole index:

```sh
dyffle query UsersService.findOne            # the impact of one symbol
dyffle query src/users/users.service.ts      # of a file, symbol by symbol
dyffle query                                 # a summary of the branch
dyffle query findOne --index merged.json --json
```

`tests` are the test files that reach the node and `testCases` the test cases among them, as `{ test, steps }` nearest first (`steps: 1` when the test calls the node itself). A test case node also has its `testCase` description; the Markdown lists its assertions under **Checks**.

The target is a node id, a `Class.method`, `Class` or function name, or a file path relative to `--root` (`./src/foo.ts` and an absolute path under `--root` work too). A name that matches several nodes lists them with their ids. With no `--index` it reads `.dyffle/live.json` under `--root`, which `dyffle watch` keeps up to date; without that file either it says so and exits with 1, as it does when nothing matches.

| Option | |
| --- | --- |
| `--index <merged.json>` | The index to read (default: `<root>/.dyffle/live.json`) |
| `--json` | Print the full [`QueryResult`](#api) instead of Markdown |
| `--depth <n>` | How many caller steps to follow for routes and tests (default 8) |

The Markdown is short, for an agent: what the node is, its change, callers (untouched first), routes as chains, tests and broken references. A class or file lists its members or symbols and only what each one has. A list stops at 25 items and says how many are left; `--json` has them all, and also what the node calls.

~~~md
## `src/users/users.service.ts#UsersService.findOne`

method, lines 12-18: `async (id: number, withOrders = false)`

**Change:** modified, signature changed (was `async (id: number)`)

**Callers, untouched (1):**
- `src/reports/reports.service.ts#ReportsService.userSummary`

**Callers, touched too (1):**
- `src/users/users.controller.ts#UsersController.findOne`

**Routes (1):**
- **GET /api/reports/users/:id** via `UsersService.findOne` → `ReportsService.userSummary` → `ReportsController.user`

**None:** tests, broken references.
~~~

### The model in the code: `dyffle model`

Mechanisms and entities of a structural model (entities, mechanics and the implementations that use them) can be written as JSDoc tags on the code that implements them. dyffle reads them into the index and derives the model from them:

```ts
/**
 * @mechanic reporting
 * @responsibility Turn user data into reports.
 * @hides Which users service calls a report needs.
 * @interface a user id in, a summary out
 * @dependsOn user, report-labels
 * @rejected Each controller querying users itself, which spreads the legacy queries.
 */
export class ReportsService { ... }

/** @entity user
 * @holds An account: id, email and password hash.
 * @invariant email is unique
 * @invariant passwordHash never leaves the server
 */
export class User { ... }
```

- `@mechanic <id>` or `@entity <id>` says which mechanism or entity a declaration belongs to. The id is the first word of the tag, as a kebab-case slug (`UnitConversion` and `unit-conversion` are the same id). It is the link key and is unique in the repository.
- One declaration per id carries the fields, its *home*: `@responsibility`, `@hides`, `@interface`, `@dependsOn` (ids, separated by commas) and `@rejected` for a mechanic, `@holds`, `@invariant` (one tag each) and `@dependsOn` for an entity. Other declarations of the same mechanism carry only `/** @mechanic <id> */`.
- A tag on a class covers its members, and a tag on the file covers its symbols, unless they have a tag of their own. A file is tagged by the first JSDoc block of the file when it is above the imports or other top-level code (in a `.vue` file: the first block in `<script setup>` above its imports). A single block right above a declaration is that declaration's.
- A declaration belongs to one mechanism or entity: further ids on it are ignored and reported.
- JSDoc is not part of a node's `hash`, so changing only the tags does not mark the code changed.

`dyffle model` prints the model as JSON. It reads a base or merged index, or indexes `--root` when none is given:

```sh
dyffle model                       # index the project in the current directory and print its model
dyffle model merged.json --pretty  # the model of the code after a PR
dyffle model --no-symbols          # without any links to code: for planning that should not look at the code
```

```jsonc
{
  "modelVersion": 1,
  "source": "code",
  "mechanisms": [{
    "kind": "mechanic", "id": "reporting",
    "responsibility": "Turn user data into reports.", "hides": "...", "interface": "...", "dependsOn": ["user", "report-labels"], "rejected": "...",
    "home": "src/reports/reports.service.ts#ReportsService",   // the declaration with the fields
    "symbols": ["src/reports/reports.service.ts#ReportsService", "src/reports/reports.service.ts#ReportsService.userSummary", ...],
    "files": ["src/reports/reports.service.ts"],
    "implementations": ["src/reports/reports.controller.ts#ReportsController.user", ...], // code outside it (not tests) that refers to it
    "uses": ["report-labels"]                                   // ids its code refers to, to compare with dependsOn
  }],
  "entities": [{ "kind": "entity", "id": "user", "holds": "...", "invariants": ["email is unique", "..."], ... }],
  "warnings": [{ "type": "unknown-id", "id": "report-api", "nodes": ["src/reports/reports.controller.ts#ReportsController"], "message": "..." }]
}
```

Warnings: `unknown-id` (an id that no declaration gives fields, usually a typo), `conflict` (a second declaration with fields, where the first in path order wins, or one id as both mechanic and entity), `several-ids` (more than one id on one declaration) and `unknown-dependency` (a `@dependsOn` id that is tagged nowhere). `--no-symbols` leaves out `home`, `symbols`, `files`, `implementations` and the warnings' `nodes`.

### A design to compare with: `dyffle.design.json`

A design overlay is a model planned before or beside the code: an architecture to preview, or the plan a feature is built against. It has the shape of `dyffle model --no-symbols` output with `"source": "design"`, plus rules and open questions. Keys a design does not use (`uses`, `warnings`, `diff`) are ignored. JSON only.

Ids in a design (element `id`, `dependsOn`, rule `appliesTo`, question `affects`) go through the same kebab-case slug as tags in the code, so `OrderRow` and `order-row` name one element. Rule and question ids are kept as written.

```jsonc
{
  "modelVersion": 1,
  "source": "design",
  "title": "Reports by user",
  "mechanisms": [
    { "kind": "mechanic", "id": "reporting", "responsibility": "Turn user data into reports.", "dependsOn": ["user-directory", "user"] },
    { "kind": "mechanic", "id": "user-directory", "responsibility": "Find users for the other mechanisms." }
  ],
  "entities": [{ "kind": "entity", "id": "user", "holds": "An account: id, email and password hash." }],
  "rules": [{ "id": "r1", "text": "Only user-directory queries users.", "appliesTo": ["user-directory", "reporting"] }],
  "openQuestions": [{ "id": "q1", "question": "Cache user lookups?", "options": ["No", "Yes, per request"], "affects": ["user-directory"] }]
}
```

dyffle reads `dyffle.design.json` at the root, or the file given with `--design <file>`, on `index`, `merge`, `pr`, `serve`, `html`, `watch` and `model`. `merge` keeps the base index's design when none is given, and `rebase` keeps it. `watch` reads the design once, at startup: restart it to pick up an edited design. An index with a design carries `design` (the design as read) and `designLink`, which `dyffle model` prints under `"design"`:

```jsonc
"design": {
  "title": "Reports by user",
  "counts": { "planned": 1, "built": 2, "differs": 1, "untracked": 1 },
  "mechanisms": [
    { "kind": "mechanic", "id": "report-labels", "status": "differs",
      "differences": [{ "field": "responsibility", "design": "Own the titles and colours ...", "code": "Own the titles ..." }],
      "home": "src/reports/report-labels.ts" },
    { "kind": "mechanic", "id": "reporting", "status": "built", "unused": ["user"], "home": "..." },
    { "kind": "mechanic", "id": "report-api", "status": "untracked", "undeclared": ["reporting"] },
    { "kind": "mechanic", "id": "user-directory", "status": "planned" }
  ],
  "entities": [...],
  "rules": [...], "openQuestions": [...]   // as in the design
}
```

- **planned**: in the design, tagged nowhere in the code. **built**: in both, and every field the design sets is equal in the code. **differs**: in both, and some field differs; `differences` lists each with the design's and the code's value (absent when that side does not set it). Every field is compared, text included, and `kind`; `dependsOn` is compared as a set. **A field the design leaves out is not specified, so it never differs**: the design pins only what it states, and code may add fields (say a `@hides` or `@rejected` the design is silent on) and still be built. To pin a field, set it in the design. **untracked**: tagged in the code, not in the design.
- `undeclared`: tagged ids the element's code uses without a `@dependsOn`. `unused`: tagged ids in its `@dependsOn` that its code never uses. These are checked with or without a design.
- An element is listed under the kind it has in the code when it has one. `--no-symbols` leaves out `home`.

`dyffle model check [index.json] [--design <file>] [--json]` prints the problems, one per line, and exits 1 when there are errors:

| Severity | Type | |
| --- | --- | --- |
| error | `conflict`, `several-ids` | as in the model's warnings above |
| warning | `unknown-id` | as in the model's warnings above: a tag can land before its home, so it doesn't block |
| warning | `unknown-dependency` | a `@dependsOn` id in neither the code nor the design |
| warning | `planned-dependency` | a `@dependsOn` id the design plans but no code is tagged with yet |
| warning | `undeclared-dependency`, `unused-dependency` | the code's uses against its `@dependsOn` |
| warning | `differs`, `untracked` | statuses against the design |
| warning | `unknown-reference` | a design `dependsOn`, rule `appliesTo` or question `affects` naming an id in neither side |

`--json` prints `{ "errors", "warnings", "problems": [{ "severity", "type", "id", "message", "nodes"? }] }`.

### In the viewer: the Mechanisms lens

Turn on **Mechanisms** in the map options to review a change at the level of the model instead of files. The map shows one box per mechanic and entity with its responsibility, files, symbols and tests, in columns by dependency depth: what depends on others on the left (or in rows, top to bottom, when a deep and narrow model fits the canvas better that way). Each box also says what it is in code: how many symbols of each role it has, from their kind and decorators (`1 table · 2 GraphQL types · 2 types · 2 enums`; roles: table, resolver, controller, module, service, GraphQL type, GraphQL input, component, class, function, type, enum), and its panel lists them under “What it is in code”. Mechanics are indigo and entities teal, each with its own badge. Boxes sit on a grid: columns by dependency depth, rows shared by every column so boxes line up, and the entities in a band below the mechanics. A seeded search moves boxes between rows so that links cross as little as possible and bend little. Links run on tracks between the columns, links into one box merge into one line, and a link back to an earlier column is a short curve under the boxes. Drag a box, or the middle stretch of a line, to move it: it snaps straight when it is close, the box's own links follow it in a simple shape (other lines don't move), and the spot is kept in this browser for this codebase. **Reset layout** in the legend puts everything back. A codebase with tags opens on this lens. A link that a longer path already implies (a → b → c makes a → c implied) is left out, and the legend says how many; a call is left out only when every step of the longer path is a call too. Hover a box to highlight its whole dependency chain: what it depends on and what depends on it. Links are drawn solid when a dependency is declared in `@dependsOn` and used by the code, amber when the code uses an element it does not declare, dotted when a declared one is never used, and dashed blue when only the design has it. A link is solid when the code calls the other element: it calls a function or method, creates a class with `new`, or Nest injects it (from the indexer's `calls`). It is dotted when the code only refers to it: it names its types or interfaces, reads a constant or an enum, or names it in a decorator. Links into entities are teal (data use) and links between mechanics indigo; hover or click a box to make its links brighter. In an open box, a row-to-row link is solid for a call and dotted for a reference.

- **Design overlay** (shown when the index has a design; on by default): planned elements are dashed boxes with "no code yet", `differs` gets a badge, untracked elements are dimmed, and four or more untracked ones fold into one box until you open it; **Fold untracked** folds them again. Turn it off to see only what the code says.
- **What crosses its edge**: every box with code has a chip *uses N outside · used from M*: the symbols of other elements its code uses, and the symbols outside it that use or inject its own (a constructor that injects one of its classes counts as using it). Its tooltip says the same. The chip is amber when it uses an element it does not declare in `@dependsOn`.
- **Open a box over the map**: a click on a box also opens it over the map, and the map pans or zooms out so every box of the overlay is in view. The map dims, the box shows its methods and functions, and the boxes it talks to show only the rows that take part: on the ones it uses, the symbols it uses; on its callers (its implementations), the symbols that call into it. Callers in untagged code get an *Untagged code* box of their own. Elements folded into the untracked box take part from that box, each row naming its element. Links run method to method, solid for what it uses and dashed for its callers, amber when not in `@dependsOn`. A click on another open box switches to it, and Esc, × or the dimmed map closes the overlay. Planned boxes have no code and don't open; their links stay box to box, under the overlay.
- **Hover card**: hover a row for a moment and a card shows where its symbol is *defined* (file and first line), what *implements* it, meaning the code outside its mechanism that uses it (each caller links to the calling function's first line; exact call lines come later), and what it *uses outside*. Its links are highlighted while the card shows. Click or tap the row to pin the card, which is how it works on phones. Every entry opens that symbol in the second sidebar (on phones: in the bottom sheet), and ⌘-click (alt-click elsewhere) on a row opens its own symbol there. Esc closes the second sidebar first, then unpins the card, then closes the overlay; in a filter it clears the filter first.
- **Big mechanisms**: a box shows at most 8 rows, the linked ones first, then *+N more* and a filter. *+N more* opens every row in a list that scrolls, and the links follow it. A link to a row that isn't shown ends on the *+N more* row.
- **PR marks in the overlay**: rows get a `+` `~` `−` badge for added, changed and removed symbols (removed ones are struck through), the open box's header counts its changed symbols, and the hover card names the change.
- **Drill-down**: click a box for its panel: responsibility, hides, interface, holds, invariants, its dependencies (each marked declared and used, undeclared, unused or design only), the design's rules and open questions that name it, a **design vs code** block per differing field, its symbols grouped by file with their test badges, its inferred implementations and who uses it. Click a symbol to open its source or diff in the second sidebar (on phones: in the bottom sheet), under a breadcrumb *Mechanisms › mechanism › file › symbol*. A planned element's panel shows its design fields and the code that would depend on it.
- **Lens line**: every symbol's panel, from the file map too, has one line with the mechanism it belongs to and its status, and the other mechanisms its code calls into, flagged "not in dependsOn" when undeclared. Click it to open that mechanism in the lens. The symbol's **Uses** list marks each call that crosses into another mechanism.
- **In a PR** (`modelDiff`): boxes show `+added ~modified −removed` symbols and their status (added, changed, removed), and the panel lists the changed fields with their before and after values, the changed symbols and the ones that moved between elements.

Without tags the lens explains how to add them; without a design the overview says how to pass one.

### In CI: a PR map in every PR description (GitHub Actions)

Add dyffle as a dev dependency (`npm install --save-dev dyffle`), then add `.github/workflows/dyffle.yml`. On every push to a PR it indexes the target branch at the merge base, overlays the PR, keeps a dyffle section in the PR description up to date, and attaches the interactive page to the run:

```yaml
name: dyffle PR map
on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]
permissions:
  contents: read
  pull-requests: write
concurrency:
  group: dyffle-${{ github.event.pull_request.number }}
  cancel-in-progress: true

jobs:
  map:
    # Forks and Dependabot get a read-only token and can't edit the description.
    if: github.event.pull_request.head.repo.full_name == github.repository && github.actor != 'dependabot[bot]'
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
        with:
          ref: ${{ github.event.pull_request.head.sha }}
          fetch-depth: 0
      - uses: actions/setup-node@v7
        with: { node-version: 22, cache: npm }
      - run: npm ci --ignore-scripts

      - name: Map the PR
        env:
          BASE_REF: origin/${{ github.base_ref }}
        run: |
          base_sha=$(git merge-base "$BASE_REF" HEAD)
          git worktree add --detach "$RUNNER_TEMP/base" "$base_sha"
          ln -s "$PWD/node_modules" "$RUNNER_TEMP/base/node_modules"
          npx dyffle index --root "$RUNNER_TEMP/base" -o "$RUNNER_TEMP/base.json"
          npx dyffle pr --base "$RUNNER_TEMP/base.json" --base-ref "$BASE_REF" -o "$RUNNER_TEMP/merged.json"
          mkdir -p "$RUNNER_TEMP/page"
          npx dyffle html "$RUNNER_TEMP/merged.json" -o "$RUNNER_TEMP/page/dyffle-pr-${{ github.event.pull_request.number }}.html"

      - id: upload
        uses: actions/upload-artifact@v7
        with:
          path: ${{ runner.temp }}/page/dyffle-pr-${{ github.event.pull_request.number }}.html
          archive: false
          overwrite: true

      - name: Update the PR description
        env:
          GH_TOKEN: ${{ github.token }}
          PR_URL: repos/${{ github.repository }}/pulls/${{ github.event.pull_request.number }}
          MAP_URL: ${{ steps.upload.outputs.artifact-url }}
        run: |
          gh api "$PR_URL" --jq '.body // ""' > "$RUNNER_TEMP/body.md"
          npx dyffle report "$RUNNER_TEMP/merged.json" --map --link "$MAP_URL" \
            --embed-in "$RUNNER_TEMP/body.md" -o "$RUNNER_TEMP/new-body.md"
          if ! cmp -s "$RUNNER_TEMP/body.md" "$RUNNER_TEMP/new-body.md"; then
            gh api -X PATCH "$PR_URL" -F "body=@$RUNNER_TEMP/new-body.md" --silent
          fi
```

For large codebases, build the base index once per merge to `main` and download it in the PR job instead of indexing the base branch every time.

## API

```ts
import { buildBaseIndex, buildOverlay, merge, markdownReport } from 'dyffle';

const base = buildBaseIndex({ root: '/path/to/repo' });
const overlay = buildOverlay({ root: '/path/to/repo', baseRef: 'origin/main' });
const merged = merge(base, overlay);

merged.checks.danglingReferences; // [{ from, to, file, maybeRenamedTo? }]
console.log(markdownReport(merged));
```

All types of the JSON format are exported (`Index`, `SymbolNode`, `ModuleInfo`, `Checks`, ...).

`query` answers "what is this connected to, and what did the branch do to it?" without reading the whole index. It keeps to ids and short labels, no hunks:

```ts
import { query } from 'dyffle';

query(merged, 'UsersService.findOne', { depth: 8 }); // { node, change, callers: { touched, untouched }, calls, routes, tests, testCases, broken }
query(merged, 'UsersService');                       // a class adds `members`: the same for each of its members
query(merged, 'src/users/users.service.ts');         // { file: { path, change, imports }, symbols: [...] }, the file node first
query(merged, 'findOne');                            // several matches: { candidates: [{ id, kind, file }] }
query(merged);                                       // { summary: { danglingReferences, signatureChanges, newModuleDependencies, newCycles, newFileCycles, untested } }
```

`tests` are the test files that reach the node and `testCases` the test cases among them, as `{ test, steps }` nearest first (`steps: 1` when the test calls the node itself). A test case node also has its `testCase` description; the Markdown lists its assertions under **Checks**.

The target is a node id, a `Class.method`, `Class` or function name, a bare member name, or a project-relative file path. It throws when nothing matches, and on a summary of an index without `checks`.

`queryMarkdown(result)` turns any of these results into the short Markdown of `dyffle query`.

On a merged index, `dyffle model` adds `"diff"` (`index.modelDiff`, from `modelDiff(base, merged)`): per mechanism and entity its `status` (`added`, `removed`, `changed` with `fields` and their `previous` values, or `touched`), `counts` and `symbols` of the nodes the change added, modified and removed, `retaggedIn`/`retaggedOut`, and a top-level `retagged` list. `--no-symbols` keeps only ids, statuses, fields and counts (`modelDiffWithoutSymbols`). A tag-only change marks the node `modified` with `change.modelChanged` and `change.previousModel`, and a node's `docStart` (first line of its JSDoc) makes its hunks include the tag lines. A class's hash leaves out its members' JSDoc. The Markdown report lists the touched elements under **Mechanisms**.

`buildModel(index)` derives the [model](#the-model-in-the-code-dyffle-model) from the tags on an index's nodes (removed nodes left out), and `modelWithoutSymbols(model)` strips its links to code. Base and merged indexes already carry it as `index.model`.

`readDesign(file)` / `parseDesign(json)` read and check a design overlay, and `findDesign(root, file?)` finds `dyffle.design.json`. `linkDesign(model, design)` gives the [design link](#a-design-to-compare-with-dyffledesignjson), `attachDesign(index, design)` sets `index.design` and `index.designLink`, and `modelCheck(model, design?)` / `modelCheckText(check)` are `dyffle model check`. `buildBaseIndex({ design })` and `merge(base, overlay, { design })` take a design too, and so does `LiveSession`.

`LiveSession` is what `dyffle watch` runs, and can run in your own process too. Sessions on worktrees of one repository can share their base indexes, so a commit is indexed once and not once per worktree. Give them the same `baseCacheDir`:

```ts
const session = new LiveSession({ root: '/path/to/worktree', baseRef: 'origin/main', baseCacheDir: '/path/to/cache' });
```

The directory is created when missing and holds `base-<commit>.json` instead of `<root>/.dyffle/`; everything else stays in `.dyffle/`. The output is what a session building its own base would produce. A session whose root is a subfolder of the repository, or that sets `tsconfig`, `include` or `exclude`, gets an index of its own, `base-<commit>-<hash>.json`: the hash covers the subfolder, the tsconfig's path relative to the root, and both glob lists as written, so worktrees with the same options share a file. Sessions and processes can build the same commit at once: files appear whole and the last one wins, so at worst a commit is indexed twice. A file that can't be read, or that another dyffle version wrote, is rebuilt and replaced. Failing to write the file logs a warning and the session carries on.

One thing the cache can't tell apart is `node_modules`: packages resolve from the worktree that builds the index. A worktree without its dependencies installed can build a poorer index, and the others then read it too, so install before starting the first session on a commit. Nothing removes old files from the directory.

A linked worktree's ref outlives `git worktree remove`, and keeps that worktree's last live tree in the repository until it is deleted. `removeWorktreeRefs(root, id)` deletes it: `root` is any other worktree of the repository and `id` the removed one's `worktreeId(dir)`, taken before you remove it. It throws while git still has a worktree with that id. A new worktree that gets the same id takes the ref over anyway.

## JSON format

The base index, the overlay and the merged result share one format (`schemaVersion: 1`):

```jsonc
{
  "kind": "base" | "overlay" | "merged",
  "globalPrefix": "api",
  "modules": [{ "id": "src/users", "name": "UsersModule", "declared": true, "imports": [...], "providers": [...], "controllers": [...], "exports": [...] }],
  "files":   [{ "path": "src/users/users.service.ts", "module": "src/users", "test": false, "imports": [...] }],
  "nodes": [
    {
      "id": "src/users/users.service.ts#UsersService.findOne",
      "kind": "method",
      "module": "src/users",
      "range": [19, 23],
      "signature": "async (id: number)",
      "uses": ["src/users/user.entity.ts#User"],          // outgoing, exact
      "typeUses": ["src/users/user.entity.ts#User"],      // the subset only used in type positions
      "references": ["src/orders/orders.service.ts#OrdersService.createForUser"], // incoming
      "change": { "status": "modified", "hunks": [...], "signatureChanged": true, "previousSignature": "..." }
    }
  ],
  "pr": { "changedFiles": [...], "deletedFiles": [...], "deletedSymbols": [...], "renamedSymbols": {...} }, // overlay and merged
  "checks": { "danglingReferences": [...], "signatureChanges": [...], "newCycles": [...], "newFileCycles": [...], "affectedRoutes": [...], "tests": [...], "untested": [...] } // merged
}
```

- **Ids are stable across branches**: `<file>#<Class>.<member>`, `<file>#<function>`, or `<file>` for top-level code such as imports. Symbols can be matched between `main` and a PR this way.
- **Node kinds**: `file`, `class`, `method`, `constructor`, `function`, `variable`, `interface`, `type`, `enum`, `route` (a vue-router route) and `test`.
- **Test cases**: every `it`/`test` call in a test file (`*.spec.ts`, `*.test.ts`, or under `test/`, `tests/`, `__tests__/`) is a node of kind `test`, with id `<file>#<describe> > <describe> > <title>` (a repeated title gets ` (2)`, ` (3)`...). Its `uses` are what its body refers to; setup in `beforeEach` and the like belongs to the file node. `testCase` says what it checks without code: `{ "title": "finds a user", "suites": ["UsersService"], "expects": ["expects service.findOne(1) to equal { id: 1 }"], "mode": "skip" }`. `expects` has one sentence per assertion (Jest/Vitest `expect`, Chai, `node:assert`), and `mode` is `skip`, `only` or `todo` when set.
- **A changed test case** keeps its description from before in `change.previousTestCase`, so a change can be shown as a diff of titles, suites and assertions instead of code; in a merged index `change.previousUses` holds what it (or a removed test case) referred to before. A test whose title changed or that moved to another `describe` is matched to its old self (same title, an assertion in common, or the same place in the same suite with a title word in common; the closest match wins) and shows as `modified` with `previousId`, not as one removed and one added.
- **`testedBy`** (merged only): on each node outside test files, the test cases that reach it through references, nearest first: `[{ "test": "src/users/users.service.spec.ts#UsersService > finds a user", "steps": 1 }]`. `steps` is 1 when the test refers to the node itself. Each entry of `checks.tests` has the same as `testCases`. `testedBy(index)` and `reach(index, id).testCases` compute it.
- **Modules**: a file belongs to the nearest directory containing a `*.module.ts`. Folders under the AppModule directory without a module of their own (such as `src/common`) become implicit groups with `declared: false`.
- **NestJS metadata**: `@Module` imports (including `forRoot`/`register` calls and `forwardRef`), custom providers (`provide`/`useClass`/`useFactory`/`useExisting`/`useValue`), constructor injection (`@Inject` tokens, `@InjectRepository`, `@Optional`), `@Controller` prefixes, route decorators and `app.setGlobalPrefix`. String and constant tokens are resolved to the class that provides them.
- **`model`** (on a node): the `@mechanic`/`@entity` tag in its JSDoc, `{ "kind": "mechanic", "id": "reporting", "responsibility": "...", "dependsOn": [...] }`, with the fields only on the home declaration and `extraIds` when it names more than one id. A file node has the tag of the file's leading block. **`model`** (on a base or merged index): the model `dyffle model` prints. See [the model in the code](#the-model-in-the-code-dyffle-model).
- **`design`**, **`designLink`** (on a base or merged index, when a design was given): the design overlay as read, and the model linked to it. See [the design overlay](#a-design-to-compare-with-dyffledesignjson). A model warning of type `unknown-dependency` names the missing id in `dependency`.
- `change` only appears in the overlay and the merged result. A modified node's `hunks` hold only the diff lines inside that node.

## Limitations

- Static analysis only: providers registered inside dynamic modules (`forRoot` bodies) are not traced into the module graph, and module ids come from the directory layout.
- Calls through interfaces resolve to the interface, not to the implementations.
- Without `--base-ref`, the working tree must match the head of the diff.
- Untracked files are not part of `git diff`. Commit or `git add -N` them before running `overlay` locally (`dyffle watch` includes them).
